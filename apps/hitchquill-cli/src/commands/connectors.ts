import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import {
	type CommandIo,
	CommandUsageError,
	clip,
	requireArg,
	table,
} from "./io.js";

/** The connector catalog is kept by admins in the control plane; people only
 * switch entries on or off. These types and helpers match the app's
 * `edition.ts`, so the CLI writes the same `~/.hitchquill/mcp.json` entries. */
export type CatalogEntry = {
	id: string;
	kind: "mcp" | "skill";
	name: string;
	description: string;
	url?: string;
	command?: string;
	args?: string[];
	authType: "none" | "oauth" | "token" | "databricks";
	tokenHeader?: string;
	defaultEnabled: boolean;
};

export const CATALOG_SERVER_PREFIX = "catalog-";
// An organisation build bakes its server in (scripts/bundle-cli.mjs).
const DEFAULT_SERVER_URL =
	process.env.HITCHQUILL_BUILD_SERVER_URL || "http://localhost:4310";

export function parseCatalog(value: unknown): CatalogEntry[] {
	if (!Array.isArray(value)) return [];
	const entries: CatalogEntry[] = [];
	for (const raw of value as Array<Record<string, unknown>>) {
		if (typeof raw?.id !== "string" || !/^[A-Za-z0-9._-]+$/.test(raw.id))
			continue;
		const url = typeof raw.url === "string" ? raw.url : undefined;
		const command = typeof raw.command === "string" ? raw.command : undefined;
		if (!url && !command) continue;
		entries.push({
			id: raw.id,
			kind: raw.kind === "skill" ? "skill" : "mcp",
			name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
			description: typeof raw.description === "string" ? raw.description : "",
			...(url ? { url } : {}),
			...(command ? { command } : {}),
			...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
			authType:
				raw.authType === "oauth" ||
				raw.authType === "token" ||
				raw.authType === "databricks"
					? raw.authType
					: "none",
			...(typeof raw.tokenHeader === "string" &&
			/^[A-Za-z0-9-]{1,64}$/.test(raw.tokenHeader)
				? { tokenHeader: raw.tokenHeader }
				: {}),
			defaultEnabled: raw.defaultEnabled === true,
		});
	}
	return entries.sort((a, b) => a.name.localeCompare(b.name));
}

type McpConfig = { mcpServers?: Record<string, Record<string, unknown>> };

function serverUrlKey(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname}`
			.replace(/\/+$/, "")
			.replace(/\/v\d+$/, "")
			.toLowerCase();
	} catch {
		return url.toLowerCase();
	}
}

/** Catalog servers are written under a reserved id; everything else in the
 * file is the user's and is left alone. */
export function applyCatalogToMcpConfig(
	existing: McpConfig,
	catalog: readonly CatalogEntry[],
	enabled: ReadonlySet<string>,
): McpConfig {
	const servers = { ...(existing.mcpServers ?? {}) };
	for (const id of Object.keys(servers))
		if (id.startsWith(CATALOG_SERVER_PREFIX)) delete servers[id];
	const ownUrls = new Set(
		Object.values(servers)
			.map((server) => server.url)
			.filter((url): url is string => typeof url === "string")
			.map(serverUrlKey),
	);
	for (const entry of catalog) {
		if (entry.kind !== "mcp" || !enabled.has(entry.id)) continue;
		if (entry.url && ownUrls.has(serverUrlKey(entry.url))) continue;
		servers[`${CATALOG_SERVER_PREFIX}${entry.id}`] = entry.url
			? {
					url: entry.url,
					...(entry.authType === "token" && entry.tokenHeader
						? { tokenHeader: entry.tokenHeader }
						: {}),
				}
			: { command: entry.command, args: entry.args ?? [] };
	}
	return { ...existing, mcpServers: servers };
}

/** Entries on by default switch on the first time the catalog is seen. */
export function initialEnabled(
	catalog: readonly CatalogEntry[],
	stored: readonly string[] | undefined,
	seen: readonly string[],
): { enabled: string[]; seen: string[] } {
	const enabled = new Set(stored ?? []);
	const known = new Set(seen);
	for (const entry of catalog)
		if (!known.has(entry.id) && entry.defaultEnabled) enabled.add(entry.id);
	return {
		enabled: [...enabled].filter((id) => catalog.some((e) => e.id === id)),
		seen: [...new Set([...seen, ...catalog.map((entry) => entry.id)])],
	};
}

type State = {
	catalog: CatalogEntry[];
	enabled: string[];
	seen: string[];
	fetchedAt?: string;
};

function stateHome(env: NodeJS.ProcessEnv): string {
	return join(env.HITCHQUILL_STATE_HOME ?? homedir(), ".hitchquill");
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
			mode: 0o600,
		});
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

function serverBase(env: NodeJS.ProcessEnv): string {
	const url = (env.HITCHQUILL_API_URL ?? DEFAULT_SERVER_URL).replace(/\/$/, "");
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" && parsed.hostname !== "localhost")
		throw new CommandUsageError("HITCHQUILL_API_URL must be https");
	return url;
}

/** Reads the catalog from the control plane when a token is available, else
 * uses the copy from the last time it was read. */
export async function loadState(
	io: CommandIo,
	fetcher: typeof fetch = fetch,
): Promise<State> {
	const path = join(stateHome(io.env), "connectors.json");
	const saved = await readJson<Partial<State>>(path, {});
	let state: State = {
		catalog: saved.catalog ?? [],
		enabled: saved.enabled ?? [],
		seen: saved.seen ?? [],
		fetchedAt: saved.fetchedAt,
	};
	const token = io.env.HITCHQUILL_API_TOKEN;
	if (token) {
		const response = await fetcher(`${serverBase(io.env)}/v1/mcp-servers`, {
			headers: { authorization: `Bearer ${token}`, accept: "application/json" },
			redirect: "manual",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok)
			throw new Error(
				response.status === 403 || response.status === 401
					? "The connector catalog needs a fresh sign-in (HITCHQUILL_API_TOKEN was refused)."
					: `Couldn't load the connector catalog (HTTP ${response.status}).`,
			);
		const catalog = parseCatalog(await response.json());
		const next = initialEnabled(catalog, state.enabled, state.seen);
		state = {
			catalog,
			...next,
			fetchedAt: new Date().toISOString(),
		};
		await writeJson(path, state);
		await applyState(io, state);
	} else if (state.catalog.length === 0) {
		throw new CommandUsageError(
			"No connector catalog yet. Set HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN (the catalog is kept by your admins) and run again.",
		);
	}
	return state;
}

