/**
 * The app's side of the one store (docs/design/one-store.md).
 *
 * Only with a team server: without one nothing here starts, and HitchQuill
 * keeps everything on the computer as before.
 *
 * Every place (the app on a computer, the cloud workspace behind the browser)
 * runs this engine:
 * - **send**: what changed here (a chat's history after a turn, its title,
 *   folder or pin, sidebar folders, scheduled tasks and runs, settings) goes
 *   to the store in the background, never in the way of a turn;
 * - **bring in**: what another place changed is applied here under the same
 *   ids: a chat's history through the daemon, folders into the project's
 *   chat-folders.json, a chat's folder and pin.
 *
 * A chat's id is the same everywhere. Projects are matched by repository
 * (`git:<host>/<path>`), a plain folder by its name (`folder:<name>`), and
 * Personal is `personal`.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type ChatFolder,
	moveChatSession,
	readChatFolders,
	writeChatFolders,
} from "@shell/chatFolders";
import { ensureTaskFolder } from "@shell/scheduledFiling";
import {
	copiesEnabled,
	ownServer,
	registeredComputer,
	ServerError,
} from "./chat-copies.js";
import { readProjectLook, rememberProjectLook } from "./project-looks.js";
import { findsToShare, type SharedFinds, takeSharedFinds } from "./review.js";
import type { HostContext } from "./types.js";
import { type CityPlace, cityPlaces, forgetCities } from "./workspace.js";

/** Where the engine is: the last sequence brought in, and what each record
 * here was when last sent or brought in. */
const STATE = "store.state";
/** Done once per computer: every chat sent, and run chats filed by task. */
const BACKFILLED = "store.backfilled";
/** Cloud: a computer folder's chats, in a plain folder of the same name. */
const COMPUTER_FOLDERS = "Computer folders";
/** Cloud: the empty folders the copies before 2.0.36 left are gone. */
const LEFTOVERS_TIDIED = "store.leftoversTidied";
/** The settings list of folders a host works in. */
const ADDED = "folders";
/** Work across cities, remembered (headquarters.ts): each place adds the
 * runs it saw, so the two are merged rather than one replacing the other. */
const COLLABORATIONS = "hitchquill.headquarters.collaborations";
/** Settings that are the person's, not the machine's. */
const SHARED_SETTINGS = [
	"chat.defaults",
	"theme",
	"themeColours",
	"automation",
	"notifications",
	"chat.grantMinutes",
	"orchestrationTemplates",
	// Headquarters: how the world looks, the same in every place.
	"hitchquill.headquarters.cityLooks",
	"hitchquill.headquarters.islands",
	"hitchquill.headquarters.islandsLayout",
	"hitchquill.headquarters.look",
	"hitchquill.headquarters.personas",
	"hitchquill.headquarters.hideRoutes",
	COLLABORATIONS,
];
/** Sub-agent runs another place made, kept beside the chat. */
export const SYNCED_SUBAGENTS = join(".hitchquill", "synced-subagents");
/** Big tool results' files: brought with the chat, up to this many chars. */
const MAX_RESULT_FILES_CHARS = 2 * 1024 * 1024;
/** A chat that could not be sent is tried again this often, and whenever
 * it changes. */
const UNSENDABLE_RETRY_MS = 60 * 60_000;
/** The chats archived, and since when (workspace.ts). */
const ARCHIVED_SETTING = "workspace.archived";
const PAGE = 200;

type Kind = "project" | "chat" | "folder" | "task" | "task-run" | "setting";

type Known = {
	seq: number;
	hash: string;
	at?: string;
	/** A chat: its project, so a project that can't be read now never has
	 * its chats taken for deleted. */
	p?: string;
	/** A kind not applied from elsewhere yet (task, task-run, setting): what
	 * this place last sent, so it sends only its own changes, never because
	 * another place's copy differs (the two would rewrite it forever). */
	mine?: string;
	/** A chat: its history as last sent or brought in, its time left out,
	 * so a copy that differs only in when it was written is not sent again
	 * (two places would pass it to and fro, each newer than the other). */
	c?: string;
	/** A chat brought in from elsewhere: the project it was brought in under.
	 * A chat never changes project here, so a copy here under another one
	 * is out of date (left by an older version), never a change to send. */
	from?: { project: string; name: string };
};

/** At most this many records asked for again in one pass. */
const RETRY_PER_PASS = 20;
/** A record that failed is asked for again after this, then twice as long
 * each time, up to RETRY_MAX_MS. */
const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 6 * 3_600_000;

/** Kept in the store, not yet applied where they arrive (one-store.md, step 3). */
const OWN_CHANGES_ONLY = new Set<Kind>(["task", "task-run", "setting"]);
type State = {
	cursor: number;
	known: Record<string, Known>;
	/** Records to ask for again (not brought in on an earlier pass). */
	retry: string[];
	/** For each record that keeps failing: how often, and when it is due
	 * again (ms), so it is asked for less and less often. */
	retryAt?: Record<string, { n: number; at: number }>;
	/** Cloud: a folder made for another place's project, and that project. */
	aliases: Record<string, string>;
	/** Chats whose history can't be read here (a lost history key, say),
	 * by the updatedAt that failed: tried again only once they change. */
	unsendable?: Record<string, string>;
	/** Cloud: chats brought in were checked to be in their project's place. */
	placesChecked?: number;
	/** A sidebar folder another place made under the same name as one here
	 * (each made its own "From Slack", say): its id, and the one here that
	 * stands for it. */
	folderAliases?: Record<string, string>;
};

type RecordView = {
	kind: Kind;
	id: string;
	body: unknown;
	deleted: boolean;
	seq: number;
	by: string;
	updatedAt: string;
};

export type ChatBody = {
	title: string;
	project: string;
	projectName: string;
	createdAt: string;
	updatedAt: string;
	parentSessionId?: string;
	sideChat?: boolean;
	folderId?: string;
	pinned?: boolean;
	/** Archived since then (until something new happens in it). */
	archivedAt?: string;
	blob: string;
	hash: string;
};

type FolderBody = {
	project: string;
	name: string;
	parentId?: string;
	kind?: "orchestration";
	objective?: string;
	parentSessionId?: string;
	createdAt?: number;
};

type ProjectBody = {
	name: string;
	remote?: string;
	/** Its look and what it is, worked out from its files where it is
	 * cloned, for places that have no clone (project-looks.ts). */
	look?: unknown;
	summary?: string;
};

type Blob = {
	session: string;
	subagents?: unknown[];
	files?: Record<string, string>;
	/** Merge requests, tickets and pages found in it here, its older
	 * history included, which a cut copy leaves out (review.ts). */
	review?: SharedFinds;
};

const keyOf = (kind: Kind, id: string) => `${kind}/${id}`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** JSON with keys in order, so the same record hashes the same anywhere. */
const stable = (value: unknown): string =>
	JSON.stringify(value, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: item,
	);

/** A chat's history without its time (Known.c). */
function contentOf(session: string): string | undefined {
	try {
		const parsed = JSON.parse(session) as Record<string, unknown>;
		const { updatedAt: _updatedAt, ...rest } = parsed;
		return sha(stable(rest));
	} catch {
		return undefined;
	}
}

/** The state to save: this pass's, with any note saved since it began
 * (a chat brought in as it opened, pullChat) kept when it is newer. */
