import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
	type CustomConfig,
	type CustomView,
	checkServiceUrl,
	customRefresher,
	customView,
	NO_REFRESH,
} from "./custom-signins.js";
import { type SecretBox, SecretBoxError, sealAad } from "./secret-box.js";

const AAD_REFRESH = "connection-refresh" as const;
const AAD_ACCESS = "connection-access" as const;
const AAD_OAUTH_CLIENT = "connection-client-secret" as const;

/**
 * Sign-ins a person gives cloud tasks (migration 0028, secret-box.ts).
 *
 * The person signs in to Databricks once in their browser; the app hands the
 * result to the server, which keeps the OAuth refresh token sealed and renews
 * short-lived access tokens from it. A task's pod gets an access token and
 * never the refresh token, so the one chain of refresh tokens has one holder
 * (Databricks revokes a refresh token when it is used, so two holders would
 * break each other).
 */

export type ConnectionKind = "databricks" | "slack" | "gitlab" | "custom";
export type ConnectionStatus = "active" | "needs_sign_in";

export type ConnectionRow = {
	tenantId: string;
	id: string;
	owner: string;
	kind: ConnectionKind;
	name: string;
	host: string;
	clientId: string;
	status: ConnectionStatus;
	refreshSealed?: string;
	accessSealed?: string;
	accessExpiresAt?: string;
	lastRefreshedAt?: string;
	lastUsedAt?: string;
	lastError?: string;
	/** A custom sign-in's settings (custom-signins.ts). */
	config?: CustomConfig;
	createdAt: string;
	updatedAt: string;
};

/** What the app and the routes may see: never a token, sealed or not. */
export type ConnectionView = {
	id: string;
	kind: ConnectionKind;
	name: string;
	host: string;
	status: ConnectionStatus;
	/** When the access token the server holds runs out (it renews on use). */
	accessExpiresAt?: string;
	lastRefreshedAt?: string;
	lastUsedAt?: string;
	/** Why it needs signing in, in plain words. */
	problem?: string;
	/** A custom sign-in: how it signs in and the variable it is set as. */
	custom?: CustomView;
	createdAt: string;
};

export function connectionView(row: ConnectionRow): ConnectionView {
	return {
		id: row.id,
		kind: row.kind,
		name: row.name,
		host: row.host,
		status: row.status,
		...(row.accessExpiresAt ? { accessExpiresAt: row.accessExpiresAt } : {}),
		...(row.lastRefreshedAt ? { lastRefreshedAt: row.lastRefreshedAt } : {}),
		...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
		...(row.status === "needs_sign_in" && row.lastError
			? { problem: row.lastError }
			: {}),
		...(row.kind === "custom" && row.config
			? { custom: customView(row.config) }
			: {}),
		createdAt: row.createdAt,
	};
}

/** The service a sign-in is for, as the person knows it. */
function providerName(row: Pick<ConnectionRow, "kind" | "name">): string {
	return row.kind === "slack"
		? "Slack"
		: row.kind === "gitlab"
			? "GitLab"
			: row.kind === "custom"
				? row.name
				: "Databricks";
}

export class ConnectionError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

export const MAX_CONNECTIONS_PER_USER = 10;

/** A token with less than this left is renewed before a pod is given it. */
export const MIN_TOKEN_LIFE_MS = 10 * 60_000;
/** A connection nobody used is still renewed this often, so its refresh token
 * does not sit idle until Databricks lets it lapse. */
export const KEEPALIVE_MS = 12 * 60 * 60_000;

const DEFAULT_HOST_SUFFIXES = [
	".cloud.databricks.com",
	".azuredatabricks.net",
	".gcp.databricks.com",
];

/**
 * Where a connection may point. The server sends the person's own refresh
 * token to `<host>/oidc/v1/token`, so the host must be a Databricks workspace,
 * never an address someone typed to make the server call an internal service.
 * `HITCHQUILL_CONNECTION_HOSTS` adds exact hosts or `*.suffix` patterns (a private
 * deployment's own domain).
 */
export function checkConnectionHost(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; host: string } | { ok: false; error: string } {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return { ok: false, error: "that is not a web address" };
	}
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		(url.pathname !== "/" && url.pathname !== "") ||
		url.search ||
		url.hash
	)
		return {
			ok: false,
			error:
				"use the workspace's own https address, like https://name.cloud.databricks.com",
		};
	const hostname = url.hostname.toLowerCase();
	if (/^[\d.]+$/.test(hostname) || hostname.includes(":"))
		return { ok: false, error: "use the workspace's name, not an IP address" };
	const extra = (env.HITCHQUILL_CONNECTION_HOSTS ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	const allowed =
		DEFAULT_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
		extra.some((entry) =>
			entry.startsWith("*.")
				? hostname.endsWith(entry.slice(1))
				: hostname === entry,
		);
	if (!allowed)
		return {
			ok: false,
			error: "that is not a Databricks workspace this server may sign in to",
		};
	return { ok: true, host: `https://${hostname}` };
}

export function checkConnectionName(value: string): string | undefined {
	return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)
		? undefined
		: "the name is 1 to 32 letters, digits, - or _, starting with a letter";
}

// ---------------------------------------------------------------- Databricks

export type TokenGrant = {
	accessToken: string;
	/** Seconds the access token lives. */
	expiresIn: number;
	/** Present when Databricks rotated it (it does, on every use). */
	refreshToken?: string;
};

export type RefreshOutcome =
	| { ok: true; grant: TokenGrant }
	/** Databricks refused the refresh token: it is revoked, expired or used. */
	| { ok: false; permanent: true; reason: string }
	/** Not reachable or failing right now; the sign-in may be fine. */
	| { ok: false; permanent: false; reason: string };

export type Refresher = (
	host: string,
	clientId: string,
	refreshToken: string,
) => Promise<RefreshOutcome>;

