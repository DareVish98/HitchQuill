/**
 * One chat's requests, the way HitchQuill Code's chat host (extension
 * src/chat.ts) answers its page: open a chat with its transcript, the runs
 * still going, what waits on the person and its sub-agents; send with
 * attachments, model, effort and permission mode; steer and queue; answer
 * approvals, questions and plans; fork, side chats, rename, rewind, compact,
 * delete and export.
 *
 * A run's events stream to the page as `{ topic: "run", folder, sessionId,
 * runId, event }` and end with `{ topic: "run", ..., end: true }`. Runs the
 * daemon starts on its own (a queued follow-up, a wake) are followed too, and
 * late events (a side answer after the run ended) arrive with `late: true`.
 *
 * The page never names a file path: attachments come as their content (read
 * in the page from a file the person picked), and every folder goes through
 * `context.client(folder)`, which only allows the app's folders.
 */

import type { HitchQuillClient, RunHandle } from "@hitchquill/client";
import { PromptParams, type Session } from "@hitchquill/protocol";
import { accountService } from "./account.js";
import {
	count,
	flag,
	id,
	list,
	oneOf,
	optionalId,
	optionalOneOf,
	optionalText,
	RequestError,
	record,
	text,
} from "./check.js";
import { refuseIfMoved } from "./moved-chats.js";
import { detached } from "./remote.js";
import { nudgeStoreSync, pullChat, syncedSubagents } from "./store-sync.js";
import {
	type Handlers,
	type HostContext,
	handler,
	partialHandler,
} from "./types.js";
import { STALE_RUN_MS } from "./workspace.js";

/** The runs this window streams, by run id. */
const runs = new Map<string, RunHandle>();
/** Messages on their way into each chat: not yet a run, so the chat can still
 * look empty. */
const sending = new Map<string, number>();
/** Clients whose daemon-started runs and late events are forwarded. */
const hooked = new WeakSet<HitchQuillClient>();

export const PERMISSION_MODES = [
	"review",
	"acceptEdits",
	"sandbox",
	"allowlist",
	"unrestricted",
] as const;
export const EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export const IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;
const DELIVERIES = ["auto", "next_step", "after_run"] as const;
const ROUTES = ["steer", "subagent", "side_question", "queue"] as const;
const CHOICES = ["this-time", "always", "sandbox", "deny"] as const;
const GRANT_EFFECTS = ["execute", "write", "network", "git", "secret"] as const;
const LIVE = ["queued", "running", "waiting_approval", "waiting_input"];

/** 10 MB of picture data, base64. */
const MAX_IMAGE_CHARS = 14_000_000;
const MAX_IMAGES = 10;
/** One attached text file, as the page read it. */
const MAX_FILE_CHARS = 400_000;
const MAX_FILES = 20;

// ---------- checks ----------

export function folderOf(input: Record<string, unknown>): string | undefined {
	return optionalText(input.folder, "folder", 4096);
}

function where(input: Record<string, unknown>) {
	return {
		folder: folderOf(input),
		sessionId: id(input.sessionId, "sessionId"),
	};
}

export function checkImage(value: unknown, name: string) {
	const image = record(value, name);
	const data = text(image.dataBase64, `${name}.dataBase64`, {
		max: MAX_IMAGE_CHARS,
	});
	if (!/^[A-Za-z0-9+/=\s]+$/.test(data))
		throw new RequestError(`${name} is not a picture`);
	return {
		id: id(image.id, `${name}.id`),
		mimeType: oneOf(image.mimeType, `${name}.mimeType`, IMAGE_TYPES),
		dataBase64: data,
		...(image.name === undefined
			? {}
			: { name: text(image.name, `${name}.name`, { max: 300 }) }),
		...(image.sizeBytes === undefined
			? {}
			: { sizeBytes: count(image.sizeBytes, `${name}.sizeBytes`) }),
	};
}

/** A text file the person attached, read in the page. Only its name and its
 * words travel: never a path the daemon could be pointed at. */
export function checkFile(value: unknown, name: string) {
	const file = record(value, name);
	const fileName = text(file.name, `${name}.name`, { max: 300 });
	if (/[\\/]/.test(fileName) || fileName.startsWith("."))
		throw new RequestError(`${name}.name is not a file name`);
	return {
		name: fileName,
		content: text(file.content, `${name}.content`, {
			max: MAX_FILE_CHARS,
			empty: true,
		}),
	};
}

