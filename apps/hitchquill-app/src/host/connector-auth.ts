/**
 * Connector sign-ins, as HitchQuill Code does them: a browser sign-in
 * (OAuth, @shell/mcpOAuth) or a pasted bearer token, kept in the app's own
 * encrypted store and handed to every daemon the app uses, again after a
 * restart and whenever a sign-in is renewed. A server whose saved sign-in
 * has expired and cannot be renewed is marked as needing one, so its row
 * stops saying "Connected" on the strength of an old handshake.
 */
import { readFile } from "node:fs/promises";
import type { HitchQuillClient } from "@hitchquill/client";
import { CATALOG_SERVER_PREFIX } from "@shell/edition";
import {
	type McpOAuthSecrets,
	type McpOAuthTokenStatus,
	mcpOAuthTokenStatus,
	type OpenBrowser,
	parseMcpOAuthClient,
	signInMcpOAuth,
} from "@shell/mcpOAuth";
import { mcpConfigPath } from "./library-server.js";
import type { HostContext } from "./types.js";

export type ConnectorDeps = {
	secrets: McpOAuthSecrets & { delete(key: string): PromiseLike<void> };
	openBrowser: OpenBrowser;
};

/** A server as the daemon lists it. */
export type McpSummary = {
	id: string;
	enabled?: boolean;
	connected?: boolean;
	health?: {
		state?: string;
		lastError?: string;
		lastConnectedAt?: string;
		tools?: Array<{ name?: unknown }>;
	};
	provenance?: { scope?: string; trust?: string; path?: string };
	[key: string]: unknown;
};

/** A server as an MCP JSON file has it. */
export type McpFileServer = {
	url?: string;
	oauthScopes?: string[];
	[key: string]: unknown;
};

let makeDeps: () => Promise<ConnectorDeps> = async () =>
	(await import("./connector-electron.js")).electronConnectorDeps();
const depsFor = new WeakMap<HostContext, Promise<ConnectorDeps>>();

export function connectorDeps(context: HostContext): Promise<ConnectorDeps> {
	let deps = depsFor.get(context);
	if (!deps) {
		deps = makeDeps();
		depsFor.set(context, deps);
	}
	return deps;
}

/** For tests: where sign-ins are kept and how the browser is opened. */
export function setConnectorDeps(factory: () => Promise<ConnectorDeps>): void {
	makeDeps = factory;
}

/** HitchQuill Code's key for a pasted token. */
export const bearerKey = (id: string) => `hitchquill.mcp.token.${id}`;

/** Only a web page, or the one-time local link a sign-in starts from
 * (http://127.0.0.1:<port>/start), is opened. */
export function openableSignInUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password) return false;
		if (parsed.protocol === "https:") return true;
		return (
			parsed.protocol === "http:" &&
			(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
			parsed.port !== ""
		);
	} catch {
		return false;
	}
}

/** The servers in these MCP files, a later file's copy winning. A missing or
 * broken file has none. */
export async function readMcpServers(
	paths: string[],
): Promise<Map<string, McpFileServer>> {
	const servers = new Map<string, McpFileServer>();
	for (const path of new Set(paths)) {
		try {
			const config = JSON.parse(await readFile(path, "utf8")) as {
				mcpServers?: Record<string, unknown>;
			};
			for (const [name, server] of Object.entries(config.mcpServers ?? {}))
				if (server && typeof server === "object" && !Array.isArray(server))
					servers.set(name, server as McpFileServer);
		} catch {
			// Nothing to read.
		}
	}
	return servers;
}

/** The files the daemon's servers came from, the app's own first. */
export function configPaths(servers: McpSummary[]): string[] {
	return [
		mcpConfigPath(),
		...(servers
			.map((server) => server.provenance?.path)
			.filter(Boolean) as string[]),
	];
}

/**
 * A pre-registered OAuth app is an admin decision: only catalog entries may
 * carry one, as in HitchQuill Code, so a repository's MCP file cannot point
 * sign-in at an arbitrary client.
 */