/** Writes the enabled servers into the user's MCP config. */
async function applyState(io: CommandIo, state: State): Promise<void> {
	const path = join(stateHome(io.env), "mcp.json");
	const existing = await readJson<McpConfig>(path, {});
	const next = applyCatalogToMcpConfig(
		existing,
		state.catalog,
		new Set(state.enabled),
	);
	if (JSON.stringify(next) !== JSON.stringify(existing))
		await writeJson(path, next);
}

export function findConnector(
	catalog: readonly CatalogEntry[],
	name: string,
): CatalogEntry {
	const wanted = name.toLowerCase();
	const found =
		catalog.find((entry) => entry.id.toLowerCase() === wanted) ??
		catalog.find((entry) => entry.name.toLowerCase() === wanted);
	if (!found)
		throw new CommandUsageError(
			`no connector "${name}" (see: hqai connectors list)`,
		);
	return found;
}

export async function setConnector(
	io: CommandIo,
	state: State,
	id: string,
	on: boolean,
): Promise<State> {
	const enabled = new Set(state.enabled);
	if (on) enabled.add(id);
	else enabled.delete(id);
	const next = { ...state, enabled: [...enabled] };
	await writeJson(join(stateHome(io.env), "connectors.json"), next);
	await applyState(io, next);
	return next;
}

const SIGN_IN_NOTE: Record<CatalogEntry["authType"], string> = {
	none: "needs no sign-in",
	oauth: "signs in with its provider in the browser",
	token: "uses an access token your admin issues",
	databricks: "signs in with Databricks",
};

export async function connectorsCommand(
	client: HitchQuillClient,
	args: string[],
	io: CommandIo,
	openBrowser: (url: string) => Promise<boolean>,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "sign-in" && !args[1]) {
		// HitchQuill's own sign-in, which is what lets the catalog be read.
		const result = await client.signInArtifacts();
		const opened = await openBrowser(result.authorizeUrl);
		io.emit(
			{ authorizeUrl: result.authorizeUrl, opened },
			opened
				? "Opened your browser to sign in to HitchQuill."
				: `Open this address to sign in to HitchQuill:\n${result.authorizeUrl}`,
		);
		return 0;
	}
	const state = await loadState(io);
	if (action === "list") {
		const enabled = new Set(state.enabled);
		const rows = state.catalog.map((entry) => ({
			...entry,
			enabled: enabled.has(entry.id),
		}));
		io.emit(
			{ connectors: rows, fetchedAt: state.fetchedAt },
			rows.length
				? table([
						["ID", "NAME", "KIND", "STATE", "SIGN-IN", "DESCRIPTION"],
						...rows.map((row) => [
							row.id,
							row.name,
							row.kind === "skill" ? "skill" : "connector",
							row.enabled ? "on" : "off",
							row.authType,
							clip(row.description),
						]),
					])
				: "The catalog is empty.",
		);
		return 0;
	}
	const entry = findConnector(
		state.catalog,
		requireArg(args.slice(1).join(" ") || undefined, "connector name"),
	);
	if (action === "enable" || action === "disable") {
		const on = action === "enable";
		await setConnector(io, state, entry.id, on);
		io.emit(
			{ id: entry.id, enabled: on },
			`${entry.name}: ${on ? "on" : "off"}${
				on && entry.authType !== "none"
					? ` (${SIGN_IN_NOTE[entry.authType]}; run: hqai connectors sign-in ${entry.id})`
					: ""
			}`,
		);
		return 0;
	}
	if (action === "sign-in") {
		if (entry.authType === "none") {
			io.emit(
				{ id: entry.id, signIn: false },
				`${entry.name} needs no sign-in.`,
			);
			return 0;
		}
		if (entry.authType === "token") {
			io.emit(
				{ id: entry.id, signIn: false, authType: "token" },
				`${entry.name} uses an access token your admin issues; paste it in the HitchQuill app (Library, Connectors).`,
			);
			return 1;
		}
		// The provider's consent and the token it issues are kept in the app's
		// secret storage; the CLI has no copy of that flow yet.
		io.emit(
			{ id: entry.id, signIn: false, authType: entry.authType },
			`${entry.name} ${SIGN_IN_NOTE[entry.authType]}. The CLI can't complete that sign-in yet; do it once in the HitchQuill app (Library, Connectors). Run "hqai connectors sign-in" with no name to sign in to HitchQuill itself.`,
		);
		return 1;
	}
	throw new CommandUsageError(`unknown connectors action: ${action}`);
}