function mergedState(context: HostContext, state: State): State {
	const saved = context.settings.get<State>(STATE);
	if (!saved?.known) return state;
	const known = { ...state.known };
	for (const [key, entry] of Object.entries(saved.known)) {
		const ours = known[key];
		if (!ours || entry.seq > ours.seq) known[key] = entry;
	}
	return {
		...state,
		known,
		aliases: { ...(saved.aliases ?? {}), ...state.aliases },
		folderAliases: {
			...(saved.folderAliases ?? {}),
			...(state.folderAliases ?? {}),
		},
	};
}

function stateOf(context: HostContext): State {
	const saved = context.settings.get<State>(STATE);
	return {
		cursor: saved?.cursor ?? 0,
		known: { ...(saved?.known ?? {}) },
		retry: [...(saved?.retry ?? [])],
		retryAt: { ...(saved?.retryAt ?? {}) },
		aliases: { ...(saved?.aliases ?? {}) },
		unsendable: { ...(saved?.unsendable ?? {}) },
		placesChecked: saved?.placesChecked,
		folderAliases: { ...(saved?.folderAliases ?? {}) },
	};
}

/** Who writes from here: this computer's id, or "cloud". */
async function placeOf(context: HostContext): Promise<string> {
	return context.cloud ? "cloud" : registeredComputer(context);
}

/** A project's key and name, the same in every place. */
export function projectOf(
	city: Pick<CityPlace, "key" | "name" | "personal" | "primary">,
	aliases: Record<string, string> = {},
): {
	key: string;
	name: string;
	remote?: string;
} {
	if (city.personal) return { key: "personal", name: "Personal" };
	const alias = aliases[city.primary];
	if (alias) return { key: alias, name: city.name };
	if (city.key.startsWith("git:")) {
		const path = city.key.slice(4);
		return { key: city.key, name: city.name, remote: `https://${path}` };
	}
	return { key: folderKey(city.name), name: city.name };
}

const folderKey = (name: string) =>
	`folder:${name.replace(/[^A-Za-z0-9._ -]+/g, "-").slice(0, 200)}`;

/** The spilled tool results' folder for a chat (tool-result-spill.ts). */
const resultsDir = (root: string, sessionId: string) =>
	join(
		root,
		".hitchquill",
		"tool-results",
		sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session",
	);

async function readResultFiles(
	root: string,
	sessionId: string,
): Promise<Record<string, string> | undefined> {
	const dir = resultsDir(root, sessionId);
	const names = await readdir(dir).catch(() => [] as string[]);
	const files: Record<string, string> = {};
	let total = 0;
	for (const name of names.sort()) {
		if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) continue;
		const text = await readFile(join(dir, name), "utf8").catch(() => undefined);
		if (text === undefined || total + text.length > MAX_RESULT_FILES_CHARS)
			continue;
		total += text.length;
		files[name] = text;
	}
	return Object.keys(files).length ? files : undefined;
}

type Engine = {
	busy: boolean;
	timer?: ReturnType<typeof setTimeout>;
	stop?: () => void;
};
const engines = new WeakMap<HostContext, Engine>();

/** Longest a pass may hold the engine. A pass that never ends (a call
 * here that never answers) would otherwise stop every pass after it, so
 * nothing is sent or brought in again until the app restarts. */
export const PASS_LIMIT_MS = 10 * 60_000;

/** Runs one pass unless one is running. Past PASS_LIMIT_MS the engine is
 * let go, so the next pass can start. */
function runPass(
	context: HostContext,
	engine: Engine,
	log?: (message: string) => void,
	limitMs = PASS_LIMIT_MS,
): void {
	if (engine.busy) return;
	engine.busy = true;
	let done = false;
	const release = () => {
		if (done) return;
		done = true;
		clearTimeout(limit);
		engine.busy = false;
	};
	const limit = setTimeout(() => {
		log?.(
			`[store] a pass ran over ${Math.round(limitMs / 1000)}s; starting afresh`,
		);
		release();
	}, limitMs);
	(limit as { unref?: () => void }).unref?.();
	void syncOnce(context, log)
		.catch((error) => log?.(`[store] ${errorWithCause(error)}`))
		.finally(release);
}

/**
 * Starts sending and bringing in, every `everyMs` and when nudged. Returns
 * the stop. Does nothing until the app has a team server.
 */
export function startStoreSync(
	context: HostContext,
	options: {
		everyMs?: number;
		firstMs?: number;
		limitMs?: number;
		log?: (message: string) => void;
	} = {},
): () => void {
	const engine: Engine = { busy: false };
	engines.set(context, engine);
	const tick = () => runPass(context, engine, options.log, options.limitMs);
	const first = setTimeout(tick, options.firstMs ?? 3_000);
	const every = setInterval(tick, options.everyMs ?? 15_000);
	(first as { unref?: () => void }).unref?.();
	(every as { unref?: () => void }).unref?.();
	engine.stop = () => {
		clearTimeout(first);
		clearInterval(every);
		if (engine.timer) clearTimeout(engine.timer);
	};
	return engine.stop;
}

/** Something changed here (a turn ended, a chat was filed): sent shortly. */
export function nudgeStoreSync(
	context: HostContext,
	log?: (message: string) => void,
): void {
	const engine = engines.get(context);
	if (!engine) return;
	if (engine.timer) clearTimeout(engine.timer);
	engine.timer = setTimeout(() => {
		engine.timer = undefined;
		runPass(context, engine, log);
	}, 1_000);
	(engine.timer as { unref?: () => void }).unref?.();
}

/** One pass: bring in what changed elsewhere, then send what changed here. */
export async function syncOnce(
	context: HostContext,
	log?: (message: string) => void,
): Promise<{ sent: number; brought: number }> {
	if (!(await copiesEnabled(context))) return { sent: 0, brought: 0 };
	const by = await placeOf(context);
	if (context.cloud) await dropOldLinks(context);
	const state = stateOf(context);
	// What could not be brought in never keeps this place's own changes
	// (a deleted chat, say) from going out: they are sent either way.
	const brought = await bringInAll(context, state, by, log).catch((error) => {
		log?.(`[store] bringing in stopped: ${errorWithCause(error)}`);
		return 0;
	});
	if (context.cloud && !context.settings.get<boolean>(LEFTOVERS_TIDIED)) {
		await dropEmptyLeftovers(context, state).catch(() => undefined);
		await context.settings.set(LEFTOVERS_TIDIED, true);
	}
	if (!context.cloud && !context.settings.get<boolean>(BACKFILLED)) {
		await fileRunChats(context).catch(() => undefined);
	}
	const sent = await sendAll(context, state, by, log);
	await context.settings.set(STATE, mergedState(context, state));
	if (!context.cloud && !context.settings.get<boolean>(BACKFILLED) && sent >= 0)
		await context.settings.set(BACKFILLED, true);
	return { sent, brought };
}

// ---------------------------------------------------------------- send

type Local = {
	kind: Kind;
	id: string;
	body: unknown;
	/** A chat: its history, read only when it changed. */
	chat?: { root: string; updatedAt: string };
};

