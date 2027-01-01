/**
 * The workspace screen's requests: the chat list of every city (a city is a
 * repository; Personal holds the chats that belong to no project), the chat
 * folders each city keeps, pins, renames, deletes, forks, exports and the
 * folders the app works in. A chat's own transcript and runs are chat.ts's.
 *
 * Listing never starts a daemon for a city that is not running: its saved
 * chats are read from its session file instead, as HitchQuill Code does. The
 * home folder's daemon is the app's own and always asked.
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type ChatFolder,
	createChatFolder,
	deleteChatFolder,
	moveChatFolder,
	moveChatSession,
	readChatFolders,
	renameChatFolder,
} from "@shell/chatFolders";
import { type CityLook, cityLook, PERSONAL_CITY } from "@shell/cityIdentity";
import { listCities, type RepoCity } from "@shell/repoCities";
import { linkOf } from "./chat-sync.js";
import { flag, id, list, optionalId, RequestError, text } from "./check.js";
import { movedChats } from "./moved-chats.js";
import { withProjectLook } from "./project-looks.js";
import { refuseOnComputer } from "./remote.js";
import { type Handlers, type HostContext, handler } from "./types.js";

const PINNED = "workspace.pinned";
const ARCHIVED = "workspace.archived";
/** The chat folders whose chats archive themselves, and how long a chat
 * there stays in the list with nothing new in it. Chats from Slack never
 * show in the list (0: archived at once, running or not); they are in
 * Archived, and a message in Slack carries the same chat on, with all it
 * knew. A scheduled task's runs stay a week. */
export const AUTO_ARCHIVE_FOLDERS: Record<string, number> = {
	"From Slack": 0,
	"Scheduled tasks": 7 * 86_400_000,
};
const DISMISSED = "workspace.dismissed";
const ADDED = "folders";
/** Chats read per folder; past this the city says there are more. */
const PER_FOLDER = 2000;
/** The most chats the daemon lists in one request. */
const PAGE = 1000;
/** Folders of one city read for chats (a repository's worktrees). */
const ROOTS_PER_CITY = 8;
const CITIES_TTL = 10_000;

/** A city as the page sees it. `folder` is where its new chats start. */
export type WorkspaceCity = {
	key: string;
	name: string;
	accent: string;
	personal: boolean;
	folder: string;
	/** Its HitchQuill runs now (otherwise its chats come from the last save). */
	live: boolean;
	/** Its chats are encrypted at rest and its HitchQuill is not running. */
	locked?: boolean;
	/** Folders of it that hold more chats than were listed. */
	more: number;
	/** Added in the app (so it can be removed again). */
	added?: boolean;
};

export type WorkspaceChat = {
	id: string;
	sessionId: string;
	title: string;
	city: string;
	/** The folder whose daemon holds it. */
	folder: string;
	status: string;
	ask?: string;
	error?: string;
	needsAction?: boolean;
	activityAt: string;
	updatedAt: string;
	createdAt: string;
	parentSessionId?: string;
	sideChat?: boolean;
	folderId?: string;
	preview?: string;
	pendingApprovals?: number;
	/** Carried on in another place (handoff.ts): read-only here. */
	movedTo?: { name: string; sessionId: string };
	/** Cloud: the computer's chat this one carries on (chat-sync.ts). */
	origin?: { computerId: string; sessionId: string };
};

export type WorkspaceFolder = {
	id: string;
	name: string;
	parentId?: string;
	city: string;
};

export type WorkspaceList = {
	cities: WorkspaceCity[];
	chats: WorkspaceChat[];
	folders: WorkspaceFolder[];
	pinned: string[];
	/** Out of the list until something new happens in them. */
	archived: string[];
	connection: "connected" | "disconnected";
	detail?: string;
};

/** The folders (and their subfolders) whose chats archive themselves, each
 * with how long its chats stay listed when quiet. */
export function autoArchiveFolderIds(
	folders: Array<{ id: string; name: string; parentId?: string }>,
): Map<string, number> {
	const out = new Map<string, number>();
	for (const folder of folders) {
		const name = folder.name.trim();
		if (Object.hasOwn(AUTO_ARCHIVE_FOLDERS, name))
			out.set(folder.id, AUTO_ARCHIVE_FOLDERS[name] as number);
	}
	let grew = true;
	while (grew) {
		grew = false;
		for (const folder of folders) {
			const parent = folder.parentId ? out.get(folder.parentId) : undefined;
			if (parent !== undefined && !out.has(folder.id)) {
				out.set(folder.id, parent);
				grew = true;
			}
		}
	}
	return out;
}

