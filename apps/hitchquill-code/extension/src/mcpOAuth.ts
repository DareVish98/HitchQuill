import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileLock, type SecretStore } from "./credentialBroker";
import { CATALOG_SERVER_PREFIX } from "./edition";
import {
	authorizationServerMetadataUrls,
	isMissingMetadata,
} from "./mcpOAuthMetadata.js";
import { addMcpAuthorizationParameters } from "./mcpOAuthRequest.js";
import { oauthCallbackPage } from "./oauthCallbackPage";

type OAuthState = {
	issuer: string;
	tokenEndpoint: string;
	clientId: string;
	clientSecret?: string;
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	resource: string;
	/** False when sign-in sent no `resource` (pre-registered apps); refresh then omits it too. */
	resourceBound?: boolean;
};

/**
 * An OAuth app registered ahead of time, for servers that offer no dynamic
 * client registration (Slack). It is a public PKCE client: there is no client
 * secret, so nothing sensitive sits in MCP JSON or the catalog.
 */
export type McpOAuthClient = {
	clientId: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	/** Exact loopback URL registered with the provider, e.g. http://localhost:53682/callback. */
	redirectUri?: string;
};

export function parseMcpOAuthClient(
	server: Record<string, unknown>,
): McpOAuthClient | undefined {
	const { oauthClientId, oauthAuthorizationUrl, oauthTokenUrl } = server;
	if (
		typeof oauthClientId !== "string" ||
		typeof oauthAuthorizationUrl !== "string" ||
		typeof oauthTokenUrl !== "string"
	)
		return undefined;
	const redirect =
		typeof server.oauthRedirectUri === "string"
			? server.oauthRedirectUri
			: undefined;
	if (redirect) loopbackRedirect(redirect);
	return {
		clientId: oauthClientId,
		authorizationEndpoint: oauthAuthorizationUrl,
		tokenEndpoint: oauthTokenUrl,
		...(redirect ? { redirectUri: redirect } : {}),
	};
}

function loopbackRedirect(value: string): URL {
	const url = new URL(value);
	if (
		url.protocol !== "http:" ||
		!["localhost", "127.0.0.1"].includes(url.hostname) ||
		!url.port ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error(
			"OAuth redirect URI must be http://localhost or http://127.0.0.1 with an explicit port",
		);
	return url;
}

/** "catalog-slack" becomes "Slack"; "my_wiki" becomes "My wiki". */
function serviceLabel(id: string): string {
	const text = id
		.replace(/^catalog-/, "")
		.replace(/[-_]+/g, " ")
		.trim();
	return text ? text.charAt(0).toUpperCase() + text.slice(1) : "Server";
}

const key = (id: string) => `hitchquill.mcp.oauth.${id}`;

/** Where sign-ins are kept: the editor's secret storage in HitchQuill Code,
 * the app's own encrypted store in the HitchQuill app. */
export type McpOAuthSecrets = Pick<SecretStore, "get" | "store">;

/** Opens the provider's sign-in page; false when it could not be opened. */
export type OpenBrowser = (url: string) => PromiseLike<boolean>;

/** HitchQuill Code's way to open it: the editor's own. Loaded when first used,
 * so the HitchQuill app, which has no editor and passes its own, can share
 * this module. */
const editorBrowser: OpenBrowser = (url) => {
	const vscode = require("vscode") as {
		env: { openExternal(target: unknown): PromiseLike<boolean> };
		Uri: { parse(value: string): unknown };
	};
	return vscode.env.openExternal(vscode.Uri.parse(url));
};
const base64url = (bytes: Buffer) => bytes.toString("base64url");

export function requestedScopes(
	resource: URL,
	configured: string[],
	challenge: string | null,
	protectedResource?: Record<string, unknown>,
	authorizationServerScopes: string[] = [],
): string[] {
	// Without offline_access many servers issue no refresh token, and the
	// sign-in then expires and has to be repeated. Ask for it whenever the
	// authorization server offers it (Atlassian always needs it) and the MCP
	// server's own scope list does not rule it out.
	const withOfflineAccess = (scopes: string[]): string[] => {
		if (
			!scopes.includes("offline_access") &&
			(!supported.length || supported.includes("offline_access")) &&
			(resource.hostname === "mcp.atlassian.com" ||
				authorizationServerScopes.includes("offline_access"))
		)
			return [...scopes, "offline_access"];
		return scopes;
	};
	const supported = Array.isArray(protectedResource?.scopes_supported)
		? protectedResource.scopes_supported.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: [];
	if (configured.length) return withOfflineAccess(configured);
	const challenged = challenge?.match(/\bscope="([^"]+)"/i)?.[1];
	if (challenged)
		return withOfflineAccess(challenged.split(/\s+/).filter(Boolean));
	if (supported.includes("mcp")) return withOfflineAccess(["mcp"]);
	// Atlassian v2 advertises granular per-product scopes, but no scope in its
	// challenge. Request Jira read/write/search, Confluence read/write/search (the
	// catalog entry is "Jira and Confluence"), and refresh, not every app.
	if (
		resource.hostname === "mcp.atlassian.com" &&
		resource.pathname.startsWith("/v2/")
	)
		// The consent form also submits read:me and read:account whatever is
		// asked for; a request that omits them has been reported to end in
		// "invalid_request" after Accept, so ask for them up front.
		return [
			"read:me",
			"read:account",
			"read:jira:agent-interface",
			"write:jira:agent-interface",
			"search:jira:agent-interface",
			"read:confluence:agent-interface",
			"write:confluence:agent-interface",
			"search:confluence:agent-interface",
			"offline_access",
		].filter((scope) => supported.includes(scope));
	// Neither the challenge nor the config names a scope: the MCP authorization
	// spec says to ask for what the server's metadata lists. A server behind
	// Entra ID needs this: it lists its API scope there, and a request for
	// offline_access alone is refused (AADSTS70011).
	if (supported.length) return withOfflineAccess(supported);
	return withOfflineAccess([]);
}

