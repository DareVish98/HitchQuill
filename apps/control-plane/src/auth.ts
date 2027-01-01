import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	createPublicKey,
	randomBytes,
	randomUUID,
	timingSafeEqual,
	verify as verifySignature,
} from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export type HitchQuillRole = "user" | "operator" | "admin";
export type HitchQuillEdition = "business" | "developer";
export type AuthContext = {
	/** Shell the user gets. Business users are forced onto auto model routing. */
	edition: HitchQuillEdition;
	tenantId: string;
	userId: string;
	roles: HitchQuillRole[];
	teams: string[];
	sessionId?: string;
	via: "session" | "bearer" | "development";
	/** Human-readable identity (email/UPN) for display only, never for authorization. */
	name?: string;
	/**
	 * Present only for HitchQuill-issued client tokens (`/auth/cli/*`). When set,
	 * the request may reach only endpoints that the scope allows.
	 */
	scopes?: string[];
	/** Verified token claims, so a sign-in can be handed to a native client. */
	claims?: JwtClaims;
	/**
	 * Present only for a remote-task worker token (`hitchquill-job.`): the one run
	 * the token may act on. See {@link workerScopeAllows}.
	 */
	runId?: string;
	/**
	 * Present only for a cloud workspace's token (`hitchquill-ws.`): the
	 * workspace and the start it was issued for. The app's hook refuses it once
	 * that start is over (see workspaces.ts).
	 */
	workspace?: { id: string; generation: number };
};

/**
 * HitchQuill-issued client tokens are narrow: the artifact API, read-only access
 * to the connector catalog and policy, and posting the user's own usage.
 */
export const CLIENT_TOKEN_SCOPES = [
	"artifacts",
	"catalog",
	"usage",
	"tasks",
] as const;

/** The extra scope an admin's or operator's client token carries: the
 * app's Admin screen uses the same API as the web admin. */
export const ADMIN_SCOPE = "admin";

/** Whether a client token's scopes permit a non-artifact endpoint. */
export function clientScopeAllows(
	scopes: readonly string[],
	method: string,
	url: string,
): boolean {
	const path = url.split("?")[0] ?? url;
	// The admin API, for admins and operators only (the token carries this
	// scope only for them, and the role checks still apply).
	if (
		scopes.includes(ADMIN_SCOPE) &&
		(path.startsWith("/v1/") || path === "/auth/me")
	)
		return true;
	// Starting and following the user's own remote tasks. The handlers show
	// a user only their own tasks.
	if (
		scopes.includes("tasks") &&
		(method === "GET" || method === "POST") &&
		/^\/v1\/remote-tasks(?:\/[A-Za-z0-9-]+(?:\/(?:events|logs|cancel|terminal|model|approval|outputs|outputs\/files))?)?$/.test(
			path,
		)
	)
		return true;
	// HitchQuill in the browser: the app on a computer asks for its line to
	// the server (docs/web-app.md). The handler gives only the person's own.
	if (
		scopes.includes("tasks") &&
		method === "POST" &&
		path === "/v1/relay/device-ticket"
	)
		return true;
	// The app opens the person's cloud workspace (and their other computers)
	// as a tab does (docs/design/cloud-workspace.md): its computers, a ticket
	// for one, and starting or stopping the workspace. All the person's own.
	if (
		scopes.includes("tasks") &&
		((method === "GET" &&
			(path === "/v1/web/computers" || path === "/v1/web/workspace")) ||
			(method === "POST" &&
				(path === "/v1/web/ticket" || path === "/v1/web/workspace/start")) ||
			(method === "DELETE" && path === "/v1/web/workspace"))
	)
		return true;
	// The server copy of the person's computer chats (docs/design/
	// cloud-workspace.md, "When a computer is off"), and the Library items
	// their places keep in step. The handlers answer "mine" only.
	if (
		scopes.includes("tasks") &&
		((/^\/v1\/chat-copies(?:\/[A-Za-z0-9-]{1,64}(?:\/[A-Za-z0-9-]{1,64}(?:\/moved)?)?)?$/.test(
			path,
		) &&
			(method === "GET" ||
				method === "PUT" ||
				method === "POST" ||
				method === "DELETE")) ||
			(path === "/v1/library-items" && (method === "GET" || method === "PUT")))
	)
		return true;
	// The person's one store (docs/design/one-store.md; "mine" only).
	if (
		scopes.includes("tasks") &&
		((path === "/v1/sync" && (method === "GET" || method === "PUT")) ||
			(path === "/v1/sync/record" && method === "GET") ||
			(path === "/v1/sync/blob" &&
				(method === "GET" || method === "PUT" || method === "DELETE")))
	)
		return true;
	// HitchQuill in the person's Slack (slack-hub.ts): their own link and
	// settings, their places' messages to them, and Slack's requests for them.
	if (scopes.includes("tasks") && slackPathAllows(method, path)) return true;
	// The files a task brings: upload, and delete one (the user's own).
	if (
		scopes.includes("tasks") &&
		/^\/v1\/remote-tasks\/bundles$/.test(path) &&
		method === "POST"
	)
		return true;
	if (
		scopes.includes("tasks") &&
		method === "DELETE" &&
		/^\/v1\/remote-tasks\/bundles\/[A-Za-z0-9-]+$/.test(path)
	)
		return true;
	// Sign-ins the person gives cloud tasks (the handlers answer "mine" only).
	if (
		scopes.includes("tasks") &&
		(/^\/v1\/cloud-connections$/.test(path) ||
			path === "/v1/cloud-connections/oauth/start" ||
			/^\/v1\/cloud-connections\/[0-9a-f-]{36}(?:\/sign-in)?$/.test(path)) &&
		(method === "GET" ||
			method === "POST" ||
			method === "PATCH" ||
			method === "DELETE")
	)
		return true;
	// The user's own scheduled tasks (cloud ones start remote tasks), with their
	// sign-ins and secrets.
	if (
		scopes.includes("tasks") &&
		/^\/v1\/scheduled-tasks(?:\/waiting|\/[0-9a-f-]{36}(?:\/(?:enabled|run-now|webhook|runs|runs\/[0-9a-f-]{36}\/(?:started|cancel|delivery)|connections|secrets|secrets\/[A-Z][A-Z0-9_]{0,63}))?)?$/.test(
			path,
		) &&
		(method === "GET" ||
			method === "POST" ||
			method === "PUT" ||
			method === "DELETE")
	)
		return true;
	if (
		scopes.includes("catalog") &&
		method === "GET" &&
		[
			"/v1/me/policy",
			"/v1/mcp-servers",
			"/v1/routing-table",
			// Which models the admin has switched off: the app hides and refuses them.
			"/v1/model-controls",
		].includes(path)
	)
		return true;
	return (
		scopes.includes("usage") &&
		((method === "POST" &&
			(path === "/v1/usage/events" ||
				path === "/v1/usage/reconcile" ||
				path === "/v1/usage/reconcile/keys" ||
				path === "/v1/usage/events/batch" ||
				path === "/v1/client-events" ||
				path === "/v1/feedback" ||
				// The sender's own answer in a feedback conversation.
				/^\/v1\/feedback\/[0-9a-f-]{36}\/replies$/.test(path) ||
				// The app checks the person's own usage limit before a model call.
				path === "/v1/usage/preflight" ||
				path === "/v1/usage/reservations/settle" ||
				// The app shows a person's own limit banner and files their request.
				path === "/v1/budget/requests" ||
				/^\/v1\/budget\/requests\/[0-9a-f-]{36}\/cancel$/.test(path) ||
				/^\/v1\/budget\/alerts\/\d{1,3}\/dismiss$/.test(path))) ||
			(method === "GET" &&
				(path === "/v1/usage/dashboard" ||
					path === "/v1/budget/status" ||
					// The app shows a person their own feedback and the team's replies.
					path === "/v1/feedback/mine" ||
					path === "/v1/model-controls")))
	);
}
/** Where a worker pod's `worker` token may go: its own run and its own worker
 * record, nothing else. The pod runs code from the repository, so its token
 * must be worth nothing beyond the one task. */