/**
 * Which chats are archived now: the ones archived at or after their last
 * activity (something new brings a chat back), and, in the folders chats
 * started for you go to, the ones quiet for their folder's time that are not
 * running or waiting on you. Returns the record to keep, and whether it
 * changed.
 */
export function archivedNow(
	record: Record<string, string>,
	chats: Array<{
		id: string;
		updatedAt: string;
		activityAt?: string;
		status: string;
		folderId?: string;
		city: string;
	}>,
	autoFolders: Map<string, Map<string, number>>,
	now = Date.now(),
): { record: Record<string, string>; changed: boolean } {
	const next: Record<string, string> = {};
	let changed = false;
	const listed = new Set(chats.map((chat) => chat.id));
	for (const chat of chats) {
		const at = record[chat.id];
		const last = Date.parse(chat.activityAt ?? chat.updatedAt) || 0;
		const after = chat.folderId
			? autoFolders.get(chat.city)?.get(chat.folderId)
			: undefined;
		// Kept out of the list whatever happens in it.
		if (after === 0) {
			next[chat.id] = at ?? new Date(now).toISOString();
			if (!at) changed = true;
			continue;
		}
		if (at) {
			if (Date.parse(at) >= last) next[chat.id] = at;
			else changed = true;
			continue;
		}
		const idle = !["running", "waiting_approval", "needs_input"].includes(
			chat.status,
		);
		if (after !== undefined && now - last >= after && idle) {
			next[chat.id] = new Date(now).toISOString();
			changed = true;
		}
	}
	// A chat that is not listed right now (its computer is off) keeps its mark.
	for (const [id, at] of Object.entries(record))
		if (!listed.has(id) && !(id in next)) next[id] = at;
	return { record: next, changed };
}

/** A city with the folders the app may use in it. */
export type CityPlace = {
	key: string;
	name: string;
	accent: string;
	personal: boolean;
	/** Where its chat folders are kept and its new chats start. */
	primary: string;
	roots: string[];
	live: string[];
	/** Its look and what it is, worked out from its files (or sent from a
	 * place that has them: project-looks.ts). */
	look?: CityLook;
	summary?: string;
};

/** A summary as a daemon or a session file gives it. */
export type SummaryLike = {
	id: string;
	title?: string;
	createdAt?: string;
	updatedAt?: string;
	/** Its newest message or run start or end (the daemon's list). */
	activityAt?: string;
	/** Its saved runs include one that has not finished. */
	isRunning?: boolean;
	/** The daemon is running a turn of it now (newer daemons). */
	runningHere?: boolean;
	parentSessionId?: string;
	sideChat?: boolean;
};

export type RunLike = {
	identity: { threadId: string; legacySessionId?: string; kind: string };
	status: string;
	updatedAt: string;
	error?: string;
};

export type ApprovalLike = {
	sessionId: string;
	reason: string;
	command?: string;
	args?: string[];
};

/** Each host's cities, kept apart so two hosts in one process (the tests'
 * cloud and computer) never see each other's folders. */
let cachedCities = new WeakMap<
	HostContext,
	{ at: number; list: CityPlace[] }
>();

/** Forgets the cities, so the next list reads the folders again. */
export function forgetCities(): void {
	cachedCities = new WeakMap();
}

/**
 * The app's folders grouped into cities: the home folder is Personal, every
 * other folder joins its repository's city. Only folders the app may use
 * (context.folders()) are kept.
 */