export function checkSend(input: Record<string, unknown>) {
	const images =
		input.images === undefined
			? []
			: list(input.images, "images", checkImage, MAX_IMAGES);
	const files =
		input.files === undefined
			? []
			: list(input.files, "files", checkFile, MAX_FILES);
	const prompt = text(input.prompt, "prompt", {
		max: 200_000,
		empty: images.length > 0 || files.length > 0,
	});
	return {
		...where(input),
		prompt,
		images,
		files,
		clientMessageId: optionalId(input.clientMessageId, "clientMessageId"),
		model: optionalText(input.model, "model", 200),
		effort: optionalOneOf(input.effort, "effort", EFFORTS),
		permissionMode: optionalOneOf(
			input.permissionMode,
			"permissionMode",
			PERMISSION_MODES,
		),
		plan: flag(input.plan, "plan"),
		delivery: optionalOneOf(input.delivery, "delivery", DELIVERIES),
	};
}

export type SendParams = ReturnType<typeof checkSend>;

/** The daemon's prompt for a checked send. "auto" and "" mean HitchQuill
 * picks the model; a permission the person never chose starts by accepting
 * edits, as a business chat does in HitchQuill Code. */
export function promptParams(params: SendParams) {
	const model =
		params.model && params.model !== "auto" ? params.model : undefined;
	return PromptParams.parse({
		sessionId: params.sessionId,
		prompt: params.prompt,
		...(params.clientMessageId
			? {
					clientMessageId: params.clientMessageId,
					runId: params.clientMessageId,
				}
			: {}),
		context: params.files.map((file) => ({
			path: file.name,
			content: file.content,
			reason: "user-selected",
			source: "attachment",
		})),
		images: params.images,
		...(model ? { model } : {}),
		...(model && params.effort ? { reasoningEffort: params.effort } : {}),
		...(params.plan ? { mode: "plan" } : {}),
		permissionMode: params.permissionMode ?? "acceptEdits",
		...(params.delivery ? { delivery: params.delivery } : {}),
	});
}

export function checkDecision(input: Record<string, unknown>) {
	const decision = oneOf(input.decision, "decision", [
		"approve",
		"deny",
	] as const);
	const choice = optionalOneOf(input.choice, "choice", CHOICES);
	const grant =
		input.grant === undefined ? undefined : record(input.grant, "grant");
	return {
		...where(input),
		runId: id(input.runId, "runId"),
		requestId: id(input.requestId, "requestId"),
		decision,
		choice: choice ?? (decision === "approve" ? "this-time" : "deny"),
		reason: optionalText(input.reason, "reason", 2000),
		editedMessage: optionalText(input.editedMessage, "editedMessage", 40_000),
		grantMinutes:
			input.grantMinutes === undefined
				? undefined
				: count(input.grantMinutes, "grantMinutes", 5, 480),
		grant: grant
			? {
					commandPattern: text(grant.commandPattern, "grant.commandPattern", {
						max: 2000,
					}),
					...(grant.effects === undefined
						? {}
						: {
								effects: list(
									grant.effects,
									"grant.effects",
									(value, name) => oneOf(value, name, GRANT_EFFECTS),
									5,
								),
							}),
				}
			: undefined,
	};
}

export function checkAnswer(input: Record<string, unknown>) {
	const answers =
		input.answers === undefined ? undefined : record(input.answers, "answers");
	const checked: Record<string, string | string[]> = {};
	for (const [key, value] of Object.entries(answers ?? {})) {
		id(key, "answers key");
		checked[key] = Array.isArray(value)
			? list(
					value,
					`answers.${key}`,
					(item, name) => text(item, name, { max: 4000 }),
					10,
				)
			: text(value, `answers.${key}`, { max: 4000 });
	}
	const answer = optionalText(input.answer, "answer", 4000);
	if (!answer?.trim() && !Object.keys(checked).length)
		throw new RequestError("answer is empty");
	return {
		...where(input),
		runId: id(input.runId, "runId"),
		requestId: id(input.requestId, "requestId"),
		...(answer?.trim() ? { answer: answer.trim() } : {}),
		...(Object.keys(checked).length ? { answers: checked } : {}),
	};
}

export function checkPlan(input: Record<string, unknown>) {
	return {
		...where(input),
		requestId: id(input.requestId, "requestId"),
		decision: oneOf(input.decision, "decision", [
			"approve",
			"reject",
			"reply",
		] as const),
		feedback: optionalText(input.feedback, "feedback", 8000),
		plan: optionalText(input.plan, "plan", 64_000),
	};
}

// ---------- what a chat looks like when it opens ----------

type SubagentRun = {
	id: string;
	sessionId?: string;
	objective?: string;
	status?: string;
	result?: string;
	error?: string;
	createdAt?: string;
	updatedAt?: string;
	model?: string;
};

/** What this daemon knows is going on now, for telling a run that is still
 * going from one that only says so. */