export function workerScopeAllows(
	runId: string,
	method: string,
	url: string,
): boolean {
	const path = (url.split("?")[0] ?? url).replace(/\/+$/, "");
	const workerId = `worker-${runId}`;
	const run = `/v1/agent-runs/${runId}`;
	if (method === "POST" && path === "/v1/workers/register") return true;
	if (method === "POST" && path === `/v1/workers/${workerId}/heartbeat`)
		return true;
	if (method === "GET" && (path === run || path === `${run}/events`))
		return true;
	// The files a task with no repository starts from, and what it wrote
	// (saved as it goes and at the end). Both are this run's own.
	if (method === "GET" && path === `${run}/bundle`) return true;
	// Fresh access tokens for the sign-ins this run's task declared.
	if (method === "GET" && path === `${run}/connections`) return true;
	if (method === "POST" && path === `${run}/outputs`) return true;
	// What the pod prints, for its owner to read after the pod is gone.
	if (method === "POST" && path === `${run}/logs`) return true;
	// The daemon in the pod reports model usage as the app does; the server
	// attributes it to this run and enforces the run's budget from it.
	if (
		method === "POST" &&
		(path === "/v1/usage/events" ||
			path === "/v1/usage/events/batch" ||
			path === "/v1/usage/reconcile/keys" ||
			// The daemon's check before each model call, and its settling of
			// what the call really used: the person's limit, as on their computer.
			path === "/v1/usage/preflight" ||
			path === "/v1/usage/reservations/settle")
	)
		return true;
	// An artifact the agent publishes (its publish_artifact tool), and a new
	// version of one it published. The artifact routes keep what a pod
	// publishes private to the task's owner and cap how many a run makes.
	if (method === "POST" && path === "/v1/artifacts") return true;
	if (method === "PUT" && /^\/v1\/artifacts\/[A-Za-z0-9_-]{1,64}$/.test(path))
		return true;
	// Which models the admin switched off: the daemon in the pod hides them (the
	// proxy below refuses them whatever the pod does).
	if (method === "GET" && path === "/v1/model-controls") return true;
	// The model proxy decides for itself which upstream endpoints are allowed.
	if (
		(method === "GET" || method === "POST") &&
		path.startsWith("/v1/model-proxy/")
	)
		return true;
	return (
		method === "POST" && (path === `${run}/claim` || path === `${run}/events`)
	);
}

/** Where a cloud workspace's token may go beyond what a client token may: its
 * own heartbeat, its own Git token, and the model proxy. Everything else it
 * reaches as the person's client token would (CLIENT_TOKEN_SCOPES, no admin). */
/** The Slack hub's routes a person's own HitchQuill calls. */
function slackPathAllows(method: string, path: string): boolean {
	if (method === "GET" && path === "/v1/slack/me") return true;
	if (method === "PUT" && path === "/v1/slack/prefs") return true;
	if ((method === "POST" || method === "DELETE") && path === "/v1/slack/link")
		return true;
	return (
		method === "POST" &&
		(path === "/v1/slack/link/confirm" ||
			path === "/v1/slack/notify" ||
			path === "/v1/slack/inbox" ||
			/^\/v1\/slack\/inbox\/[0-9a-f-]{36}$/.test(path))
	);
}

export function workspaceScopeAllows(method: string, url: string): boolean {
	const path = (url.split("?")[0] ?? url).replace(/\/+$/, "");
	// A cloud workspace tells its owner about its chats in Slack, and takes
	// their requests from there, as their computer does.
	if (
		(method === "GET" && path === "/v1/slack/me") ||
		(method === "POST" &&
			(path === "/v1/slack/notify" ||
				path === "/v1/slack/inbox" ||
				/^\/v1\/slack\/inbox\/[0-9a-f-]{36}$/.test(path)))
	)
		return true;
	if (method === "POST" && path === "/v1/workspace/heartbeat") return true;
	if (method === "GET" && path === "/v1/workspace/git-token") return true;
	if (method === "GET" && path === "/v1/workspace/signins") return true;
	return (
		(method === "GET" || method === "POST") &&
		path.startsWith("/v1/model-proxy/")
	);
}

export const WORKER_TOKEN_SCOPES = ["worker"] as const;
const WORKER_TOKEN_PREFIX = "hitchquill-job.";
type WorkerToken = {
	tenantId: string;
	userId: string;
	runId: string;
	issuedAt: number;
	expiresAt: number;
};
const WORKSPACE_TOKEN_PREFIX = "hitchquill-ws.";
type WorkspaceToken = {
	tenantId: string;
	userId: string;
	workspaceId: string;
	generation: number;
	edition: HitchQuillEdition;
	name?: string;
	issuedAt: number;
	expiresAt: number;
};
const CLIENT_TOKEN_PREFIX = "hitchquill-cli.";
const CLIENT_CODE_TTL_MS = 2 * 60_000;
const CLIENT_REQUEST_TTL_MS = 10 * 60_000;

type ClientAuthorizationRequest = {
	redirectUri: string;
	state: string;
	codeChallenge: string;
	userId: string;
	sessionId?: string;
	expiresAt: number;
};
type ClientCode = {
	claims: JwtClaims;
	redirectUri: string;
	codeChallenge: string;
	expiresAt: number;
};
type ClientToken = {
	claims: JwtClaims;
	scopes: string[];
	issuedAt: number;
	expiresAt: number;
};

