/**
 * The server's copy of each chat (docs/design/cloud-workspace.md, "Chats in
 * sync"): after each turn the whole chat goes to the team server in the
 * background, sealed there and readable only by its owner, so the browser
 * shows it and can carry it on in the cloud workspace, and the computer
 * brings in what was done there (chat-sync.ts).
 *
 * - Always on with a team server; nothing to turn on.
 * - A cloud workspace uploads only the chats it carries on for a computer
 *   (its own chats live on the server already).
 * - The copy is the same bundle Continue in… carries (handoff.ts), with every
 *   step as it shows, made without pushing anything.
 * - Deleting a chat here deletes its copy; a chat continued somewhere else
 *   while this computer was off is marked moved here when it comes back.
 *
 * The `chatCopies.*` reads work on every host (the cloud's included, with its
 * workspace token), so the page asks whichever host it has.
 */
import { basename } from "node:path";
import type { Session } from "@hitchquill/protocol";
import { accountService } from "./account.js";
import { openPayload } from "./chat.js";
import {
	forgetLink,
	knownRevision,
	linkOf,
	originOf,
	placeOf,
	pullNewer,
	setKnown,
	sidebarPath,
	syncAll,
} from "./chat-sync.js";
import { id, oneOf, RequestError, record, text } from "./check.js";
import { bundleFor, checkBundle, type HandoffBundle } from "./handoff.js";
import { markMoved, movedTo } from "./moved-chats.js";
import { computerName, ownComputerIdentity } from "./remote-service.js";
import { type Handlers, type HostContext, handler } from "./types.js";

export const ENABLED = "chatCopies.enabled";
/** Whether this computer's newest chats were sent once already. */
// (A new name: 2.0.31 marked it done even when the server refused.)
const SEEDED = "chatSync.sent";
/** Whether every chat went again with its sidebar folders (2.0.35). */
const FOLDERS_SENT = "chatSync.foldersSent";
/** Chats `chatCopies.set` uploads when the switch goes on. */
const RECENT = 150;
const COMPUTER = /^[A-Za-z0-9:_-]{1,128}$/;

export type CopySummary = {
	title: string;
	folder: string;
	folderName: string;
	updatedAt: string;
	messages: number;
	lastText?: string;
	branch?: string;
	remote?: string;
	revision?: number;
	by?: string;
};

export type MovedTarget = {
	environment: "cloud" | "computer";
	name: string;
	sessionId: string;
};

/** Test seams. */
export type ChatCopiesDeps = {
	fetch: typeof fetch;
	/** The team server and this host's own sign-in, or nothing. */
	server(
		context: HostContext,
	): Promise<{ url: string; token: string } | undefined>;
	debounceMs: number;
	now(): number;
};

async function defaultServer(
	context: HostContext,
): Promise<{ url: string; token: string } | undefined> {
	if (context.cloud)
		return { url: context.cloud.serverUrl, token: await context.cloud.token() };
	const server = await (await accountService(context))
		.relayServer()
		.catch(() => ({ problem: "no account" }) as const);
	return "problem" in server
		? undefined
		: { url: server.serverUrl, token: server.token };
}

let deps: ChatCopiesDeps = {
	fetch: (...args) => globalThis.fetch(...args),
	server: defaultServer,
	debounceMs: 1_000,
	now: Date.now,
};
export function setChatCopiesDeps(next: Partial<ChatCopiesDeps>): void {
	deps = { ...deps, ...next };
}

export class ServerError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
	) {
		super(`The team server answered ${status}`);
	}
}

/** A request to the team server as this host: the person's sign-in on a
 * computer, the workspace token in the cloud. */