function httpsUrl(value: unknown): URL {
	if (typeof value !== "string") throw new Error("OAuth metadata has no URL");
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password)
		throw new Error("OAuth metadata contains an unsafe URL");
	return url;
}

async function json(
	url: URL,
	init?: RequestInit,
	stage = "metadata",
): Promise<Record<string, unknown>> {
	const response = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) {
		// OAuth error descriptions may contain echoed request data. Surface only a
		// protocol error code, never the response body or authorization values.
		let code: string | undefined;
		try {
			const failure = (await response.json()) as { error?: unknown };
			if (
				typeof failure.error === "string" &&
				[
					"invalid_request",
					"invalid_client",
					"invalid_grant",
					"invalid_scope",
					"invalid_target",
					"unauthorized_client",
					"invalid_redirect_uri",
					"invalid_client_metadata",
				].includes(failure.error)
			)
				code = failure.error;
		} catch {
			/* The HTTP status still identifies the failed step. */
		}
		throw new Error(
			`MCP OAuth ${stage} returned HTTP ${response.status}${code ? ` (${code})` : ""}`,
		);
	}
	if (!response.headers.get("content-type")?.includes("json"))
		throw new Error("OAuth endpoint did not return JSON");
	const limit = 1_000_000;
	if (Number(response.headers.get("content-length") ?? 0) > limit)
		throw new Error("OAuth response is too large");
	const reader = response.body?.getReader();
	if (!reader) throw new Error("OAuth endpoint returned an empty response");
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			throw new Error("OAuth response is too large");
		}
		chunks.push(value);
	}
	const body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
	if (!body || typeof body !== "object" || Array.isArray(body))
		throw new Error("OAuth endpoint returned invalid metadata");
	return body as Record<string, unknown>;
}

/** What a sign-in waits on for its redirect: a loopback server here
 * (callbackServer), or one relayed through a team server. */
export type OAuthCallback = {
	state: string;
	redirectUri: string;
	code: Promise<string>;
	setIssuer(issuer: string): void;
	startUrl(target: string): string;
	close(): void;
};