type Discovery = {
	issuer: string;
	authorization_endpoint: string;
	token_endpoint: string;
	jwks_uri: string;
	end_session_endpoint?: string;
};
export type JwtClaims = Record<string, unknown> & {
	iss?: string;
	aud?: string | string[];
	exp?: number;
	nbf?: number;
	iat?: number;
	nonce?: string;
	sub?: string;
	tid?: string;
	oid?: string;
	groups?: string[];
	roles?: string[];
};
type LoginState = {
	state: string;
	nonce: string;
	verifier: string;
	returnTo: string;
	expiresAt: number;
};
type BrowserSession = {
	claims: JwtClaims;
	csrf: string;
	sessionId: string;
	issuedAt: number;
	expiresAt: number;
};

const SESSION_COOKIE = "__Host-hitchquill-session";
const LOGIN_COOKIE = "__Host-hitchquill-login";
const CSRF_COOKIE = "__Host-hitchquill-csrf";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type AuthOptions = {
	issuer?: string;
	audience?: string;
	tenantId?: string;
	/**
	 * Any OpenID Connect provider rather than Microsoft Entra: tokens carry no
	 * `tid` claim, so every signed-in person belongs to `tenantId` (a fixed
	 * name for this server), and Entra's v1 issuer is not accepted.
	 */
	genericOidc?: boolean;
	clientId?: string;
	clientSecret?: string;
	redirectUri?: string;
	postLogoutRedirectUri?: string;
	scopes?: string[];
	cookieKey?: string;
	groupRoles?: Record<string, HitchQuillRole>;
	groupTeams?: Record<string, string>;
	/** Entra group name -> edition (names, not IDs). Business wins when groups conflict. */
	groupEditions?: Record<string, HitchQuillEdition>;
	defaultEdition?: HitchQuillEdition;
	/** Emails/UPNs or object IDs that hold the admin role on top of claims. */
	adminUsers?: string[];
	sessionTtlSeconds?: number;
	/** Lifetime of HitchQuill-issued client tokens; defaults to the session TTL. */
	clientTokenTtlSeconds?: number;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	allowDevelopmentBypass?: boolean;
};

const JWKS_FORCED_BURST = 3;
const JWKS_FORCED_REFILL_MS = 30_000;
const UNKNOWN_KID_TTL_MS = 60_000;
const UNKNOWN_KID_CAP = 1_000;

/** The names a person goes by in a token, lower-cased, for matching an admin list. */
export function identitiesOf(userId: string, claims: JwtClaims): string[] {
	return [userId, claims.preferred_username, claims.email, claims.upn]
		.filter((value): value is string => typeof value === "string")
		.map((value) => value.toLowerCase());
}

export class OidcAuth {
	private discovery?: { value: Discovery; expiresAt: number };
	private jwks?: {
		uri: string;
		keys: Array<JsonWebKey & { kid?: string; alg?: string }>;
		expiresAt: number;
	};
	/** Digests of sign-in codes already exchanged, until they would expire. */
	private readonly usedClientCodes = new Map<string, number>();
	/** The one JWKS download in flight, shared by every request that needs it. */
	private jwksInflight?: Promise<void>;
	/** Key ids a fresh download did not contain, remembered for a minute. */
	private readonly unknownKids = new Map<string, number>();
	/** Forced JWKS downloads (for an unknown key id): a burst of 3, then one
	 * per 30 s, so a flood of tokens with made-up key ids cannot turn into a
	 * flood of requests to the identity provider. */
	private forcedRefresh = { tokens: JWKS_FORCED_BURST, at: 0 };
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly now: () => number;
	/** Used only when no cookie key is configured (development bypass/tests). */
	private readonly ephemeralKey = randomBytes(32).toString("base64");

	/** Edition by group *name*, matched case-insensitively (a group ID works too). */
	private readonly editionByGroup: Map<string, HitchQuillEdition>;

	/** Emails added as admins on the admin site; set by the app, which keeps
	 * the list fresh. Read on every request, so it must stay synchronous. */
	private extraAdmins: () => ReadonlySet<string> = () => new Set();

	setExtraAdmins(read: () => ReadonlySet<string>): void {
		this.extraAdmins = read;
	}

	/** Emails an admin made developers by hand; same upkeep as the admins. */
	private developerOverrides: () => ReadonlySet<string> = () => new Set();

	setDeveloperOverrides(read: () => ReadonlySet<string>): void {
		this.developerOverrides = read;
	}

	/** The one organisation this server signs people in for. */
	tenantId(): string | undefined {
		return this.options.tenantId;
	}

	/** Admins named in the server's own settings (not editable on the site). */
	configuredAdmins(): string[] {
		return [...(this.options.adminUsers ?? [])];
	}

	constructor(private readonly options: AuthOptions) {
		this.editionByGroup = new Map(
			Object.entries(options.groupEditions ?? {}).map(([group, edition]) => [
				group.trim().toLowerCase(),
				edition,
			]),
		);
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.now = options.now ?? Date.now;
	}

	/** Seals a short-lived server-issued value (e.g. artifact view grants). */
	sealValue(value: unknown, purpose: string): string {
		return this.seal(value, purpose);
	}

	/** Opens a value sealed by {@link sealValue}; throws when tampered. */
	openValue<T>(value: string, purpose: string): T {
		return this.open<T>(value, purpose);
	}

	/** Mints the token a worker pod uses to report on one run. It acts as the
	 * user who started the run, but only on that run (see workerScopeAllows). */
	issueWorkerToken(input: {
		tenantId: string;
		userId: string;
		runId: string;
		ttlSeconds: number;
	}): string {
		const issuedAt = this.now();
		const token: WorkerToken = {
			tenantId: input.tenantId,
			userId: input.userId,
			runId: input.runId,
			issuedAt,
			expiresAt: issuedAt + input.ttlSeconds * 1000,
		};
		return `${WORKER_TOKEN_PREFIX}${this.seal(token, "worker-token")}`;
	}

	/** Mints a cloud workspace's token for one start of it: it acts as the
	 * person, with a client token's scopes and no admin, until the workspace
	 * stops (the generation no longer matches) or it expires. */
	issueWorkspaceToken(input: {
		tenantId: string;
		userId: string;
		workspaceId: string;
		generation: number;
		edition: HitchQuillEdition;
		name?: string;
		ttlSeconds: number;
	}): string {
		const issuedAt = this.now();
		const token: WorkspaceToken = {
			tenantId: input.tenantId,
			userId: input.userId,
			workspaceId: input.workspaceId,
			generation: input.generation,
			edition: input.edition,
			...(input.name ? { name: input.name } : {}),
			issuedAt,
			expiresAt: issuedAt + input.ttlSeconds * 1000,
		};
		return `${WORKSPACE_TOKEN_PREFIX}${this.seal(token, "workspace-token")}`;
	}