export function placeCities(
	folders: ReadonlyArray<{ path: string; name: string; home: boolean }>,
	repo: readonly RepoCity[],
): CityPlace[] {
	const home = folders.find((folder) => folder.home);
	const allowed = new Set(folders.map((folder) => folder.path));
	const personal = repo.find((city) => city.key === PERSONAL_CITY);
	const homePath = home?.path ?? "";
	const out: CityPlace[] = [
		{
			key: PERSONAL_CITY,
			name: "Personal",
			accent:
				personal?.look.palette.accent ??
				cityLook(PERSONAL_CITY, undefined).palette.accent,
			personal: true,
			primary: homePath,
			roots: homePath ? [homePath] : [],
			live: homePath ? [homePath] : [],
		},
	];
	// The repository cities' own Personal (the system's home) folds into the
	// app's Personal: the app has one place for chats with no project.
	const placed = new Set([homePath, ...(personal?.roots ?? [])]);
	for (const city of repo) {
		if (city.key === PERSONAL_CITY) continue;
		const roots = city.roots.filter(
			(root) => allowed.has(root) && !placed.has(root),
		);
		if (!roots.length) continue;
		for (const root of roots) placed.add(root);
		out.push({
			key: city.key,
			name: city.name,
			accent: city.look.palette.accent,
			personal: false,
			primary: roots.includes(city.primary) ? city.primary : roots[0],
			roots,
			live: city.live.filter((root) => roots.includes(root)),
			look: city.look,
			...(city.summary ? { summary: city.summary } : {}),
		});
	}
	// A folder the cities did not cover (added a moment ago) is a city of its own.
	for (const folder of folders)
		if (!placed.has(folder.path)) {
			placed.add(folder.path);
			out.push({
				key: `folder:${folder.path}`,
				name: folder.name,
				accent: cityLook(`folder:${folder.path}`, undefined).palette.accent,
				personal: false,
				primary: folder.path,
				roots: [folder.path],
				live: [],
			});
		}
	return out;
}

async function cities(
	context: HostContext,
	fresh = false,
): Promise<CityPlace[]> {
	const cached = cachedCities.get(context);
	if (!fresh && cached && Date.now() - cached.at < CITIES_TTL)
		return cached.list;
	const folders = await context.folders();
	const repo = await listCities({
		roots: folders.map((folder) => folder.path),
	}).catch(() => [] as RepoCity[]);
	const list = placeCities(
		folders,
		repo.map((city) => withProjectLook(context, city)),
	);
	cachedCities.set(context, { at: Date.now(), list });
	return list;
}

/** Every project here, with its folders (store-sync.ts). */
export const cityPlaces = cities;

async function cityByKey(context: HostContext, key: string) {
	const city = (await cities(context)).find((item) => item.key === key);
	if (!city) throw new RequestError("That project is not one of the app's");
	return city;
}

/** Up to PER_FOLDER of a folder's chats, a page at a time: the daemon lists
 * at most PAGE in one request and refuses a larger limit. */
export async function allSummaries<T>(client: {
	listSessionSummaries(params: { limit: number; offset: number }): Promise<T[]>;
}): Promise<T[]> {
	const out: T[] = [];
	for (let offset = 0; offset < PER_FOLDER; offset += PAGE) {
		const page = await client.listSessionSummaries({
			limit: Math.min(PAGE, PER_FOLDER - offset),
			offset,
		});
		out.push(...page);
		if (page.length < PAGE) break;
	}
	return out;
}

/** Chats as a session index lists them, in the list's shape. */
function savedSummaries(values: unknown[]): SummaryLike[] {
	return values
		.filter(
			(value): value is Record<string, unknown> =>
				!!value &&
				typeof value === "object" &&
				typeof (value as { id?: unknown }).id === "string" &&
				// Sub-agent runs and compactions are not chats of their own.
				!/^(subagent|compaction):/.test(String((value as { id: string }).id)),
		)
		.map((value) => ({
			id: String(value.id),
			...(typeof value.title === "string" ? { title: value.title } : {}),
			...(typeof value.createdAt === "string"
				? { createdAt: value.createdAt }
				: {}),
			...(typeof value.updatedAt === "string"
				? { updatedAt: value.updatedAt }
				: {}),
			...(typeof value.parentSessionId === "string"
				? { parentSessionId: value.parentSessionId }
				: {}),
			...(value.sideChat === true ? { sideChat: true } : {}),
		}));
}

/** The chats a folder's session file holds, when its daemon is not running. */
export async function readSavedChats(
	root: string,
): Promise<SummaryLike[] | "encrypted" | undefined> {
	// The store today: one file per chat and an index of them all, readable
	// even when the chats themselves are encrypted. A sessions.json beside it
	// is what an older version left, and lists only the chats it had then.
	try {
		const index = JSON.parse(
			await readFile(
				join(root, ".hitchquill", "sessions", "index.json"),
				"utf8",
			),
		) as { entries?: unknown };
		if (index?.entries && typeof index.entries === "object")
			return savedSummaries(Object.values(index.entries));
	} catch {
		// No index: an older store, read below.
	}
	try {
		const parsed = JSON.parse(
			await readFile(join(root, ".hitchquill", "sessions.json"), "utf8"),
		) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object") return undefined;
		if (
			/^(hitchquill|tandem)-encrypted-session-store$/.test(
				String((parsed as { format?: unknown }).format),
			)
		)
			return "encrypted";
		// The index is `{ version, sessions: { id: chat } }`; older ones were flat.
		const sessions =
			parsed.sessions && typeof parsed.sessions === "object"
				? (parsed.sessions as Record<string, unknown>)
				: parsed;
		return savedSummaries(Object.values(sessions));
	} catch {
		return undefined;
	}
}