/** Everything here as records (cheap: no chat history is read). */
async function localRecords(
	context: HostContext,
	aliases: Record<string, string>,
): Promise<{
	records: Local[];
	complete: Set<Kind>;
	unreadable: Set<string>;
	standIns: Set<string>;
}> {
	const unreadable = new Set<string>();
	const standIns = new Set<string>();
	const out: Local[] = [];
	const complete = new Set<Kind>([
		"project",
		"chat",
		"folder",
		"task",
		"task-run",
		"setting",
	]);
	const pinned = new Set(
		context.settings.get<string[]>("workspace.pinned") ?? [],
	);
	// When each chat was archived (workspace.ts), the same in every place.
	const archived =
		context.settings.get<Record<string, string>>(ARCHIVED_SETTING) ?? {};
	const places = await cityPlaces(context, true);
	for (const city of places) {
		const project = projectOf(city, aliases);
		// A folder standing in for another place's project (a clone, or a
		// folder of its name) never rewrites that place's record of it.
		if (city.primary && aliases[city.primary]) standIns.add(project.key);
		else
			out.push({
				kind: "project",
				id: project.key,
				body: {
					name: project.name,
					...(project.remote ? { remote: project.remote } : {}),
					...(!city.personal && city.look ? { look: city.look } : {}),
					...(!city.personal && city.summary
						? { summary: city.summary.slice(0, 500) }
						: {}),
				} satisfies ProjectBody,
			});
		const layout = city.primary
			? readChatFolders(city.primary)
			: {
					folders: [] as ChatFolder[],
					membership: {} as Record<string, string>,
				};
		for (const folder of layout.folders)
			out.push({
				kind: "folder",
				id: folder.id,
				body: {
					project: project.key,
					name: folder.name,
					...(folder.parentId ? { parentId: folder.parentId } : {}),
					...(folder.kind ? { kind: folder.kind } : {}),
					...(folder.objective ? { objective: folder.objective } : {}),
					...(folder.parentSessionId
						? { parentSessionId: folder.parentSessionId }
						: {}),
					...(folder.createdAt ? { createdAt: folder.createdAt } : {}),
				} satisfies FolderBody,
			});
		for (const root of city.roots) {
			// No chats in its index: nothing to list, and its HitchQuill is
			// not started only to say so.
			if ((await indexSize(root)) === 0) continue;
			const client = await within(FOLDER_WAIT_MS, context.client(root));
			if (!client) {
				unreadable.add(project.key);
				continue;
			}
			for (let offset = 0; ; offset += PAGE) {
				const page = await within(
					FOLDER_WAIT_MS,
					client.listSessionSummaries({ limit: PAGE, offset }),
				);
				if (!page) {
					// A folder whose chats can't be read now: none of its
					// project's chats is taken for deleted.
					unreadable.add(project.key);
					break;
				}
				for (const chat of page) {
					if (chat.id.includes(":")) continue;
					out.push({
						kind: "chat",
						id: chat.id,
						body: {
							// Kept trimmed, as a chat brought in elsewhere is: a title
							// that differs by a space would be sent to and fro.
							title: chat.title.trim(),
							project: project.key,
							projectName: project.name,
							createdAt: chat.createdAt,
							updatedAt: chat.updatedAt,
							...(chat.parentSessionId
								? { parentSessionId: chat.parentSessionId }
								: {}),
							...(chat.sideChat ? { sideChat: true } : {}),
							...(layout.membership[chat.id]
								? { folderId: layout.membership[chat.id] }
								: {}),
							...(pinned.has(chat.id) ? { pinned: true } : {}),
							...(archived[chat.id] ? { archivedAt: archived[chat.id] } : {}),
						},
						chat: { root, updatedAt: chat.updatedAt },
					});
				}
				if (page.length < PAGE) break;
			}
		}
	}
	try {
		const { scheduledService } = await import("./scheduled.js");
		const { tasks, runs } = await scheduledService(context).everyTask();
		for (const task of tasks)
			out.push({ kind: "task", id: task.id, body: task });
		for (const run of runs)
			out.push({ kind: "task-run", id: run.id, body: run });
	} catch {
		complete.delete("task");
		complete.delete("task-run");
	}
	for (const name of SHARED_SETTINGS) {
		const value = context.settings.get<unknown>(name);
		if (value !== undefined)
			out.push({ kind: "setting", id: name, body: { value } });
	}
	return { records: out, complete, unreadable, standIns };
}

/** When this run last tried to send each chat, per host. */
const tried = new WeakMap<HostContext, Map<string, number>>();
function triedThisRun(context: HostContext): Map<string, number> {
	let map = tried.get(context);
	if (!map) {
		map = new Map();
		tried.set(context, map);
	}
	return map;
}