	/** A stable secret value derived from the server's key, for `purpose` and
	 * `value` (hex). Never sent anywhere; used for ids nobody can guess. */
	deriveValue(purpose: string, value: string): string {
		return createHmac(
			"sha256",
			cookieKey(this.options.cookieKey ?? this.ephemeralKey),
		)
			.update(`hitchquill:${purpose}:${value}`)
			.digest("hex");
	}

	configured(): boolean {
		return Boolean(
			this.options.issuer &&
				this.options.audience &&
				this.options.tenantId &&
				this.options.clientId &&
				this.options.redirectUri &&
				this.options.cookieKey,
		);
	}

	registerRoutes(app: FastifyInstance): void {
		app.get("/auth/login", async (request, reply) => {
			this.requireConfigured();
			const returnTo = safeReturnTo(
				(request.query as { returnTo?: string }).returnTo,
			);
			const state: LoginState = {
				state: randomBytes(24).toString("base64url"),
				nonce: randomBytes(24).toString("base64url"),
				verifier: randomBytes(48).toString("base64url"),
				returnTo,
				expiresAt: this.now() + 10 * 60_000,
			};
			const discovery = await this.getDiscovery();
			setCookie(reply, LOGIN_COOKIE, this.seal(state, "login"), 600, "Lax");
			const url = new URL(discovery.authorization_endpoint);
			url.search = new URLSearchParams({
				client_id: this.options.clientId as string,
				response_type: "code",
				redirect_uri: this.options.redirectUri as string,
				response_mode: "query",
				scope: (
					this.options.scopes ?? [
						"openid",
						"profile",
						"email",
						"offline_access",
					]
				).join(" "),
				state: state.state,
				nonce: state.nonce,
				code_challenge: createHash("sha256")
					.update(state.verifier)
					.digest("base64url"),
				code_challenge_method: "S256",
			}).toString();
			return reply.redirect(url.toString());
		});

		app.get("/auth/callback", async (request, reply) => {
			this.requireConfigured();
			const query = request.query as {
				code?: string;
				state?: string;
				error?: string;
			};
			if (query.error || !query.code || !query.state)
				return reply.code(400).send({ error: "OIDC callback rejected" });
			const loginCookie = readCookies(request)[LOGIN_COOKIE];
			if (!loginCookie)
				return reply.code(400).send({ error: "login state missing" });
			let login: LoginState;
			try {
				login = this.open<LoginState>(loginCookie, "login");
			} catch {
				return reply.code(400).send({ error: "login state invalid" });
			}
			if (
				login.expiresAt < this.now() ||
				!constantEqual(login.state, query.state)
			)
				return reply.code(400).send({ error: "login state mismatch" });
			const discovery = await this.getDiscovery();
			const body = new URLSearchParams({
				grant_type: "authorization_code",
				client_id: this.options.clientId as string,
				code: query.code,
				redirect_uri: this.options.redirectUri as string,
				code_verifier: login.verifier,
			});
			if (this.options.clientSecret)
				body.set("client_secret", this.options.clientSecret);
			const tokenResponse = await this.fetchImpl(discovery.token_endpoint, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body,
				signal: AbortSignal.timeout(10_000),
			});
			if (!tokenResponse.ok)
				return reply.code(401).send({ error: "OIDC token exchange failed" });
			const token = (await tokenResponse.json()) as {
				id_token?: string;
				expires_in?: number;
			};
			if (!token.id_token)
				return reply.code(401).send({ error: "OIDC ID token missing" });
			let claims: JwtClaims;
			try {
				claims = await this.verifyJwt(token.id_token, login.nonce);
			} catch {
				return reply.code(401).send({ error: "OIDC ID token invalid" });
			}
			const csrf = randomBytes(24).toString("base64url");
			const maxAge = Math.min(
				this.options.sessionTtlSeconds ?? 8 * 60 * 60,
				Math.max(
					1,
					(claims.exp ?? Math.floor(this.now() / 1000) + 1) -
						Math.floor(this.now() / 1000),
				),
			);
			const session: BrowserSession = {
				claims,
				csrf,
				sessionId: randomUUID(),
				issuedAt: this.now(),
				expiresAt: this.now() + maxAge * 1000,
			};
			setCookie(
				reply,
				SESSION_COOKIE,
				this.seal(session, "session"),
				maxAge,
				"Lax",
			);
			setCookie(reply, CSRF_COOKIE, csrf, maxAge, "Strict", false);
			clearCookie(reply, LOGIN_COOKIE);
			return reply.redirect(login.returnTo);
		});

		app.post("/auth/logout", async (request, reply) => {
			const cookies = readCookies(request);
			const csrf = request.headers["x-csrf-token"]?.toString();
			if (
				cookies[SESSION_COOKIE] &&
				(!csrf ||
					!cookies[CSRF_COOKIE] ||
					!constantEqual(csrf, cookies[CSRF_COOKIE]))
			)
				return reply.code(403).send({ error: "CSRF validation failed" });
			clearCookie(reply, SESSION_COOKIE);
			clearCookie(reply, CSRF_COOKIE);
			if (!this.configured()) return reply.code(204).send();
			const discovery = await this.getDiscovery();
			if (
				discovery.end_session_endpoint &&
				this.options.postLogoutRedirectUri
			) {
				const target = new URL(discovery.end_session_endpoint);
				target.searchParams.set(
					"post_logout_redirect_uri",
					this.options.postLogoutRedirectUri,
				);
				target.searchParams.set("client_id", this.options.clientId as string);
				return reply.redirect(target.toString());
			}
			return reply.code(204).send();
		});

		// RFC 8252 loopback authorization for native clients (HitchQuill Code /
		// daemon). The user approves in a browser session; the client receives a
		// PKCE-bound code on 127.0.0.1 and exchanges it for a scoped HitchQuill token.
		app.get("/auth/cli/authorize", async (request, reply) => {
			const query = request.query as Record<string, string | undefined>;
			const redirectUri = loopbackRedirect(query.redirect_uri);
			if (
				!redirectUri ||
				!query.state ||
				query.state.length > 200 ||
				query.code_challenge_method !== "S256" ||
				!query.code_challenge ||
				!/^[A-Za-z0-9_-]{43,128}$/.test(query.code_challenge)
			)
				return reply
					.code(400)
					.send({ error: "invalid client authorization request" });
			const auth = await this.authenticate(request, reply, {
				loginRedirect: request.url,
			});
			if (!auth) return;
			const sealed = this.seal(
				{
					redirectUri,
					state: query.state,
					codeChallenge: query.code_challenge,
					userId: auth.userId,
					sessionId: auth.sessionId,
					expiresAt: this.now() + CLIENT_REQUEST_TTL_MS,
				} satisfies ClientAuthorizationRequest,
				"cli-request",
			);
			// No "Allow" page: the sign-in was started by the app itself, the code
			// goes only to a loopback port and is useless without the app's PKCE
			// verifier. (RFC 8252 does not require consent for a first-party app.)
			return reply
				.header("cache-control", "no-store")
				.redirect(`/auth/cli/approve?request=${encodeURIComponent(sealed)}`);
		});