export type LiveHere = {
	/** This daemon is running a turn of the chat. Left out: not known (an
	 * older daemon), and every unfinished run counts as going. */
	running?: boolean;
	/** Sub-agent runs another place made (store-sync.ts): this daemon never
	 * runs them, so one that stopped moving has stopped. */
	synced?: ReadonlySet<string>;
	now?: number;
};

const SUBAGENT_DONE = ["completed", "failed", "cancelled", "interrupted"];

/** A saved run that says "running" (or queued, or waiting) but is not: this
 * daemon is not running the chat and the run has not moved for a while. It
 * was copied from another place mid-turn, or that place stopped for good
 * (quit, crashed) before it could say how the turn ended. */
function stalled(
	status: string | undefined,
	updatedAt: string | undefined,
	unfinished: readonly string[],
	here: boolean | undefined,
	now: number,
): boolean {
	if (here !== false || !unfinished.includes(String(status))) return false;
	const at = Date.parse(updatedAt ?? "");
	return !Number.isFinite(at) || now - at > STALE_RUN_MS;
}

const SIDE_QUESTION = "Answer the user's side question about the work";

/** The chat as the page draws it: its messages (the model's own wake-ups and
 * a live run's half-written text left out), where each run stands, the
 * sub-agents it started as cards, its compactions as dividers and the queue. */
export function openPayload(
	session: Session,
	subagents: SubagentRun[] = [],
	here: LiveHere = {},
) {
	const now = here.now ?? Date.now();
	const stopped = (run: Session["runs"][number]) =>
		stalled(run.status, run.updatedAt, LIVE, here.running, now);
	const going = (run: Session["runs"][number]) =>
		LIVE.includes(run.status) && !stopped(run);
	/** How a run shows: one that only says it is going shows as stopped. */
	const shown = (run: Session["runs"][number]) =>
		stopped(run) ? "interrupted" : run.status;
	const live = new Set(session.runs.filter(going).map((run) => run.id));
	const messages = session.messages.filter(
		(message) =>
			!(message.role === "user" && message.metadata?.hidden === true) &&
			!(
				message.role === "assistant" &&
				message.metadata?.partial === true &&
				!message.toolRequest &&
				message.runId &&
				live.has(message.runId)
			),
	);
	const titles = new Map<string, string>();
	for (const message of session.messages) {
		const request = message.toolRequest;
		if (request?.tool !== "task") continue;
		const args = request.arguments as {
			description?: unknown;
			prompt?: unknown;
		};
		if (typeof args.description === "string" && typeof args.prompt === "string")
			titles.set(args.prompt, args.description);
	}
	const tasks = subagents
		.filter(
			(run) =>
				run.sessionId === session.id &&
				!String(run.objective ?? "").startsWith(SIDE_QUESTION),
		)
		.map((run) => {
			const objective = String(run.objective ?? "");
			// Made elsewhere and no longer moving: it will not finish here.
			const status =
				here.synced?.has(run.id) &&
				!SUBAGENT_DONE.includes(String(run.status)) &&
				stalled("going", run.updatedAt ?? run.createdAt, ["going"], false, now)
					? "interrupted"
					: run.status;
			return {
				taskId: run.id,
				title:
					titles.get(objective) ||
					(objective.length > 70 ? `${objective.slice(0, 70)}…` : objective) ||
					"Sub-agent",
				status:
					status === "completed"
						? "completed"
						: ["failed", "cancelled", "interrupted"].includes(String(status))
							? "failed"
							: "started",
				interrupted: status === "interrupted",
				result: run.result,
				error: run.error,
				model: run.model,
				createdAt: run.createdAt,
			};
		});
	let kept: number | undefined;
	const compactions = [...(session.compactions ?? [])]
		.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
		.filter((compaction) => {
			if (
				compaction.status === "preview" ||
				compaction.status === "rolled-back" ||
				compaction.estimatedTokens <= 64 ||
				compaction.estimatedTokens === kept
			)
				return false;
			kept = compaction.estimatedTokens;
			return true;
		})
		.map((compaction) => ({
			createdAt: compaction.createdAt,
			afterTokens: compaction.estimatedTokens,
		}));
	const last = session.runs.at(-1);
	const active = [...session.runs]
		.reverse()
		.find((run) => going(run) && run.status !== "queued");
	return {
		id: session.id,
		title: session.title,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		parentSessionId: session.parentSessionId,
		sideChat: session.sideChat,
		model: session.activeModel,
		messages,
		runs: session.runs.map((run) => ({
			id: run.id,
			status: shown(run),
			startedAt: run.startedAt,
			completedAt: run.completedAt,
			error: run.error,
			model: (run as { model?: string }).model,
			plan: (run as { plan?: unknown }).plan,
		})),
		activeRunId: active?.id,
		lastStatus: last ? shown(last) : undefined,
		hasOlder: Boolean(session.historySegments?.length),
		tasks,
		compactions,
		queue: session.steeringQueue ?? [],
	};
}

