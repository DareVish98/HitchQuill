/**
 * The team's HitchQuill server, for what the Library shows from it: who the
 * person is (and whether they are an admin), the connector catalog, and their
 * feedback. The sign-in is the daemon's (artifact/signIn); its token reaches
 * the app through the daemon's credential notice and stays in this process,
 * never in the page. With no server set up, none of this is asked for.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CredentialKey } from "@shell/credentialBroker";
import {
	applyCatalogToMcpConfig,
	type CatalogEntry,
	initialEnabled,
	parseCatalog,
} from "@shell/edition";
import { accountService } from "./account.js";
import { errorText, serverUrl } from "./library-common.js";
import type { HostContext } from "./types.js";

/** The app's account service: the sign-in, its token and who is signed in. */
const account = (context: HostContext) => accountService(context);

const state: { catalog: CatalogEntry[]; error?: string } = { catalog: [] };

async function token(context: HostContext): Promise<string | undefined> {
	const service = await account(context);
	return (
		(await service.broker
			.text(CredentialKey.artifactServerToken)
			.catch(() => undefined)) ?? undefined
	);
}

export async function signedIn(context: HostContext): Promise<boolean> {
	if (!(await serverUrl(context))) return false;
	const on = await (await account(context)).signedIn();
	if (!on) state.catalog = [];
	return on;
}

/** A request to the server with the person's sign-in. */
export async function serverFetch<T>(
	context: HostContext,
	path: string,
	init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
	const base = await serverUrl(context);
	if (!base) throw new Error("No HitchQuill server is set up");
	const bearer = await token(context);
	if (!bearer) throw new Error("Sign in to HitchQuill first");
	const response = await fetch(`${base}${path}`, {
		method: init.method ?? "GET",
		headers: {
			authorization: `Bearer ${bearer}`,
			accept: "application/json",
			...(init.body === undefined
				? {}
				: { "content-type": "application/json" }),
		},
		...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		redirect: "manual",
		signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
	});
	const body = await response.text();
	if (!response.ok) {
		const error = new Error(`HTTP ${response.status}`);
		Object.assign(error, { status: response.status, body });
		throw error;
	}
	return (body ? JSON.parse(body) : {}) as T;
}

/** Whether the signed-in person is one of the workspace's admins, as the
 * team server last said. */
export async function isAdmin(context: HostContext): Promise<boolean> {
	if (!(await signedIn(context))) return false;
	return (await account(context)).identity().admin === true;
}

/** Starts the browser sign-in (the account service opens the browser). */
export async function startSignIn(context: HostContext): Promise<void> {
	await (await account(context)).signIn();
}

export async function signOut(context: HostContext): Promise<void> {
	await (await account(context)).signOut();
	state.catalog = [];
}

const ENABLED = "connectors.enabled";
const SEEN = "connectors.seen";

/** The team's connectors with each one's on/off. */
export async function catalog(context: HostContext): Promise<{
	signedIn: boolean;
	entries: Array<CatalogEntry & { enabled: boolean }>;
	error?: string;
}> {
	const on = await signedIn(context);
	if (!on) return { signedIn: false, entries: [] };
	try {
		state.catalog = parseCatalog(await serverFetch(context, "/v1/mcp-servers"));
		state.error = undefined;
		const next = initialEnabled(
			state.catalog,
			context.settings.get<string[]>(ENABLED),
			context.settings.get<string[]>(SEEN) ?? [],
		);
		await context.settings.set(ENABLED, next.enabled);
		await context.settings.set(SEEN, next.seen);
		await syncConnectors(context);
	} catch (error) {
		state.error =
			(error as { status?: number }).status === 403
				? "Sign in again to load your team's connectors."
				: `Couldn't load connectors. ${errorText(error)}`;
	}
	const enabled = new Set(context.settings.get<string[]>(ENABLED) ?? []);
	return {
		signedIn: true,
		entries: state.catalog.map((entry) => ({
			...entry,
			enabled: enabled.has(entry.id),
		})),
		...(state.error ? { error: state.error } : {}),
	};
}

/** How often the team's connector list is fetched again in the background. */
export const CATALOG_REFRESH_MS = 5 * 60_000;
let catalogRefreshedAt = 0;

/** Keeps the team's switched-on connectors in the MCP config without the
 * Connectors page being open: another program (an older HitchQuill window,
 * an editor) can rewrite that file without them, and the agents then drop
 * those servers. At most every few minutes; a failure waits for the next. */
export async function keepConnectors(
	context: HostContext,
	now = Date.now(),
): Promise<void> {
	if (now - catalogRefreshedAt < CATALOG_REFRESH_MS) return;
	catalogRefreshedAt = now;
	await catalog(context).catch(() => undefined);
}

/** One of the team's connectors, as last listed. */
export function catalogEntry(id: string): CatalogEntry | undefined {
	return state.catalog.find((entry) => entry.id === id);
}

export async function setConnector(
	context: HostContext,
	id: string,
	on: boolean,
): Promise<boolean> {
	if (!state.catalog.some((entry) => entry.id === id)) return false;
	const enabled = new Set(context.settings.get<string[]>(ENABLED) ?? []);
	if (on) enabled.add(id);
	else enabled.delete(id);
	await context.settings.set(ENABLED, [...enabled]);
	await syncConnectors(context);
	return true;
}

/** Where the daemon reads the person's MCP servers. */
export function mcpConfigPath(context?: { stateHome?: string }): string {
	return join(
		context?.stateHome ?? process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"mcp.json",
	);
}

/** Writes the switched-on catalog servers into the MCP config, leaving the
 * person's own servers alone. */
export async function syncConnectors(context: HostContext): Promise<void> {
	const enabled = new Set(context.settings.get<string[]>(ENABLED) ?? []);
	const path = mcpConfigPath(context);
	let existing: { mcpServers?: Record<string, Record<string, unknown>> } = {};
	try {
		existing = JSON.parse(await readFile(path, "utf8"));
	} catch {
		// A missing file starts empty.
	}
	const next = applyCatalogToMcpConfig(existing, state.catalog, enabled);
	if (JSON.stringify(next) === JSON.stringify(existing)) return;
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** The server sign-in's token, for clients the app makes of its own. */
export const serverToken = token;