		app.get("/auth/cli/approve", async (request, reply) => {
			const raw = (request.query as { request?: string }).request;
			let pending: ClientAuthorizationRequest;
			try {
				pending = this.open<ClientAuthorizationRequest>(
					raw ?? "",
					"cli-request",
				);
			} catch {
				return reply.code(400).send({ error: "authorization request invalid" });
			}
			if (pending.expiresAt < this.now())
				return reply.code(400).send({ error: "authorization request expired" });
			// The approver must be the person who started the sign-in, whether the
			// gateway or an in-app browser session identified them.
			const auth = await this.authenticate(request, reply);
			if (!auth) return;
			if (auth.userId !== pending.userId)
				return reply.code(403).send({ error: "authorization user mismatch" });
			const claims = auth.claims as JwtClaims;
			const code = this.seal(
				{
					claims,
					redirectUri: pending.redirectUri,
					codeChallenge: pending.codeChallenge,
					expiresAt: this.now() + CLIENT_CODE_TTL_MS,
				} satisfies ClientCode,
				"cli-code",
			);
			const target = new URL(pending.redirectUri);
			target.searchParams.set("code", code);
			target.searchParams.set("state", pending.state);
			return reply
				.header("cache-control", "no-store")
				.redirect(target.toString());
		});

		app.post("/auth/cli/token", async (request, reply) => {
			const body = (request.body ?? {}) as Record<string, unknown>;
			if (
				body.grant_type !== "authorization_code" ||
				typeof body.code !== "string" ||
				typeof body.code_verifier !== "string" ||
				typeof body.redirect_uri !== "string"
			)
				return reply.code(400).send({ error: "invalid_request" });
			let code: ClientCode;
			try {
				code = this.open<ClientCode>(body.code, "cli-code");
			} catch {
				return reply.code(400).send({ error: "invalid_grant" });
			}
			if (
				code.expiresAt < this.now() ||
				code.redirectUri !== body.redirect_uri ||
				!constantEqual(
					createHash("sha256").update(body.code_verifier).digest("base64url"),
					code.codeChallenge,
				)
			)
				return reply.code(400).send({ error: "invalid_grant" });
			let roles: readonly string[];
			try {
				roles = this.context(code.claims, "bearer").roles;
			} catch {
				return reply.code(400).send({ error: "invalid_grant" });
			}
			// A code is good once. (Per process: with several replicas a replay
			// aimed at another replica still needs the PKCE verifier.)
			const digest = createHash("sha256").update(body.code).digest("base64url");
			const clock = this.now();
			for (const [seen, until] of this.usedClientCodes)
				if (until < clock) this.usedClientCodes.delete(seen);
			if (this.usedClientCodes.has(digest))
				return reply.code(400).send({ error: "invalid_grant" });
			this.usedClientCodes.set(digest, code.expiresAt);
			const ttlSeconds =
				this.options.clientTokenTtlSeconds ??
				this.options.sessionTtlSeconds ??
				8 * 60 * 60;
			const token: ClientToken = {
				claims: code.claims,
				// An admin's or operator's app reaches the admin API too; the
				// role checks after the scope check still decide each request.
				scopes: [
					...CLIENT_TOKEN_SCOPES,
					...(roles.includes("admin") || roles.includes("operator")
						? [ADMIN_SCOPE]
						: []),
				],
				issuedAt: this.now(),
				expiresAt: this.now() + ttlSeconds * 1000,
			};
			return reply.header("cache-control", "no-store").send({
				access_token: `${CLIENT_TOKEN_PREFIX}${this.seal(token, "cli-token")}`,
				token_type: "Bearer",
				expires_in: ttlSeconds,
				scope: token.scopes.join(" "),
			});
		});