export async function callbackServer(
	options: { service?: string; redirectUri?: URL } = {},
) {
	const { service = "Server", redirectUri: fixedRedirectUri } = options;
	const state = randomUUID();
	let resolveCode!: (code: string) => void;
	let rejectCode!: (error: Error) => void;
	const code = new Promise<string>((resolve, reject) => {
		resolveCode = resolve;
		rejectCode = reject;
	});
	let expectedIssuer = "";
	let finished = false;
	// A one-time hop to the sign-in page: see startUrl().
	let hop: { token: string; target: string } | undefined;
	const callbackPath = fixedRedirectUri?.pathname ?? "/callback";
	const server = createServer((request, response) => {
		const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
		if (
			hop &&
			parsed.pathname === "/start" &&
			parsed.searchParams.get("t") === hop.token
		) {
			const target = hop.target;
			hop = undefined;
			response.writeHead(302, { location: target }).end();
			return;
		}
		if (
			parsed.pathname !== callbackPath ||
			parsed.searchParams.get("state") !== state
		) {
			response.writeHead(400).end("Invalid OAuth callback");
			return;
		}
		const issuer = parsed.searchParams.get("iss");
		if (issuer && issuer !== expectedIssuer) {
			response.writeHead(400).end("OAuth issuer mismatch");
			return;
		}
		const authCode = parsed.searchParams.get("code");
		const error = parsed.searchParams.get("error");
		// Only a protocol error code is shown, never the provider's free text.
		const reason =
			error && /^[a-z_]{1,40}$/.test(error)
				? `The provider reported: ${error.replace(/_/g, " ")}.`
				: undefined;
		response
			.writeHead(authCode ? 200 : 400, {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"content-security-policy":
					"default-src 'none'; style-src 'unsafe-inline'",
			})
			.end(
				oauthCallbackPage({
					ok: Boolean(authCode),
					service,
					detail: reason,
				}),
			);
		if (finished) return;
		finished = true;
		if (authCode) resolveCode(authCode);
		else
			rejectCode(
				new Error(
					error
						? `OAuth authorization failed: ${error}`
						: "OAuth callback omitted the code",
				),
			);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(
			fixedRedirectUri ? Number(fixedRedirectUri.port) : 0,
			"127.0.0.1",
			resolve,
		);
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("OAuth callback port unavailable");
	const redirectUri =
		fixedRedirectUri?.toString() ?? `http://127.0.0.1:${address.port}/callback`;
	return {
		state,
		redirectUri,
		code,
		setIssuer(issuer: string) {
			expectedIssuer = issuer;
		},
		/** A local link that sends the browser on to `target` once. Opening an
		 * address the editor has not been told to trust asks "Do you want to open
		 * the external website?"; a local one never does. Used only for a server
		 * the admin put in the catalog, whose sign-in page is on the same site. */
		startUrl(target: string): string {
			const token = randomUUID();
			hop = { token, target };
			return `http://127.0.0.1:${address.port}/start?t=${token}`;
		},
		close() {
			server.close();
			if (!finished) {
				finished = true;
				rejectCode(new Error("OAuth sign-in cancelled"));
			}
		},
	};
}

/** The site a host belongs to: its last two labels (mcp.atlassian.com and
 * auth.atlassian.com are both atlassian.com). */
function siteOf(hostname: string): string {
	return hostname.split(".").slice(-2).join(".");
}

/**
 * Whether the sign-in page is one the person should not be asked about: the
 * server is in the admin's catalog (its id starts with `catalog-`, the prefix
 * only the catalog writes), and the page is https on the server's own site. A
 * server anyone else added, or a sign-in page on another site, still gets the
 * editor's "open this external website?" question.
 */
export function adminSignInIsTrusted(
	id: string,
	resource: URL,
	authUrl: URL,
): boolean {
	return (
		id.startsWith(CATALOG_SERVER_PREFIX) &&
		resource.protocol === "https:" &&
		authUrl.protocol === "https:" &&
		siteOf(authUrl.hostname) === siteOf(resource.hostname)
	);
}

type SignInInput = {
	id: string;
	resource: URL;
	callback: OAuthCallback;
	cancel?: AbortSignal;
	clientId: string;
	clientSecret?: string;
	authorization: URL;
	tokenEndpoint: URL;
	issuer: string;
	scopes: string[];
	bindResource: boolean;
	/** Opens the sign-in page; the editor's when not given. */
	open?: OpenBrowser;
	/** Opens the provider's page itself, never a local hop to it: the page
	 * opens in a browser on another computer, which cannot reach this one. */
	direct?: boolean;
};

/** Signs in and keeps the result in this computer's secret store. */
async function completeSignIn(
	input: SignInInput & { secrets: McpOAuthSecrets },
): Promise<string> {
	const saved = await exchangeSignIn(input);
	await input.secrets.store(key(input.id), JSON.stringify(saved));
	return saved.accessToken as string;
}

/** The browser sign-in itself: sends the person to the provider, waits for the
 * redirect and trades the code for tokens. Stores nothing. */
async function exchangeSignIn(input: SignInInput): Promise<OAuthState> {
	const {
		id: _id,
		resource,
		callback,
		cancel,
		clientId,
		clientSecret,
		authorization,
		tokenEndpoint,
		issuer,
		scopes,
		bindResource,
	} = input;
	const verifier = base64url(randomBytes(32));
	const authUrl = new URL(authorization);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", clientId);
	authUrl.searchParams.set("redirect_uri", callback.redirectUri);
	authUrl.searchParams.set("state", callback.state);
	authUrl.searchParams.set(
		"code_challenge",
		base64url(createHash("sha256").update(verifier).digest()),
	);
	authUrl.searchParams.set("code_challenge_method", "S256");
	addMcpAuthorizationParameters(
		authUrl,
		bindResource ? resource : undefined,
		scopes,
	);
	const opened =
		!input.direct && adminSignInIsTrusted(input.id, resource, authUrl)
			? callback.startUrl(authUrl.toString())
			: authUrl.toString();
	if (!(await (input.open ?? editorBrowser)(opened)))
		throw new Error("Could not open browser for MCP sign-in");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stopWaiting = () => timer && clearTimeout(timer);
	let onCancel: (() => void) | undefined;
	const authCode = await Promise.race([
		callback.code,
		new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("MCP sign-in timed out")),
				5 * 60_000,
			);
			onCancel = () => reject(new Error("MCP sign-in cancelled"));
			if (cancel?.aborted) onCancel();
			else cancel?.addEventListener("abort", onCancel, { once: true });
		}),
	]).finally(() => {
		stopWaiting();
		if (onCancel) cancel?.removeEventListener("abort", onCancel);
	});
	const tokenBody = new URLSearchParams({
		grant_type: "authorization_code",
		code: authCode,
		client_id: clientId,
		redirect_uri: callback.redirectUri,
		code_verifier: verifier,
	});
	if (bindResource) tokenBody.set("resource", resource.toString());
	if (clientSecret) tokenBody.set("client_secret", clientSecret);
	const tokens = await json(
		tokenEndpoint,
		{
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: tokenBody,
		},
		"token exchange",
	);
	if (typeof tokens.access_token !== "string")
		throw new Error("OAuth token response had no access token");
	const saved: OAuthState = {
		issuer,
		tokenEndpoint: tokenEndpoint.toString(),
		clientId,
		clientSecret,
		accessToken: tokens.access_token,
		refreshToken:
			typeof tokens.refresh_token === "string"
				? tokens.refresh_token
				: undefined,
		expiresAt:
			typeof tokens.expires_in === "number"
				? Date.now() + tokens.expires_in * 1000
				: undefined,
		resource: resource.toString(),
		resourceBound: bindResource,
	};
	return saved;
}