/** Whether a turn of this chat is streaming from this host now. */
function runningHere(sessionId: string): boolean {
	for (const handle of runs.values())
		if (handle.sessionId === sessionId) return true;
	return false;
}

/** Counts a send while it is on its way, however it ends. */
async function whileSending<T>(
	sessionId: string,
	send: () => Promise<T>,
): Promise<T> {
	sending.set(sessionId, (sending.get(sessionId) ?? 0) + 1);
	try {
		return await send();
	} finally {
		const left = (sending.get(sessionId) ?? 1) - 1;
		if (left > 0) sending.set(sessionId, left);
		else sending.delete(sessionId);
	}
}

async function sendMessage(
	params: ReturnType<typeof checkSend>,
	context: HostContext,
) {
	refuseIfMoved(context, params.sessionId);
	const client = await clientFor(context, params.folder);
	// The turn starts from the newest copy of the chat: one quick look,
	// and a newer one brought in first. Not while it runs here.
	if (!runningHere(params.sessionId))
		await pullChat(context, params.sessionId).catch(() => false);
	const handle = await client.prompt(promptParams(params));
	await savePreferences(context, params.sessionId, {
		permissionMode: params.permissionMode,
		model: params.model,
		effort: params.effort,
	});
	if (!handle.route || handle.route === "queue" || handle.route === "steer")
		detached(() => void stream(context, params.folder, handle));
	return {
		runId: handle.runId,
		queued: handle.queued,
		route: handle.route,
		subagentId: handle.subagentId,
		taskTitle: handle.taskTitle,
		routeReason: handle.routeReason,
	};
}

/** Whether nothing was ever said in a chat, and nothing is on its way to it. */
async function untouched(
	client: HitchQuillClient,
	sessionId: string,
): Promise<boolean> {
	// Looked at before and after: a send that ends meanwhile may have left its
	// turn just after the chat was read.
	if (sending.has(sessionId)) return false;
	const [session, pending] = await Promise.all([
		client.getSession(sessionId),
		client.pendingInputs(sessionId),
	]);
	return (
		!sending.has(sessionId) &&
		!session?.messages.length &&
		!session?.runs.length &&
		!pending.items.length
	);
}

// ---------- streaming ----------

async function stream(
	context: HostContext,
	folder: string | undefined,
	handle: RunHandle,
) {
	const { sessionId, runId } = handle;
	if (runs.has(runId)) return;
	runs.set(runId, handle);
	try {
		for await (const event of handle.events)
			context.send("run", { folder, sessionId, runId, event });
		context.send("run", { folder, sessionId, runId, end: true });
	} catch (error) {
		context.send("run", {
			folder,
			sessionId,
			runId,
			end: true,
			error: (error as Error).message,
		});
	} finally {
		runs.delete(runId);
		// The store has the turn a moment later (store-sync.ts).
		nudgeStoreSync(context);
	}
}

/** The daemon's own runs and late events reach the page as the app's do. */
function hook(
	client: HitchQuillClient,
	context: HostContext,
	folder: string | undefined,
) {
	if (hooked.has(client)) return;
	hooked.add(client);
	client.onUnfollowedRunStart((sessionId, runId) => {
		if (runs.has(runId)) return;
		void client
			.followRun({ sessionId, runId })
			.then((handle) => stream(context, folder, handle))
			.catch(() => undefined);
	});
	client.onLateSessionEvent((sessionId, runId, event) =>
		context.send("run", { folder, sessionId, runId, event, late: true }),
	);
	client.onChildApprovalRequest((sessionId, runId, event) =>
		context.send("run", { folder, sessionId, runId, event, child: true }),
	);
}

async function clientFor(context: HostContext, folder: string | undefined) {
	const client = await context.client(folder);
	hook(client, context, folder);
	return client;
}

function preferencesOf(context: HostContext, sessionId: string) {
	return (
		context.settings.get<Record<string, unknown>>(`chat:${sessionId}`) ?? {}
	);
}

async function savePreferences(
	context: HostContext,
	sessionId: string,
	values: Record<string, unknown>,
) {
	const next = { ...preferencesOf(context, sessionId) };
	for (const [key, value] of Object.entries(values))
		if (value !== undefined) next[key] = value;
	await context.settings.set(`chat:${sessionId}`, next);
}

const DEFAULTS_KEY = "chat.defaults";