async function sendAll(
	context: HostContext,
	state: State,
	by: string,
	log?: (message: string) => void,
): Promise<number> {
	const { records, complete, unreadable, standIns } = await localRecords(
		context,
		state.aliases,
	);
	const here = new Set(records.map((record) => keyOf(record.kind, record.id)));
	for (const key of standIns) here.add(keyOf("project", key));
	const unsendable: Record<string, string> = {};
	let unreadableCount = 0;
	let firstProblem = "";
	const batch: Array<{
		kind: Kind;
		id: string;
		body?: unknown;
		deleted?: boolean;
		ifSeq?: number;
		hash: string;
		at?: string;
		p?: string;
		c?: string;
		from?: Known["from"];
	}> = [];
	for (const record of records) {
		const key = keyOf(record.kind, record.id);
		const known = state.known[key];
		let body = record.body;
		let hash = sha(stable(body));
		let content: string | undefined;
		if (record.chat) {
			let chatBody = body as Omit<ChatBody, "blob" | "hash">;
			const from = known?.from;
			if (from && from.project !== chatBody.project) {
				// Out of date here: it keeps the project it was brought in
				// under, and is looked at again so it moves there here too.
				chatBody = {
					...chatBody,
					project: from.project,
					projectName: from.name,
				};
				body = chatBody;
				if (!state.retry.includes(key)) state.retry.push(key);
			}
			const blob = `chat/${record.id}`;
			// The history goes only when the chat was used since.
			if (known?.at === record.chat.updatedAt && known.hash) {
				const sentBody = { ...chatBody, blob, hash: known.hash.split(":")[1] };
				hash = `${sha(stable(sentBody))}:${known.hash.split(":")[1]}`;
				if (known.hash === hash) continue;
				body = sentBody;
			} else {
				const updatedAt = record.chat.updatedAt;
				// Tried again once it changes, and once each run: what stopped
				// it (a history key that was missing) may be fixed since.
				const tried = triedThisRun(context);
				if (
					state.unsendable?.[record.id] === updatedAt &&
					Date.now() - (tried.get(record.id) ?? 0) < UNSENDABLE_RETRY_MS
				) {
					unsendable[record.id] = updatedAt;
					continue;
				}
				tried.set(record.id, Date.now());
				const sent = await sendChatBlob(
					context,
					record.chat.root,
					record.id,
					by,
					known?.c,
				).catch((error) => {
					unsendable[record.id] = updatedAt;
					// A draft never started has no history to send: not a problem.
					if (/unknown session/i.test(String(error))) return undefined;
					unreadableCount += 1;
					firstProblem ||= `${record.id}: ${String(error)}`;
					log?.(
						`[store] chat ${record.id} could not be sent: ${errorWithCause(error)}`,
					);
					return undefined;
				});
				if (!sent) continue;
				// Only its time moved since it was last sent or brought in: its
				// details as they are here are noted too, or the next pass would
				// take the new time for a change and send it.
				if (sent.same && known) {
					const blobHash = known.hash.split(":")[1] ?? "";
					if (!blobHash) {
						state.known[key] = { ...known, at: record.chat.updatedAt };
						continue;
					}
					const was = {
						...chatBody,
						updatedAt: known.at,
						blob,
						hash: blobHash,
					};
					const now = { ...chatBody, blob, hash: blobHash };
					if (`${sha(stable(was))}:${blobHash}` === known.hash) {
						state.known[key] = {
							...known,
							at: record.chat.updatedAt,
							hash: `${sha(stable(now))}:${blobHash}`,
						};
						continue;
					}
					// Its details changed as well (a title, a folder): they go,
					// with the history already sent.
					body = now;
					hash = `${sha(stable(now))}:${blobHash}`;
					if (known.hash === hash) continue;
				} else {
					const made = sent.made;
					if (!made) continue;
					content = sent.c;
					const sentBody = { ...chatBody, blob, hash: made };
					body = sentBody;
					hash = `${sha(stable(sentBody))}:${made}`;
					if (known?.hash === hash) {
						state.known[key] = { ...known, at: record.chat.updatedAt };
						continue;
					}
				}
			}
		} else if (OWN_CHANGES_ONLY.has(record.kind)) {
			if (known?.mine === hash) continue;
			// Brought in as it is here (first pass after this rule): ours too.
			if (known && known.mine === undefined && known.hash === hash) {
				known.mine = hash;
				continue;
			}
		} else if (known?.hash === hash) continue;
		batch.push({
			kind: record.kind,
			id: record.id,
			body,
			...(content ? { c: content } : {}),
			// Not applied elsewhere: the last change wins, so a copy written
			// elsewhere since is never a reason to send it again and again.
			...(known && !OWN_CHANGES_ONLY.has(record.kind)
				? { ifSeq: known.seq }
				: {}),
			hash,
			...(known?.from ? { from: known.from } : {}),
			...(record.chat
				? {
						at: record.chat.updatedAt,
						p: (body as { project: string }).project,
					}
				: {}),
		});
	}
	// Kept only for chats still here, so the list never grows past them.
	state.unsendable = unsendable;
	if (unreadableCount)
		log?.(
			`[store] ${unreadableCount} chat(s) not sent, tried again hourly and once they change; first: ${firstProblem}`,
		);
	// Gone from here since it was last sent or brought in: deleted.
	for (const [key, known] of Object.entries(state.known)) {
		// Never brought in here (or not yet): not here to be deleted.
		if (here.has(key) || known.hash === "deleted" || !known.hash) continue;
		const [kind, ...rest] = key.split("/");
		if (!complete.has(kind as Kind)) continue;
		if (kind === "chat" && (!known.p || unreadable.has(known.p))) continue;
		// Only what this place sent: another place's task is not ours to delete.
		if (OWN_CHANGES_ONLY.has(kind as Kind) && !known.mine) continue;
		// A project another place sent is not this place's to delete because
		// it has no folder of it: that place would only send it back.
		if (kind === "project" && !known.mine) continue;
		batch.push({
			kind: kind as Kind,
			id: rest.join("/"),
			deleted: true,
			ifSeq: known.seq,
			hash: "deleted",
		});
	}
	let sent = 0;
	for (let start = 0; start < batch.length; start += 200) {
		const part = batch.slice(start, start + 200);
		const { results } = await ownServer<{
			results: Array<{
				kind: Kind;
				id: string;
				seq?: number;
				stale?: RecordView;
				error?: string;
			}>;
		}>(context, "/v1/sync", {
			method: "PUT",
			body: {
				by,
				records: part.map(
					({ hash: _hash, at: _at, p: _p, c: _c, from: _from, ...record }) =>
						record,
				),
			},
			timeoutMs: 60_000,
		});
		for (const [index, result] of results.entries()) {
			const item = part[index];
			if (!item) continue;
			const key = keyOf(item.kind, item.id);
			if (result.seq !== undefined) {
				state.known[key] = {
					seq: result.seq,
					hash: item.hash,
					...(item.at ? { at: item.at } : {}),
					...(item.p ? { p: item.p } : {}),
					...(item.c ? { c: item.c } : {}),
					...(item.from ? { from: item.from } : {}),
					...((OWN_CHANGES_ONLY.has(item.kind) || item.kind === "project") &&
					item.hash !== "deleted"
						? { mine: item.hash }
						: {}),
				};
				sent += 1;
			} else if (result.stale) {
				// Written elsewhere since: brought in on the next pass.
				state.known[key] = {
					seq: result.stale.seq,
					hash: "",
				};
			}
		}
	}
	return sent;
}

/** Sends a chat's whole history, its sub-agent runs and its big tool
 * results' files; returns their hash. */
/** The longest a chat's copy may be. A longer chat (hundreds of megabytes
 * of tool output) is copied with its longest messages cut, each saying so:
 * read in full where it was made, readable everywhere else. */
export const CHAT_COPY_BUDGET = 96 * 1024 * 1024;

/** How long a chat's history may take to read: a very long one is read,
 * and cut to its budget, in a few minutes. */
const EXPORT_WAIT_MS = 6 * 60_000;

async function sendChatBlob(
	context: HostContext,
	root: string,
	sessionId: string,
	by: string,
	/** Its history as last sent or brought in (Known.c): not sent again. */
	last?: string,
): Promise<{ made?: string; c?: string; same?: boolean }> {
	const client = await context.client(root);
	// A big history takes a while; one that never comes stops nothing else.
	let failure: unknown;
	const exported = await within(
		EXPORT_WAIT_MS,
		client
			.exportSession({
				sessionId,
				format: "json",
				shareSafe: false,
				budget: CHAT_COPY_BUDGET,
			})
			.catch((error: unknown) => {
				failure = error;
				return undefined;
			}),
	);
	// What went wrong, as it was: a timeout and a refusal need different fixes.
	if (!exported)
		throw failure
			? new Error(
					`its history could not be read: ${failure instanceof Error ? failure.message : String(failure)}`,
				)
			: new Error(
					`its folder's HitchQuill did not answer in ${EXPORT_WAIT_MS / 60_000} minutes`,
				);
	const c = contentOf(exported.content);
	if (c && c === last) return { c, same: true };
	return {
		made: await uploadChatBlob(context, root, sessionId, by, exported),
		c,
	};
}

async function uploadChatBlob(
	context: HostContext,
	root: string,
	sessionId: string,
	by: string,
	exported: { content: string },
): Promise<string | undefined> {
	const client = await context.client(root);
	const subagents = (await client.listSubagents().catch(() => []))
		.filter((run) => run.sessionId === sessionId)
		.slice(0, 200);
	const files = await readResultFiles(root, sessionId);
	const review = findsToShare(context, sessionId);
	const blob: Blob = {
		session: exported.content,
		...(subagents.length ? { subagents } : {}),
		...(files ? { files } : {}),
		...(review ? { review } : {}),
	};
	return putBlob(context, `chat/${sessionId}`, JSON.stringify(blob), by);
}

/** One request's worth of a blob: under the server's limit for one, and
 * small enough for a gateway in front of it. A longer one goes in parts. */
export const BLOB_PART_CHARS = 4 * 1024 * 1024;

/** Keeps a blob; one longer than a part goes as numbered parts, with a short
 * list of them under its own name. Returns the hash of the whole. */
async function putBlob(
	context: HostContext,
	name: string,
	content: string,
	by: string,
): Promise<string> {
	const put = (key: string, text: string) =>
		ownServer(context, `/v1/sync/blob?${new URLSearchParams({ name: key })}`, {
			method: "PUT",
			body: { by, content: text },
			timeoutMs: 120_000,
		});
	const whole = sha(content);
	if (content.length <= BLOB_PART_CHARS) {
		await put(name, content);
		return whole;
	}
	const parts = Math.ceil(content.length / BLOB_PART_CHARS);
	for (let index = 0; index < parts; index++)
		await put(
			`${name}.part${index}`,
			content.slice(index * BLOB_PART_CHARS, (index + 1) * BLOB_PART_CHARS),
		);
	// Last, so a reader never finds the list before its parts.
	await put(name, JSON.stringify({ parts, sha: whole }));
	return whole;
}