export async function ownServer<T>(
	context: HostContext,
	path: string,
	init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
	const server = await deps.server(context);
	if (!server) throw new RequestError("Sign in to HitchQuill first");
	const response = await deps.fetch(
		`${server.url.replace(/\/+$/, "")}${path}`,
		{
			method: init.method ?? "GET",
			headers: {
				authorization: `Bearer ${server.token}`,
				accept: "application/json",
				...(init.body === undefined
					? {}
					: { "content-type": "application/json" }),
			},
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
			redirect: "manual",
			signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
		},
	);
	const body = await response.text();
	if (!response.ok) throw new ServerError(response.status, body);
	return (body ? JSON.parse(body) : {}) as T;
}

// ---------- whether copies are on ----------

type PerHost = {
	workspaces?: { at: number; on: boolean };
	registered?: Promise<string>;
	timers: Map<string, ReturnType<typeof setTimeout>>;
};
const hosts = new WeakMap<HostContext, PerHost>();
function per(context: HostContext): PerHost {
	let entry = hosts.get(context);
	if (!entry) {
		entry = { timers: new Map() };
		hosts.set(context, entry);
	}
	return entry;
}

/** Whether the server gives this person cloud workspaces (asked at most every
 * ten minutes): copies and Library sync are for them. */
export async function hasWorkspaces(context: HostContext): Promise<boolean> {
	if (context.cloud) return true;
	const entry = per(context);
	const at = deps.now();
	if (entry.workspaces && at - entry.workspaces.at < 10 * 60_000)
		return entry.workspaces.on;
	const on = await ownServer<{ enabled?: unknown }>(
		context,
		"/v1/web/workspace",
	)
		.then((answer) => answer.enabled === true)
		.catch(() => false);
	entry.workspaces = { at, on };
	return on;
}

/** Whether this place can send copies: it has a team server. */
async function available(context: HostContext): Promise<boolean> {
	return Boolean(await deps.server(context).catch(() => undefined));
}

/** Copies are always on with a team server. */
export async function copiesEnabled(context: HostContext): Promise<boolean> {
	return available(context);
}

/** This computer's id on the server, registered there once per run (the same
 * claim the relay's line makes, so a computer with the relay off still has a
 * name in the browser). */
export function registeredComputer(context: HostContext): Promise<string> {
	const entry = per(context);
	if (!entry.registered) {
		entry.registered = register(context).catch((error) => {
			entry.registered = undefined;
			throw error;
		});
	}
	return entry.registered;
}

async function register(context: HostContext): Promise<string> {
	const name =
		context.environment?.kind === "computer" &&
		context.environment.name !== "This computer"
			? context.environment.name
			: computerName();
	const claim = async (fresh: boolean) => {
		const identity = await ownComputerIdentity(context, fresh);
		await ownServer(context, "/v1/relay/device-ticket", {
			method: "POST",
			body: { ...identity, name },
		});
		return identity.computerId;
	};
	try {
		return await claim(false);
	} catch (error) {
		// Someone else holds this id: carry on under a new one, as the line does.
		if (error instanceof ServerError && error.status === 409)
			return claim(true);
		throw error;
	}
}

const ownId = (context: HostContext) =>
	context.settings.get<string>("computerId");

// ---------- uploading ----------

function summaryOf(
	bundle: HandoffBundle,
	exported: Session,
	home: string | undefined,
): CopySummary {
	const folder = bundle.from.folder;
	const visible = exported.messages.filter(
		(message) =>
			(message.role === "user" || message.role === "assistant") &&
			message.metadata?.hidden !== true &&
			typeof message.content === "string" &&
			message.content.trim(),
	);
	const last = visible.at(-1)?.content.trim();
	return {
		title: bundle.title.slice(0, 200),
		folder,
		folderName:
			!folder || folder === home
				? "Personal"
				: basename(folder).slice(0, 200) || folder.slice(0, 200),
		updatedAt: exported.updatedAt,
		messages: visible.length,
		...(last ? { lastText: last.slice(0, 300) } : {}),
		...(bundle.repo?.branch ? { branch: bundle.repo.branch } : {}),
		...(bundle.repo ? { remote: bundle.repo.remote } : {}),
	};
}