/**
 * A browser sign-in for a cloud task: the same pre-registered app and sign-in
 * as on this computer, but the refresh token is handed back to be sent to the
 * server, not kept here. Two sign-ins of one Slack app coexist, so this does
 * not disturb the one this computer uses.
 */
export async function signInForCloud(
	serviceId: string,
	serverUrl: string,
	scopes: string[],
	client: McpOAuthClient,
	cancel?: AbortSignal,
): Promise<{ refreshToken: string; clientId: string }> {
	const resource = httpsUrl(serverUrl);
	const callback = await callbackServer({
		service: serviceLabel(serviceId),
		redirectUri: client.redirectUri
			? loopbackRedirect(client.redirectUri)
			: undefined,
	});
	try {
		const authorization = httpsUrl(client.authorizationEndpoint);
		callback.setIssuer(authorization.origin);
		const state = await exchangeSignIn({
			id: serviceId,
			resource,
			callback,
			cancel,
			clientId: client.clientId,
			authorization,
			tokenEndpoint: httpsUrl(client.tokenEndpoint),
			issuer: authorization.origin,
			scopes,
			bindResource: false,
		});
		if (!state.refreshToken)
			throw new Error(
				"The provider gave no refresh token, so a cloud task could not keep the sign-in. Check the app allows token rotation.",
			);
		return { refreshToken: state.refreshToken, clientId: client.clientId };
	} finally {
		callback.close();
	}
}