		app.get("/auth/me", async (request, reply) => {
			const auth = await this.authenticate(request, reply);
			if (!auth) return;
			return {
				tenantId: auth.tenantId,
				userId: auth.userId,
				roles: auth.roles,
				teams: auth.teams,
				edition: auth.edition,
				...(auth.name ? { name: auth.name } : {}),
				csrfToken:
					auth.via === "session"
						? readCookies(request)[CSRF_COOKIE]
						: undefined,
			};
		});
	}

	async authenticate(
		request: FastifyRequest,
		reply: FastifyReply,
		options: {
			/** Redirect browsers without a valid session to login, returning here. */
			loginRedirect?: string;
		} = {},
	): Promise<AuthContext | undefined> {
		const unauthenticated = (error: string) => {
			if (options.loginRedirect && !request.headers.authorization) {
				reply
					.header("cache-control", "no-store")
					.redirect(
						`/auth/login?returnTo=${encodeURIComponent(options.loginRedirect)}`,
					);
				return;
			}
			reply.code(401).send({ error });
		};
		if (!this.configured()) {
			if (this.options.allowDevelopmentBypass)
				return {
					tenantId: "local",
					userId: "local-user",
					roles: ["admin"],
					teams: [],
					edition: this.options.defaultEdition ?? "developer",
					via: "development",
				};
			reply
				.code(503)
				.send({ error: "hosted authentication is not configured" });
			return;
		}
		const bearer =
			request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
		if (bearer?.startsWith(WORKER_TOKEN_PREFIX)) {
			try {
				const token = this.open<WorkerToken>(
					bearer.slice(WORKER_TOKEN_PREFIX.length),
					"worker-token",
				);
				if (token.expiresAt <= this.now()) throw new Error("token expired");
				return {
					edition: "developer",
					tenantId: token.tenantId,
					userId: token.userId,
					roles: ["user"],
					teams: [],
					via: "bearer",
					scopes: [...WORKER_TOKEN_SCOPES],
					runId: token.runId,
				};
			} catch {
				reply.code(401).send({ error: "invalid or expired worker token" });
				return;
			}
		}
		if (bearer?.startsWith(WORKSPACE_TOKEN_PREFIX)) {
			try {
				const token = this.open<WorkspaceToken>(
					bearer.slice(WORKSPACE_TOKEN_PREFIX.length),
					"workspace-token",
				);
				if (token.expiresAt <= this.now()) throw new Error("token expired");
				return {
					edition: token.edition,
					tenantId: token.tenantId,
					userId: token.userId,
					roles: ["user"],
					teams: [],
					via: "bearer",
					...(token.name ? { name: token.name } : {}),
					scopes: [...CLIENT_TOKEN_SCOPES],
					workspace: { id: token.workspaceId, generation: token.generation },
				};
			} catch {
				reply.code(401).send({ error: "invalid or expired workspace token" });
				return;
			}
		}
		if (bearer?.startsWith(CLIENT_TOKEN_PREFIX)) {
			try {
				const token = this.open<ClientToken>(
					bearer.slice(CLIENT_TOKEN_PREFIX.length),
					"cli-token",
				);
				if (token.expiresAt <= this.now()) throw new Error("token expired");
				return {
					...this.context(token.claims, "bearer"),
					scopes: token.scopes,
				};
			} catch (error) {
				reply.code(401).send({
					error:
						error instanceof Error && error.message === "token expired"
							? "HitchQuill client token expired"
							: "invalid HitchQuill client token",
				});
				return;
			}
		}
		if (bearer) {
			try {
				return this.context(await this.verifyJwt(bearer), "bearer");
			} catch (error) {
				reply.code(401).send({
					error:
						process.env.NODE_ENV === "test" && error instanceof Error
							? error.message
							: "invalid OIDC access token",
				});
				return;
			}
		}
		const cookies = readCookies(request);
		const value = cookies[SESSION_COOKIE];
		if (!value) {
			unauthenticated("authenticated identity required");
			return;
		}
		let session: BrowserSession;
		try {
			session = this.open<BrowserSession>(value, "session");
		} catch {
			clearCookie(reply, SESSION_COOKIE);
			unauthenticated("session invalid");
			return;
		}
		if (session.expiresAt <= this.now()) {
			clearCookie(reply, SESSION_COOKIE);
			unauthenticated("session expired");
			return;
		}
		if (!SAFE_METHODS.has(request.method)) {
			const header = request.headers["x-csrf-token"]?.toString();
			if (
				!header ||
				!cookies[CSRF_COOKIE] ||
				!constantEqual(header, session.csrf) ||
				!constantEqual(header, cookies[CSRF_COOKIE])
			) {
				reply.code(403).send({ error: "CSRF validation failed" });
				return;
			}
		}
		if (this.now() - session.issuedAt > 15 * 60_000) {
			const remaining = Math.max(
				1,
				Math.floor((session.expiresAt - this.now()) / 1000),
			);
			session.issuedAt = this.now();
			session.sessionId = randomUUID();
			setCookie(
				reply,
				SESSION_COOKIE,
				this.seal(session, "session"),
				remaining,
				"Lax",
			);
		}
		return this.context(session.claims, "session", session.sessionId);
	}

	/** Decodes the browser session cookie without side effects. */
	private sessionClaims(request: FastifyRequest): BrowserSession | undefined {
		const value = readCookies(request)[SESSION_COOKIE];
		if (!value) return undefined;
		try {
			const session = this.open<BrowserSession>(value, "session");
			return session.expiresAt > this.now() ? session : undefined;
		} catch {
			return undefined;
		}
	}

	private context(
		claims: JwtClaims,
		via: AuthContext["via"],
		sessionId?: string,
	): AuthContext {
		const tenant = this.options.genericOidc
			? String(this.options.tenantId ?? "")
			: String(claims.tid ?? "");
		if (!tenant || tenant !== this.options.tenantId)
			throw new Error("tenant mismatch");
		const groups = Array.isArray(claims.groups)
			? claims.groups.map(String)
			: [];
		const claimRoles = Array.isArray(claims.roles)
			? claims.roles.map(String)
			: [];
		const roles = new Set<HitchQuillRole>(["user"]);
		for (const role of claimRoles) {
			if (role === "HitchQuill.Admin" || role === "admin") roles.add("admin");
			if (role === "HitchQuill.Operator" || role === "operator")
				roles.add("operator");
		}
		for (const group of groups) {
			const mapped = this.options.groupRoles?.[group];
			if (mapped) roles.add(mapped);
		}
		const userId = String(claims.oid ?? claims.sub ?? "");
		if (!userId) throw new Error("subject missing");
		const name = [
			claims.preferred_username,
			claims.email,
			claims.upn,
			claims.name,
		].find((value): value is string => typeof value === "string" && !!value);
		const adminUsers = new Set(
			(this.options.adminUsers ?? []).map((value) => value.toLowerCase()),
		);
		// Admins an existing admin added on the admin site (by email).
		const added = this.extraAdmins();
		if (adminUsers.size > 0 || added.size > 0) {
			const identities = identitiesOf(userId, claims);
			if (
				identities.some(
					(identity) => adminUsers.has(identity) || added.has(identity),
				)
			)
				roles.add("admin");
		}
		const editions = groups
			.map((group) => this.editionByGroup.get(group.trim().toLowerCase()))
			.filter((edition): edition is HitchQuillEdition => Boolean(edition));
		// A person an admin made a developer by hand is one whatever their groups say.
		const overrides = this.developerOverrides();
		const overridden =
			overrides.size > 0 &&
			identitiesOf(userId, claims).some((identity) => overrides.has(identity));
		const edition: HitchQuillEdition = overridden
			? "developer"
			: editions.includes("business")
				? "business"
				: editions.includes("developer")
					? "developer"
					: (this.options.defaultEdition ?? "developer");
		return {
			edition,
			...(name ? { name: name.slice(0, 200) } : {}),
			tenantId: tenant,
			userId,
			roles: [...roles],
			teams: groups
				.map((group) => this.options.groupTeams?.[group])
				.filter((team): team is string => Boolean(team)),
			sessionId,
			via,
			claims,
		};
	}

	private async verifyJwt(token: string, nonce?: string): Promise<JwtClaims> {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("invalid JWT");
		const header = JSON.parse(
			Buffer.from(parts[0] as string, "base64url").toString("utf8"),
		) as { alg?: string; kid?: string };
		const claims = JSON.parse(
			Buffer.from(parts[1] as string, "base64url").toString("utf8"),
		) as JwtClaims;
		if (header.alg !== "RS256" || !header.kid)
			throw new Error("unsupported JWT");
		const discovery = await this.getDiscovery();
		let key = await this.getSigningKey(discovery.jwks_uri, header.kid, false);
		if (!key) {
			const now = this.now();
			if ((this.unknownKids.get(header.kid) ?? 0) > now)
				throw new Error("signature invalid");
			if (this.takeForcedRefresh(now))
				key = await this.getSigningKey(discovery.jwks_uri, header.kid, true);
			if (!key) {
				if (this.unknownKids.size >= UNKNOWN_KID_CAP) this.unknownKids.clear();
				this.unknownKids.set(header.kid, now + UNKNOWN_KID_TTL_MS);
			}
		}
		if (
			!key ||
			!verifySignature(
				"RSA-SHA256",
				Buffer.from(`${parts[0]}.${parts[1]}`),
				createPublicKey({ key, format: "jwk" }),
				Buffer.from(parts[2] as string, "base64url"),
			)
		)
			throw new Error("signature invalid");
		const now = Math.floor(this.now() / 1000);
		const issuer = (this.options.issuer as string).replace(/\/+$/, "");
		if (
			![
				issuer,
				...(this.options.genericOidc ? [] : [this.v1Issuer()]),
			].includes(String(claims.iss).replace(/\/+$/, "")) ||
			typeof claims.exp !== "number" ||
			claims.exp <= now ||
			(typeof claims.nbf === "number" && claims.nbf > now + 60) ||
			(typeof claims.iat === "number" && claims.iat > now + 60)
		)
			throw new Error("claims invalid");
		const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
		// The gateway forwards an access token for the app's own API, whose
		// audience is the Application ID URI (or the bare client id for v2
		// tokens); ID tokens carry the client id.
		const accepted = [
			this.options.audience,
			this.options.clientId ? `api://${this.options.clientId}` : undefined,
			this.options.genericOidc ? this.options.clientId : undefined,
		];
		if (!audiences.some((audience) => accepted.includes(audience)))
			throw new Error("audience mismatch");
		if (nonce && (!claims.nonce || !constantEqual(nonce, claims.nonce)))
			throw new Error("nonce mismatch");
		if (!this.options.genericOidc && claims.tid !== this.options.tenantId)
			throw new Error("tenant mismatch");
		return claims;
	}

	/**
	 * Entra issues v1 access tokens (issuer sts.windows.net) unless the app
	 * registration asks for v2; the gateway's forwarded token can be either.
	 */
	private v1Issuer(): string {
		return `https://sts.windows.net/${this.options.tenantId}`;
	}

	private async getDiscovery(): Promise<Discovery> {
		if (this.discovery && this.discovery.expiresAt > this.now())
			return this.discovery.value;
		const issuer = (this.options.issuer as string).replace(/\/+$/, "");
		const response = await this.fetchImpl(
			`${issuer}/.well-known/openid-configuration`,
			{ signal: AbortSignal.timeout(10_000) },
		);
		if (!response.ok) throw new Error("OIDC discovery failed");
		const value = (await response.json()) as Discovery;
		if (
			value.issuer.replace(/\/+$/, "") !== issuer ||
			![
				value.authorization_endpoint,
				value.token_endpoint,
				value.jwks_uri,
			].every((endpoint) => endpoint?.startsWith("https://"))
		)
			throw new Error("OIDC discovery invalid");
		this.discovery = { value, expiresAt: this.now() + 60 * 60_000 };
		return value;
	}

	private async getSigningKey(
		uri: string,
		kid: string,
		force: boolean,
	): Promise<(JsonWebKey & { kid?: string; alg?: string }) | undefined> {
		if (
			force ||
			!this.jwks ||
			this.jwks.uri !== uri ||
			this.jwks.expiresAt <= this.now()
		) {
			this.jwksInflight ??= this.downloadJwks(uri).finally(() => {
				this.jwksInflight = undefined;
			});
			await this.jwksInflight;
		}
		if (!this.jwks) throw new Error("JWKS fetch failed");
		const eligible = this.jwks.keys.filter(
			(key) =>
				key.kid === kid &&
				key.kty === "RSA" &&
				(!key.use || key.use === "sig") &&
				(!key.key_ops || key.key_ops.includes("verify")) &&
				(!key.alg || key.alg === "RS256"),
		);
		if (eligible.length > 1) throw new Error("JWKS key id is ambiguous");
		return eligible[0];
	}

	private async downloadJwks(uri: string): Promise<void> {
		const response = await this.fetchImpl(uri, {
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error("JWKS fetch failed");
		const body = (await response.json()) as {
			keys?: Array<JsonWebKey & { kid?: string; alg?: string }>;
		};
		this.jwks = {
			uri,
			keys: body.keys ?? [],
			expiresAt: this.now() + 5 * 60_000,
		};
		this.unknownKids.clear();
	}

	/** True when a forced JWKS download is allowed right now (token bucket). */
	private takeForcedRefresh(now: number): boolean {
		const bucket = this.forcedRefresh;
		if (bucket.at)
			bucket.tokens = Math.min(
				JWKS_FORCED_BURST,
				bucket.tokens + (now - bucket.at) / JWKS_FORCED_REFILL_MS,
			);
		bucket.at = now;
		if (bucket.tokens < 1) return false;
		bucket.tokens -= 1;
		return true;
	}

	private requireConfigured(): void {
		if (!this.configured())
			throw new Error("OIDC authentication is not configured");
	}

	private seal(value: unknown, purpose: string): string {
		const key = cookieKey(this.options.cookieKey ?? this.ephemeralKey);
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(Buffer.from(`hitchquill:${purpose}:v1`));
		const encrypted = Buffer.concat([
			cipher.update(JSON.stringify(value), "utf8"),
			cipher.final(),
		]);
		return [
			"v1",
			iv.toString("base64url"),
			cipher.getAuthTag().toString("base64url"),
			encrypted.toString("base64url"),
		].join(".");
	}

	private open<T>(value: string, purpose: string): T {
		const [version, iv, tag, ciphertext] = value.split(".");
		if (version !== "v1" || !iv || !tag || !ciphertext)
			throw new Error("invalid sealed value");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			cookieKey(this.options.cookieKey ?? this.ephemeralKey),
			Buffer.from(iv, "base64url"),
		);
		decipher.setAAD(Buffer.from(`hitchquill:${purpose}:v1`));
		decipher.setAuthTag(Buffer.from(tag, "base64url"));
		return JSON.parse(
			Buffer.concat([
				decipher.update(Buffer.from(ciphertext, "base64url")),
				decipher.final(),
			]).toString("utf8"),
		) as T;
	}
}