export function databricksRefresher(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Refresher {
	return async (host, clientId, refreshToken) => {
		let response: Response;
		try {
			response = await fetchImpl(`${host}/oidc/v1/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: refreshToken,
				}),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (error) {
			return {
				ok: false,
				permanent: false,
				reason: `could not reach Databricks (${error instanceof Error ? error.name : "error"})`,
			};
		}
		if (response.status === 400 || response.status === 401) {
			// Only a refused grant means signing in again. Anything else (a
			// gateway, a malformed request, a busy server) is tried again later:
			// giving up threw away a sign-in that still worked.
			const answer = (await response
				.clone()
				.json()
				.catch(() => ({}))) as { error?: unknown };
			const code = typeof answer.error === "string" ? answer.error : "";
			if (
				code &&
				!["invalid_grant", "invalid_client", "unauthorized_client"].includes(
					code,
				)
			)
				return {
					ok: false,
					permanent: false,
					reason: `Databricks could not renew the sign-in (${code})`,
				};
			return {
				ok: false,
				permanent: true,
				reason: `Databricks no longer accepts this sign-in (it expired or was revoked${code ? `: ${code}` : ""}). Sign in again.`,
			};
		}
		if (!response.ok)
			return {
				ok: false,
				permanent: false,
				reason: `Databricks could not renew the sign-in (HTTP ${response.status})`,
			};
		const json = (await response.json().catch(() => ({}))) as {
			access_token?: unknown;
			expires_in?: unknown;
			refresh_token?: unknown;
		};
		if (typeof json.access_token !== "string" || !json.access_token)
			return {
				ok: false,
				permanent: false,
				reason: "Databricks answered without a token",
			};
		return {
			ok: true,
			grant: {
				accessToken: json.access_token,
				expiresIn:
					typeof json.expires_in === "number" && json.expires_in > 0
						? json.expires_in
						: 3600,
				...(typeof json.refresh_token === "string" && json.refresh_token
					? { refreshToken: json.refresh_token }
					: {}),
			},
		};
	};
}

// --------------------------------------------------------------------- Slack

/** The one place Slack's sign-in is renewed. A fixed address: a person's sign-in
 * is never sent anywhere they name. */
export const SLACK_HOST = "https://slack.com";
const SLACK_TOKEN_URL = `${SLACK_HOST}/api/oauth.v2.user.access`;

/** Answers that mean the refresh token will never work again. Anything else
 * (rate limits, Slack having a bad moment) is worth trying again later. */
const SLACK_PERMANENT_ERRORS = new Set([
	"invalid_refresh_token",
	"invalid_grant",
	"invalid_code",
	"token_revoked",
	"token_expired",
	"account_inactive",
	"invalid_client_id",
	"invalid_auth",
	"not_authed",
	"no_permission",
	"team_access_not_granted",
]);

/**
 * Renews a Slack user token. The app is a public client, so only the client id
 * and refresh token are sent; there is no secret. Slack answers 200 with
 * `{ok:false,error}` for a refused token, unlike Databricks' 400/401.
 */
export function slackRefresher(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Refresher {
	return async (_host, clientId, refreshToken) => {
		let response: Response;
		try {
			response = await fetchImpl(SLACK_TOKEN_URL, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: refreshToken,
				}),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (error) {
			return {
				ok: false,
				permanent: false,
				reason: `could not reach Slack (${error instanceof Error ? error.name : "error"})`,
			};
		}
		if (!response.ok)
			return {
				ok: false,
				permanent: false,
				reason: `Slack could not renew the sign-in (HTTP ${response.status})`,
			};
		const json = (await response.json().catch(() => ({}))) as {
			ok?: unknown;
			error?: unknown;
			access_token?: unknown;
			expires_in?: unknown;
			refresh_token?: unknown;
		};
		if (json.ok !== true) {
			const error = typeof json.error === "string" ? json.error : "unknown";
			return SLACK_PERMANENT_ERRORS.has(error)
				? {
						ok: false,
						permanent: true,
						reason:
							"Slack no longer accepts this sign-in (it expired or was revoked). Sign in again.",
					}
				: {
						ok: false,
						permanent: false,
						reason: `Slack could not renew the sign-in (${error})`,
					};
		}
		if (typeof json.access_token !== "string" || !json.access_token)
			return {
				ok: false,
				permanent: false,
				reason: "Slack answered without a token",
			};
		return {
			ok: true,
			grant: {
				accessToken: json.access_token,
				expiresIn:
					typeof json.expires_in === "number" && json.expires_in > 0
						? json.expires_in
						: 43_200,
				...(typeof json.refresh_token === "string" && json.refresh_token
					? { refreshToken: json.refresh_token }
					: {}),
			},
		};
	};
}

// -------------------------------------------------------------------- GitLab

/** The client id a pasted personal access token is stored under. */
export const GITLAB_PAT_CLIENT = "pat";

/** Where a GitLab sign-in may point: one of the Git hosts the server lets
 * tasks and workspaces use (HITCHQUILL_REMOTE_TASKS_GIT_HOSTS), over https. */
export function checkGitlabHost(
	value: string,
	gitHosts: string[],
): { ok: true; host: string } | { ok: false; error: string } {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return { ok: false, error: "that is not a web address" };
	}
	const hostname = url.hostname.toLowerCase();
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		(url.pathname !== "/" && url.pathname !== "") ||
		url.search ||
		url.hash ||
		!gitHosts.includes(hostname)
	)
		return {
			ok: false,
			error: "that is not a Git host this server may sign in to",
		};
	return {
		ok: true,
		host: `https://${hostname}${url.port ? `:${url.port}` : ""}`,
	};
}

/**
 * Renews a GitLab sign-in. An OAuth one is renewed with the server's own
 * OAuth application (GitLab replaces the refresh token on every use); a
 * pasted personal access token is checked and handed out as it is.
 */
export function gitlabRefresher(
	options: {
		clientSecret?: string;
		redirectUri?: string;
		fetch?: typeof globalThis.fetch;
	} = {},
): Refresher {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	return async (host, clientId, refreshToken) => {
		let response: Response;
		try {
			response =
				clientId === GITLAB_PAT_CLIENT
					? await fetchImpl(`${host}/api/v4/user`, {
							headers: { "private-token": refreshToken },
							signal: AbortSignal.timeout(30_000),
						})
					: await fetchImpl(`${host}/oauth/token`, {
							method: "POST",
							headers: {
								"content-type": "application/x-www-form-urlencoded",
							},
							body: new URLSearchParams({
								grant_type: "refresh_token",
								client_id: clientId,
								refresh_token: refreshToken,
								...(options.clientSecret
									? { client_secret: options.clientSecret }
									: {}),
								...(options.redirectUri
									? { redirect_uri: options.redirectUri }
									: {}),
							}),
							signal: AbortSignal.timeout(30_000),
						});
		} catch (error) {
			return {
				ok: false,
				permanent: false,
				reason: `could not reach GitLab (${error instanceof Error ? error.name : "error"})`,
			};
		}
		if (response.status === 400 || response.status === 401)
			return {
				ok: false,
				permanent: true,
				reason:
					"GitLab no longer accepts this sign-in (it expired or was revoked). Sign in again.",
			};
		if (!response.ok)
			return {
				ok: false,
				permanent: false,
				reason: `GitLab could not check the sign-in (HTTP ${response.status})`,
			};
		if (clientId === GITLAB_PAT_CLIENT)
			return {
				ok: true,
				grant: { accessToken: refreshToken, expiresIn: 3600 },
			};
		const json = (await response.json().catch(() => ({}))) as {
			access_token?: unknown;
			expires_in?: unknown;
			refresh_token?: unknown;
		};
		if (typeof json.access_token !== "string" || !json.access_token)
			return {
				ok: false,
				permanent: false,
				reason: "GitLab answered without a token",
			};
		return {
			ok: true,
			grant: {
				accessToken: json.access_token,
				expiresIn:
					typeof json.expires_in === "number" && json.expires_in > 0
						? json.expires_in
						: 7200,
				...(typeof json.refresh_token === "string" && json.refresh_token
					? { refreshToken: json.refresh_token }
					: {}),
			},
		};
	};
}

/** Best effort: tells Databricks to drop a refresh token. Not every workspace
 * offers it; a refusal is not an error (the stored copy is deleted either way). */
export async function revokeDatabricksToken(
	host: string,
	clientId: string,
	refreshToken: string,
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<boolean> {
	try {
		const response = await fetchImpl(`${host}/oidc/v1/revoke`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				token: refreshToken,
				token_type_hint: "refresh_token",
				client_id: clientId,
			}),
			signal: AbortSignal.timeout(15_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

// -------------------------------------------------------------------- rows

export type TaskScope = "scheduled_task" | "run";

export type TaskConnectionLink = {
	connectionId: string;
	isDefault: boolean;
	/** The person approved this task to post messages through the sign-in (Slack).
	 * Absent means no: the pod may read but never send. */
	mayPost?: boolean;
	/** The task's model calls use this sign-in (a run's link only). */
	forModel?: boolean;
	/** Only for the model: not offered to the agent as a profile of its own. */
	modelOnly?: boolean;
};

/** The run's links with `id` marked for the model: the link it already has,
 * or one of its own that is only for the model. */
export function withModelLink(
	links: TaskConnectionLink[],
	id: string,
): TaskConnectionLink[] {
	if (links.some((link) => link.connectionId === id))
		return links.map((link) =>
			link.connectionId === id ? { ...link, forModel: true } : link,
		);
	return [
		...links,
		{ connectionId: id, isDefault: false, forModel: true, modelOnly: true },
	];
}

export interface ConnectionRows {
	insert(row: ConnectionRow): Promise<void>;
	list(tenantId: string, owner: string): Promise<ConnectionRow[]>;
	get(tenantId: string, id: string): Promise<ConnectionRow | undefined>;
	count(tenantId: string, owner: string): Promise<number>;
	delete(tenantId: string, id: string): Promise<void>;
	/** Runs `fn` while holding the row exclusively (a refresh reads the old
	 * refresh token and writes the new one, and nobody may use the old one in
	 * between). `save` merges a patch into the row. */
	withLock<T>(
		tenantId: string,
		id: string,
		fn: (
			row: ConnectionRow | undefined,
			save: (patch: Partial<ConnectionRow>) => Promise<void>,
		) => Promise<T>,
	): Promise<T>;
	/** Active connections not renewed since `before`, oldest first. */
	dueForKeepalive(
		before: Date,
		limit: number,
	): Promise<Array<{ tenantId: string; id: string }>>;
	// Which connections a scheduled task or a run uses.
	setLinks(
		tenantId: string,
		scope: TaskScope,
		scopeId: string,
		links: TaskConnectionLink[],
		consentedAt: Date,
	): Promise<void>;
	links(
		tenantId: string,
		scope: TaskScope,
		scopeId: string,
	): Promise<TaskConnectionLink[]>;
	removeLinksFor(
		tenantId: string,
		scope: TaskScope,
		scopeId: string,
	): Promise<void>;
	removeLinksToConnection(
		tenantId: string,
		connectionId: string,
	): Promise<void>;
	/** Re-wraps every sealed value with the box's active key; the values
	 * themselves are not read. Returns how many rows changed. */
	rewrapAll(box: SecretBox): Promise<number>;
}

function toRow(row: Record<string, unknown>): ConnectionRow {
	const iso = (value: unknown) =>
		value instanceof Date ? value.toISOString() : String(value);
	return {
		tenantId: String(row.tenant_id),
		id: String(row.id),
		owner: String(row.owner_user_id),
		kind: row.kind as ConnectionKind,
		name: String(row.name),
		host: String(row.host),
		clientId: String(row.client_id),
		status: row.status as ConnectionStatus,
		...(row.refresh_sealed
			? { refreshSealed: String(row.refresh_sealed) }
			: {}),
		...(row.access_sealed ? { accessSealed: String(row.access_sealed) } : {}),
		...(row.access_expires_at
			? { accessExpiresAt: iso(row.access_expires_at) }
			: {}),
		...(row.last_refreshed_at
			? { lastRefreshedAt: iso(row.last_refreshed_at) }
			: {}),
		...(row.last_used_at ? { lastUsedAt: iso(row.last_used_at) } : {}),
		...(row.last_error ? { lastError: String(row.last_error) } : {}),
		...(row.config && typeof row.config === "object"
			? { config: row.config as CustomConfig }
			: {}),
		createdAt: iso(row.created_at),
		updatedAt: iso(row.updated_at),
	};
}

const COLUMNS = `tenant_id,id,owner_user_id,kind,name,host,client_id,status,refresh_sealed,
  access_sealed,access_expires_at,last_refreshed_at,last_used_at,last_error,config,created_at,updated_at`;

const PATCH_COLUMNS: Record<string, string> = {
	name: "name",
	status: "status",
	refreshSealed: "refresh_sealed",
	accessSealed: "access_sealed",
	accessExpiresAt: "access_expires_at",
	lastRefreshedAt: "last_refreshed_at",
	lastUsedAt: "last_used_at",
	lastError: "last_error",
	host: "host",
	clientId: "client_id",
	config: "config",
};

export class PostgresConnectionRows implements ConnectionRows {
	constructor(private readonly pool: pg.Pool) {}

	async insert(row: ConnectionRow): Promise<void> {
		try {
			await this.pool.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[row.tenantId],
			);
			await this.pool.query(
				`INSERT INTO cloud_connections
				 (tenant_id,id,owner_user_id,kind,name,host,client_id,status,refresh_sealed,
				  access_sealed,access_expires_at,last_refreshed_at,config,created_at,updated_at)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
				[
					row.tenantId,
					row.id,
					row.owner,
					row.kind,
					row.name,
					row.host,
					row.clientId,
					row.status,
					row.refreshSealed ?? null,
					row.accessSealed ?? null,
					row.accessExpiresAt ?? null,
					row.lastRefreshedAt ?? null,
					row.config ? JSON.stringify(row.config) : null,
					row.createdAt,
				],
			);
		} catch (error) {
			if ((error as { code?: string }).code === "23505")
				throw new ConnectionError(
					`you already have a sign-in called "${row.name}"`,
					409,
				);
			throw error;
		}
	}

	async list(tenantId: string, owner: string): Promise<ConnectionRow[]> {
		const result = await this.pool.query(
			`SELECT ${COLUMNS} FROM cloud_connections
			 WHERE tenant_id=$1 AND owner_user_id=$2 ORDER BY lower(name)`,
			[tenantId, owner],
		);
		return result.rows.map(toRow);
	}

	async get(tenantId: string, id: string): Promise<ConnectionRow | undefined> {
		const result = await this.pool.query(
			`SELECT ${COLUMNS} FROM cloud_connections WHERE tenant_id=$1 AND id=$2`,
			[tenantId, id],
		);
		return result.rows[0] ? toRow(result.rows[0]) : undefined;
	}

	async count(tenantId: string, owner: string): Promise<number> {
		const result = await this.pool.query(
			"SELECT count(*)::int AS n FROM cloud_connections WHERE tenant_id=$1 AND owner_user_id=$2",
			[tenantId, owner],
		);
		return Number(result.rows[0]?.n ?? 0);
	}

	async delete(tenantId: string, id: string): Promise<void> {
		await this.pool.query(
			"DELETE FROM cloud_connections WHERE tenant_id=$1 AND id=$2",
			[tenantId, id],
		);
	}

	async withLock<T>(
		tenantId: string,
		id: string,
		fn: (
			row: ConnectionRow | undefined,
			save: (patch: Partial<ConnectionRow>) => Promise<void>,
		) => Promise<T>,
	): Promise<T> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			const result = await client.query(
				`SELECT ${COLUMNS} FROM cloud_connections
				 WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
				[tenantId, id],
			);
			const row = result.rows[0] ? toRow(result.rows[0]) : undefined;
			const save = async (patch: Partial<ConnectionRow>) => {
				const sets: string[] = [];
				const values: unknown[] = [tenantId, id];
				for (const [key, value] of Object.entries(patch)) {
					const column = PATCH_COLUMNS[key];
					if (!column) continue;
					values.push(
						key === "config" && value ? JSON.stringify(value) : (value ?? null),
					);
					sets.push(`${column}=$${values.length}`);
				}
				if (!sets.length) return;
				await client.query(
					`UPDATE cloud_connections SET ${sets.join(",")},updated_at=now()
					 WHERE tenant_id=$1 AND id=$2`,
					values,
				);
			};
			const value = await fn(row, save);
			await client.query("COMMIT");
			return value;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async dueForKeepalive(before: Date, limit: number) {
		const result = await this.pool.query(
			`SELECT tenant_id,id FROM cloud_connections
			 WHERE status='active' AND refresh_sealed IS NOT NULL
			   AND coalesce(last_refreshed_at, created_at) < $1
			 ORDER BY coalesce(last_refreshed_at, created_at) LIMIT $2`,
			[before, limit],
		);
		return result.rows.map((row) => ({
			tenantId: String(row.tenant_id),
			id: String(row.id),
		}));
	}

	async setLinks(
		tenantId: string,
		scope: TaskScope,
		scopeId: string,
		links: TaskConnectionLink[],
		consentedAt: Date,
	): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"DELETE FROM task_connections WHERE tenant_id=$1 AND scope=$2 AND scope_id=$3",
				[tenantId, scope, scopeId],
			);
			for (const link of links)
				await client.query(
					`INSERT INTO task_connections
					 (tenant_id,scope,scope_id,connection_id,is_default,consented_at,may_post,for_model,model_only)
					 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
					[
						tenantId,
						scope,
						scopeId,
						link.connectionId,
						link.isDefault,
						consentedAt,
						link.mayPost === true,
						link.forModel === true,
						link.modelOnly === true,
					],
				);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}

	async links(tenantId: string, scope: TaskScope, scopeId: string) {
		const result = await this.pool.query(
			`SELECT connection_id,is_default,may_post,for_model,model_only FROM task_connections
			 WHERE tenant_id=$1 AND scope=$2 AND scope_id=$3 AND consented_at IS NOT NULL
			 ORDER BY connection_id`,
			[tenantId, scope, scopeId],
		);
		return result.rows.map((row) => ({
			connectionId: String(row.connection_id),
			isDefault: Boolean(row.is_default),
			...(row.may_post ? { mayPost: true } : {}),
			...(row.for_model ? { forModel: true } : {}),
			...(row.model_only ? { modelOnly: true } : {}),
		}));
	}

	async removeLinksFor(tenantId: string, scope: TaskScope, scopeId: string) {
		await this.pool.query(
			"DELETE FROM task_connections WHERE tenant_id=$1 AND scope=$2 AND scope_id=$3",
			[tenantId, scope, scopeId],
		);
	}

	async removeLinksToConnection(tenantId: string, connectionId: string) {
		await this.pool.query(
			"DELETE FROM task_connections WHERE tenant_id=$1 AND connection_id=$2",
			[tenantId, connectionId],
		);
	}

	async rewrapAll(box: SecretBox): Promise<number> {
		let changed = 0;
		const result = await this.pool.query(
			`SELECT tenant_id,id FROM cloud_connections
			 WHERE refresh_sealed IS NOT NULL OR access_sealed IS NOT NULL`,
		);
		for (const item of result.rows) {
			await this.withLock(
				String(item.tenant_id),
				String(item.id),
				async (row, save) => {
					if (!row) return;
					const patch: Partial<ConnectionRow> = {};
					for (const [field, purpose] of [
						["refreshSealed", AAD_REFRESH],
						["accessSealed", AAD_ACCESS],
					] as const) {
						const sealed = row[field];
						if (!sealed) continue;
						const next = box.rewrap(
							sealed,
							sealAad(purpose, row.tenantId, row.owner, row.id),
						);
						if (next !== sealed) patch[field] = next;
					}
					const secret = row.config?.clientSecretSealed;
					if (secret && row.config) {
						const next = box.rewrap(
							secret,
							sealAad(AAD_OAUTH_CLIENT, row.tenantId, row.owner, row.id),
						);
						if (next !== secret)
							patch.config = { ...row.config, clientSecretSealed: next };
					}
					if (Object.keys(patch).length) {
						await save(patch);
						changed += 1;
					}
				},
			);
		}
		return changed;
	}
}

/** A single-process stand-in with the same rules, for tests and for running
 * the control plane without a database. */
export class InMemoryConnectionRows implements ConnectionRows {
	private readonly rows = new Map<string, ConnectionRow>();
	private readonly linkRows = new Map<string, TaskConnectionLink[]>();
	private readonly locks = new Map<string, Promise<unknown>>();

	private key(tenantId: string, id: string) {
		return `${tenantId}\u0000${id}`;
	}
	private linkKey(tenantId: string, scope: string, scopeId: string) {
		return `${tenantId}\u0000${scope}\u0000${scopeId}`;
	}

	async insert(row: ConnectionRow): Promise<void> {
		for (const existing of this.rows.values())
			if (
				existing.tenantId === row.tenantId &&
				existing.owner === row.owner &&
				existing.name.toLowerCase() === row.name.toLowerCase()
			)
				throw new ConnectionError(
					`you already have a sign-in called "${row.name}"`,
					409,
				);
		this.rows.set(this.key(row.tenantId, row.id), { ...row });
	}
	async list(tenantId: string, owner: string) {
		return [...this.rows.values()]
			.filter((row) => row.tenantId === tenantId && row.owner === owner)
			.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
			.map((row) => ({ ...row }));
	}
	async get(tenantId: string, id: string) {
		const row = this.rows.get(this.key(tenantId, id));
		return row ? { ...row } : undefined;
	}
	async count(tenantId: string, owner: string) {
		return (await this.list(tenantId, owner)).length;
	}
	async delete(tenantId: string, id: string) {
		this.rows.delete(this.key(tenantId, id));
	}
	async withLock<T>(
		tenantId: string,
		id: string,
		fn: (
			row: ConnectionRow | undefined,
			save: (patch: Partial<ConnectionRow>) => Promise<void>,
		) => Promise<T>,
	): Promise<T> {
		const key = this.key(tenantId, id);
		const previous = this.locks.get(key) ?? Promise.resolve();
		const run = previous.then(async () => {
			const stored = this.rows.get(key);
			const save = async (patch: Partial<ConnectionRow>) => {
				const current = this.rows.get(key);
				if (!current) return;
				const next = { ...current };
				for (const [name, value] of Object.entries(patch)) {
					if (value === undefined || value === null)
						delete (next as Record<string, unknown>)[name];
					else (next as Record<string, unknown>)[name] = value;
				}
				this.rows.set(key, next);
			};
			return fn(stored ? { ...stored } : undefined, save);
		});
		this.locks.set(
			key,
			run.catch(() => undefined),
		);
		return run;
	}
	async dueForKeepalive(before: Date, limit: number) {
		return [...this.rows.values()]
			.filter(
				(row) =>
					row.status === "active" &&
					row.refreshSealed &&
					Date.parse(row.lastRefreshedAt ?? row.createdAt) < before.getTime(),
			)
			.slice(0, limit)
			.map((row) => ({ tenantId: row.tenantId, id: row.id }));
	}
	async setLinks(
		tenantId: string,
		scope: TaskScope,
		scopeId: string,
		links: TaskConnectionLink[],
	) {
		this.linkRows.set(
			this.linkKey(tenantId, scope, scopeId),
			links.map((link) => ({ ...link })),
		);
	}
	async links(tenantId: string, scope: TaskScope, scopeId: string) {
		return (
			this.linkRows.get(this.linkKey(tenantId, scope, scopeId)) ?? []
		).map((link) => ({ ...link }));
	}
	async removeLinksFor(tenantId: string, scope: TaskScope, scopeId: string) {
		this.linkRows.delete(this.linkKey(tenantId, scope, scopeId));
	}
	async rewrapAll(box: SecretBox): Promise<number> {
		let changed = 0;
		for (const [key, row] of this.rows) {
			const next = { ...row };
			let touched = false;
			for (const [field, purpose] of [
				["refreshSealed", AAD_REFRESH],
				["accessSealed", AAD_ACCESS],
			] as const) {
				const sealed = row[field];
				if (!sealed) continue;
				const wrapped = box.rewrap(
					sealed,
					sealAad(purpose, row.tenantId, row.owner, row.id),
				);
				if (wrapped !== sealed) {
					next[field] = wrapped;
					touched = true;
				}
			}
			const secret = row.config?.clientSecretSealed;
			if (secret && row.config) {
				const wrapped = box.rewrap(
					secret,
					sealAad(AAD_OAUTH_CLIENT, row.tenantId, row.owner, row.id),
				);
				if (wrapped !== secret) {
					next.config = { ...row.config, clientSecretSealed: wrapped };
					touched = true;
				}
			}
			if (touched) {
				this.rows.set(key, next);
				changed += 1;
			}
		}
		return changed;
	}
	async removeLinksToConnection(tenantId: string, connectionId: string) {
		for (const [key, links] of this.linkRows)
			if (key.startsWith(`${tenantId}\u0000`))
				this.linkRows.set(
					key,
					links.filter((link) => link.connectionId !== connectionId),
				);
	}
}

// ----------------------------------------------------------------- service

export type AuditFn = (event: {
	action: string;
	tenantId: string;
	actor: string;
	resourceId: string;
	outcome: "success" | "denied" | "failure";
	/** Never a token. */
	metadata?: Record<string, unknown>;
}) => Promise<void> | void;

export type AccessToken =
	| {
			ok: true;
			token: string;
			expiresAt: string;
			name: string;
			host: string;
			kind: ConnectionKind;
			custom?: CustomView;
	  }
	| { ok: false; reason: string; needsSignIn: boolean };

export class ConnectionService {
	private readonly now: () => Date;
	private readonly refresher: Refresher;
	private readonly slack: Refresher;
	private readonly gitlab: Refresher;
	private readonly fetchImpl: typeof globalThis.fetch;

	constructor(
		private readonly deps: {
			rows: ConnectionRows;
			box: SecretBox;
			refresher?: Refresher;
			slackRefresher?: Refresher;
			gitlabRefresher?: Refresher;
			/** Git hosts a GitLab sign-in may point at. */
			gitHosts?: string[];
			fetch?: typeof globalThis.fetch;
			/** What a custom sign-in renews with (tests). */
			customFetch?: typeof globalThis.fetch;
			now?: () => Date;
			audit?: AuditFn;
			env?: NodeJS.ProcessEnv;
		},
	) {
		this.now = deps.now ?? (() => new Date());
		this.fetchImpl = deps.fetch ?? globalThis.fetch;
		this.refresher = deps.refresher ?? databricksRefresher(this.fetchImpl);
		this.slack = deps.slackRefresher ?? slackRefresher(this.fetchImpl);
		this.gitlab =
			deps.gitlabRefresher ??
			gitlabRefresher({
				fetch: this.fetchImpl,
				clientSecret: deps.env?.HITCHQUILL_GITLAB_OAUTH_CLIENT_SECRET,
			});
	}

	/** Each kind renews against its own provider; a custom one against the
	 * token address it names. */
	private refresherFor(row: ConnectionRow): Refresher {
		if (row.kind === "custom") {
			const config = row.config ?? { auth: "bearer" as const, env: "" };
			let clientSecret: string | undefined;
			if (config.clientSecretSealed)
				try {
					clientSecret = this.deps.box.open(
						config.clientSecretSealed,
						this.aad(AAD_OAUTH_CLIENT, row),
					);
				} catch {
					// Renewing without it fails at the service and says so.
				}
			return customRefresher({
				config,
				...(clientSecret ? { clientSecret } : {}),
				fetch: this.deps.customFetch ?? this.fetchImpl,
			});
		}
		return row.kind === "slack"
			? this.slack
			: row.kind === "gitlab"
				? this.gitlab
				: this.refresher;
	}

	private audit(
		tenantId: string,
		actor: string,
		resourceId: string,
		action: string,
		outcome: "success" | "denied" | "failure",
		metadata?: Record<string, unknown>,
	) {
		return Promise.resolve(
			this.deps.audit?.({
				action: `cloud-connection.${action}`,
				tenantId,
				actor,
				resourceId,
				outcome,
				...(metadata ? { metadata } : {}),
			}),
		).catch(() => undefined);
	}

	private aad(
		purpose:
			| "connection-refresh"
			| "connection-access"
			| "connection-client-secret",
		row: Pick<ConnectionRow, "tenantId" | "owner" | "id">,
	) {
		return sealAad(purpose, row.tenantId, row.owner, row.id);
	}

	/**
	 * Takes over a sign-in the app just made. The first refresh happens here, at
	 * once: it proves the sign-in works and, because Databricks rotates a
	 * refresh token when it is used, it ends the app's copy, so the server is
	 * the only holder from now on.
	 */
	async create(
		tenantId: string,
		owner: string,
		input: {
			name: string;
			host: string;
			clientId: string;
			refreshToken: string;
			kind?: ConnectionKind;
			/** A custom sign-in's settings, checked by the route. */
			config?: Omit<CustomConfig, "clientSecretSealed">;
			/** A custom OAuth client's secret, sealed here. */
			clientSecret?: string;
			/** Tokens the sign-in just got (OAuth): kept as they are, with no
			 * renewal first. */
			initial?: TokenGrant;
		},
	): Promise<ConnectionView> {
		const kind = input.kind ?? "databricks";
		const provider =
			kind === "slack"
				? "Slack"
				: kind === "gitlab"
					? "GitLab"
					: kind === "custom"
						? input.name
						: "Databricks";
		const nameProblem = checkConnectionName(input.name);
		if (nameProblem) throw new ConnectionError(nameProblem);
		// Slack signs in at one fixed address; only Databricks has a host to check.
		const service = kind === "custom" ? checkServiceUrl(input.host) : undefined;
		const host =
			service !== undefined
				? service.ok
					? { ok: true as const, host: service.url }
					: service
				: kind === "gitlab"
					? checkGitlabHost(input.host, this.deps.gitHosts ?? [])
					: kind === "slack"
						? input.host === SLACK_HOST
							? { ok: true as const, host: SLACK_HOST }
							: {
									ok: false as const,
									error: `a Slack sign-in is always at ${SLACK_HOST}`,
								}
						: checkConnectionHost(input.host, this.deps.env);
		if (!host.ok) throw new ConnectionError(host.error);
		if (
			!(
				kind === "custom" ? /^[\x21-\x7e]{1,256}$/ : /^[A-Za-z0-9._-]{1,128}$/
			).test(input.clientId)
		)
			throw new ConnectionError("the client id is not valid");
		if (kind === "custom" && !input.config)
			throw new ConnectionError("say how this sign-in signs in");
		if (!input.refreshToken || input.refreshToken.length > 4096)
			throw new ConnectionError("the sign-in is not valid");
		if (
			(await this.deps.rows.count(tenantId, owner)) >= MAX_CONNECTIONS_PER_USER
		)
			throw new ConnectionError(
				`you can keep ${MAX_CONNECTIONS_PER_USER} sign-ins; remove one you no longer use`,
				429,
			);
		const now = this.now().toISOString();
		const id = randomUUID();
		const base: ConnectionRow = {
			tenantId,
			id,
			owner,
			kind,
			name: input.name,
			host: host.host,
			clientId: input.clientId,
			status: "active",
			createdAt: now,
			updatedAt: now,
		};
		if (kind === "custom" && input.config)
			base.config = {
				...input.config,
				...(input.clientSecret
					? {
							clientSecretSealed: this.deps.box.seal(
								input.clientSecret,
								this.aad(AAD_OAUTH_CLIENT, base),
							),
						}
					: {}),
			};
		base.refreshSealed = this.deps.box.seal(
			input.refreshToken,
			this.aad("connection-refresh", base),
		);
		if (input.initial) {
			base.accessSealed = this.deps.box.seal(
				input.initial.accessToken,
				this.aad("connection-access", base),
			);
			base.accessExpiresAt = new Date(
				this.now().getTime() + input.initial.expiresIn * 1000,
			).toISOString();
			base.lastRefreshedAt = now;
		}
		await this.deps.rows.insert(base);
		const first = input.initial
			? ({ ok: true } as const)
			: await this.accessToken(tenantId, id, {
					minValidMs: Number.POSITIVE_INFINITY,
					actor: owner,
					purpose: "take-over",
				});
		if (!first.ok) {
			await this.deps.rows.delete(tenantId, id);
			throw new ConnectionError(
				first.needsSignIn
					? `${provider} did not accept this sign-in. Try signing in again.`
					: `The sign-in could not be checked: ${first.reason}`,
				first.needsSignIn ? 400 : 502,
			);
		}
		await this.audit(tenantId, owner, id, "create", "success", {
			name: input.name,
			host: host.host,
		});
		const row = await this.deps.rows.get(tenantId, id);
		return connectionView(row as ConnectionRow);
	}

	/** Replaces the sign-in of a connection that needs it (or any, to re-sign). */
	async signInAgain(
		tenantId: string,
		owner: string,
		id: string,
		refreshToken: string,
	): Promise<ConnectionView | undefined> {
		const existing = await this.deps.rows.get(tenantId, id);
		if (!existing || existing.owner !== owner) return undefined;
		if (!refreshToken || refreshToken.length > 4096)
			throw new ConnectionError("the sign-in is not valid");
		await this.deps.rows.withLock(tenantId, id, async (row, save) => {
			if (!row) return;
			await save({
				status: "active",
				refreshSealed: this.deps.box.seal(
					refreshToken,
					this.aad("connection-refresh", row),
				),
				accessSealed: undefined,
				accessExpiresAt: undefined,
				lastError: undefined,
			});
		});
		const first = await this.accessToken(tenantId, id, {
			minValidMs: Number.POSITIVE_INFINITY,
			actor: owner,
			purpose: "take-over",
		});
		if (!first.ok)
			throw new ConnectionError(
				first.needsSignIn
					? `${existing.kind === "slack" ? "Slack" : existing.kind === "gitlab" ? "GitLab" : existing.kind === "custom" ? existing.name : "Databricks"} did not accept this sign-in. Try signing in again.`
					: `The sign-in could not be checked: ${first.reason}`,
				first.needsSignIn ? 400 : 502,
			);
		await this.audit(tenantId, owner, id, "sign-in-again", "success");
		const row = await this.deps.rows.get(tenantId, id);
		return row ? connectionView(row) : undefined;
	}

	/** A GitLab sign-in (OAuth, or a pasted token under GITLAB_PAT_CLIENT)
	 * that replaces any the person had for the same host, once it works. */
	async replaceGitlab(
		tenantId: string,
		owner: string,
		input: { host: string; clientId: string; refreshToken: string },
	): Promise<ConnectionView> {
		const before = (await this.deps.rows.list(tenantId, owner)).filter(
			(row) => row.kind === "gitlab",
		);
		const host = checkGitlabHost(input.host, this.deps.gitHosts ?? []);
		if (!host.ok) throw new ConnectionError(host.error);
		const replaced = before.filter((row) => row.host === host.host);
		// Make room first: the old one goes either way once the new one works.
		if (
			replaced.length > 0 &&
			(await this.deps.rows.count(tenantId, owner)) >= MAX_CONNECTIONS_PER_USER
		)
			await this.remove(tenantId, owner, replaced[0]?.id as string);
		const created = await this.create(tenantId, owner, {
			kind: "gitlab",
			name: "gitlab",
			host: host.host,
			clientId: input.clientId,
			refreshToken: input.refreshToken,
		});
		for (const row of replaced)
			if (row.id !== created.id)
				await this.remove(tenantId, owner, row.id).catch(() => false);
		return created;
	}

	/**
	 * Changes one of the person's own sign-ins: its name, its address, a
	 * custom sign-in's settings, or a pasted token. A new address or token is
	 * checked at once, and the sign-in goes back to how it was if the service
	 * turns it down. Sealed values stay valid: they are bound to the sign-in's
	 * id, not to its name or address.
	 */
	async update(
		tenantId: string,
		owner: string,
		id: string,
		input: {
			name?: string;
			host?: string;
			token?: string;
			/** A custom sign-in's settings, checked by the route. */
			config?: Omit<CustomConfig, "clientSecretSealed">;
		},
	): Promise<ConnectionView> {
		const existing = await this.owned(tenantId, owner, id);
		if (!existing) throw new ConnectionError("sign-in not found", 404);
		const patch: Partial<ConnectionRow> = {};
		if (input.name !== undefined && input.name !== existing.name) {
			const problem = checkConnectionName(input.name);
			if (problem) throw new ConnectionError(problem);
			const taken = (await this.deps.rows.list(tenantId, owner)).some(
				(row) =>
					row.id !== id && row.name.toLowerCase() === input.name?.toLowerCase(),
			);
			if (taken)
				throw new ConnectionError(
					`you already have a sign-in called "${input.name}"`,
					409,
				);
			patch.name = input.name;
		}
		if (input.host !== undefined) {
			if (existing.kind === "slack")
				throw new ConnectionError(`a Slack sign-in is always at ${SLACK_HOST}`);
			const checked =
				existing.kind === "custom"
					? (() => {
							const service = checkServiceUrl(input.host);
							return service.ok
								? { ok: true as const, host: service.url }
								: service;
						})()
					: existing.kind === "gitlab"
						? checkGitlabHost(input.host, this.deps.gitHosts ?? [])
						: checkConnectionHost(input.host, this.deps.env);
			if (!checked.ok) throw new ConnectionError(checked.error);
			if (checked.host !== existing.host) patch.host = checked.host;
		}
		if (input.config !== undefined) {
			if (existing.kind !== "custom" || !existing.config)
				throw new ConnectionError("only a custom sign-in has settings");
			const { authorizeUrl, clientSecretSealed } = existing.config;
			patch.config = {
				...input.config,
				...(authorizeUrl ? { authorizeUrl } : {}),
				...(clientSecretSealed ? { clientSecretSealed } : {}),
			};
		}
		const pasted =
			(existing.kind === "gitlab" && existing.clientId === GITLAB_PAT_CLIENT) ||
			(existing.kind === "custom" && existing.config?.auth !== "oauth");
		if (input.token !== undefined) {
			if (!pasted)
				throw new ConnectionError(
					"this sign-in has no token to paste; sign in again instead",
				);
			if (!input.token || input.token.length > 4096)
				throw new ConnectionError("the token is not valid");
		}
		const recheck = input.token !== undefined || patch.host !== undefined;
		if (!Object.keys(patch).length && input.token === undefined)
			return connectionView(existing);
		await this.deps.rows.withLock(tenantId, id, async (row, save) => {
			if (!row) return;
			await save({
				...patch,
				...(input.token !== undefined
					? {
							status: "active" as const,
							refreshSealed: this.deps.box.seal(
								input.token,
								this.aad("connection-refresh", row),
							),
						}
					: {}),
				...(recheck
					? {
							accessSealed: undefined,
							accessExpiresAt: undefined,
							lastError: undefined,
						}
					: {}),
			});
		});
		if (recheck) {
			const first = await this.accessToken(tenantId, id, {
				minValidMs: Number.POSITIVE_INFINITY,
				actor: owner,
				purpose: "take-over",
			});
			if (!first.ok) {
				// Back to how it was: the old address, token and state.
				await this.deps.rows.withLock(tenantId, id, async (row, save) => {
					if (!row) return;
					await save({
						name: existing.name,
						host: existing.host,
						config: existing.config,
						status: existing.status,
						refreshSealed: existing.refreshSealed,
						accessSealed: existing.accessSealed,
						accessExpiresAt: existing.accessExpiresAt,
						lastRefreshedAt: existing.lastRefreshedAt,
						lastError: existing.lastError,
					});
				});
				throw new ConnectionError(
					first.needsSignIn
						? `${providerName(existing)} did not accept this. Nothing was changed.`
						: `The change could not be checked (${first.reason}). Nothing was changed.`,
					first.needsSignIn ? 400 : 502,
				);
			}
		}
		await this.audit(tenantId, owner, id, "update", "success", {
			name: patch.name ?? existing.name,
			...(patch.host ? { host: patch.host } : {}),
			...(input.token !== undefined ? { token: true } : {}),
		});
		const row = await this.deps.rows.get(tenantId, id);
		return connectionView(row as ConnectionRow);
	}

	/** A custom OAuth client's secret, opened, or undefined. */
	clientSecretOf(row: ConnectionRow): string | undefined {
		const sealed = row.config?.clientSecretSealed;
		if (!sealed) return undefined;
		try {
			return this.deps.box.open(sealed, this.aad(AAD_OAUTH_CLIENT, row));
		} catch {
			return undefined;
		}
	}

	/** Tokens a sign-in just got again (OAuth), for one of the person's own. */
	async replaceTokens(
		tenantId: string,
		owner: string,
		id: string,
		grant: TokenGrant,
	): Promise<ConnectionView | undefined> {
		const existing = await this.owned(tenantId, owner, id);
		if (!existing) throw new ConnectionError("sign-in not found", 404);
		const now = this.now();
		await this.deps.rows.withLock(tenantId, id, async (row, save) => {
			if (!row) return;
			await save({
				status: "active",
				refreshSealed: this.deps.box.seal(
					grant.refreshToken ?? NO_REFRESH,
					this.aad("connection-refresh", row),
				),
				accessSealed: this.deps.box.seal(
					grant.accessToken,
					this.aad("connection-access", row),
				),
				accessExpiresAt: new Date(
					now.getTime() + grant.expiresIn * 1000,
				).toISOString(),
				lastRefreshedAt: now.toISOString(),
				lastError: undefined,
			});
		});
		await this.audit(tenantId, owner, id, "sign-in-again", "success");
		const row = await this.deps.rows.get(tenantId, id);
		return row ? connectionView(row) : undefined;
	}

	async list(tenantId: string, owner: string): Promise<ConnectionView[]> {
		return (await this.deps.rows.list(tenantId, owner)).map(connectionView);
	}

	/** The person's own connection, or undefined (never another person's). */
	async owned(
		tenantId: string,
		owner: string,
		id: string,
	): Promise<ConnectionRow | undefined> {
		const row = await this.deps.rows.get(tenantId, id);
		return row && row.owner === owner ? row : undefined;
	}

	async remove(tenantId: string, owner: string, id: string): Promise<boolean> {
		const row = await this.owned(tenantId, owner, id);
		if (!row) return false;
		let revoked = false;
		// Only Databricks can be told to drop a token; for Slack the stored copy is
		// deleted and the person can remove the app from their Slack settings.
		if (row.refreshSealed && row.kind === "databricks") {
			try {
				const token = this.deps.box.open(
					row.refreshSealed,
					this.aad("connection-refresh", row),
				);
				revoked = await revokeDatabricksToken(
					row.host,
					row.clientId,
					token,
					this.fetchImpl,
				);
			} catch {
				// A value that does not open has nothing to revoke.
			}
		}
		await this.deps.rows.removeLinksToConnection(tenantId, id);
		await this.deps.rows.delete(tenantId, id);
		await this.audit(tenantId, owner, id, "remove", "success", {
			name: row.name,
			revoked,
		});
		return true;
	}

	/**
	 * A usable access token, renewing it first when it has less than
	 * `minValidMs` left. `purpose` and `actor` are for the audit trail only.
	 * One refresh at a time per connection: a second caller waits for the first
	 * and then finds a fresh token instead of refreshing again.
	 */
	async accessToken(
		tenantId: string,
		id: string,
		options: {
			minValidMs?: number;
			actor: string;
			purpose:
				| "run-start"
				| "run-refresh"
				| "keepalive"
				| "take-over"
				| "workspace";
			runId?: string;
		},
	): Promise<AccessToken> {
		const minValidMs = options.minValidMs ?? MIN_TOKEN_LIFE_MS;
		const result = await this.deps.rows.withLock(
			tenantId,
			id,
			async (row, save) => {
				if (!row)
					return {
						ok: false,
						reason: "this sign-in was removed",
						needsSignIn: true,
					} as AccessToken;
				if (row.status !== "active" || !row.refreshSealed)
					return {
						ok: false,
						reason:
							row.lastError ??
							`The sign-in "${row.name}" needs to be done again in HitchQuill.`,
						needsSignIn: true,
					} as AccessToken;
				const now = this.now();
				if (row.accessSealed && row.accessExpiresAt) {
					const left = Date.parse(row.accessExpiresAt) - now.getTime();
					if (left > minValidMs) {
						try {
							const token = this.deps.box.open(
								row.accessSealed,
								this.aad("connection-access", row),
							);
							await save({ lastUsedAt: now.toISOString() });
							return {
								ok: true,
								token,
								expiresAt: row.accessExpiresAt,
								name: row.name,
								host: row.host,
								kind: row.kind,
								...(row.kind === "custom" && row.config
									? { custom: customView(row.config) }
									: {}),
							} as AccessToken;
						} catch {
							// Fall through: renew instead of failing on a bad cache.
						}
					}
				}
				let refreshToken: string;
				try {
					refreshToken = this.deps.box.open(
						row.refreshSealed,
						this.aad("connection-refresh", row),
					);
				} catch (error) {
					// A stored value that will not open (a key that was removed, a row
					// that was moved): the person has to sign in again.
					const reason =
						error instanceof SecretBoxError
							? "The server can no longer read this sign-in. Sign in again."
							: "The sign-in could not be read. Sign in again.";
					await save({
						status: "needs_sign_in",
						refreshSealed: undefined,
						accessSealed: undefined,
						accessExpiresAt: undefined,
						lastError: reason,
					});
					return { ok: false, reason, needsSignIn: true } as AccessToken;
				}
				const outcome = await this.refresherFor(row)(
					row.host,
					row.clientId,
					refreshToken,
				);
				if (!outcome.ok) {
					if (outcome.permanent) {
						await save({
							status: "needs_sign_in",
							refreshSealed: undefined,
							accessSealed: undefined,
							accessExpiresAt: undefined,
							lastError: outcome.reason,
						});
						return {
							ok: false,
							reason: outcome.reason,
							needsSignIn: true,
						} as AccessToken;
					}
					await save({ lastError: outcome.reason });
					return {
						ok: false,
						reason: outcome.reason,
						needsSignIn: false,
					} as AccessToken;
				}
				const expiresAt = new Date(
					now.getTime() + outcome.grant.expiresIn * 1000,
				).toISOString();
				await save({
					// The new refresh token replaces the old in the same step that used it.
					refreshSealed: this.deps.box.seal(
						outcome.grant.refreshToken ?? refreshToken,
						this.aad("connection-refresh", row),
					),
					accessSealed: this.deps.box.seal(
						outcome.grant.accessToken,
						this.aad("connection-access", row),
					),
					accessExpiresAt: expiresAt,
					lastRefreshedAt: now.toISOString(),
					lastUsedAt: now.toISOString(),
					lastError: undefined,
				});
				return {
					ok: true,
					token: outcome.grant.accessToken,
					expiresAt,
					name: row.name,
					host: row.host,
					kind: row.kind,
					...(row.kind === "custom" && row.config
						? { custom: customView(row.config) }
						: {}),
				} as AccessToken;
			},
		);
		if (options.purpose !== "take-over")
			await this.audit(
				tenantId,
				options.actor,
				id,
				result.ok ? `token-${options.purpose}` : "token-failed",
				result.ok ? "success" : "failure",
				{
					...(options.runId ? { runId: options.runId } : {}),
					...(result.ok
						? { expiresAt: result.expiresAt }
						: { reason: result.reason }),
				},
			);
		return result;
	}

	/** Renews connections nobody has used for a while, so their refresh token
	 * stays alive. Returns how many were checked and how many now need signing
	 * in again. */
	async keepAlive(
		limit = 25,
	): Promise<{ checked: number; needSignIn: number }> {
		const before = new Date(this.now().getTime() - KEEPALIVE_MS);
		const due = await this.deps.rows.dueForKeepalive(before, limit);
		let needSignIn = 0;
		for (const item of due) {
			const result = await this.accessToken(item.tenantId, item.id, {
				minValidMs: Number.POSITIVE_INFINITY,
				actor: "system",
				purpose: "keepalive",
			});
			if (!result.ok && result.needsSignIn) needSignIn += 1;
		}
		return { checked: due.length, needSignIn };
	}

	/** Re-wraps every stored sign-in with the active master key (after a key
	 * rotation), without changing what is stored. Returns how many rows changed. */
	async rewrapAll(): Promise<number> {
		return this.deps.rows.rewrapAll(this.deps.box);
	}
}