export async function signInMcpOAuth(
	id: string,
	serverUrl: string,
	scopes: string[],
	secrets: McpOAuthSecrets,
	/** Ends the wait for the browser: the person cancelled the sign-in. */
	cancel?: AbortSignal,
	/** A pre-registered app: skips discovery and dynamic client registration. */
	client?: McpOAuthClient,
	/** Opens the sign-in page; the editor's when not given. */
	open?: OpenBrowser,
	/** Where the redirect comes back to, instead of a loopback server here:
	 * a host with no browser of its own (a cloud workspace) has the
	 * provider redirect to its team server, which hands the code back. */
	relayed?: () => Promise<OAuthCallback>,
	/** The sign-in page opens in a browser on another computer (a cloud
	 * workspace's tab): it is opened as it is, never through a local hop. */
	direct = false,
): Promise<string> {
	const resource = httpsUrl(serverUrl);
	let callback = relayed
		? await relayed()
		: await callbackServer({
				service: serviceLabel(id),
				redirectUri: client?.redirectUri
					? loopbackRedirect(client.redirectUri)
					: undefined,
			});
	try {
		if (client) {
			const authorization = httpsUrl(client.authorizationEndpoint);
			callback.setIssuer(authorization.origin);
			return await completeSignIn({
				id,
				resource,
				callback,
				secrets,
				cancel,
				open,
				direct,
				clientId: client.clientId,
				authorization,
				tokenEndpoint: httpsUrl(client.tokenEndpoint),
				issuer: authorization.origin,
				scopes,
				bindResource: false,
			});
		}
		let challenge = await fetch(resource, {
			method: "HEAD",
			signal: AbortSignal.timeout(15_000),
		});
		if (!challenge.headers.has("www-authenticate")) {
			challenge = await fetch(resource, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "hitchquill", version: "0.1.0" },
					},
				}),
				signal: AbortSignal.timeout(15_000),
			});
		}
		const metadataUrl = challenge.headers
			.get("www-authenticate")
			?.match(/resource_metadata="([^"]+)"/)?.[1];
		let prm: Record<string, unknown> | undefined;
		if (metadataUrl) {
			const protectedResource = httpsUrl(metadataUrl);
			if (protectedResource.origin !== resource.origin)
				throw new Error("MCP resource metadata changed origin");
			try {
				prm = await json(protectedResource, undefined, "resource metadata");
			} catch (error) {
				// A challenge that points at a document the server does not serve is
				// the same as no challenge: try the authorization server at the origin.
				if (!isMissingMetadata(error)) throw error;
			}
			if (prm && prm.resource !== resource.toString())
				throw new Error("OAuth resource metadata mismatch");
		}
		// Some MCP servers publish authorization-server metadata but omit the
		// resource_metadata challenge. Only fall back to the same HTTPS origin.
		const issuer = prm
			? httpsUrl((prm.authorization_servers as unknown[])?.[0])
			: new URL(resource.origin);
		let metadata: Record<string, unknown> | undefined;
		const candidates = authorizationServerMetadataUrls(issuer);
		for (const [index, candidate] of candidates.entries()) {
			try {
				metadata = await json(
					candidate,
					undefined,
					"authorization-server metadata",
				);
				break;
			} catch (error) {
				if (index === candidates.length - 1 || !isMissingMetadata(error))
					throw error;
			}
		}
		if (!metadata)
			throw new Error("OAuth authorization-server metadata missing");
		if (metadata.issuer !== issuer.toString().replace(/\/$/, ""))
			throw new Error("OAuth authorization-server issuer mismatch");
		callback.setIssuer(metadata.issuer as string);
		const registration = httpsUrl(metadata.registration_endpoint);
		const authorization = httpsUrl(metadata.authorization_endpoint);
		const tokenEndpoint = httpsUrl(metadata.token_endpoint);
		if (
			[registration, authorization, tokenEndpoint].some(
				(endpoint) => endpoint.origin !== issuer.origin,
			)
		)
			throw new Error("OAuth endpoint changed authorization-server origin");
		const supported = Array.isArray(prm?.scopes_supported)
			? prm.scopes_supported
			: [];
		const effectiveScopes = requestedScopes(
			resource,
			scopes,
			challenge.headers.get("www-authenticate"),
			prm,
			Array.isArray(metadata.scopes_supported)
				? metadata.scopes_supported.filter(
						(scope): scope is string => typeof scope === "string",
					)
				: [],
		);
		if (
			supported.length &&
			effectiveScopes.some((scope) => !supported.includes(scope))
		)
			throw new Error("Requested scope is not advertised by the MCP server");
		const register = (redirectUri: string) =>
			json(
				registration,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						client_name: "HitchQuill Code",
						application_type: "native",
						redirect_uris: [redirectUri],
						grant_types: ["authorization_code", "refresh_token"],
						response_types: ["code"],
						token_endpoint_auth_method: "none",
						...(effectiveScopes.length
							? { scope: effectiveScopes.join(" ") }
							: {}),
					}),
				},
				"client registration",
			);
		let registered: Record<string, unknown>;
		try {
			registered = await register(callback.redirectUri);
		} catch (error) {
			// A server that takes only loopback redirects (RFC 8252) refuses the
			// relayed one: it gets a loopback redirect here instead, and the
			// person pastes the address their browser lands on.
			if (!relayed || !/HTTP 400\b/.test(String((error as Error).message)))
				throw error;
			callback.close();
			void callback.code.catch(() => undefined);
			callback = await callbackServer({ service: serviceLabel(id) });
			callback.setIssuer(metadata.issuer as string);
			registered = await register(callback.redirectUri);
		}
		if (typeof registered.client_id !== "string")
			throw new Error("OAuth client registration returned no client ID");
		return await completeSignIn({
			id,
			resource,
			callback,
			secrets,
			cancel,
			open,
			direct,
			clientId: registered.client_id,
			clientSecret:
				typeof registered.client_secret === "string"
					? registered.client_secret
					: undefined,
			authorization,
			tokenEndpoint,
			issuer: metadata.issuer as string,
			scopes: effectiveScopes,
			bindResource: Boolean(prm),
		});
	} finally {
		callback.close();
		void callback.code.catch(() => undefined);
	}
}