/** A blob as putBlob kept it, its parts put back together. */
async function getBlob(context: HostContext, name: string): Promise<string> {
	const get = async (key: string) =>
		(
			await ownServer<{ content: string }>(
				context,
				`/v1/sync/blob?${new URLSearchParams({ name: key })}`,
				{ timeoutMs: 120_000 },
			)
		).content;
	const content = await get(name);
	const list = partsOf(content);
	if (!list) return content;
	const pieces: string[] = [];
	for (let index = 0; index < list.parts; index++)
		pieces.push(await get(`${name}.part${index}`));
	const whole = pieces.join("");
	if (sha(whole) !== list.sha)
		throw new Error(`${name}: its parts are not all the same version yet`);
	return whole;
}

/** The list of a blob kept in parts, or undefined for a whole one. */
export function partsOf(
	content: string,
): { parts: number; sha: string } | undefined {
	if (content.length > 200 || !content.startsWith('{"parts":'))
		return undefined;
	try {
		const list = JSON.parse(content) as { parts?: unknown; sha?: unknown };
		return typeof list.parts === "number" &&
			Number.isInteger(list.parts) &&
			list.parts > 0 &&
			typeof list.sha === "string"
			? { parts: list.parts, sha: list.sha }
			: undefined;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- bring in

type ListPage = { records: RecordView[]; next: number; more: boolean };

/** One page of changes after `since`: 500, else fewer when that fails. */
async function listPage(
	context: HostContext,
	since: number,
): Promise<ListPage> {
	let failure: unknown;
	for (const limit of [500, 50, 5])
		try {
			return await ownServer<ListPage>(
				context,
				`/v1/sync?since=${since}&limit=${limit}`,
				{ timeoutMs: 30_000 },
			);
		} catch (error) {
			// The server's own refusal is not about size: asking smaller won't help.
			if (error instanceof ServerError) throw error;
			failure = error;
		}
	throw failure;
}

/** An error with what is under it ("fetch failed" alone says little). */
export function errorWithCause(error: unknown): string {
	const cause = (error as { cause?: { code?: string; message?: string } })
		?.cause;
	const under = cause ? cause.code || cause.message || String(cause) : "";
	return under ? `${String(error)} (${under})` : String(error);
}

async function bringInAll(
	context: HostContext,
	state: State,
	by: string,
	log?: (message: string) => void,
): Promise<number> {
	let brought = 0;
	const projects = new Map<string, ProjectBody>();
	const later: RecordView[] = [];
	// Once: every chat brought in from elsewhere is looked at again, so one
	// an older version left in its old project goes where it belongs now.
	if (context.cloud && (state.placesChecked ?? 0) < 1) {
		for (const [key, entry] of Object.entries(state.known))
			if (
				key.startsWith("chat/") &&
				entry.p &&
				entry.hash !== "deleted" &&
				!state.retry.includes(key)
			)
				state.retry.push(key);
		state.placesChecked = 1;
	}
	// What could not be brought in before, asked for again: a few a pass, and
	// one that keeps failing less and less often. Each is a request, and
	// hundreds every pass used up the person's request limit.
	const now = Date.now();
	state.retryAt ??= {};
	const retryAt = state.retryAt;
	const due = state.retry
		.filter((key) => (retryAt[key]?.at ?? 0) <= now)
		.slice(0, RETRY_PER_PASS);
	state.retry = state.retry.filter((key) => !due.includes(key));
	for (const key of due) {
		const [kind, ...rest] = key.split("/");
		const record = await ownServer<RecordView>(
			context,
			`/v1/sync/record?${new URLSearchParams({ kind: kind ?? "", id: rest.join("/") })}`,
		).catch(() => undefined);
		if (record) later.push(record);
	}
	for (;;) {
		// A page that cannot be read (a reply too big for something on the
		// way) is asked for again smaller; one that still fails ends the
		// listing here, and what was read is brought in, its place kept.
		const page = await listPage(context, state.cursor).catch((error) => {
			log?.(`[store] listing changes stopped: ${errorWithCause(error)}`);
			return undefined;
		});
		if (!page) break;
		for (const record of page.records) {
			const key = keyOf(record.kind, record.id);
			if (record.by === by) {
				// Our own write coming back: just its sequence.
				const known = state.known[key];
				if (known && known.seq < record.seq) known.seq = record.seq;
				continue;
			}
			later.push(record);
		}
		state.cursor = page.next;
		if (!page.more) break;
	}
	for (const record of later)
		if (record.kind === "project" && !record.deleted)
			projects.set(record.id, record.body as ProjectBody);
	// Folders before chats, so a chat is filed in a folder that is here.
	const order: Kind[] = [
		"project",
		"folder",
		"chat",
		"task",
		"task-run",
		"setting",
	];
	later.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
	for (const record of later) {
		try {
			if (await apply(context, record, projects, state)) brought += 1;
			delete retryAt[keyOf(record.kind, record.id)];
		} catch (error) {
			log?.(
				`[store] ${record.kind} ${record.id} not brought in: ${errorWithCause(error)}`,
			);
			// Asked again on a later pass, after a wait that doubles each time.
			const key = keyOf(record.kind, record.id);
			if (!state.retry.includes(key) && state.retry.length < 500) {
				state.retry.push(key);
				const n = (retryAt[key]?.n ?? 0) + 1;
				retryAt[key] = {
					n,
					at:
						Date.now() + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (n - 1)),
				};
			}
		}
	}
	if (brought) context.send("hosts", {});
	return brought;
}

/** How long a folder's HitchQuill is waited on in a pass (one whose history
 * key is missing can wait on the keychain while the screen is locked). */
const FOLDER_WAIT_MS = 30_000;

/** What a promise gives within ms, or undefined (and its failure ignored). */
async function within<T>(
	ms: number,
	promise: Promise<T>,
): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => undefined),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Whether a folder's chat index lists a chat, read from its file so no
 * folder's HitchQuill is started (or waited on) only to look. Undefined
 * when there is no index to read (an older store). */
async function indexHas(
	root: string,
	sessionId: string,
): Promise<boolean | undefined> {
	try {
		const index = JSON.parse(
			await readFile(
				join(root, ".hitchquill", "sessions", "index.json"),
				"utf8",
			),
		) as { entries?: Record<string, unknown> };
		if (!index?.entries || typeof index.entries !== "object") return undefined;
		return Object.hasOwn(index.entries, sessionId);
	} catch {
		return undefined;
	}
}

/** How many chats a folder's index lists; undefined with no index. */
async function indexSize(root: string): Promise<number | undefined> {
	try {
		const index = JSON.parse(
			await readFile(
				join(root, ".hitchquill", "sessions", "index.json"),
				"utf8",
			),
		) as { entries?: Record<string, unknown> };
		return index?.entries && typeof index.entries === "object"
			? Object.keys(index.entries).length
			: undefined;
	} catch {
		return undefined;
	}
}

/** Two sidebar folders that are the same one, made in two places. */
export function sameFolder(
	a: Pick<ChatFolder, "name" | "kind">,
	b: Pick<ChatFolder, "name" | "kind">,
): boolean {
	return (
		(a.kind ?? "") === (b.kind ?? "") &&
		a.kind !== "orchestration" &&
		a.name.trim().toLowerCase() === b.name.trim().toLowerCase()
	);
}