/** "Approve: pnpm test" for an approval, as the chat list shows it. */
export function approvalAsk(approval: ApprovalLike): string {
	const command = [approval.command, ...(approval.args ?? [])]
		.filter(Boolean)
		.join(" ");
	return command ? `Approve: ${command}` : approval.reason;
}

/** How long a run the daemon no longer runs may still say "running". */
export const STALE_RUN_MS = 10 * 60_000;

/**
 * What one chat is doing, from the approvals its daemon waits on and its
 * newest run: waiting on you, running, failed (until dismissed), done or idle.
 */
export function chatStatus(
	summary: SummaryLike,
	approvals: readonly ApprovalLike[],
	latest: RunLike | undefined,
	dismissedAt: string | undefined,
	now = Date.now(),
): Pick<WorkspaceChat, "status" | "ask" | "error" | "needsAction"> {
	const waiting = approvals.filter((item) => item.sessionId === summary.id);
	if (waiting.length)
		return { status: "waiting_approval", ask: approvalAsk(waiting[0]) };
	const status = latest?.status;
	if (status === "waiting")
		return { status: "needs_input", ask: "Asked you a question" };
	if (status === "running" || status === "queued" || status === "recovering") {
		// A run that never wrote its end (the app quit, the daemon died) says
		// "running" for ever. When the daemon says nothing runs in this chat
		// and the run has not moved for a while, it is not running.
		// A run copied from another place mid-turn is saved as unfinished here
		// too, so "saved as running" is not enough: what counts is the daemon
		// running it (newer daemons say; older ones only have the saved runs).
		const quiet = now - Date.parse(latest?.updatedAt ?? "") > STALE_RUN_MS;
		const here = summary.runningHere ?? summary.isRunning;
		if (here === false && quiet) return { status: "idle" };
		return { status: "running" };
	}
	if (summary.runningHere ?? summary.isRunning) return { status: "running" };
	if (status === "failed") {
		const dismissed =
			dismissedAt !== undefined &&
			Date.parse(dismissedAt) >= Date.parse(latest?.updatedAt ?? "");
		return {
			status: "failed",
			...(latest?.error ? { error: latest.error } : {}),
			...(dismissed ? {} : { needsAction: true }),
		};
	}
	if (status === "completed") return { status: "completed" };
	return { status: "idle" };
}

/** Each chat's newest primary run. */
export function latestRuns(runs: readonly RunLike[]): Map<string, RunLike> {
	const out = new Map<string, RunLike>();
	for (const run of runs) {
		if (run.identity.kind !== "primary") continue;
		const key = run.identity.legacySessionId ?? run.identity.threadId;
		const seen = out.get(key);
		if (!seen || Date.parse(run.updatedAt) > Date.parse(seen.updatedAt))
			out.set(key, run);
	}
	return out;
}

/**
 * The ids an orchestration owns (its parent and every step under it): they
 * live on the Orchestrations screen, not in the chat list.
 */
export function orchestrationIds(
	folders: readonly ChatFolder[],
	membership: Readonly<Record<string, string>>,
	summaries: readonly SummaryLike[],
): Set<string> {
	const orchestrationFolders = new Set(
		folders
			.filter((folder) => folder.kind === "orchestration")
			.map((folder) => folder.id),
	);
	const owned = new Set<string>();
	for (const folder of folders)
		if (folder.kind === "orchestration" && folder.parentSessionId)
			owned.add(folder.parentSessionId);
	for (const [sessionId, folderId] of Object.entries(membership))
		if (orchestrationFolders.has(folderId)) owned.add(sessionId);
	for (let size = -1; size !== owned.size; ) {
		size = owned.size;
		for (const summary of summaries)
			if (
				summary.parentSessionId &&
				!summary.sideChat &&
				owned.has(summary.parentSessionId)
			)
				owned.add(summary.id);
	}
	return owned;
}