export function authOptionsFromEnvironment(
	fetchImpl?: typeof globalThis.fetch,
): AuthOptions {
	// Empty values mean unset: docker compose passes an unset variable as "".
	const entraTenant = process.env.HITCHQUILL_ENTRA_TENANT_ID || undefined;
	const issuer =
		process.env.HITCHQUILL_OIDC_ISSUER ||
		process.env.OIDC_ISSUER ||
		(entraTenant
			? `https://login.microsoftonline.com/${entraTenant}/v2.0`
			: undefined);
	// Without an Entra tenant, any OIDC issuer (Google, Okta, Keycloak, ...)
	// signs people in, and they all belong to one tenant named here.
	const genericOidc = !entraTenant && Boolean(issuer);
	const tenantId = genericOidc
		? process.env.HITCHQUILL_TENANT_ID || "default"
		: entraTenant;
	const clientId =
		process.env.HITCHQUILL_OIDC_CLIENT_ID ||
		process.env.HITCHQUILL_ENTRA_CLIENT_ID ||
		undefined;
	return {
		issuer,
		audience:
			process.env.HITCHQUILL_OIDC_AUDIENCE ||
			process.env.OIDC_AUDIENCE ||
			(clientId ? (genericOidc ? clientId : `api://${clientId}`) : undefined),
		tenantId,
		genericOidc,
		clientId,
		clientSecret:
			process.env.HITCHQUILL_OIDC_CLIENT_SECRET ||
			process.env.HITCHQUILL_ENTRA_CLIENT_SECRET ||
			undefined,
		redirectUri: process.env.HITCHQUILL_OIDC_REDIRECT_URI,
		postLogoutRedirectUri: process.env.HITCHQUILL_OIDC_LOGOUT_REDIRECT_URI,
		scopes: process.env.HITCHQUILL_OIDC_SCOPES?.split(/\s+/).filter(Boolean),
		cookieKey: process.env.HITCHQUILL_COOKIE_ENCRYPTION_KEY,
		groupRoles: parseRoleMapping(process.env.HITCHQUILL_OIDC_GROUP_ROLE_MAP),
		groupTeams: parseMapping(process.env.HITCHQUILL_OIDC_GROUP_TEAM_MAP),
		groupEditions: parseEditionMapping(
			process.env.HITCHQUILL_OIDC_EDITION_GROUP_MAP_JSON,
		),
		defaultEdition:
			process.env.HITCHQUILL_DEFAULT_EDITION === "business"
				? "business"
				: "developer",
		adminUsers: (process.env.HITCHQUILL_ADMIN_USERS ?? "")
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean),
		sessionTtlSeconds: process.env.HITCHQUILL_SESSION_TTL_SECONDS
			? Number(process.env.HITCHQUILL_SESSION_TTL_SECONDS)
			: undefined,
		clientTokenTtlSeconds: process.env.HITCHQUILL_CLIENT_TOKEN_TTL_SECONDS
			? Number(process.env.HITCHQUILL_CLIENT_TOKEN_TTL_SECONDS)
			: undefined,
		fetch: fetchImpl,
		allowDevelopmentBypass:
			process.env.NODE_ENV !== "production" &&
			process.env.HITCHQUILL_ALLOW_INSECURE_DEV_AUTH === "true",
	};
}