/** A chat taken out of a folder here, if that folder holds it. */
async function deleteChatIn(
	context: HostContext,
	root: string,
	sessionId: string,
): Promise<boolean> {
	const listed = await indexHas(root, sessionId);
	if (listed === false) return false;
	// Not reached: thrown, so it is tried again on a later pass rather than
	// taken for done (the chat would stay here, deleted everywhere else).
	const unreached = () =>
		new Error(`its folder's HitchQuill did not answer (${root})`);
	const client = await within(FOLDER_WAIT_MS, context.client(root));
	if (!client) {
		if (listed === undefined) return false;
		throw unreached();
	}
	if (
		listed === undefined &&
		!(await within(FOLDER_WAIT_MS, client.getSession(sessionId)))
	)
		return false;
	const done = await within(
		FOLDER_WAIT_MS,
		client.deleteSession({ sessionId }).then(() => true),
	);
	if (!done) throw unreached();
	return true;
}

/** A chat brought in under another project: its old copy here, in any
 * other folder, deleted (it is listed once, where it now belongs). */
async function removeChatElsewhere(
	context: HostContext,
	sessionId: string,
	keep: string,
): Promise<void> {
	const seen = new Set<string>([keep]);
	for (const city of await cityPlaces(context))
		for (const root of city.roots) {
			if (seen.has(root)) continue;
			seen.add(root);
			if (!(await deleteChatIn(context, root, sessionId))) continue;
			const layout = readChatFolders(city.primary || root);
			if (layout.membership[sessionId]) {
				delete layout.membership[sessionId];
				writeChatFolders(city.primary || root, layout);
			}
		}
}

/** A sidebar folder deleted elsewhere, taken out wherever it is here. Its
 * chats are no longer filed in it and its folders move up a level. */
async function removeFolderHere(
	context: HostContext,
	folderId: string,
): Promise<boolean> {
	let removed = false;
	const seen = new Set<string>();
	for (const city of await cityPlaces(context)) {
		const root = city.primary;
		if (!root || seen.has(root)) continue;
		seen.add(root);
		const layout = readChatFolders(root);
		const folder = layout.folders.find((item) => item.id === folderId);
		if (!folder) continue;
		layout.folders = layout.folders
			.filter((item) => item.id !== folderId)
			.map((item) => {
				if (item.parentId !== folderId) return item;
				const { parentId: _parentId, ...rest } = item;
				return folder.parentId ? { ...rest, parentId: folder.parentId } : rest;
			});
		for (const [sessionId, id] of Object.entries(layout.membership))
			if (id === folderId) delete layout.membership[sessionId];
		writeChatFolders(root, layout);
		removed = true;
	}
	return removed;
}

/** The folder here a project's chats live in (made in the cloud). */
async function folderHere(
	context: HostContext,
	project: string,
	projects: Map<string, ProjectBody>,
	state: State,
	name?: string,
): Promise<{ root: string; layoutRoot: string } | undefined> {
	const places = await cityPlaces(context);
	const found = places.find(
		(city) => projectOf(city, state.aliases).key === project,
	);
	if (found?.primary) return { root: found.primary, layoutRoot: found.primary };
	if (!context.cloud) return undefined;
	const body =
		projects.get(project) ??
		((
			await ownServer<RecordView>(
				context,
				`/v1/sync/record?${new URLSearchParams({ kind: "project", id: project })}`,
			).catch(() => undefined)
		)?.body as ProjectBody | undefined);
	if (body?.remote) {
		try {
			const { addRepository } = await import("./cloud-workspace.js");
			const added = await addRepository(context, body.remote);
			state.aliases[added.folder] = project;
			return { root: added.folder, layoutRoot: added.folder };
		} catch {
			// No Git sign-in yet, say: in a folder of its name instead.
		}
	}
	const label = (body?.name ?? name ?? project.replace(/^[a-z]+:/, ""))
		.replace(/[^A-Za-z0-9._ -]+/g, "-")
		.replace(/^\.+/, "")
		.slice(0, 80);
	const home = (await context.folders()).find((folder) => folder.home)?.path;
	if (!home || !label) return undefined;
	const dir = join(home, COMPUTER_FOLDERS, label);
	await mkdir(dir, { recursive: true });
	state.aliases[dir] = project;
	const added = context.settings.get<string[]>(ADDED) ?? [];
	if (!added.includes(dir)) {
		await context.settings.set(ADDED, [...added, dir]);
		forgetCities();
		context.forgetFolders?.();
	}
	return { root: dir, layoutRoot: dir };
}

