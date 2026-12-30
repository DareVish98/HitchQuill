import type { Refresher, RefreshOutcome } from "./cloud-connections.js";

/**
 * Sign-ins a person defines themselves, for any service: its address, how it
 * signs in (a token sent as a bearer token, basic auth or a header of its
 * own, or OAuth), and the environment variable a chat's or task's commands
 * find the token in. The server keeps the token sealed like every other
 * sign-in, renews an OAuth one at the service's token address, and hands a
 * current token to the person's cloud workspace and to the cloud tasks they
 * link it to.
 */

export type CustomAuth = "bearer" | "basic" | "header" | "oauth";

export type CustomConfig = {
	auth: CustomAuth;
	/** The environment variable the token is set as (JIRA_TOKEN). */
	env: string;
	/** auth "header": the header's name (X-Api-Key). */
	header?: string;
	/** auth "basic": the user name; the token is the password. */
	username?: string;
	/** auth "oauth": where the person signs in, and the token is renewed. */
	authorizeUrl?: string;
	tokenUrl?: string;
	scopes?: string;
	/** auth "oauth": the client's secret, if it has one (sealed). */
	clientSecretSealed?: string;
};

/** What the person and the agent may see of a config: never the secret. */
export type CustomView = Omit<CustomConfig, "clientSecretSealed">;

export function customView(config: CustomConfig): CustomView {
	const { clientSecretSealed: _secret, ...rest } = config;
	return rest;
}

/** Stored as the refresh token of an OAuth sign-in whose service gave no
 * refresh token: it works until its access token runs out. */
export const NO_REFRESH = "\u0000no-refresh";

/** A static token "lives" this long: it is good until the person changes it. */
const STATIC_LIFE_SECONDS = 10 * 365 * 24 * 3600;

const RESERVED_ENV = new Set([
	"PATH",
	"HOME",
	"SHELL",
	"USER",
	"PWD",
	"TMPDIR",
	"LANG",
	"TERM",
	"HOSTNAME",
	"GITLAB_TOKEN",
	"GITLAB_HOST",
]);

export function checkEnvName(value: string): string | undefined {
	if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(value))
		return "the variable is 2 to 64 capital letters, digits or _, starting with a letter";
	if (
		RESERVED_ENV.has(value) ||
		/^(HITCHQUILL_|LD_|DYLD_|NODE_|NPM_|GIT_|SSH_|DATABRICKS_|ANTHROPIC_|OPENAI_)/.test(
			value,
		)
	)
		return `${value} is used by HitchQuill or the system; pick another name`;
	return undefined;
}

export function checkHeaderName(value: string): string | undefined {
	return /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(value) &&
		!/^(host|cookie|content-length|transfer-encoding|connection)$/i.test(value)
		? undefined
		: "that is not a header name a token can go in";
}

/**
 * An https address the server may call (an OAuth token address) or that a
 * sign-in names. Not an IP address, not this machine and not a name only
 * the cluster resolves, so a sign-in can never point the server at its own
 * services.
 */
export function checkServiceUrl(
	value: string,
	options: { pathAllowed?: boolean } = {},
): { ok: true; url: string } | { ok: false; error: string } {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return { ok: false, error: "that is not a web address" };
	}
	const hostname = url.hostname.toLowerCase();
	if (url.protocol !== "https:")
		return { ok: false, error: "use an https:// address" };
	if (url.username || url.password || url.hash)
		return { ok: false, error: "leave the user name and # out of the address" };
	if (
		/^[\d.]+$/.test(hostname) ||
		hostname.includes(":") ||
		hostname.startsWith("[") ||
		!hostname.includes(".") ||
		/(^|\.)(localhost|local|internal|svc|cluster\.local|localdomain)$/.test(
			hostname,
		)
	)
		return {
			ok: false,
			error: "use the service's public name, not a local one",
		};
	if (!options.pathAllowed && url.search)
		return { ok: false, error: "leave the ?… part out of the address" };
	const path = url.pathname.replace(/\/+$/, "");
	return {
		ok: true,
		url: `https://${hostname}${url.port ? `:${url.port}` : ""}${
			options.pathAllowed ? `${path}${url.search}` : path
		}`,
	};
}

/** Renews a custom sign-in: a static token is handed out as it is; an OAuth
 * one is renewed at its token address. */
export function customRefresher(input: {
	config: CustomConfig;
	clientSecret?: string;
	fetch?: typeof globalThis.fetch;
}): Refresher {
	const fetchImpl = input.fetch ?? globalThis.fetch;
	return async (_host, clientId, refreshToken): Promise<RefreshOutcome> => {
		if (input.config.auth !== "oauth")
			return {
				ok: true,
				grant: { accessToken: refreshToken, expiresIn: STATIC_LIFE_SECONDS },
			};
		if (refreshToken === NO_REFRESH || !input.config.tokenUrl)
			return {
				ok: false,
				permanent: true,
				reason:
					"This sign-in can't renew itself (the service gave no refresh token). Sign in again.",
			};
		let response: Response;
		try {
			response = await fetchImpl(input.config.tokenUrl, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					accept: "application/json",
				},
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: refreshToken,
					client_id: clientId,
					...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
				}),
				redirect: "error",
				signal: AbortSignal.timeout(30_000),
			});
		} catch (error) {
			return {
				ok: false,
				permanent: false,
				reason: `could not reach the service (${error instanceof Error ? error.name : "error"})`,
			};
		}
		if (response.status === 400 || response.status === 401)
			return {
				ok: false,
				permanent: true,
				reason:
					"The service no longer accepts this sign-in (it expired or was revoked). Sign in again.",
			};
		if (!response.ok)
			return {
				ok: false,
				permanent: false,
				reason: `the service could not renew the sign-in (HTTP ${response.status})`,
			};
		return grantFrom(await response.json().catch(() => ({})));
	};
}

/** An OAuth token answer as a grant, or why it is not one. */
export function grantFrom(json: unknown): RefreshOutcome {
	const body = (json ?? {}) as {
		access_token?: unknown;
		expires_in?: unknown;
		refresh_token?: unknown;
	};
	if (typeof body.access_token !== "string" || !body.access_token)
		return {
			ok: false,
			permanent: false,
			reason: "the service answered without a token",
		};
	const expiresIn = Number(body.expires_in);
	return {
		ok: true,
		grant: {
			accessToken: body.access_token,
			expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
			...(typeof body.refresh_token === "string" && body.refresh_token
				? { refreshToken: body.refresh_token }
				: {}),
		},
	};
}
