/**
 * The person's Library kept the same in every place they use HitchQuill
 * (docs/design/cloud-workspace.md, "Library, memory and settings"): their
 * memory, their own skills and their connector list go to the team server,
 * sealed there, and every other place applies them; the last change of each
 * item wins. A new cloud workspace starts empty, so it takes the computer's.
 *
 * Items:
 * - memory: `~/.hitchquill/MEMORY.md` and the learned memory file;
 * - skill: each folder under `~/.hitchquill/skills/` (its text files);
 * - connector: each of the person's own servers in `mcp.json`, with every
 *   env and header value taken out (sign-ins are never copied: each place
 *   signs in on its own, and a value already set here is kept), and
 *   `@team`, which of the team's connectors are on.
 * Custom agents are not synced: the daemon reads them per project only.
 *
 * Runs at launch, every two minutes, and soon after a Library change here.
 */
import { createHash } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { CATALOG_SERVER_PREFIX } from "@shell/edition";
import { hasWorkspaces, ownServer } from "./chat-copies.js";
import { refreshMcpServers } from "./connector-auth.js";
import { syncConnectors } from "./library-server.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export type ItemKind = "memory" | "skill" | "connector";
export type LibraryItem = {
	kind: ItemKind;
	name: string;
	content: string | null;
	deleted?: boolean;
	updatedAt: string;
};
type RemoteItem = LibraryItem & { updatedBy?: string };

// As the server keeps them (chat-copies.ts): a skill's files whole, so it
// works the same in every place.
const MAX_ITEM = 6 * 1024 * 1024;
const MAX_FILE = 4 * 1024 * 1024;
/** One request's items, in characters: under the server's 16 MB body. */
const MAX_BATCH_CHARS = 10 * 1024 * 1024;
const MAX_BATCH_ITEMS = 200;
const SKILL_NAME = /^[A-Za-z0-9._ -]{1,120}$/;
const NAME = /^[A-Za-z0-9._\- /@]{1,200}$/;
const TEAM = "@team";
const TEAM_ENABLED = "connectors.enabled";
const DELETED = "deleted";
/** Values that look like sign-ins are never sent. */
const SECRETISH = /token|secret|password|passwd|api[-_]?key|authorization/i;

export type SyncRoots = {
	/** Where `~/.hitchquill/MEMORY.md` and skills are (the daemon's home). */
	home: string;
	/** Where `mcp.json` and learned memory are (HITCHQUILL_STATE_HOME). */
	state: string;
	/** Where this place keeps what it last synced. */
	dataDir: string;
};

type SyncState = {
	lastPull?: string;
	items: Record<string, { hash: string; updatedAt: string }>;
	/** When the team connector list last changed here (it has no file). */
	team?: { hash: string; at: string };
};

const keyOf = (item: { kind: string; name: string }) =>
	`${item.kind}\u0000${item.name}`;
const hashOf = (content: string | null) =>
	content === null
		? DELETED
		: createHash("sha256").update(content).digest("hex");

// ---------- reading this place's items ----------

async function mtime(path: string): Promise<number | undefined> {
	return (await stat(path).catch(() => undefined))?.mtimeMs;
}

async function fileItem(
	kind: ItemKind,
	name: string,
	path: string,
): Promise<LibraryItem | undefined> {
	const at = await mtime(path);
	if (at === undefined) return undefined;
	const content = await readFile(path, "utf8").catch(() => undefined);
	if (content === undefined || content.length > MAX_ITEM) return undefined;
	return { kind, name, content, updatedAt: new Date(at).toISOString() };
}

async function skillFiles(
	root: string,
): Promise<{ files: Record<string, string>; at: number } | undefined> {
	const files: Record<string, string> = {};
	let size = 0;
	let at = 0;
	const walk = async (dir: string): Promise<boolean> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!(await walk(path))) return false;
				continue;
			}
			if (!entry.isFile()) continue;
			const info = await stat(path);
			if (info.size > MAX_FILE) continue;
			const text = await readFile(path, "utf8");
			if (text.includes("\u0000")) continue; // not text
			size += text.length;
			if (size > MAX_ITEM) return false;
			at = Math.max(at, info.mtimeMs);
			files[relative(root, path).split(sep).join("/")] = text;
		}
		return true;
	};
	if (!(await walk(root).catch(() => false))) return undefined;
	return { files, at };
}