async function apply(
	context: HostContext,
	record: RecordView,
	projects: Map<string, ProjectBody>,
	state: State,
): Promise<boolean> {
	const key = keyOf(record.kind, record.id);
	const known = state.known[key];
	const remember = (
		hash: string,
		at?: string,
		p?: string,
		c?: string,
		from?: Known["from"],
	) => {
		state.known[key] = {
			seq: record.seq,
			hash,
			...(at ? { at } : {}),
			...(p ? { p } : {}),
			...(known?.mine ? { mine: known.mine } : {}),
			...((c ?? known?.c) ? { c: c ?? known?.c } : {}),
			...(from ? { from } : {}),
		};
	};
	if (record.kind === "folder") {
		const body = record.body as FolderBody | null;
		const place = body
			? await folderHere(context, body.project, projects, state)
			: undefined;
		if (record.deleted || !body) {
			// Gone here too: kept, it would be sent back as this place's own.
			const removed = await removeFolderHere(context, record.id);
			remember("deleted");
			return removed;
		}
		if (!place) return false;
		const layout = readChatFolders(place.layoutRoot);
		const folder: ChatFolder = {
			id: record.id,
			name: body.name,
			...(body.parentId ? { parentId: body.parentId } : {}),
			...(body.kind ? { kind: body.kind } : {}),
			...(body.objective ? { objective: body.objective } : {}),
			...(body.parentSessionId
				? { parentSessionId: body.parentSessionId }
				: {}),
			...(body.createdAt ? { createdAt: body.createdAt } : {}),
		};
		if (!state.folderAliases) state.folderAliases = {};
		const aliases = state.folderAliases;
		const parentHere = (id: string | undefined) =>
			id ? (aliases[id] ?? id) : undefined;
		if (folder.parentId) folder.parentId = parentHere(folder.parentId);
		const at = layout.folders.findIndex((item) => item.id === record.id);
		// The same folder made in two places (each made its own "From Slack"):
		// both keep the one with the smaller id, so chats filed in either are
		// in one folder everywhere, and neither is sent back and forth.
		const twin =
			at >= 0
				? undefined
				: layout.folders.find(
						(item) =>
							item.id !== record.id &&
							sameFolder(item, folder) &&
							(item.parentId ?? "") === (folder.parentId ?? ""),
					);
		if (twin && twin.id < record.id) {
			aliases[record.id] = twin.id;
			remember(sha(stable(body)));
			return true;
		}
		if (twin) {
			// This one stands for both: the one here takes its id.
			aliases[twin.id] = record.id;
			for (const item of layout.folders)
				if (item.parentId === twin.id) item.parentId = record.id;
			for (const [sessionId, id] of Object.entries(layout.membership))
				if (id === twin.id) layout.membership[sessionId] = record.id;
			layout.folders = layout.folders.filter((item) => item !== twin);
		}
		if (at >= 0) layout.folders[at] = folder;
		else layout.folders.push(folder);
		writeChatFolders(place.layoutRoot, layout);
		remember(sha(stable(body)));
		return true;
	}
	if (record.kind === "chat") {
		const body = record.body as ChatBody | null;
		if (record.deleted || !body) {
			// Deleted elsewhere: it goes here too.
			for (const city of await cityPlaces(context))
				for (const root of city.roots)
					await deleteChatIn(context, root, record.id);
			remember("deleted");
			return true;
		}
		const place = await folderHere(
			context,
			body.project,
			projects,
			state,
			body.projectName,
		);
		if (!place) return false;
		// Its folder's HitchQuill only when needed: started for nothing, one
		// whose history key is missing can hold up the whole pass.
		const clientHere = () => context.client(place.root);
		const blobHash = body.hash;
		// Its history here is this one already (sent from here, or brought).
		// Moved to another project elsewhere: brought in where that project's
		// chats live here, and taken out of where it was.
		const movedFrom =
			known?.p && known.p !== body.project && known.hash !== "deleted"
				? known.p
				: undefined;
		const sameHistory = !movedFrom && known?.hash.split(":")[1] === blobHash;
		// Known, but not where its project's chats live here (moved while an
		// older version ran, which kept it where it was): brought in there.
		const listed = sameHistory
			? await indexHas(place.root, record.id)
			: undefined;
		const misplaced =
			sameHistory &&
			(listed === undefined
				? !(await within(
						FOLDER_WAIT_MS,
						clientHere().then((client) => client.getSession(record.id)),
					))
				: !listed);
		const haveIt = sameHistory && !misplaced;
		let brought: string | undefined;
		if (!haveIt) {
			const content = await getBlob(context, body.blob);
			const blob = JSON.parse(content) as Blob;
			brought = contentOf(blob.session);
			const client = await clientHere();
			await client.syncSession({
				sessionId: record.id,
				session: blob.session,
				create: true,
			});
			// Its history as kept here, which can differ from what came (a
			// field this place does not keep): noted as it came, the next pass
			// would take the difference for a change and send it back, and the
			// two places would pass it to and fro.
			const kept = await within(
				EXPORT_WAIT_MS,
				client.exportSession({
					sessionId: record.id,
					format: "json",
					shareSafe: false,
					// As this place would send it: cut the same way, or a cut
					// chat would look changed and go back once for nothing.
					budget: CHAT_COPY_BUDGET,
				}),
			);
			if (kept) brought = contentOf(kept.content) ?? brought;
			if (blob.subagents?.length) {
				const dir = join(place.root, SYNCED_SUBAGENTS);
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, `${record.id}.json`),
					JSON.stringify(blob.subagents),
				);
			}
			if (blob.review)
				await takeSharedFinds(context, record.id, blob.review).catch(
					() => undefined,
				);
			if (blob.files) {
				const dir = resultsDir(place.root, record.id);
				await mkdir(dir, { recursive: true });
				for (const [name, text] of Object.entries(blob.files))
					if (/^[A-Za-z0-9._-]{1,120}$/.test(name))
						await writeFile(join(dir, name), text);
			}
			if (movedFrom || misplaced)
				await removeChatElsewhere(context, record.id, place.root);
			context.send("chat.synced", { folder: place.root, sessionId: record.id });
		}
		const layout = readChatFolders(place.layoutRoot);
		const folderId = body.folderId
			? layout.folders.some((item) => item.id === body.folderId)
				? body.folderId
				: state.folderAliases?.[body.folderId]
			: undefined;
		if (folderId && layout.folders.some((item) => item.id === folderId)) {
			if (layout.membership[record.id] !== folderId)
				moveChatSession(place.layoutRoot, record.id, folderId);
		} else if (!body.folderId && layout.membership[record.id])
			moveChatSession(place.layoutRoot, record.id, undefined);
		const pinned = context.settings.get<string[]>("workspace.pinned") ?? [];
		const isPinned = pinned.includes(record.id);
		if (body.pinned && !isPinned)
			await context.settings.set("workspace.pinned", [...pinned, record.id]);
		if (!body.pinned && isPinned)
			await context.settings.set(
				"workspace.pinned",
				pinned.filter((id) => id !== record.id),
			);
		const archivedHere =
			context.settings.get<Record<string, string>>(ARCHIVED_SETTING) ?? {};
		if ((archivedHere[record.id] ?? "") !== (body.archivedAt ?? "")) {
			const next = { ...archivedHere };
			if (body.archivedAt) next[record.id] = body.archivedAt;
			else delete next[record.id];
			await context.settings.set(ARCHIVED_SETTING, next);
		}
		// What it is here now, so the next send leaves it be.
		const { blob: _blob, hash: _hash, ...rest } = body;
		const filedHere = readChatFolders(place.layoutRoot).membership[record.id];
		const sentBody = {
			...rest,
			...(filedHere ? { folderId: filedHere } : {}),
			blob: body.blob,
			hash: blobHash,
		};
		if (!filedHere) delete sentBody.folderId;
		remember(
			`${sha(stable(sentBody))}:${blobHash}`,
			body.updatedAt,
			body.project,
			brought,
			{ project: body.project, name: body.projectName },
		);
		return true;
	}
	// A deletion is remembered as one: otherwise this place takes the record
	// for gone since it was brought in and sends the deletion back, and two
	// places pass it to and fro for ever.
	if (record.deleted) {
		remember("deleted");
		return false;
	}
	if (record.kind === "project") {
		remember(sha(stable(record.body)));
		const before = JSON.stringify(
			context.settings.get<Record<string, unknown>>("store.projectLooks")?.[
				record.id
			] ?? null,
		);
		await rememberProjectLook(context, record.id, readProjectLook(record.body));
		const after = JSON.stringify(
			context.settings.get<Record<string, unknown>>("store.projectLooks")?.[
				record.id
			] ?? null,
		);
		if (before === after) return false;
		forgetCities();
		return true;
	}
	if (record.kind === "setting") return applySetting(context, record, state);
	// Tasks and their runs are kept in the store; the app shows and applies
	// them later (docs/design/one-store.md, step 3).
	remember(sha(stable(record.body)));
	return false;
}

/**
 * A shared setting another place changed, here too. The latest change wins,
 * except the first time a setting meets its copy from elsewhere: a computer
 * keeps its own (and sends it), the cloud takes the computer's, so a world
 * arranged on the computer is what both show. Work across cities is merged.
 */
async function applySetting(
	context: HostContext,
	record: RecordView,
	state: State,
): Promise<boolean> {
	const key = keyOf(record.kind, record.id);
	const known = state.known[key];
	if (!SHARED_SETTINGS.includes(record.id)) return false;
	if (known && known.seq >= record.seq) return false;
	const remember = (hash: string, mine?: string) => {
		state.known[key] = {
			seq: record.seq,
			hash,
			...(mine ? { mine } : {}),
		};
	};
	const theirs = sha(stable(record.body));
	const local = context.settings.get<unknown>(record.id);
	if (record.deleted) {
		remember("deleted");
		return false;
	}
	const value = (record.body as { value?: unknown } | null)?.value;
	if (value === undefined) return false;
	if (!known && local !== undefined && !context.cloud) {
		// First meeting on a computer: ours stays and is sent.
		remember(theirs);
		return false;
	}
	if (record.id === COLLABORATIONS) {
		const merged = mergeCollaborations(local, value);
		const mergedHash = sha(stable({ value: merged }));
		await context.settings.set(record.id, merged);
		// Ours too when nothing here was missing from theirs; otherwise the
		// merge is sent back.
		remember(theirs, mergedHash === theirs ? theirs : undefined);
		return true;
	}
	if (stable(local) === stable(value)) {
		remember(theirs, theirs);
		return false;
	}
	await context.settings.set(record.id, value);
	remember(theirs, theirs);
	return true;
}

type Collaboration = {
	count: number;
	lastAt: number;
	chats: Array<{ threadId: string; title?: string; at: number }>;
};

/** Two places' work across, as one: the higher count and later time of
 * each pair, and every chat either saw (the latest few). */