/** Sends one chat's copy now, as the next revision. False when it was not
 * sent (no server, moved, too long, a cloud workspace's own chat). */
export async function uploadCopy(
	context: HostContext,
	folder: string | undefined,
	sessionId: string,
): Promise<boolean> {
	if (movedTo(context, sessionId)) return false;
	if (!(await copiesEnabled(context))) return false;
	const origin = await originOf(context, sessionId);
	if (!origin) return false;
	const made = await bundleFor(context, folder, sessionId, "copy", {
		full: true,
	});
	if (!made) return false;
	const home = (await context.folders()).find((item) => item.home)?.path;
	// Where it is filed, so the browser files it the same way.
	const chatFolders = context.cloud
		? (linkOf(context, sessionId)?.sidebar ?? [])
		: sidebarPath(folder ?? home ?? "", sessionId);
	if (chatFolders.length) made.bundle.from.chatFolders = chatFolders;
	const summary = summaryOf(
		made.bundle,
		JSON.parse(made.bundle.session) as Session,
		home,
	);
	// The cloud writes the computer's chat: it keeps the computer's folder.
	if (origin.folder !== undefined) summary.folder = origin.folder;
	if (origin.folderName) summary.folderName = origin.folderName;
	const revision = knownRevision(context, sessionId) + 1;
	await ownServer(
		context,
		`/v1/chat-copies/${encodeURIComponent(origin.computerId)}/${encodeURIComponent(origin.sessionId)}`,
		{
			method: "PUT",
			body: {
				summary: { ...summary, revision, by: placeOf(context) },
				bundle: made.bundle,
			},
			timeoutMs: 60_000,
		},
	);
	await setKnown(context, sessionId, revision);
	return true;
}

/** A turn ended (chat.ts): the copy follows a moment later, in the
 * background, once per burst of turns. */
export function turnEnded(
	context: HostContext,
	folder: string | undefined,
	sessionId: string,
): void {
	const { timers } = per(context);
	const key = `${folder ?? ""}\u0000${sessionId}`;
	clearTimeout(timers.get(key));
	const timer = setTimeout(() => {
		timers.delete(key);
		void uploadCopy(context, folder, sessionId).catch((error) =>
			console.log(`[copies] not sent: ${String(error)}`),
		);
	}, deps.debounceMs);
	(timer as { unref?: () => void }).unref?.();
	timers.set(key, timer);
}

/** A chat was deleted here: its copy goes too. */
export async function copyDeleted(
	context: HostContext,
	sessionId: string,
): Promise<void> {
	const origin = context.cloud
		? await forgetLink(context, sessionId)
		: ownId(context)
			? { computerId: ownId(context) as string, sessionId }
			: undefined;
	if (!origin || !(await copiesEnabled(context))) return;
	await ownServer(
		context,
		`/v1/chat-copies/${encodeURIComponent(origin.computerId)}/${encodeURIComponent(origin.sessionId)}`,
		{ method: "DELETE" },
	).catch(() => undefined);
}

/** The newest chats of every folder, uploaded one at a time. */
/** The newest chats of every folder not sent yet, one at a time. Returns
 * how many were sent and how many could not be (the first failure in
 * `error`), so the first send is tried again until it went through. */