export function catalogOAuthClient(id: string, server: McpFileServer) {
	return id.startsWith(CATALOG_SERVER_PREFIX)
		? parseMcpOAuthClient(server as Record<string, unknown>)
		: undefined;
}

function scopesOf(server: McpFileServer): string[] {
	return Array.isArray(server.oauthScopes)
		? server.oauthScopes.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: [];
}

/** The token each daemon was last given, per server. */
const deliveredTo = new WeakMap<HitchQuillClient, Map<string, string>>();
function delivered(client: HitchQuillClient): Map<string, string> {
	let map = deliveredTo.get(client);
	if (!map) {
		map = new Map();
		deliveredTo.set(client, map);
	}
	return map;
}

/** Sign-ins waiting on the browser, so a second click replaces the first. */
const pendingSignIns = new Map<string, AbortController>();

/**
 * A browser sign-in for one server, as HitchQuill Code's "Sign in with
 * browser": the server's address and scopes from its MCP file, the admin's
 * pre-registered app for a catalog server, the sign-in kept in the app's
 * store, the token handed to the daemon and the server reconnected.
 */
export async function signInWithBrowser(
	context: HostContext,
	client: HitchQuillClient,
	server: McpSummary,
): Promise<{ connected: boolean; error?: string }> {
	if (server.provenance?.trust !== "trusted")
		throw new Error(
			"Trust this folder before signing in to one of its MCP servers.",
		);
	const path = server.provenance?.path;
	const config = (await readMcpServers([path ?? mcpConfigPath()])).get(
		server.id,
	);
	if (!config?.url || typeof config.url !== "string")
		throw new Error(
			"Browser sign-in needs a server with a web address (an HTTP MCP server).",
		);
	const signInKey = `${server.id}\0${config.url}`;
	pendingSignIns.get(signInKey)?.abort();
	const cancel = new AbortController();
	pendingSignIns.set(signInKey, cancel);
	const { secrets, openBrowser } = await connectorDeps(context);
	let token: string;
	try {
		token = await signInMcpOAuth(
			server.id,
			config.url,
			scopesOf(config),
			secrets,
			cancel.signal,
			catalogOAuthClient(server.id, config),
			openBrowser,
		);
	} finally {
		if (pendingSignIns.get(signInKey) === cancel)
			pendingSignIns.delete(signInKey);
	}
	await client.setMcpToken({ id: server.id, token });
	delivered(client).set(server.id, token);
	try {
		await client.setMcpState({ id: server.id, action: "reconnect" });
		return { connected: true };
	} catch (error) {
		return {
			connected: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Keeps a pasted token, as HitchQuill Code does, and hands it over. */
export async function saveBearerToken(
	context: HostContext,
	client: HitchQuillClient,
	id: string,
	token: string,
): Promise<void> {
	await client.setMcpToken({ id, token });
	delivered(client).set(id, token);
	await (await connectorDeps(context)).secrets.store(bearerKey(id), token);
}

const needsAnotherTry = (state?: string) =>
	state === "auth-required" || state === "degraded";

/**
 * Hands the daemon the saved sign-in of each of its servers, renewing it when
 * it is about to expire, and tells it which ones need a new sign-in (the
 * saved one expired and cannot be renewed). As HitchQuill Code's MCP sync
 * does. Answers the servers whose token it vouches for: given just now, or
 * given before and still accepted.
 */
export async function syncMcpTokens(
	context: HostContext,
	client: HitchQuillClient,
	listed?: McpSummary[],
): Promise<Set<string>> {
	const vouched = new Set<string>();
	const servers = listed ?? ((await client.listMcp()) as McpSummary[]);
	if (!servers.length) return vouched;
	const { secrets } = await connectorDeps(context);
	const configs = await readMcpServers(configPaths(servers));
	const given = delivered(client);
	await Promise.all(
		servers.map(async (server) => {
			const id = server.id;
			const url = configs.get(id)?.url;
			if (server.enabled === false || typeof url !== "string") return;
			const state = server.health?.state;
			let status: McpOAuthTokenStatus = await mcpOAuthTokenStatus(
				id,
				secrets,
				url,
			);
			// The daemon refused the very token it was given: renew it now.
			if (
				state === "auth-required" &&
				status.token &&
				given.get(id) === status.token
			)
				status = await mcpOAuthTokenStatus(id, secrets, url, true);
			if (status.state === "none") {
				const bearer = await secrets.get(bearerKey(id));
				if (!bearer) return;
				if (given.get(id) === bearer && !needsAnotherTry(state)) {
					vouched.add(id);
					return;
				}
				// Refused once already: a new token has to come from the person.
				if (given.get(id) === bearer) return;
				await client.setMcpToken({ id, token: bearer });
				given.set(id, bearer);
				vouched.add(id);
				if (needsAnotherTry(state))
					await client.setMcpState({ id, action: "reconnect" });
				return;
			}
			if (!status.token) {
				const action =
					status.state === "auth-required" ? "auth-required" : "degraded";
				if (state !== action) await client.setMcpState({ id, action });
				given.delete(id);
				return;
			}
			vouched.add(id);
			if (given.get(id) === status.token && state === "healthy") return;
			await client.setMcpToken({ id, token: status.token });
			given.set(id, status.token);
			if (needsAnotherTry(state))
				await client.setMcpState({ id, action: "reconnect" });
		}),
	);
	return vouched;
}

const lastProbe = new Map<string, number>();
const PROBE_EVERY_MS = 2 * 60_000;
const PROBE_WAIT_MS = 8_000;

/**
 * The daemon's "healthy" is from its last handshake: a token that expired
 * since is only found out by the next request. For a web server whose token
 * the app does not vouch for (HitchQuill Code gave it, or nobody did), list
 * its tools now, at most every two minutes: a refused token turns the server
 * to "needs sign-in" in the daemon before the row is drawn.
 */
export async function checkHealthyServers(
	client: HitchQuillClient,
	servers: McpSummary[],
	vouched: Set<string>,
	now = Date.now(),
): Promise<boolean> {
	const configs = await readMcpServers(configPaths(servers));
	const due = servers.filter(
		(server) =>
			server.enabled !== false &&
			server.health?.state === "healthy" &&
			typeof configs.get(server.id)?.url === "string" &&
			!vouched.has(server.id) &&
			now - (lastProbe.get(server.id) ?? 0) >= PROBE_EVERY_MS,
	);
	if (!due.length) return false;
	for (const server of due) lastProbe.set(server.id, now);
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.all(
			due.map((server) =>
				client.discoverMcp({ id: server.id }).catch(() => undefined),
			),
		),
		new Promise((done) => {
			timer = setTimeout(done, PROBE_WAIT_MS);
		}),
	]);
	if (timer) clearTimeout(timer);
	return true;
}

const watched = new WeakSet<HitchQuillClient>();
const SYNC_EVERY_MS = 60_000;

/**
 * From the first time the app uses a daemon: its servers get their saved
 * sign-ins now (a daemon that restarted has none), and renewed ones every
 * minute, as HitchQuill Code's MCP sync does.
 */
export function watchMcpTokens(
	context: HostContext,
	client: HitchQuillClient,
	log: (message: string) => void = () => undefined,
	/** Runs first each time: gives the daemon its configured servers. */
	servers?: () => Promise<unknown>,
): void {
	if (watched.has(client)) return;
	watched.add(client);
	let running = false;
	const run = () => {
		if (running) return;
		running = true;
		void (
			servers
				? servers().catch((error) =>
						log(
							`MCP servers: ${error instanceof Error ? error.message : String(error)}`,
						),
					)
				: Promise.resolve()
		)
			.then(() => syncMcpTokens(context, client))
			.catch((error) =>
				log(
					`MCP sign-ins: ${error instanceof Error ? error.message : String(error)}`,
				),
			)
			.finally(() => {
				running = false;
			});
	};
	run();
	setInterval(run, SYNC_EVERY_MS).unref?.();
}