/** Same rule as HitchQuill Code's: sibling folders need distinct names. */
export function folderNameClash(
	folders: ReadonlyArray<{ id: string; name: string; parentId?: string }>,
	name: string,
	parentId?: string,
	exceptId?: string,
): string | undefined {
	const wanted = name.trim();
	if (!wanted) return "A folder name is required.";
	if (wanted.length > 120) return "Folder names can be up to 120 characters.";
	const lower = wanted.toLocaleLowerCase();
	const clash = folders.some(
		(folder) =>
			folder.id !== exceptId &&
			(folder.parentId || undefined) === (parentId || undefined) &&
			folder.name.trim().toLocaleLowerCase() === lower,
	);
	return clash ? `A folder named “${wanted}” is already here.` : undefined;
}

/** A message as one line for the row's preview. */
export function previewOf(content: unknown): string | undefined {
	if (typeof content !== "string") return undefined;
	const line = content
		.replace(/[`*_#>]+/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
	return line || undefined;
}

type FolderChats = {
	root: string;
	chats: SummaryLike[];
	approvals: ApprovalLike[];
	runs: Map<string, RunLike>;
	previews: Map<string, string>;
	locked?: boolean;
	error?: string;
};

/** Folders whose daemon could not start, and when: tried again after a while. */
const cannotStart = new Map<string, number>();
const RETRY_START_MS = 5 * 60_000;

async function readFolder(
	context: HostContext,
	city: CityPlace,
	root: string,
): Promise<FolderChats> {
	const none = () => ({
		approvals: [],
		runs: new Map<string, RunLike>(),
		previews: new Map<string, string>(),
	});
	// A city's chats come from its daemon when it runs. One that is not
	// running is read from its session file, unless that file is encrypted:
	// only the daemon can read it, so it is started (as opening one of its
	// chats would), and the city is never left "Locked" after a restart.
	const saved = city.live.includes(root)
		? undefined
		: await readSavedChats(root);
	const failedAt = cannotStart.get(root);
	const startable =
		city.live.includes(root) ||
		(saved === "encrypted" &&
			(failedAt === undefined || Date.now() - failedAt > RETRY_START_MS));
	if (startable)
		try {
			const client = await context.client(root);
			const [chats, approvals, runs, sessions] = await Promise.all([
				allSummaries(client),
				client
					.listApprovals()
					.then((result) => result.items as ApprovalLike[])
					.catch(() => [] as ApprovalLike[]),
				client.listRuns({ limit: 300 }).catch(() => []),
				client
					.listSessions({ limit: 60, messageTail: 1 })
					.catch(() => [] as Array<{ id: string; messages: unknown[] }>),
			]);
			const previews = new Map<string, string>();
			for (const session of sessions) {
				const last = session.messages.at(-1) as
					| { content?: unknown }
					| undefined;
				const preview = previewOf(last?.content);
				if (preview) previews.set(session.id, preview);
			}
			cannotStart.delete(root);
			return {
				root,
				chats,
				approvals,
				runs: latestRuns(runs as RunLike[]),
				previews,
			};
		} catch (error) {
			// One whose history cannot be opened is not started again on every
			// refresh: it stays Locked until the next try.
			if (!city.live.includes(root)) cannotStart.set(root, Date.now());
			// The home daemon must answer; another city's may have just stopped.
			if (city.personal)
				return {
					root,
					chats: [],
					...none(),
					error: (error as Error).message,
				};
		}
	return {
		root,
		chats: Array.isArray(saved) ? saved : [],
		...none(),
		...(saved === "encrypted" ? { locked: true } : {}),
	};
}

async function listWorkspace(
	context: HostContext,
	fresh: boolean,
): Promise<WorkspaceList> {
	const places = await cities(context, fresh);
	const dismissed =
		context.settings.get<Record<string, string>>(DISMISSED) ?? {};
	const added = new Set(context.settings.get<string[]>(ADDED) ?? []);
	const moved = movedChats(context);
	const out: WorkspaceList = {
		cities: [],
		chats: [],
		folders: [],
		pinned: context.settings.get<string[]>(PINNED) ?? [],
		archived: [],
		connection: "connected",
	};
	const autoFolders = new Map<string, Map<string, number>>();
	const seen = new Set<string>();
	const perCity = await Promise.all(
		places.map(async (city) => ({
			city,
			layout: city.primary
				? readChatFolders(city.primary)
				: { folders: [] as ChatFolder[], membership: {} },
			folders: await Promise.all(
				city.roots
					.slice(0, ROOTS_PER_CITY)
					.map((root) => readFolder(context, city, root)),
			),
		})),
	);
	for (const { city, layout, folders } of perCity) {
		const owned = orchestrationIds(
			layout.folders,
			layout.membership,
			folders.flatMap((folder) => folder.chats),
		);
		let more = 0;
		let locked = false;
		for (const folder of folders) {
			if (folder.error) {
				out.connection = "disconnected";
				out.detail = folder.error;
			}
			if (folder.locked) locked = true;
			if (folder.chats.length >= PER_FOLDER) more += 1;
			for (const summary of folder.chats) {
				if (!summary.id || seen.has(summary.id) || owned.has(summary.id))
					continue;
				seen.add(summary.id);
				const at = summary.updatedAt ?? summary.createdAt ?? "";
				const folderId = (layout.membership as Record<string, string>)[
					summary.id
				];
				const preview = folder.previews.get(summary.id);
				const waiting = folder.approvals.filter(
					(item) => item.sessionId === summary.id,
				).length;
				// A cloud chat carried on for a computer: the app shows the
				// computer's own chat instead (page/src/hosts.js).
				const origin = linkOf(context, summary.id);
				out.chats.push({
					id: summary.id,
					sessionId: summary.id,
					title: summary.title?.trim() || "New chat",
					city: city.key,
					folder: folder.root,
					...chatStatus(
						summary,
						folder.approvals,
						folder.runs.get(summary.id),
						dismissed[summary.id],
					),
					// Opening a chat writes it (so `updatedAt` moves): only a new
					// message or run counts as something happening in it.
					activityAt: summary.activityAt ?? at,
					updatedAt: at,
					createdAt: summary.createdAt ?? at,
					...(summary.parentSessionId
						? { parentSessionId: summary.parentSessionId }
						: {}),
					...(summary.sideChat ? { sideChat: true } : {}),
					...(folderId ? { folderId } : {}),
					...(preview ? { preview } : {}),
					...(waiting ? { pendingApprovals: waiting } : {}),
					...(origin
						? {
								origin: {
									computerId: origin.computerId,
									sessionId: origin.sessionId,
								},
							}
						: {}),
					...(Object.hasOwn(moved, summary.id)
						? {
								movedTo: {
									name: moved[summary.id]?.name ?? "",
									sessionId: moved[summary.id]?.sessionId ?? "",
								},
							}
						: {}),
				});
			}
		}
		autoFolders.set(city.key, autoArchiveFolderIds(layout.folders));
		for (const folder of layout.folders)
			if (folder.kind !== "orchestration")
				out.folders.push({
					id: folder.id,
					name: folder.name,
					...(folder.parentId ? { parentId: folder.parentId } : {}),
					city: city.key,
				});
		const live = city.live.length > 0;
		out.cities.push({
			key: city.key,
			name: city.name,
			accent: city.accent,
			personal: city.personal,
			folder: city.primary,
			live,
			more,
			...(locked && !live ? { locked: true } : {}),
			...(city.roots.some((root) => added.has(root)) ? { added: true } : {}),
		});
	}
	const archived = archivedNow(
		context.settings.get<Record<string, string>>(ARCHIVED) ?? {},
		out.chats,
		autoFolders,
	);
	if (archived.changed)
		await context.settings.set(ARCHIVED, trimArchived(archived.record));
	const pinned = new Set(out.pinned);
	out.archived = Object.keys(archived.record).filter((id) => !pinned.has(id));
	return out;
}

/** Keeps the newest marks: a record of chats long deleted stays small. */
function trimArchived(record: Record<string, string>): Record<string, string> {
	const entries = Object.entries(record);
	if (entries.length <= 5000) return record;
	return Object.fromEntries(
		entries.sort((a, b) => b[1].localeCompare(a[1])).slice(0, 5000),
	);
}

/** The ids of a city's chats, read fresh. */
async function chatsOfCity(context: HostContext, city: CityPlace) {
	const folders = await Promise.all(
		city.roots
			.slice(0, ROOTS_PER_CITY)
			.map((root) => readFolder(context, city, root)),
	);
	return new Set(
		folders.flatMap((folder) => folder.chats.map((chat) => chat.id)),
	);
}

function folderPath(input: Record<string, unknown>): string | undefined {
	return input.folder === undefined || input.folder === null
		? undefined
		: text(input.folder, "folder", { max: 4096 });
}

function cityKey(value: unknown): string {
	return text(value, "city", { max: 4200 });
}

function folderName(value: unknown): string {
	return text(value, "name", { max: 120 }).trim();
}

function ids(value: unknown): string[] {
	return list(value, "sessionIds", (entry, name) => id(entry, name), 500);
}

export const workspaceHandlers: Handlers = {
	"workspace.list": handler(
		(input) => ({ fresh: flag(input.fresh, "fresh") }),
		(params, context) => listWorkspace(context, params.fresh),
	),
	"workspace.rename": handler(
		(input) => ({
			folder: folderPath(input),
			sessionId: id(input.sessionId, "sessionId"),
			title: text(input.title, "title", { max: 200 }).trim(),
		}),
		async ({ folder, sessionId, title }, context) => {
			const session = await (await context.client(folder)).renameSession({
				sessionId,
				title,
			});
			return { title: session.title };
		},
	),
	"workspace.delete": handler(
		(input) => ({
			folder: folderPath(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) => {
			const result = await (await context.client(folder)).deleteSession({
				sessionId,
				includeChildren: true,
			});
			const pinned = context.settings.get<string[]>(PINNED) ?? [];
			if (pinned.includes(sessionId))
				await context.settings.set(
					PINNED,
					pinned.filter((item) => item !== sessionId),
				);
			return result;
		},
	),
	"workspace.fork": handler(
		(input) => ({
			folder: folderPath(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) => {
			const session = await (await context.client(folder)).forkSession({
				sessionId,
				sideChat: false,
			});
			return { sessionId: session.id, title: session.title };
		},
	),
	"workspace.export": handler(
		(input) => ({
			folder: folderPath(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) => {
			const result = await (await context.client(folder)).exportSession({
				sessionId,
				format: "markdown",
				shareSafe: true,
			});
			return { content: result.content };
		},
	),
	"workspace.summary": handler(
		(input) => ({
			folder: folderPath(input),
			sessionId: id(input.sessionId, "sessionId"),
		}),
		async ({ folder, sessionId }, context) => {
			const session = await (await context.client(folder)).getSession(
				sessionId,
			);
			return {
				title: session?.title ?? "",
				summary: session?.chatSummary?.text ?? "",
				...(session?.chatSummary?.updatedAt
					? { updatedAt: session.chatSummary.updatedAt }
					: {}),
			};
		},
	),
	"workspace.pin": handler(
		(input) => ({
			sessionId: id(input.sessionId, "sessionId"),
			pinned: flag(input.pinned, "pinned"),
		}),
		async ({ sessionId, pinned }, context) => {
			const rest = (context.settings.get<string[]>(PINNED) ?? []).filter(
				(item) => item !== sessionId,
			);
			const next = (pinned ? [sessionId, ...rest] : rest).slice(0, 200);
			await context.settings.set(PINNED, next);
			return { pinned: next };
		},
	),
	"workspace.archive": handler(
		(input) => ({
			sessionIds: ids(input.sessionIds),
			archived: flag(input.archived, "archived"),
		}),
		async ({ sessionIds, archived }, context) => {
			const record = {
				...(context.settings.get<Record<string, string>>(ARCHIVED) ?? {}),
			};
			const at = new Date().toISOString();
			for (const sessionId of sessionIds)
				if (archived) record[sessionId] = at;
				else delete record[sessionId];
			await context.settings.set(ARCHIVED, trimArchived(record));
			return { archived: Object.keys(record) };
		},
	),
	"workspace.dismissFailure": handler(
		(input) => ({ sessionIds: ids(input.sessionIds) }),
		async ({ sessionIds }, context) => {
			const dismissed = {
				...(context.settings.get<Record<string, string>>(DISMISSED) ?? {}),
			};
			const now = new Date().toISOString();
			for (const sessionId of sessionIds) dismissed[sessionId] = now;
			const kept = Object.entries(dismissed)
				.sort(([, a], [, b]) => b.localeCompare(a))
				.slice(0, 500);
			await context.settings.set(DISMISSED, Object.fromEntries(kept));
			return { ok: true };
		},
	),
	"workspace.createFolder": handler(
		(input) => ({
			city: cityKey(input.city),
			name: folderName(input.name),
			parentId: optionalId(input.parentId, "parentId"),
		}),
		async ({ city, name, parentId }, context) => {
			const place = await cityByKey(context, city);
			const layout = readChatFolders(place.primary, true);
			if (parentId && !layout.folders.some((item) => item.id === parentId))
				return { error: "That folder is gone." };
			const clash = folderNameClash(layout.folders, name, parentId);
			if (clash) return { error: clash };
			const folder = createChatFolder(place.primary, name, parentId);
			return { folder: { id: folder.id, name: folder.name, city } };
		},
	),
	"workspace.renameFolder": handler(
		(input) => ({
			city: cityKey(input.city),
			folderId: id(input.folderId, "folderId"),
			name: folderName(input.name),
		}),
		async ({ city, folderId, name }, context) => {
			const place = await cityByKey(context, city);
			const layout = readChatFolders(place.primary, true);
			const folder = layout.folders.find((item) => item.id === folderId);
			if (!folder) return { error: "That folder is gone." };
			const clash = folderNameClash(
				layout.folders,
				name,
				folder.parentId,
				folder.id,
			);
			if (clash) return { error: clash };
			renameChatFolder(place.primary, folderId, name);
			return { ok: true };
		},
	),
	"workspace.deleteFolder": handler(
		(input) => ({
			city: cityKey(input.city),
			folderId: id(input.folderId, "folderId"),
		}),
		async ({ city, folderId }, context) => {
			const place = await cityByKey(context, city);
			deleteChatFolder(place.primary, folderId);
			return { ok: true };
		},
	),
	"workspace.moveFolder": handler(
		(input) => ({
			city: cityKey(input.city),
			folderId: id(input.folderId, "folderId"),
			parentId: optionalId(input.parentId, "parentId"),
		}),
		async ({ city, folderId, parentId }, context) => {
			const place = await cityByKey(context, city);
			try {
				moveChatFolder(place.primary, folderId, parentId);
			} catch (error) {
				return { error: (error as Error).message };
			}
			return { ok: true };
		},
	),
	"workspace.moveChats": handler(
		(input) => ({
			city: cityKey(input.city),
			sessionIds: ids(input.sessionIds),
			folderId: optionalId(input.folderId, "folderId"),
		}),
		async ({ city, sessionIds, folderId }, context) => {
			const place = await cityByKey(context, city);
			const layout = readChatFolders(place.primary, true);
			if (folderId && !layout.folders.some((item) => item.id === folderId))
				return { error: "That folder is gone.", moved: 0 };
			// Only the city's own chats file into its folders.
			const known = await chatsOfCity(context, place);
			let moved = 0;
			for (const sessionId of sessionIds) {
				if (!known.has(sessionId)) continue;
				moveChatSession(place.primary, sessionId, folderId);
				moved++;
			}
			return { moved, skipped: sessionIds.length - moved };
		},
	),
	"workspace.restartDaemon": handler(
		(input) => ({ folder: folderPath(input) }),
		async ({ folder }, context) => {
			await (await context.client(folder)).restart();
			return { ok: true };
		},
	),
	"workspace.addFolder": handler(
		() => ({}),
		async (_params, context) => {
			// A dialog on an unattended computer helps nobody (remote.ts).
			refuseOnComputer("Adding a project folder");
			// Picked in the system's own dialog: the page never names a path.
			const { dialog } = await import("electron");
			const picked = await dialog.showOpenDialog({
				title: "Add a project folder",
				buttonLabel: "Add",
				properties: ["openDirectory", "createDirectory"],
			});
			const path = picked.canceled ? undefined : picked.filePaths[0];
			if (!path) return { added: false };
			const folder = resolve(path);
			const added = context.settings.get<string[]>(ADDED) ?? [];
			if (!added.includes(folder))
				await context.settings.set(ADDED, [...added, folder]);
			forgetCities();
			return { added: true };
		},
	),
	"workspace.removeFolder": handler(
		(input) => ({ city: cityKey(input.city) }),
		async ({ city }, context) => {
			const place = await cityByKey(context, city);
			const added = context.settings.get<string[]>(ADDED) ?? [];
			const next = added.filter((root) => !place.roots.includes(root));
			if (next.length === added.length)
				return {
					removed: false,
					reason: "HitchQuill found this project on its own, so it stays.",
				};
			await context.settings.set(ADDED, next);
			forgetCities();
			return { removed: true };
		},
	),
	"workspace.reveal": handler(
		(input) => ({ city: cityKey(input.city) }),
		async ({ city }, context) => {
			const place = await cityByKey(context, city);
			await context.openExternal(place.primary);
			return { ok: true };
		},
	),
};