function parseMapping<T extends string>(value?: string): Record<string, T> {
	if (!value) return {};
	const parsed = JSON.parse(value) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("OIDC group mapping must be a JSON object");
	for (const [key, mapped] of Object.entries(parsed)) {
		if (!key || typeof mapped !== "string" || !mapped)
			throw new Error(
				"OIDC group mapping keys and values must be non-empty strings",
			);
	}
	return parsed as Record<string, T>;
}

function parseRoleMapping(value?: string): Record<string, HitchQuillRole> {
	const mapping = parseMapping<string>(value);
	for (const role of Object.values(mapping)) {
		if (role !== "user" && role !== "operator" && role !== "admin")
			throw new Error(`unsupported OIDC mapped role: ${role}`);
	}
	return mapping as Record<string, HitchQuillRole>;
}

/**
 * Group name -> edition, from JSON. Names are what the app registration sends
 * in the groups claim; they are trimmed and compared case-insensitively.
 */
function parseEditionMapping(
	value?: string,
): Record<string, HitchQuillEdition> {
	const mapping = parseMapping<string>(value);
	const normalized: Record<string, HitchQuillEdition> = {};
	for (const [group, edition] of Object.entries(mapping)) {
		if (edition !== "business" && edition !== "developer")
			throw new Error(`unsupported OIDC mapped edition: ${edition}`);
		// Placeholders ship in the k8s overlays until the real group names exist.
		if (group.trim().toUpperCase().startsWith("PLACEHOLDER")) continue;
		const name = group.trim().toLowerCase();
		// The same name listed twice with different editions: business wins.
		if (normalized[name] !== "business") normalized[name] = edition;
	}
	return normalized;
}

function cookieKey(value: string): Buffer {
	const decoded = Buffer.from(value, "base64");
	return decoded.length === 32
		? decoded
		: createHash("sha256").update(value).digest();
}

function readCookies(request: FastifyRequest): Record<string, string> {
	// A malformed %-escape in one cookie must not fail the whole request.
	const decode = (value: string) => {
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	};
	return Object.fromEntries(
		(request.headers.cookie ?? "")
			.split(";")
			.map((part) => part.trim())
			.filter((part) => part.includes("="))
			.map((part) => {
				const index = part.indexOf("=");
				return [decode(part.slice(0, index)), decode(part.slice(index + 1))];
			}),
	);
}

function setCookie(
	reply: FastifyReply,
	name: string,
	value: string,
	maxAge: number,
	sameSite: "Lax" | "Strict",
	httpOnly = true,
): void {
	const cookie = [
		`${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
		"Path=/",
		"Secure",
		httpOnly ? "HttpOnly" : "",
		`SameSite=${sameSite}`,
		`Max-Age=${Math.max(0, Math.floor(maxAge))}`,
	].filter(Boolean);
	const current = reply.getHeader("set-cookie");
	reply.header("set-cookie", [
		...(Array.isArray(current)
			? current.map(String)
			: current
				? [String(current)]
				: []),
		cookie.join("; "),
	]);
}

function clearCookie(reply: FastifyReply, name: string): void {
	setCookie(reply, name, "", 0, "Lax");
}

function constantEqual(left: string, right: string): boolean {
	const a = createHmac("sha256", "hitchquill-constant-time")
		.update(left)
		.digest();
	const b = createHmac("sha256", "hitchquill-constant-time")
		.update(right)
		.digest();
	return timingSafeEqual(a, b);
}

/** Accepts only RFC 8252 loopback redirect URIs (any port, http). */
function loopbackRedirect(value?: string): string | undefined {
	if (!value || value.length > 300) return undefined;
	try {
		const url = new URL(value);
		if (
			url.protocol !== "http:" ||
			!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
			!url.port ||
			url.username ||
			url.password ||
			url.hash
		)
			return undefined;
		return url.toString();
	} catch {
		return undefined;
	}
}

export function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[character] as string,
	);
}

/** Where to send the browser after sign-in: a path on this site and nothing
 * else. Browsers read `\` as `/`, so `/\evil.example` is another site, and a
 * tab or newline inside the value is dropped by the URL parser, so every such
 * spelling is refused outright; what is left must still parse as a same-origin
 * URL. */
export function safeReturnTo(value?: string): string {
	if (!value?.startsWith("/") || value.startsWith("//")) return "/";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters
	if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
	try {
		const base = "https://return-to.invalid";
		const parsed = new URL(value, base);
		if (parsed.origin !== base) return "/";
		return `${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch {
		return "/";
	}
}