async function uploadRecent(
	context: HostContext,
	/** Every chat again, sent before or not (newer turns brought in first). */
	again = false,
): Promise<{ sent: number; failed: number; error?: unknown }> {
	const found: Array<{ folder: string; id: string; updatedAt: string }> = [];
	for (const folder of await context.folders()) {
		const client = await context.client(folder.path).catch(() => undefined);
		if (!client) continue;
		const chats = await client
			.listSessionSummaries({ limit: RECENT, offset: 0 })
			.catch(() => []);
		for (const chat of chats)
			if (!chat.sideChat && !chat.parentSessionId)
				found.push({
					folder: folder.path,
					id: chat.id,
					updatedAt: chat.updatedAt,
				});
	}
	found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	let sent = 0;
	let failed = 0;
	let error: unknown;
	for (const chat of found.slice(0, RECENT)) {
		if (!again && knownRevision(context, chat.id) > 0) continue;
		try {
			if (again && knownRevision(context, chat.id) > 0)
				await pullNewer(context, chat.folder, chat.id, { timeoutMs: 10_000 });
			if (await uploadCopy(context, chat.folder, chat.id)) sent += 1;
		} catch (cause) {
			// A folder whose history can't be opened here (its key is gone) can
			// never be sent: asking again would not change that.
			if (String(cause).includes("SESSION_STORE_KEY_MISSING")) continue;
			failed += 1;
			error ??= cause;
		}
	}
	return { sent, failed, ...(error ? { error } : {}) };
}

/** Chats continued elsewhere while this computer was off: marked here, so
 * they take no new message. */
export async function applyMoved(context: HostContext): Promise<number> {
	if (context.cloud) return 0;
	const computerId = ownId(context);
	if (!computerId || !(await copiesEnabled(context))) return 0;
	const { moved } = await ownServer<{
		moved?: Array<{ sessionId?: unknown; to?: Record<string, unknown> }>;
	}>(context, `/v1/chat-copies/${encodeURIComponent(computerId)}/moved`);
	let marked = 0;
	for (const item of moved ?? []) {
		const to = item.to;
		if (
			typeof item.sessionId !== "string" ||
			!to ||
			(to.environment !== "cloud" && to.environment !== "computer") ||
			typeof to.name !== "string" ||
			typeof to.sessionId !== "string" ||
			movedTo(context, item.sessionId)
		)
			continue;
		await markMoved(context, item.sessionId, {
			environment: to.environment,
			name: to.name,
			sessionId: to.sessionId,
		});
		marked += 1;
	}
	if (marked) context.send("hosts", {});
	return marked;
}

/** At launch and every half minute: brings in turns taken elsewhere (and, on
 * a computer, chats moved while it was off). Returns the stop. */
export function startChatCopies(
	context: HostContext,
	options: { everyMs?: number; log?: (message: string) => void } = {},
): () => void {
	let busy = false;
	let seedAt = Number.NEGATIVE_INFINITY;
	const tick = () => {
		if (busy) return;
		busy = true;
		void (async () => {
			if (!context.cloud) {
				// The first time: this computer's newest chats, so the browser
				// has them before their next turn.
				// Marked done only once every chat went through; a server that
				// refuses (an older one, say) is asked again ten minutes on.
				const seededOnce = context.settings.get<boolean>(SEEDED) === true;
				if (
					(!seededOnce || !context.settings.get<boolean>(FOLDERS_SENT)) &&
					deps.now() - seedAt >= 10 * 60_000 &&
					(await copiesEnabled(context))
				) {
					seedAt = deps.now();
					// Sent before 2.0.35: once more, with their sidebar folders.
					const seeded = await uploadRecent(context, seededOnce);
					if (seeded.failed)
						options.log?.(
							`[copies] ${seeded.failed} chat(s) not sent yet: ${String(seeded.error)}`,
						);
					else {
						await context.settings.set(SEEDED, true);
						await context.settings.set(FOLDERS_SENT, true);
					}
				}
				await applyMoved(context);
			}
			await syncAll(context);
		})()
			.catch((error) => options.log?.(`[copies] ${String(error)}`))
			.finally(() => {
				busy = false;
			});
	};
	const first = setTimeout(tick, 5_000);
	const every = setInterval(tick, options.everyMs ?? 30_000);
	(first as { unref?: () => void }).unref?.();
	(every as { unref?: () => void }).unref?.();
	return () => {
		clearTimeout(first);
		clearInterval(every);
	};
}

// ---------- the page's requests ----------