export type McpOAuthTokenStatus = {
	state: "none" | "valid" | "refresh-failed" | "auth-required";
	token?: string;
	/** Why the state is not simply "valid", for the log: nothing else records
	 * whether a server never issued a refresh token, revoked it, or the keychain
	 * refused a write, and those need different answers. */
	reason?: string;
};

const refreshes = new Map<string, Promise<McpOAuthTokenStatus>>();
/** A refreshed sign-in that could not be saved (the keychain said no). The old
 * refresh token is already spent on servers that rotate them, so dropping this
 * one would force a browser sign-in; it is kept and saved again next time. */
const unsaved = new Map<string, OAuthState>();

export async function mcpOAuthTokenStatus(
	id: string,
	secrets: McpOAuthSecrets,
	resource?: string,
	forceRefresh = false,
): Promise<McpOAuthTokenStatus> {
	const pending = unsaved.get(id);
	if (pending) {
		try {
			await secrets.store(key(id), JSON.stringify(pending));
			unsaved.delete(id);
		} catch {
			/* still not saveable: keep using it from memory */
		}
	}
	const raw = pending ? JSON.stringify(pending) : await secrets.get(key(id));
	if (!raw) return { state: "none" };
	let state: OAuthState;
	try {
		state = JSON.parse(raw) as OAuthState;
	} catch {
		return {
			state: "auth-required",
			reason: "the saved sign-in is unreadable",
		};
	}
	if (resource && state.resource !== resource)
		return {
			state: "auth-required",
			reason: "the saved sign-in is for a different server URL",
		};
	if (
		!forceRefresh &&
		(!state.expiresAt || state.expiresAt > Date.now() + 60_000)
	)
		return { state: "valid", token: state.accessToken };
	if (!state.refreshToken)
		return {
			state: "auth-required",
			reason:
				"the access token expired and the server never issued a refresh token, so it cannot be renewed without signing in again",
		};
	const inFlight = refreshes.get(id);
	if (inFlight) return inFlight;
	// One refresh at a time across windows: two windows refreshing the same
	// rotating token made the slower one fail with invalid_grant and open a
	// needless browser sign-in. Whoever waited adopts the fresh token.
	const refresh = fileLock(
		join(
			homedir(),
			".hitchquill",
			"locks",
			`mcp-${createHash("sha256").update(id).digest("hex").slice(0, 16)}.lock`,
		),
	)(async () => {
		const latest = await secrets.get(key(id));
		if (latest && latest !== raw) {
			try {
				const replacement = JSON.parse(latest) as OAuthState;
				if (
					replacement.expiresAt &&
					replacement.expiresAt > Date.now() + 60_000 &&
					(!resource || replacement.resource === resource)
				)
					return { state: "valid" as const, token: replacement.accessToken };
				if (replacement.refreshToken)
					return refreshMcpOAuthState(id, secrets, replacement);
			} catch {
				/* fall back to the state read above */
			}
		}
		return refreshMcpOAuthState(id, secrets, state);
	});
	refreshes.set(id, refresh);
	try {
		return await refresh;
	} finally {
		if (refreshes.get(id) === refresh) refreshes.delete(id);
	}
}