/** The model and effort new chats start on ("Make default"). */
export function chatDefaults(context: Pick<HostContext, "settings">): {
	model?: string;
	effort?: string;
} {
	const saved = context.settings.get<{ model?: unknown; effort?: unknown }>(
		DEFAULTS_KEY,
	);
	return {
		...(typeof saved?.model === "string" && saved.model
			? { model: saved.model }
			: {}),
		...(typeof saved?.effort === "string" &&
		(EFFORTS as readonly string[]).includes(saved.effort)
			? { effort: saved.effort }
			: {}),
	};
}

// ---------- handlers ----------

const ok = { ok: true };

export const chatHandlers: Handlers = {
	"chat.list": handler(
		(input) => ({ folder: folderOf(input) }),
		async ({ folder }, context) =>
			(await (await clientFor(context, folder)).listSessionSummaries()).filter(
				(chat) => !chat.parentSessionId && !chat.sideChat,
			),
	),
	"chat.get": handler(where, async ({ folder, sessionId }, context) => {
		const session = await (await clientFor(context, folder)).getSession(
			sessionId,
		);
		if (session) return openPayload(session);
		if (folder) return null;
		// Asked for by id alone (as a chat reading the overview does): a chat
		// of another project is found in its folder, not taken for missing.
		for (const place of await context.folders()) {
			if (place.home) continue;
			const found = await (await clientFor(context, place.path))
				.getSession(sessionId)
				.catch(() => undefined);
			if (found) return { ...openPayload(found), folder: place.path };
		}
		return null;
	}),
	/** Everything a chat shows when it opens, and what waits on the person. */
	"chat.open": handler(where, async ({ folder, sessionId }, context) => {
		// A turn taken elsewhere since: brought in behind the open, and the
		// page told (`chat.synced`) so it shows it.
		void pullChat(context, sessionId, { timeoutMs: 10_000 }).catch(() => false);
		const client = await clientFor(context, folder);
		const session = await client.getSession(sessionId);
		if (!session) return null;
		const [subagents, pending, approvals] = await Promise.all([
			// With the ones another place ran for it (store-sync.ts).
			Promise.all([
				client.listSubagents().catch(() => []),
				syncedSubagents(
					folder ?? (await context.folders()).find((item) => item.home)?.path,
					sessionId,
				),
			]).then(([own, synced]) => {
				const ids = new Set(own.map((run) => run.id));
				const others = synced.filter((run) => !ids.has(String(run.id)));
				return {
					all: [...own, ...others],
					synced: new Set(others.map((run) => String(run.id))),
				};
			}),
			client.pendingInputs(sessionId).catch(() => ({ items: [] })),
			client.listApprovals().catch(() => ({ items: [] })),
		]);
		// Whether a turn of it runs here: a run copied from another place
		// mid-turn says "running" for ever otherwise.
		const running = runningHere(sessionId)
			? true
			: await client
					.sessionActivity(sessionId)
					.then((activity) => activity.runningHere)
					.catch(() => undefined);
		const payload = openPayload(session, subagents.all as SubagentRun[], {
			running,
			synced: subagents.synced,
		});
		return {
			...payload,
			pending: pending.items,
			approvals: approvals.items.filter((item) => item.sessionId === sessionId),
			streaming: payload.activeRunId ? runs.has(payload.activeRunId) : false,
			preferences: preferencesOf(context, sessionId),
		};
	}),
	/** Earlier messages of a long chat, a page at a time. */
	"chat.older": handler(
		(input) => {
			const cursor =
				input.cursor === undefined || input.cursor === null
					? undefined
					: record(input.cursor, "cursor");
			return {
				...where(input),
				cursor: cursor
					? {
							sequence: count(cursor.sequence, "cursor.sequence"),
							index: count(cursor.index, "cursor.index"),
						}
					: undefined,
			};
		},
		async ({ folder, sessionId, cursor }, context) =>
			(await clientFor(context, folder)).getSessionHistoryPage({
				sessionId,
				...(cursor ? { cursor } : {}),
				limit: 50,
			}),
	),
	"chat.create": handler(
		(input) => ({
			folder: folderOf(input),
			title: optionalText(input.title, "title", 200),
		}),
		async ({ folder, title }, context) =>
			(await clientFor(context, folder)).createSession(title ? { title } : {}),
	),
	"chat.send": handler(checkSend, (params, context) =>
		whileSending(params.sessionId, () => sendMessage(params, context)),
	),
	/** Resume (go on from where it stopped) or retry a stopped turn, keeping
	 * every step it recorded. */
	"chat.resume": handler(
		(input) => ({
			...where(input),
			runId: optionalId(input.runId, "runId"),
			intent: oneOf(input.intent, "intent", ["resume", "retry"] as const),
			permissionMode: optionalOneOf(
				input.permissionMode,
				"permissionMode",
				PERMISSION_MODES,
			),
		}),
		async ({ folder, sessionId, runId, intent, permissionMode }, context) => {
			refuseIfMoved(context, sessionId);
			const handle = await (await clientFor(context, folder)).resumeSession({
				sessionId,
				intent,
				...(runId ? { runId } : {}),
				...(permissionMode ? { permissionMode } : {}),
			});
			detached(() => void stream(context, folder, handle));
			return { runId: handle.runId };
		},
	),
	/** Streams a run this window did not start (a chat reopened mid-run), from
	 * its first event, so the page can draw its turn whole. */
	"chat.follow": handler(
		(input) => ({ ...where(input), runId: id(input.runId, "runId") }),
		async ({ folder, sessionId, runId }, context) => {
			if (runs.has(runId)) return { following: true, already: true };
			const handle = await (await clientFor(context, folder)).followRun({
				sessionId,
				runId,
			});
			detached(() => void stream(context, folder, handle));
			return { following: true };
		},
	),
	"chat.stop": handler(
		(input) => ({
			folder: folderOf(input),
			sessionId: optionalId(input.sessionId, "sessionId"),
			runId: id(input.runId, "runId"),
			force: flag(input.force, "force"),
		}),
		async ({ folder, sessionId, runId, force }, context) => {
			const session = sessionId ?? runs.get(runId)?.sessionId;
			if (!session) return { stopped: false };
			const result = await (await clientFor(context, folder)).interruptNow(
				session,
				runId,
				force ? { force } : {},
			);
			return { stopped: result.cancelled };
		},
	),
	"chat.decide": handler(
		checkDecision,
		async ({ folder, grant, ...decision }, context) => {
			const result = await (await clientFor(context, folder)).decideApproval({
				sessionId: decision.sessionId,
				runId: decision.runId,
				requestId: decision.requestId,
				decision: decision.decision,
				choice: decision.choice,
				...(decision.reason ? { reason: decision.reason } : {}),
				...(decision.editedMessage !== undefined
					? { editedMessage: decision.editedMessage }
					: {}),
				...(decision.grantMinutes
					? { grantMinutes: decision.grantMinutes }
					: {}),
				...(grant ? { grant } : {}),
			});
			if (decision.grantMinutes)
				await context.settings.set("chat.grantMinutes", decision.grantMinutes);
			return result;
		},
	),
	"chat.answer": handler(checkAnswer, async ({ folder, ...answer }, context) =>
		(await clientFor(context, folder)).answerClarification(answer),
	),
	"chat.plan": handler(checkPlan, async ({ folder, ...decision }, context) =>
		(await clientFor(context, folder)).decidePlan({
			sessionId: decision.sessionId,
			requestId: decision.requestId,
			decision: decision.decision,
			...(decision.feedback ? { feedback: decision.feedback } : {}),
			...(decision.plan ? { plan: decision.plan } : {}),
		}),
	),
	"chat.rename": handler(
		(input) => ({
			...where(input),
			title: text(input.title, "title", { max: 200 }).trim(),
		}),
		async ({ folder, sessionId, title }, context) => {
			const session = await (await clientFor(context, folder)).renameSession({
				sessionId,
				title,
			});
			return { title: session.title };
		},
	),
	/** A title from the first message, once the daemon has one. */
	"chat.autoTitle": handler(
		(input) => ({
			...where(input),
			prompt: text(input.prompt, "prompt", { max: 20_000 }),
		}),
		async ({ folder, sessionId, prompt }, context) => {
			const client = await clientFor(context, folder);
			const { title } = await client.generateTitle({ prompt, sessionId });
			if (!title.trim()) return { title: "" };
			const session = await client.renameSession({
				sessionId,
				title: title.trim().slice(0, 200),
			});
			return { title: session.title };
		},
	),
	/** A copy of the chat (through a message, when given) or a side chat that
	 * starts from it and leaves it as it is. */
	"chat.fork": handler(
		(input) => ({
			...where(input),
			throughMessageId: optionalId(input.throughMessageId, "throughMessageId"),
			sideChat: flag(input.sideChat, "sideChat"),
			title: optionalText(input.title, "title", 200),
		}),
		async (
			{ folder, sessionId, throughMessageId, sideChat, title },
			context,
		) => {
			const session = await (await clientFor(context, folder)).forkSession({
				sessionId,
				sideChat,
				...(throughMessageId ? { throughMessageId } : {}),
				...(title?.trim() ? { title: title.trim() } : {}),
			});
			return { id: session.id, title: session.title, sideChat };
		},
	),
	/** `ifEmpty`: only a chat nothing was said in. A send whose answer was lost
	 * on the way to the page can still be starting its turn here. */
	"chat.delete": handler(
		(input) => ({
			...where(input),
			ifEmpty: flag(input.ifEmpty, "ifEmpty"),
		}),
		async ({ folder, sessionId, ifEmpty }, context) => {
			const client = await clientFor(context, folder);
			if (ifEmpty && !(await untouched(client, sessionId)))
				return { deleted: 0 };
			const result = await client.deleteSession({
				sessionId,
				includeChildren: false,
			});
			nudgeStoreSync(context);
			return result;
		},
	),
	"chat.compact": handler(where, async ({ folder, sessionId }, context) =>
		(await clientFor(context, folder)).compactSession(sessionId),
	),
	"chat.rewind": handler(
		(input) => ({
			...where(input),
			toMessageId: id(input.toMessageId, "toMessageId"),
			restoreCode: flag(input.restoreCode, "restoreCode"),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).rewindSession(params),
	),
	/** The chat as Markdown (secrets taken out), for the page to save. */
	"chat.export": handler(where, async ({ folder, sessionId }, context) => {
		const client = await clientFor(context, folder);
		const [session, exported] = await Promise.all([
			client.getSession(sessionId),
			client.exportSession({ sessionId, format: "markdown", shareSafe: true }),
		]);
		return { title: session?.title || "Chat", markdown: exported.content };
	}),
	/** The models the composer offers. Auto always; the provider's own list
	 * needs its sign-in (the app's sign-in phase), so until then the fake
	 * provider's model, or none. */
	"chat.models": handler(
		(input) => ({ folder: folderOf(input) }),
		async (_params, context) => [
			...modelList(process.env.HITCHQUILL_PROVIDER),
			...(await providerModels(context)),
		],
	),
	/** The effort levels the provider takes for one model, asked of it. */
	"chat.modelEfforts": handler(
		(input) => ({ model: text(input.model, "model", { max: 200 }) }),
		async ({ model }, context) => {
			if (model === "auto") return { efforts: [] };
			const levels = await (await accountService(context))
				.modelEfforts(model)
				.catch(() => undefined);
			const known = levels?.filter((level) =>
				(EFFORTS as readonly string[]).includes(level),
			);
			return { efforts: known ?? null };
		},
	),
	"chat.skills": handler(
		(input) => ({ folder: folderOf(input) }),
		async ({ folder }, context) => {
			const { skills } = await (await clientFor(context, folder)).listSkills();
			return skills.map((skill) => ({
				id: skill.id,
				name: skill.name,
				description: skill.description,
			}));
		},
	),
	"chat.permission": handler(
		(input) => ({
			...where(input),
			permissionMode: oneOf(
				input.permissionMode,
				"permissionMode",
				PERMISSION_MODES,
			),
		}),
		async ({ folder, sessionId, permissionMode }, context) => {
			await savePreferences(context, sessionId, { permissionMode });
			return (await clientFor(context, folder)).setSessionPermissionMode(
				sessionId,
				permissionMode,
			);
		},
	),
	/** The model and effort a chat runs on next, kept for when it reopens. */
	"chat.preferences": handler(
		(input) => ({
			...where(input),
			model: optionalText(input.model, "model", 200),
			effort: optionalOneOf(input.effort, "effort", EFFORTS),
		}),
		async ({ sessionId, model, effort }, context) => {
			await savePreferences(context, sessionId, { model, effort });
			return ok;
		},
	),
	"chat.queue": handler(where, async ({ folder, sessionId }, context) =>
		(await clientFor(context, folder)).listSteeringQueue({ sessionId }),
	),
	"chat.queueRemove": handler(
		(input) => ({
			...where(input),
			messageId: id(input.messageId, "messageId"),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).removeSteeringMessage(params),
	),
	"chat.queueEdit": handler(
		(input) => ({
			...where(input),
			messageId: id(input.messageId, "messageId"),
			prompt: text(input.prompt, "prompt", { max: 200_000 }).trim(),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).updateSteeringMessage(params),
	),
	"chat.queueMove": handler(
		(input) => ({
			...where(input),
			messageId: id(input.messageId, "messageId"),
			position: count(input.position, "position", 0, 500),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).reorderSteeringMessage(params),
	),
	/** A message waiting for the run to end goes to it at its next step. */
	"chat.reroute": handler(
		(input) => ({
			...where(input),
			messageId: id(input.messageId, "messageId"),
			route: oneOf(input.route, "route", ROUTES),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).rerouteFollowUp(params),
	),
	/** Stops the step the run is in so it reads a note now. */
	"chat.interrupt": handler(
		(input) => ({
			...where(input),
			messageId: optionalId(input.messageId, "messageId"),
		}),
		async ({ folder, sessionId, messageId }, context) =>
			(await clientFor(context, folder)).interruptSteering({
				sessionId,
				...(messageId ? { messageId } : {}),
			}),
	),
	"chat.endWait": handler(where, async ({ folder, sessionId }, context) =>
		(await clientFor(context, folder)).endWait({ sessionId }),
	),
	"chat.taskCancel": handler(
		(input) => ({
			folder: folderOf(input),
			taskId: id(input.taskId, "taskId"),
		}),
		async ({ folder, taskId }, context) => {
			const client = await clientFor(context, folder);
			return client
				.cancelTask({ taskId })
				.catch(() => client.cancelSubagent({ subagentRunId: taskId }));
		},
	),
	"chat.taskRetry": handler(
		(input) => ({
			folder: folderOf(input),
			taskId: id(input.taskId, "taskId"),
		}),
		async ({ folder, taskId }, context) =>
			(await clientFor(context, folder)).retryTask({ taskId }),
	),
	/** What a sub-agent did and said, for its card. */
	"chat.taskDetail": handler(
		(input) => ({
			folder: folderOf(input),
			taskId: id(input.taskId, "taskId"),
		}),
		async ({ folder, taskId }, context) => {
			const client = await clientFor(context, folder);
			const result = await client
				.getTaskResult({ taskId, includeTranscript: true })
				.catch(() => undefined);
			if (result) return { ...result, source: "task" };
			const run = await client.getSubagent({ subagentRunId: taskId });
			return {
				taskId,
				status: run.status,
				result: run.result,
				error: run.error,
				source: "subagent",
			};
		},
	),
	"chat.usage": handler(
		(input) => ({
			...where(input),
			model: optionalText(input.model, "model", 200),
		}),
		async ({ folder, sessionId, model }, context) =>
			(await clientFor(context, folder)).getContextUsage({
				sessionId,
				...(model && model !== "auto" ? { model } : {}),
			}),
	),
	"chat.restore": handler(
		(input) => ({
			folder: folderOf(input),
			checkpointId: id(input.checkpointId, "checkpointId"),
		}),
		async ({ folder, checkpointId }, context) =>
			(await clientFor(context, folder)).restoreCheckpoint({ checkpointId }),
	),
	"chat.nextPrompt": handler(
		(input) => ({
			...where(input),
			runId: optionalId(input.runId, "runId"),
			request: text(input.request, "request", { max: 4000, empty: true }),
			answer: text(input.answer, "answer", { max: 12_000 }),
		}),
		async ({ folder, ...params }, context) =>
			(await clientFor(context, folder)).suggestNextPrompt(params),
	),
	/** The chat's folder, shown in Finder: only a folder the app works in. */
	"chat.revealFolder": handler(
		(input) => ({ folder: folderOf(input) }),
		async ({ folder }, context) => {
			const folders = await context.folders();
			const match =
				folders.find((entry) => entry.path === folder) ??
				folders.find((entry) => entry.home);
			if (!match) throw new RequestError("No folder to show");
			await context.openExternal(match.path);
			return ok;
		},
	),
	"chat.settings": handler(
		() => ({}),
		(_params, context) => ({
			// One view for everyone for now: the developer chat (model picker,
			// every command, the full context breakdown).
			edition: "developer",
			grantMinutes: context.settings.get<number>("chat.grantMinutes") ?? 30,
			defaults: chatDefaults(context),
		}),
	),
	/** "Make default": the model and effort every new chat starts on. */
	"chat.setDefaults": partialHandler(
		(context) => chatDefaults(context),
		(input) => ({
			model: text(input.model, "model", { max: 200 }),
			effort: optionalOneOf(input.effort, "effort", EFFORTS),
		}),
		async ({ model, effort }, context) => {
			const next = { model, ...(effort ? { effort } : {}) };
			await context.settings.set(DEFAULTS_KEY, next);
			return next;
		},
	),
};

/** The composer's model list for a provider kind. */
/** The provider's own models, as the composer lists them. */
export async function providerModels(context: HostContext) {
	const models = await (await accountService(context)).models().catch(() => []);
	return models.map((model) => ({
		id: model.id,
		label: model.displayName || model.id,
		description: model.ownedBy ?? "",
		// Levels the provider hasn't named yet are asked for when picked.
		efforts: model.supportsReasoningEffort
			? (model.reasoningEffortLevels ?? [])
			: [],
		images: model.supportsImageInput === true,
		...(model.pricePerMillion
			? { pricePerMillion: model.pricePerMillion }
			: {}),
	}));
}

export function modelList(provider: string | undefined) {
	return [
		{
			id: "auto",
			label: "Auto (route by task and language)",
			description: "HitchQuill picks the model for each request",
			efforts: [],
			images: true,
		},
		...(provider === "fake"
			? [
					{
						id: "deterministic-fake",
						label: "Deterministic fake",
						description: "hitchquill",
						efforts: [...EFFORTS],
						images: true,
					},
				]
			: []),
	];
}

export { RequestError };