export function mergeCollaborations(
	ours: unknown,
	theirs: unknown,
): Record<string, Collaboration> {
	const read = (value: unknown) =>
		value && typeof value === "object"
			? (value as Record<string, Partial<Collaboration>>)
			: {};
	const a = read(ours);
	const b = read(theirs);
	const out: Record<string, Collaboration> = {};
	for (const pair of [
		...new Set([...Object.keys(a), ...Object.keys(b)]),
	].sort()) {
		const left = a[pair] ?? {};
		const right = b[pair] ?? {};
		const chats = new Map<string, Collaboration["chats"][number]>();
		for (const chat of [...(left.chats ?? []), ...(right.chats ?? [])]) {
			if (!chat || typeof chat.threadId !== "string") continue;
			const seen = chats.get(chat.threadId);
			if (!seen || Number(chat.at) > Number(seen.at))
				chats.set(chat.threadId, chat);
		}
		const kept = [...chats.values()]
			.sort(
				(x, y) =>
					Number(y.at) - Number(x.at) || x.threadId.localeCompare(y.threadId),
			)
			.slice(0, 6);
		out[pair] = {
			count: Math.max(Number(left.count) || 0, Number(right.count) || 0),
			lastAt: Math.max(Number(left.lastAt) || 0, Number(right.lastAt) || 0),
			chats: kept,
		};
	}
	return out;
}

// ---------------------------------------------------------------- backfill

/**
 * Run chats left unfiled ("Scheduled: <task>"): filed under Scheduled tasks
 * / <task> in their project, as runs are filed now, so every place shows
 * them under their task. Once per computer.
 */
async function fileRunChats(context: HostContext): Promise<number> {
	let filed = 0;
	for (const city of await cityPlaces(context, true)) {
		if (!city.primary) continue;
		const layout = readChatFolders(city.primary);
		for (const root of city.roots) {
			for await (const page of chatPages(context, root)) {
				for (const chat of page) {
					const name = /^Scheduled: (.+?)(?: · .*| \(\d+ runs\))?$/.exec(
						chat.title,
					)?.[1];
					if (!name || layout.membership[chat.id] || chat.parentSessionId)
						continue;
					try {
						const folderId = ensureTaskFolder(city.primary, name.trim());
						moveChatSession(city.primary, chat.id, folderId);
						layout.membership[chat.id] = folderId;
						filed += 1;
					} catch {
						// A layout that can't be written leaves it where it is.
					}
				}
			}
		}
	}
	return filed;
}

/** A folder's chats a page at a time: from its index when it has one (its
 * HitchQuill is not started or waited on), otherwise from its HitchQuill. */
async function* chatPages(
	context: HostContext,
	root: string,
): AsyncGenerator<
	Array<{ id: string; title: string; parentSessionId?: string }>
> {
	try {
		const index = JSON.parse(
			await readFile(
				join(root, ".hitchquill", "sessions", "index.json"),
				"utf8",
			),
		) as { entries?: Record<string, unknown> };
		if (index?.entries && typeof index.entries === "object") {
			yield Object.values(index.entries).filter(
				(
					entry,
				): entry is { id: string; title: string; parentSessionId?: string } =>
					!!entry &&
					typeof (entry as { id?: unknown }).id === "string" &&
					typeof (entry as { title?: unknown }).title === "string",
			);
			return;
		}
	} catch {
		// No index: asked of its HitchQuill below.
	}
	const client = await within(FOLDER_WAIT_MS, context.client(root));
	if (!client) return;
	for (let offset = 0; ; offset += PAGE) {
		const page = await within(
			FOLDER_WAIT_MS,
			client.listSessionSummaries({ limit: PAGE, offset }),
		);
		if (!page) return;
		yield page;
		if (page.length < PAGE) return;
	}
}

/**
 * Before a turn: this chat's newer history from another place, brought in
 * now (one small request when there is none). True when it changed.
 */
export async function pullChat(
	context: HostContext,
	sessionId: string,
	options: { timeoutMs?: number } = {},
): Promise<boolean> {
	if (!(await copiesEnabled(context))) return false;
	const by = await placeOf(context);
	const record = await ownServer<RecordView>(
		context,
		`/v1/sync/record?${new URLSearchParams({ kind: "chat", id: sessionId })}`,
		{ timeoutMs: options.timeoutMs ?? 3_000 },
	).catch(() => undefined);
	if (!record || record.by === by || record.deleted) return false;
	const state = stateOf(context);
	const key = keyOf("chat", sessionId);
	const known = state.known[key];
	const body = record.body as ChatBody;
	if (known && known.seq >= record.seq) return false;
	if (known?.hash.split(":")[1] === body.hash) return false;
	await apply(context, record, new Map(), state);
	// Only this chat's note: the engine keeps the rest.
	const fresh = stateOf(context);
	const now = state.known[key];
	if (now) fresh.known[key] = now;
	fresh.aliases = { ...fresh.aliases, ...state.aliases };
	fresh.folderAliases = {
		...(fresh.folderAliases ?? {}),
		...(state.folderAliases ?? {}),
	};
	await context.settings.set(STATE, fresh);
	return true;
}

/** Cloud: chats made from copies before 2.0.36, under ids of their own.
 * The store brings each in again under its own id. */
async function dropOldLinks(context: HostContext): Promise<void> {
	const links =
		context.settings.get<Record<string, { here?: string }>>("chatSync.links") ??
		{};
	const ids = Object.keys(links);
	if (!ids.length) return;
	for (const id of ids) {
		const client = await context.client(links[id]?.here).catch(() => undefined);
		await client?.deleteSession({ sessionId: id }).catch(() => undefined);
	}
	await context.settings.set("chatSync.links", {});
}

/**
 * Cloud: a computer folder that copies before 2.0.36 made under the
 * folder's own name ("atlas" for the project "Atlas"), emptied when its
 * copies went: no longer listed, so a project shows once. One with a chat
 * or a sidebar folder, or standing in for a project, stays.
 */
async function dropEmptyLeftovers(
	context: HostContext,
	state: State,
): Promise<void> {
	const home = (await context.folders()).find((folder) => folder.home)?.path;
	if (!home) return;
	const under = join(home, COMPUTER_FOLDERS);
	const added = context.settings.get<string[]>(ADDED) ?? [];
	const drop = new Set<string>();
	for (const dir of added) {
		if (!dir.startsWith(`${under}/`) || state.aliases[dir]) continue;
		if (readChatFolders(dir).folders.length) continue;
		const client = await context.client(dir).catch(() => undefined);
		const page = await client
			?.listSessionSummaries({ limit: 1, offset: 0 })
			.catch(() => undefined);
		if (page && page.length === 0) drop.add(dir);
	}
	if (!drop.size) return;
	await context.settings.set(
		ADDED,
		added.filter((dir) => !drop.has(dir)),
	);
	forgetCities();
	context.forgetFolders?.();
}

/** Cloud: the project a folder stands in for (a clone, or a folder of its
 * name), so the map names its repository rather than "Local folder". */
export function projectStoodFor(
	context: HostContext,
	root: string | undefined,
): string | undefined {
	return root ? context.settings.get<State>(STATE)?.aliases?.[root] : undefined;
}

/** Sub-agent runs another place made for this chat (kept when it came). */
export async function syncedSubagents(
	root: string | undefined,
	sessionId: string,
): Promise<Array<Record<string, unknown>>> {
	if (!root) return [];
	try {
		const runs = JSON.parse(
			await readFile(join(root, SYNCED_SUBAGENTS, `${sessionId}.json`), "utf8"),
		);
		return Array.isArray(runs) ? runs : [];
	} catch {
		return [];
	}
}