/** A server's entry with nothing that signs in. */
export function withoutSignIns(
	server: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(server)) {
		if (key === "env" || key === "headers") {
			if (value && typeof value === "object" && !Array.isArray(value))
				out[key] = Object.fromEntries(
					Object.keys(value as Record<string, unknown>)
						.sort()
						.map((name) => [name, ""]),
				);
			continue;
		}
		if (SECRETISH.test(key) && typeof value === "string") continue;
		out[key] = value;
	}
	return out;
}

const sorted = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(sorted)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.keys(value as Record<string, unknown>)
						.sort()
						.map((key) => [
							key,
							sorted((value as Record<string, unknown>)[key]),
						]),
				)
			: value;

const mcpPath = (roots: SyncRoots) =>
	join(roots.state, ".hitchquill", "mcp.json");

async function readMcp(
	roots: SyncRoots,
): Promise<{ mcpServers?: Record<string, Record<string, unknown>> }> {
	try {
		const parsed = JSON.parse(await readFile(mcpPath(roots), "utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

export async function localItems(
	context: HostContext,
	roots: SyncRoots,
	state: SyncState = { items: {} },
): Promise<Map<string, LibraryItem>> {
	const items: LibraryItem[] = [];
	const own = await fileItem(
		"memory",
		"MEMORY.md",
		join(roots.home, ".hitchquill", "MEMORY.md"),
	);
	if (own) items.push(own);
	const learned = await fileItem(
		"memory",
		"learned-memory.json",
		join(roots.state, ".hitchquill", "learned-memory.json"),
	);
	if (learned) items.push(learned);
	const skillsDir = join(roots.home, ".hitchquill", "skills");
	for (const entry of await readdir(skillsDir, { withFileTypes: true }).catch(
		() => [],
	)) {
		if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue;
		const found = await skillFiles(join(skillsDir, entry.name));
		if (!found || !Object.keys(found.files).length) continue;
		items.push({
			kind: "skill",
			name: entry.name,
			content: JSON.stringify(sorted({ files: found.files })),
			updatedAt: new Date(found.at).toISOString(),
		});
	}
	const at = await mtime(mcpPath(roots));
	const mcp = await readMcp(roots);
	for (const [name, server] of Object.entries(mcp.mcpServers ?? {})) {
		if (name.startsWith(CATALOG_SERVER_PREFIX) || !NAME.test(name)) continue;
		if (!server || typeof server !== "object" || Array.isArray(server))
			continue;
		items.push({
			kind: "connector",
			name,
			content: JSON.stringify(sorted(withoutSignIns(server))),
			updatedAt: new Date(at ?? Date.now()).toISOString(),
		});
	}
	const team = context.settings.get<string[]>(TEAM_ENABLED);
	if (Array.isArray(team)) {
		const content = JSON.stringify([...team].sort());
		const hash = hashOf(content);
		// No file to date it: dated when it last changed here. A place that
		// never synced it takes the others' (its list is only the defaults).
		const at =
			state.team?.hash === hash
				? state.team.at
				: state.team
					? new Date().toISOString()
					: new Date(0).toISOString();
		state.team = { hash, at };
		items.push({ kind: "connector", name: TEAM, content, updatedAt: at });
	}
	return new Map(items.map((item) => [keyOf(item), item]));
}

// ---------- applying another place's items ----------

async function atomicWrite(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		await writeFile(temporary, content, "utf8");
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function applyItem(
	context: HostContext,
	roots: SyncRoots,
	item: RemoteItem,
): Promise<void> {
	const gone = item.deleted === true || item.content === null;
	if (item.kind === "memory") {
		const path =
			item.name === "MEMORY.md"
				? join(roots.home, ".hitchquill", "MEMORY.md")
				: item.name === "learned-memory.json"
					? join(roots.state, ".hitchquill", "learned-memory.json")
					: undefined;
		if (!path) return;
		if (gone) await rm(path, { force: true });
		else await atomicWrite(path, item.content as string);
		return;
	}
	if (item.kind === "skill") {
		if (!SKILL_NAME.test(item.name)) return;
		const root = join(roots.home, ".hitchquill", "skills", item.name);
		if (gone) {
			await rm(root, { recursive: true, force: true });
			return;
		}
		const { files } = JSON.parse(item.content as string) as {
			files?: Record<string, unknown>;
		};
		const safe = Object.entries(files ?? {}).filter(
			([path, text]) =>
				typeof text === "string" &&
				!isAbsolute(path) &&
				!normalize(path).startsWith("..") &&
				!path.split("/").includes(".."),
		);
		await rm(root, { recursive: true, force: true });
		for (const [path, text] of safe)
			await atomicWrite(join(root, path), text as string);
		return;
	}
	if (item.name === TEAM) {
		if (gone) return;
		const ids = JSON.parse(item.content as string);
		if (!Array.isArray(ids)) return;
		await context.settings.set(
			TEAM_ENABLED,
			ids.filter((id) => typeof id === "string"),
		);
		await syncConnectors(context).catch(() => undefined);
		refreshMcpServers();
		return;
	}
	if (item.name.startsWith(CATALOG_SERVER_PREFIX)) return;
	const mcp = await readMcp(roots);
	const servers = { ...(mcp.mcpServers ?? {}) };
	if (gone) delete servers[item.name];
	else {
		const next = JSON.parse(item.content as string) as Record<string, unknown>;
		const mine = servers[item.name] ?? {};
		// Values this place already has (its own sign-ins) stay.
		for (const field of ["env", "headers"] as const) {
			const theirs = next[field] as Record<string, unknown> | undefined;
			const ours = mine[field] as Record<string, unknown> | undefined;
			if (theirs && ours)
				for (const name of Object.keys(theirs))
					if (typeof ours[name] === "string" && ours[name])
						theirs[name] = ours[name];
		}
		for (const [key, value] of Object.entries(mine))
			if (SECRETISH.test(key) && typeof value === "string") next[key] = value;
		servers[item.name] = next;
	}
	await atomicWrite(
		mcpPath(roots),
		`${JSON.stringify({ ...mcp, mcpServers: servers }, null, 2)}\n`,
	);
	// The daemons here have it now, not at the next minute.
	refreshMcpServers();
}

// ---------- one sync ----------

const statePath = (roots: SyncRoots) =>
	join(roots.dataDir, "library-sync.json");

async function loadState(roots: SyncRoots): Promise<SyncState> {
	try {
		const parsed = JSON.parse(await readFile(statePath(roots), "utf8"));
		return {
			...(typeof parsed.lastPull === "string"
				? { lastPull: parsed.lastPull }
				: {}),
			items:
				parsed.items && typeof parsed.items === "object" ? parsed.items : {},
			...(parsed.team &&
			typeof parsed.team.hash === "string" &&
			typeof parsed.team.at === "string"
				? { team: { hash: parsed.team.hash, at: parsed.team.at } }
				: {}),
		};
	} catch {
		return { items: {} };
	}
}

const isItem = (value: unknown): value is RemoteItem => {
	const item = value as RemoteItem;
	return (
		Boolean(item) &&
		(item.kind === "memory" ||
			item.kind === "skill" ||
			item.kind === "connector") &&
		typeof item.name === "string" &&
		NAME.test(item.name) &&
		!item.name.includes("..") &&
		typeof item.updatedAt === "string" &&
		(item.content === null || typeof item.content === "string")
	);
};

/** Pulls, applies what is newer elsewhere, pushes what changed here. */
export async function syncOnce(
	context: HostContext,
	roots: SyncRoots,
): Promise<{ pulled: number; pushed: number }> {
	const state = await loadState(roots);
	const local = await localItems(context, roots, state);
	const from = context.cloud
		? "cloud"
		: (context.settings.get<string>("computerId") ?? "computer");
	const since = state.lastPull
		? `?since=${encodeURIComponent(state.lastPull)}`
		: "";
	const answer = await ownServer<{ items?: unknown[]; now?: string }>(
		context,
		`/v1/library-items${since}`,
	);
	let pulled = 0;
	const take = async (remote: RemoteItem) => {
		const key = keyOf(remote);
		const remoteHash = hashOf(remote.deleted ? null : remote.content);
		const here = local.get(key);
		const hereHash = here ? hashOf(here.content) : DELETED;
		const synced = state.items[key]?.hash ?? DELETED;
		if (remoteHash !== hereHash) {
			const changedHere = hereHash !== synced;
			// Unchanged there since this place last synced it (often this
			// place's own push): what changed here stands, deletions included.
			if (changedHere && remoteHash === synced) return;
			if (
				changedHere &&
				here &&
				here.updatedAt.localeCompare(remote.updatedAt) > 0
			)
				return; // this place's change is newer: it is pushed below
			await applyItem(context, roots, remote);
			pulled += 1;
		}
		state.items[key] = { hash: remoteHash, updatedAt: remote.updatedAt };
		if (remote.kind === "connector" && remote.name === TEAM && !remote.deleted)
			state.team = { hash: remoteHash, at: remote.updatedAt };
		if (remoteHash === DELETED) local.delete(key);
		else local.set(key, { ...remote, content: remote.content });
	};
	for (const remote of (answer.items ?? []).filter(isItem)) await take(remote);
	// What changed here since the last sync.
	const changes: LibraryItem[] = [];
	for (const key of new Set([...local.keys(), ...Object.keys(state.items)])) {
		const here = local.get(key);
		const hash = here ? hashOf(here.content) : DELETED;
		const synced = state.items[key]?.hash ?? DELETED;
		if (hash === synced) continue;
		if (here) changes.push(here);
		else {
			const [kind, name] = key.split("\u0000") as [ItemKind, string];
			changes.push({
				kind,
				name,
				content: null,
				deleted: true,
				updatedAt: new Date().toISOString(),
			});
		}
	}
	let pushed = 0;
	const batches: LibraryItem[][] = [];
	let size = 0;
	for (const change of changes) {
		const chars = change.content?.length ?? 0;
		const last = batches.at(-1);
		if (
			!last ||
			last.length >= MAX_BATCH_ITEMS ||
			(last.length && size + chars > MAX_BATCH_CHARS)
		) {
			batches.push([change]);
			size = chars;
		} else {
			last.push(change);
			size += chars;
		}
	}
	for (const batch of batches) {
		const result = await ownServer<{
			applied?: Array<{ kind: string; name: string }>;
			stale?: unknown[];
		}>(context, "/v1/library-items", {
			method: "PUT",
			body: { from, items: batch },
			timeoutMs: 60_000,
		});
		const applied = new Set((result.applied ?? []).map(keyOf));
		for (const change of batch) {
			const key = keyOf(change);
			if (!applied.has(key)) continue;
			state.items[key] = {
				hash: hashOf(change.deleted ? null : change.content),
				updatedAt: change.updatedAt,
			};
			pushed += 1;
		}
		// Changed somewhere else since: theirs is newer.
		for (const remote of (result.stale ?? []).filter(isItem)) {
			const key = keyOf(remote);
			delete state.items[key];
			const here = local.get(key);
			if (here) here.updatedAt = "";
			await take(remote);
		}
	}
	if (typeof answer.now === "string") state.lastPull = answer.now;
	await atomicWrite(statePath(roots), JSON.stringify(state));
	return { pulled, pushed };
}

// ---------- running it ----------

type Syncer = {
	roots: SyncRoots;
	running?: Promise<void>;
	again: boolean;
	nudge?: ReturnType<typeof setTimeout>;
	lastSync?: string;
	error?: string;
	on: boolean;
	log?: (message: string) => void;
};
const syncers = new WeakMap<HostContext, Syncer>();

async function runSync(context: HostContext, syncer: Syncer): Promise<void> {
	if (syncer.running) {
		syncer.again = true;
		return syncer.running;
	}
	syncer.running = (async () => {
		do {
			syncer.again = false;
			try {
				syncer.on = await hasWorkspaces(context);
				if (!syncer.on) break;
				const { pulled } = await syncOnce(context, syncer.roots);
				syncer.lastSync = new Date().toISOString();
				syncer.error = undefined;
				if (pulled) context.send("library", { refresh: ["memory", "skills"] });
			} catch (error) {
				syncer.error = error instanceof Error ? error.message : String(error);
				syncer.log?.(`[library sync] ${syncer.error}`);
			}
		} while (syncer.again);
	})().finally(() => {
		syncer.running = undefined;
	});
	return syncer.running;
}

/** Where this host's Library is, by default. */
export function defaultRoots(
	context: HostContext,
	env: NodeJS.ProcessEnv = process.env,
): SyncRoots {
	const home = env.HOME ?? homedir();
	return {
		home,
		state: env.HITCHQUILL_STATE_HOME ?? home,
		dataDir: context.dataDir ?? join(home, ".hitchquill"),
	};
}

/** Starts keeping the Library in step. Returns the stop. */
export function startLibrarySync(
	context: HostContext,
	options: {
		roots?: SyncRoots;
		everyMs?: number;
		firstMs?: number;
		log?: (message: string) => void;
	} = {},
): () => void {
	const syncer: Syncer = {
		roots: options.roots ?? defaultRoots(context),
		again: false,
		on: false,
		...(options.log ? { log: options.log } : {}),
	};
	syncers.set(context, syncer);
	const tick = () => void runSync(context, syncer);
	const first = setTimeout(tick, options.firstMs ?? 3_000);
	const every = setInterval(tick, options.everyMs ?? 2 * 60_000);
	(first as { unref?: () => void }).unref?.();
	(every as { unref?: () => void }).unref?.();
	return () => {
		clearTimeout(first);
		clearInterval(every);
		clearTimeout(syncer.nudge);
		syncers.delete(context);
	};
}

/** Something in the Library changed here: sync soon. */
export function nudgeLibrarySync(context: HostContext): void {
	const syncer = syncers.get(context);
	if (!syncer) return;
	clearTimeout(syncer.nudge);
	syncer.nudge = setTimeout(() => void runSync(context, syncer), 2_000);
	(syncer.nudge as { unref?: () => void }).unref?.();
}

/** Library requests that change what is synced. */
export const LIBRARY_WRITES = [
	"library.memorySetLearning",
	"library.memoryAccept",
	"library.memoryEdit",
	"library.memoryDismiss",
	"library.memoryForget",
	"library.memoryPromote",
	"library.memoryForgetAll",
	"library.createSkill",
	"library.setConnector",
	"library.addMcp",
];

/** The same handlers, each nudging the sync after it ran. */
export function nudgingLibraryWrites(handlers: Handlers): Handlers {
	const out: Handlers = { ...handlers };
	for (const kind of LIBRARY_WRITES) {
		const entry = handlers[kind];
		if (!entry) continue;
		out[kind] = {
			check: entry.check,
			run: async (params, context) => {
				const result = await entry.run(params, context);
				nudgeLibrarySync(context);
				return result;
			},
		};
	}
	return out;
}

function statusOf(context: HostContext) {
	const syncer = syncers.get(context);
	return {
		on: syncer?.on ?? false,
		...(syncer?.lastSync ? { lastSync: syncer.lastSync } : {}),
		...(syncer?.error ? { error: syncer.error } : {}),
	};
}

export const librarySyncHandlers: Handlers = {
	"library.syncStatus": handler(
		() => ({}),
		async (_params, context) => statusOf(context),
	),
	/** Syncs now (a "Sync now" control), and says how it went. */
	"library.syncNow": handler(
		() => ({}),
		async (_params, context) => {
			const syncer = syncers.get(context);
			if (syncer) await runSync(context, syncer);
			return statusOf(context);
		},
	),
};