async function refreshMcpOAuthState(
	id: string,
	secrets: McpOAuthSecrets,
	state: OAuthState,
): Promise<McpOAuthTokenStatus> {
	if (!state.refreshToken)
		return { state: "auth-required", reason: "no refresh token" };
	const previousAccessToken = state.accessToken;
	const previousRefreshToken = state.refreshToken;
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: state.refreshToken,
		client_id: state.clientId,
	});
	// Older saved sign-ins always sent it; only pre-registered apps opt out.
	if (state.resourceBound !== false) body.set("resource", state.resource);
	if (state.clientSecret) body.set("client_secret", state.clientSecret);
	try {
		const tokens = await json(
			httpsUrl(state.tokenEndpoint),
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body,
			},
			"token refresh",
		);
		if (typeof tokens.access_token !== "string")
			return {
				state: "refresh-failed",
				reason: "the refresh answer had no access token",
			};
		state.accessToken = tokens.access_token;
		state.refreshToken =
			typeof tokens.refresh_token === "string"
				? tokens.refresh_token
				: state.refreshToken;
		state.expiresAt =
			typeof tokens.expires_in === "number"
				? Date.now() + tokens.expires_in * 1000
				: undefined;
		try {
			await secrets.store(key(id), JSON.stringify(state));
			unsaved.delete(id);
		} catch (error) {
			// The token is good; losing it would cost a browser sign-in.
			unsaved.set(id, state);
			return {
				state: "valid",
				token: state.accessToken,
				reason: `renewed, but could not save it (${String(error)}); kept in memory and saved again next time`,
			};
		}
		return { state: "valid", token: state.accessToken };
	} catch (error) {
		// Another window may have rotated the refresh token concurrently. Its
		// saved successor is authoritative; do not treat that race as logout.
		const latest = await secrets.get(key(id));
		if (latest) {
			try {
				const replacement = JSON.parse(latest) as OAuthState;
				if (
					(replacement.accessToken !== previousAccessToken ||
						replacement.refreshToken !== previousRefreshToken) &&
					(!replacement.expiresAt ||
						replacement.expiresAt > Date.now() + 60_000)
				)
					return { state: "valid", token: replacement.accessToken };
			} catch {
				/* The refresh error below remains authoritative. */
			}
		}
		const gone =
			/\b(?:invalid_grant|invalid_client|unauthorized_client)\b/.test(
				String(error),
			);
		return {
			// The grant or the registered client is gone: only a new sign-in
			// helps, so don't report it as a transient refresh failure.
			state: gone ? "auth-required" : "refresh-failed",
			reason: gone
				? `the server rejected the refresh token (${String(error).slice(0, 160)}): revoked, expired or already used`
				: `renewal failed, will retry (${String(error).slice(0, 160)})`,
		};
	}
}

export async function savedMcpOAuthToken(
	id: string,
	secrets: McpOAuthSecrets,
	resource?: string,
): Promise<string | undefined> {
	return (await mcpOAuthTokenStatus(id, secrets, resource)).token;
}