const computerOf = (value: unknown) => {
	const computerId = text(value, "computerId", { max: 128 });
	if (!COMPUTER.test(computerId))
		throw new RequestError("computerId is not a computer");
	return computerId;
};
const where = (input: Record<string, unknown>) => ({
	computerId: computerOf(input.computerId),
	sessionId: id(input.sessionId, "sessionId"),
});
const path = (computerId: string, sessionId: string) =>
	`/v1/chat-copies/${encodeURIComponent(computerId)}/${encodeURIComponent(sessionId)}`;

type Copy = {
	summary: CopySummary;
	bundle: HandoffBundle;
	movedTo?: MovedTarget & { at?: string };
};

export const chatCopyHandlers: Handlers = {
	/** Brings in turns taken elsewhere now, instead of at the next tick. */
	/** Brings in what changed elsewhere and sends what changed here, now
	 * (the one store, store-sync.ts). */
	"chatCopies.syncNow": handler(
		() => ({}),
		async (_params, context) => {
			const { syncOnce } = await import("./store-sync.js");
			const done = await syncOnce(context);
			return { changed: done.brought, sent: done.sent };
		},
	),
	"chatCopies.status": handler(
		() => ({}),
		async (_params, context) => ({
			available: await available(context),
			enabled: await copiesEnabled(context),
		}),
	),
	"chatCopies.set": handler(
		(input) => ({
			enabled: input.enabled === true,
		}),
		async ({ enabled }, context) => {
			if (context.cloud)
				throw new RequestError("A cloud workspace's chats are on the server");
			await context.settings.set(ENABLED, enabled);
			const computerId = ownId(context);
			if (!enabled) {
				let deleted = 0;
				if (computerId)
					deleted =
						(
							await ownServer<{ deleted?: number }>(
								context,
								`/v1/chat-copies/${encodeURIComponent(computerId)}`,
								{ method: "DELETE" },
							)
						).deleted ?? 0;
				return { enabled: false, deleted };
			}
			void uploadRecent(context).catch(() => undefined);
			return { enabled: await copiesEnabled(context) };
		},
	),
	"chatCopies.list": handler(
		() => ({}),
		async (_params, context) => {
			const { copies } = await ownServer<{
				copies?: Array<{ computerId?: string }>;
			}>(context, "/v1/chat-copies");
			const own = context.cloud ? undefined : ownId(context);
			return {
				copies: (copies ?? []).filter((copy) => copy.computerId !== own),
			};
		},
	),
	"chatCopies.get": handler(where, async ({ computerId, sessionId }, context) =>
		ownServer<Copy>(context, path(computerId, sessionId), {
			timeoutMs: 60_000,
		}),
	),
	/** The copy as `chat.open` answers, read-only. */
	"chatCopies.view": handler(
		where,
		async ({ computerId, sessionId }, context) => {
			const copy = await ownServer<Copy>(context, path(computerId, sessionId), {
				timeoutMs: 60_000,
			});
			const bundle = checkBundle(copy.bundle);
			const session = JSON.parse(bundle.session) as Session;
			// The export holds every message inline: nothing older to page in.
			session.historySegments = undefined;
			const payload = openPayload(session, []);
			return {
				...payload,
				activeRunId: undefined,
				streaming: false,
				pending: [],
				approvals: [],
				queue: [],
				preferences: {},
				readOnly: true,
				offline: { computerId, name: bundle.from.name },
				summary: copy.summary,
				...(copy.movedTo ? { movedTo: copy.movedTo } : {}),
			};
		},
	),
	"chatCopies.moved": handler(
		(input) => {
			const to = record(input.to, "to");
			return {
				...where(input),
				to: {
					environment: oneOf(to.environment, "environment", [
						"cloud",
						"computer",
					] as const),
					name: text(to.name, "name", { max: 80 }),
					sessionId: id(to.sessionId, "sessionId"),
				},
			};
		},
		async ({ computerId, sessionId, to }, context) => {
			await ownServer(context, `${path(computerId, sessionId)}/moved`, {
				method: "POST",
				body: { to },
			});
			return { ok: true };
		},
	),
};
