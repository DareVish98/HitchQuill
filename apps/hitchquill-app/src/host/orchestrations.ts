/**
 * The Orchestrations screen's requests: the list of orchestrations in every
 * folder, each with its parent, steps, reports, costs and what waits on the
 * person; starting one (the shell's "New orchestration" form), stopping it,
 * telling a step something through the orchestrator, answering a step's
 * question or approval, the step actions (finish the rest, accept as done,
 * nudge, restart, try again), a follow-up chat for what a step left undone,
 * and saved plans (templates).
 *
 * An orchestration is filed the way HitchQuill Code files it: a folder of kind
 * "orchestration" in `.hitchquill/chat-folders.json` of the folder it runs in
 * (the person's own store under the home folder in the business view), with
 * its parent chat; its steps are the parent's child chats in that folder's
 * daemon. So one started in either app shows in both.
 */
import { resolve } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import type { PendingApprovalInfo, Session } from "@hitchquill/protocol";
import {
	EXTRA_WORK_GUIDANCE,
	PromptParams,
	stepOutcome,
} from "@hitchquill/protocol";
import { businessFolderRoot } from "@shell/chatDirectory";
import {
	type ChatFolder,
	createOrchestrationFolder,
	readChatFolders,
	renameChatFolder,
} from "@shell/chatFolders";
import {
	createdMergeRequests,
	parseMergeRequestUrl,
} from "@shell/mergeRequestLinks";
import {
	type ListedModel,
	orchestrationModelGuidance,
} from "@shell/orchestrationModels";
import {
	orchestrationFallbackTitle,
	parseSpendLimit,
	pinnedStageModels,
	SPLIT_GUIDANCE,
	spendLimitProblem,
	stagesGuidance,
	TOOLCHAIN_GUIDANCE,
} from "@shell/orchestrationOffer";
import {
	type OrchestrationTemplate,
	templateFrom,
	withTemplate,
} from "@shell/orchestrationTemplates";
import { lastExchange } from "@shell/tileExchange";
import { automationSettings } from "./automation-settings.js";
import { providerModels } from "./chat.js";
import {
	id,
	list,
	oneOf,
	optionalOneOf,
	optionalText,
	RequestError,
	record,
	text,
} from "./check.js";
import {
	type Folder,
	type Handlers,
	type HostContext,
	handler,
} from "./types.js";

/** A running step quiet this long is shown as stalled. */
export const STEP_STALL_MS = 5 * 60_000;
/** The app settings key the saved plans are kept under. */
export const TEMPLATES_SETTING = "orchestrationTemplates";
/** The app settings key of failed runs cleared from "Needs you". */
export const DISMISSED_SETTING = "orchestrationDismissed";
const SESSION_TAIL = 60;
const COST_EVERY_MS = 15_000;

export const PERMISSION_MODES = [
	"review",
	"acceptEdits",
	"sandbox",
	"allowlist",
	"unrestricted",
] as const;
export const STEP_ACTIONS = [
	"accept",
	"continue",
	"nudge",
	"restart",
	"retry",
] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];
const CHILD_MODES = ["parent-picks", "same", "fixed"] as const;
const IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;

/** What a failed step action was trying to do, for its error. */
export const STEP_ACTION_WORDS: Record<StepAction, string> = {
	accept: "accept the step",
	continue: "send the step back to finish",
	nudge: "nudge the step",
	restart: "restart the step",
	retry: "start the step again",
};

type Steer = { at: string; from: "you" | "parent"; text: string };
type Question = {
	runId: string;
	requestId: string;
	text: string;
	options: string[];
	count?: number;
};
type Approval = {
	runId: string;
	requestId: string;
	text: string;
	reason: string;
};
/** What the daemon says each chat waits on the person for. */
export type Waiting = {
	approvals: Map<string, Approval>;
	questions: Map<string, Question>;
};
type Cost = Awaited<ReturnType<HitchQuillClient["orchestrationCost"]>>;

function clip(value: unknown, length = 90): string {
	const textValue = typeof value === "string" ? value : "";
	return textValue.length > length
		? `${textValue.slice(0, length - 1)}…`
		: textValue;
}

/** What a chat last said, in full (capped), for the page's report. */
export function lastReport(session: Session): string {
	const message = [...session.messages]
		.reverse()
		.find((candidate) => candidate.role === "assistant");
	const content = message?.content?.trim() ?? "";
	return content.length > 8000 ? `${content.slice(0, 7999)}…` : content;
}

/** What a chat last said or was told, on one line. */
export function lastMessage(session: Session): string {
	const message = [...session.messages]
		.reverse()
		.find(
			(candidate) =>
				candidate.role === "assistant" || candidate.role === "user",
		);
	const content = message?.content?.replace(/\s+/g, " ").trim() || "";
	return content.length > 180 ? `${content.slice(0, 177)}…` : content;
}

/** A running chat that has said and done nothing for a while. */
export function stallOf(
	session: Session,
	now: number,
): { quietMs?: number; stalled?: true } {
	const run = session.runs.at(-1);
	if (run?.status !== "running") return {};
	const last = Date.parse(run.updatedAt ?? session.updatedAt ?? "");
	if (!Number.isFinite(last)) return {};
	const quietMs = Math.max(0, now - last);
	return quietMs >= STEP_STALL_MS ? { quietMs, stalled: true } : { quietMs };
}

/** The status the page reads for a chat: what it waits on first, then its
 * last run. */
function statusOf(session: Session, waiting: Waiting): string {
	if (waiting.approvals.has(session.id)) return "waiting_approval";
	if (waiting.questions.has(session.id)) return "needs_input";
	return session.runs.at(-1)?.status ?? "queued";
}

/** The fields the page derives a chat's state, ask and failure from. */
function liveFields(
	session: Session,
	waiting: Waiting,
	dismissed: ReadonlySet<string>,
) {
	const run = session.runs.at(-1);
	const status = statusOf(session, waiting);
	const failed = status === "failed";
	const approval = waiting.approvals.get(session.id);
	const question = waiting.questions.get(session.id);
	const ask = approval
		? `Approve: ${clip(approval.text, 120)}`
		: question
			? `Asked: ${clip(question.text, 140)}`
			: undefined;
	const isDismissed = failed && dismissed.has(`${session.id}:${run?.id ?? ""}`);
	return {
		status,
		runId: run?.id,
		runStatus: run?.status,
		startedAt: run?.startedAt,
		updatedAt: run?.completedAt ?? run?.updatedAt ?? session.updatedAt,
		ask,
		error: failed ? clip(run?.error || "", 160) : undefined,
		needsAction: failed && !isDismissed,
		dismissed: isDismissed || undefined,
		question,
		approval,
	};
}

/** Every merge request an orchestration's chats raised or named. */
export function mergeRequestsOf(members: Session[]) {
	const found = new Map<
		string,
		NonNullable<ReturnType<typeof parseMergeRequestUrl>>
	>();
	const note = (url: string) => {
		const parsed = parseMergeRequestUrl(url);
		if (parsed && !found.has(parsed.url)) found.set(parsed.url, parsed);
	};
	for (const session of members) {
		for (const url of createdMergeRequests(
			session.messages as Parameters<typeof createdMergeRequests>[0],
		))
			note(url);
		for (const message of session.messages)
			if (message.role === "assistant" && message.content)
				for (const match of message.content.matchAll(
					/https?:\/\/[^\s)>\]]+\/-\/merge_requests\/\d+/g,
				))
					note(match[0]);
	}
	return [...found.values()].map((ref) => ({
		url: ref.url,
		iid: ref.iid,
		label: ref.label,
	}));
}

/**
 * One orchestration as the page draws it (the shell's `orchestrationSummaries`
 * for one folder): the parent, each step with its state, report, result and
 * steers, what it has cost, the plan's steps and its merge requests.
 */
export function summarize(input: {
	folder: ChatFolder;
	sessions: Session[];
	waiting: Waiting;
	cost?: Cost;
	told?: ReadonlyMap<string, Steer[]>;
	dismissed?: ReadonlySet<string>;
	now?: number;
}) {
	const { folder, sessions, waiting } = input;
	const now = input.now ?? Date.now();
	const dismissed = input.dismissed ?? new Set<string>();
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const parent = folder.parentSessionId
		? byId.get(folder.parentSessionId)
		: undefined;
	const meta = (parent?.contextMetadata ?? {}) as Record<string, unknown>;
	const childSessions = sessions
		.filter(
			(session) =>
				Boolean(folder.parentSessionId) &&
				session.parentSessionId === folder.parentSessionId,
		)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	const children = childSessions.map((session) => {
		const own = (session.contextMetadata ?? {}) as Record<string, unknown>;
		const held =
			Boolean(own.orchestrationHeld) && own.orchestrationStarted !== true;
		const blocked =
			held && typeof own.orchestrationBlocked === "string"
				? own.orchestrationBlocked
				: undefined;
		const after = Array.isArray(own.orchestrationAfter)
			? (own.orchestrationAfter as unknown[])
					.filter((entry): entry is string => typeof entry === "string")
					.map((entry) => ({
						id: entry,
						title: byId.get(entry)?.title ?? "a step",
					}))
			: [];
		const saved = Array.isArray(own.orchestrationSteers)
			? (own.orchestrationSteers as Steer[]).filter(
					(steer) => steer && typeof steer.text === "string",
				)
			: [];
		const brief =
			typeof own.orchestrationBrief === "string"
				? own.orchestrationBrief
				: (own.orchestrationHeld as { prompt?: unknown } | undefined)?.prompt;
		const run = session.runs.at(-1);
		const live = liveFields(session, waiting, dismissed);
		return {
			...live,
			id: session.id,
			title: session.title,
			held: held && !blocked,
			...(blocked ? { blocked, error: blocked } : {}),
			after,
			stages: Array.isArray(own.orchestrationStages)
				? (own.orchestrationStages as unknown[]).filter(
						(item): item is number => Number.isInteger(item),
					)
				: undefined,
			status: blocked ? "failed" : live.status,
			preview: lastMessage(session),
			exchange: lastExchange(session),
			report: lastReport(session),
			result: stepOutcome(
				session.messages,
				Boolean(run?.id) && own.orchestrationAcceptedRun === run?.id,
			),
			model: session.activeModel,
			steers: [...saved, ...(input.told?.get(session.id) ?? [])].sort((a, b) =>
				String(a.at).localeCompare(String(b.at)),
			),
			worktreePath:
				typeof own.workspaceRoot === "string" ? own.workspaceRoot : undefined,
			brief: typeof brief === "string" ? clip(brief, 600) : undefined,
			runStartedAt: run?.startedAt,
			runEndedAt: run?.completedAt,
			...(held ? {} : stallOf(session, now)),
		};
	});
	const parentLive = parent
		? liveFields(parent, waiting, dismissed)
		: undefined;
	return {
		id: folder.id,
		title: folder.name,
		objective: folder.objective ?? "",
		cost: input.cost,
		budgetUsd: Number(meta.orchestrationBudgetUsd) || undefined,
		stopped: meta.orchestrationStopped as
			| { outcome?: string; reason?: string; finished?: boolean }
			| undefined,
		parentSessionId: folder.parentSessionId,
		parentStatus: parentLive?.status ?? "queued",
		parentPreview: parent ? lastMessage(parent) : "",
		parentReport: parent ? lastReport(parent) : "",
		parentModel: parent?.activeModel,
		childModels: meta.orchestrationChildModels as
			| { mode?: string; model?: string }
			| undefined,
		plannedSteps: Array.isArray(meta.orchestrationPlannedSteps)
			? (meta.orchestrationPlannedSteps as Array<{
					title: string;
					after?: string[];
				}>)
			: undefined,
		mergeRequests: mergeRequestsOf([
			...(parent ? [parent] : []),
			...childSessions,
		]),
		startedAt:
			parent?.createdAt ??
			(folder.createdAt ? new Date(folder.createdAt).toISOString() : undefined),
		parent: parentLive,
		children,
	};
}

export type Summary = ReturnType<typeof summarize>;

/** Whether a finished orchestration ended more than `days` ago, so the
 * list leaves it out (Library → Scheduled & Orchestrations). One that failed
 * and still needs the person stays. */
export function archivedSince(
	summary: Pick<Summary, "parentStatus" | "parent" | "startedAt">,
	days: number,
	now = Date.now(),
): boolean {
	if (
		!["completed", "cancelled", "failed"].includes(String(summary.parentStatus))
	)
		return false;
	if (summary.parent?.needsAction) return false;
	const ended = Date.parse(
		String(summary.parent?.updatedAt ?? summary.startedAt ?? ""),
	);
	return Number.isFinite(ended) && now - ended > days * 86_400_000;
}

/** The list row of an orchestration, with everything the map needs. */
export function listItem(folder: Folder, summary: Summary) {
	return {
		id: summary.id,
		folder: folder.path,
		folderName: folder.name,
		title: summary.title,
		objective: summary.objective,
		status: String(summary.parentStatus),
		steps: summary.children.length,
		done: summary.children.filter((child) => child.status === "completed")
			.length,
		stopped: Boolean(summary.stopped),
		startedAt: summary.startedAt,
		parentSessionId: summary.parentSessionId,
		children: summary.children.map((child) => ({
			id: child.id,
			title: child.title,
			status: String(child.status),
			held: Boolean(child.held),
			after: child.after.map((step) => step.title),
		})),
		full: summary,
	};
}

/** The questions and approvals waiting in a folder's daemon, by chat. */
export function waitingFrom(
	approvals: PendingApprovalInfo[],
	inputs: Array<{
		sessionId: string;
		items: Array<{ runId: string; event: Record<string, unknown> }>;
	}>,
): Waiting {
	const waiting: Waiting = { approvals: new Map(), questions: new Map() };
	for (const item of approvals)
		if (!waiting.approvals.has(item.sessionId))
			waiting.approvals.set(item.sessionId, {
				runId: item.runId,
				requestId: item.requestId,
				text: clip(
					[item.command, ...(item.args ?? [])].filter(Boolean).join(" ") ||
						item.reason ||
						item.effect,
					400,
				),
				reason: clip(item.reason, 400),
			});
	for (const { sessionId, items } of inputs) {
		const asked = items.find(
			(item) => item.event.type === "clarification_request",
		);
		if (!asked) continue;
		const event = asked.event as {
			requestId?: unknown;
			question?: unknown;
			options?: unknown;
			questions?: unknown;
		};
		if (typeof event.requestId !== "string") continue;
		const several = Array.isArray(event.questions) ? event.questions.length : 0;
		waiting.questions.set(sessionId, {
			runId: asked.runId,
			requestId: event.requestId,
			text: typeof event.question === "string" ? event.question : "",
			options: Array.isArray(event.options)
				? event.options.filter(
						(option): option is string => typeof option === "string",
					)
				: [],
			...(several > 1 ? { count: several } : {}),
		});
	}
	return waiting;
}

/** The orchestrator's instructions, as HitchQuill Code gives them. */
export function orchestratorPrompt(input: {
	objective: string;
	business: boolean;
	stages?: Array<{ title: string; after?: string[]; model?: string }>;
	childModels: { mode: string; model?: string };
	models: ListedModel[];
	budgetUsd?: number;
	attachedNames: string[];
}): string {
	const { business, budgetUsd, attachedNames } = input;
	return `You are the orchestrator for this work. Goal: ${input.objective.trim()}\n\n${SPLIT_GUIDANCE}${stagesGuidance(input.stages, input.childModels.mode === "parent-picks" ? input.models.map((model) => model.id) : undefined)} Use ChatTask to create each child with a precise objective, expected output, and validation. Each child gets its own isolated worktree; where there is no git repository it gets a folder of its own, or shares this folder with the other steps, and then you give each step its own repositories or sub-folders, never the same files as a step running at the same time, and put steps that touch the same files in order with the after option. ${EXTRA_WORK_GUIDANCE}${business ? "" : TOOLCHAIN_GUIDANCE} ${orchestrationModelGuidance(input.childModels, input.models)}${budgetUsd ? ` The user set a spend limit of $${budgetUsd} for the whole orchestration (you and every child together). When it is reached the orchestration is stopped: every run ends and each step's work is saved as a commit on its own branch, so spend it on the steps that matter most.` : ""}${attachedNames.length ? ` The user attached ${attachedNames.join(", ")}; children cannot see your attachments, so put the paths or the excerpts each child needs in its prompt.` : ""} Use ChatTask status to monitor them and ChatTask message to unblock or redirect them. When the user writes in this chat: if the message changes what a child should be doing (its scope, constraints, priorities or approach), send that child a ChatTask message right away and tell the user which children you told; if it adds new work that no child owns, create a child for it (with the after option for anything it must follow), asking the user first when the work is large or you cannot tell which child should own it; for questions, status requests, discussion or thanks, just answer, with no ChatTask message and no new child. A step that deploys, publishes, sends or deletes something outside the workspace: ask the user before creating it, then create it with the after option so it waits for everything it depends on. If you are told a step has not started because something it waited for failed, decide: fix or re-create what failed and ChatTask start the held step, ChatTask start it anyway if it can still do its job, or ChatTask cancel it, and tell the user what you decided. You are re-woken about every 30 seconds while children run: steer a child with ChatTask message only when it is off-track, stuck, or missing a constraint, otherwise reply "No change". Wait for required children to finish, inspect their concise results, then integrate and verify their changes. Keep your own context focused on decisions, dependencies, and the final result. Ask the user when a product decision is required. Do not claim completion while required children are still running.`;
}

/** What the person tells a step goes to the orchestrator, which relays it. */
export function tellPrompt(
	childTitle: string,
	childId: string,
	note: string,
): string {
	return `The user says about child chat "${childTitle}" (chat_id ${childId}): ${note}\n\nRelay it to that child with ChatTask message, adjusted if it conflicts with what the child is doing.`;
}

/** The prompt of a new chat that carries on what a step left undone. */
export function followUpPrompt(input: {
	orchestration: string;
	step: string;
	left?: string;
	worktreePath?: string;
}): string {
	return [
		`Follow up on the step "${input.step}" of the orchestration "${input.orchestration}".`,
		input.left ? `It stopped with this left to do: ${input.left}` : undefined,
		input.worktreePath ? `Its work is in ${input.worktreePath}.` : undefined,
		"Finish what remains, check it, and say what you changed.",
	]
		.filter(Boolean)
		.join("\n\n");
}

/** Where a folder's orchestrations are filed: the folder itself and, for the
 * home folder, the person's own store the business view uses. */
export function storeRoots(folder: Folder): string[] {
	return folder.home
		? [folder.path, businessFolderRoot(folder.path)]
		: [folder.path];
}

/** Where a new orchestration is filed. */
export function writeRoot(folder: Folder, business: boolean): string {
	return folder.home && business
		? businessFolderRoot(folder.path)
		: folder.path;
}

/** The orchestrations filed for a folder, each once, with the store it is in. */
export function filedOrchestrations(
	folder: Folder,
): Array<{ folder: ChatFolder; root: string }> {
	const seen = new Map<string, { folder: ChatFolder; root: string }>();
	for (const root of storeRoots(folder))
		for (const item of readChatFolders(root).folders)
			if (
				item.kind === "orchestration" &&
				item.parentSessionId &&
				!seen.has(item.id)
			)
				seen.set(item.id, { folder: item, root });
	return [...seen.values()];
}

// ---------------------------------------------------------------- state

/** What the person told each step through the orchestrator, this run of the
 * app (the parent chat keeps the message; the step's own saved steers too). */
const told = new Map<string, Steer[]>();
const costs = new Map<string, { at: number; cost?: Cost }>();
const sessionsCache = new Map<
	string,
	{ at: number; sessions: Promise<Session[]> }
>();

/** Forget cached chats, so the next list reads them afresh. */
export function forgetCache(): void {
	sessionsCache.clear();
	told.clear();
	costs.clear();
}

// One view for everyone for now: the developer's orchestrations (child
// models, toolchain guidance, the repository's own store).
function isBusiness(_context: HostContext): boolean {
	return false;
}

async function folderFor(
	context: HostContext,
	path: string | undefined,
): Promise<Folder> {
	const folders = await context.folders();
	const wanted = path ? resolve(path) : undefined;
	const found = wanted
		? folders.find((folder) => resolve(folder.path) === wanted)
		: folders.find((folder) => folder.home);
	if (!found) throw new RequestError("HitchQuill does not work in that folder");
	return found;
}

function sessionsOf(
	client: HitchQuillClient,
	key: string,
	fresh = false,
): Promise<Session[]> {
	const known = sessionsCache.get(key);
	if (!fresh && known && Date.now() - known.at < 2_000) return known.sessions;
	const sessions = client
		.listSessions({ limit: 1000, messageTail: SESSION_TAIL })
		.catch((error) => {
			sessionsCache.delete(key);
			throw error;
		});
	sessionsCache.set(key, { at: Date.now(), sessions });
	return sessions;
}

async function costOf(
	client: HitchQuillClient,
	parentId: string,
): Promise<Cost | undefined> {
	const known = costs.get(parentId);
	if (known && Date.now() - known.at < COST_EVERY_MS) return known.cost;
	costs.set(parentId, { at: Date.now(), cost: known?.cost });
	try {
		const cost = await client.orchestrationCost({ sessionId: parentId });
		costs.set(parentId, { at: Date.now(), cost });
		return cost;
	} catch {
		return known?.cost;
	}
}

const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted"]);

async function waitingIn(
	client: HitchQuillClient,
	sessions: Session[],
	ids: Set<string>,
): Promise<Waiting> {
	const approvals = await client
		.listApprovals()
		.then((result) => result.items.filter((item) => ids.has(item.sessionId)))
		.catch(() => [] as PendingApprovalInfo[]);
	const asking = sessions.filter(
		(session) =>
			ids.has(session.id) &&
			!FINISHED.has(session.runs.at(-1)?.status ?? "completed"),
	);
	const inputs = await Promise.all(
		asking.map(async (session) => ({
			sessionId: session.id,
			items: await client
				.pendingInputs(session.id)
				.then((result) => result.items)
				.catch(() => []),
		})),
	);
	return waitingFrom(approvals, inputs);
}

/** Every orchestration of one folder, summarized. */
async function folderSummaries(
	context: HostContext,
	folder: Folder,
	fresh = false,
): Promise<Array<{ summary: Summary; root: string }>> {
	const filed = filedOrchestrations(folder);
	if (!filed.length) return [];
	const client = await context.client(folder.path);
	const sessions = await sessionsOf(client, folder.path, fresh);
	const parents = new Set(filed.map((item) => item.folder.parentSessionId));
	const ids = new Set(
		sessions
			.filter(
				(session) =>
					parents.has(session.id) ||
					(session.parentSessionId && parents.has(session.parentSessionId)),
			)
			.map((session) => session.id),
	);
	const waiting = await waitingIn(client, sessions, ids);
	const dismissed = new Set(
		context.settings.get<string[]>(DISMISSED_SETTING) ?? [],
	);
	return Promise.all(
		filed.map(async ({ folder: item, root }) => ({
			root,
			summary: summarize({
				folder: item,
				sessions,
				waiting,
				cost: item.parentSessionId
					? await costOf(client, item.parentSessionId)
					: undefined,
				told,
				dismissed,
			}),
		})),
	);
}

/** One orchestration, found by its folder and id, or a refusal. */
async function findOne(
	context: HostContext,
	path: string | undefined,
	orchestrationId: string,
) {
	const folder = await folderFor(context, path);
	const found = (await folderSummaries(context, folder, true)).find(
		(entry) => entry.summary.id === orchestrationId,
	);
	if (!found?.summary.parentSessionId)
		throw new RequestError("That orchestration is no longer available");
	return {
		folder,
		root: found.root,
		summary: found.summary,
		parentId: found.summary.parentSessionId,
		client: await context.client(folder.path),
	};
}

/** A step of the orchestration, or a refusal. */
export function stepOf(summary: Summary, childId: string) {
	const step = summary.children.find((child) => child.id === childId);
	if (!step)
		throw new RequestError("That step is not part of this orchestration");
	return step;
}

/** The orchestrator or one of its steps, or a refusal. */
export function chatOf(summary: Summary, sessionId: string) {
	if (sessionId === summary.parentSessionId && summary.parent)
		return summary.parent;
	return stepOf(summary, sessionId);
}

function changed(context: HostContext): void {
	sessionsCache.clear();
	context.send("orchestrations");
}

/** Lets the page redraw once a run the screen started has ended. */
async function drain(
	context: HostContext,
	handle: { events: AsyncIterable<unknown> },
): Promise<void> {
	try {
		for await (const _event of handle.events) {
			// The chat itself shows its events; this page redraws at the end.
		}
	} catch {
		// The run ended badly; the list shows how.
	}
	changed(context);
}

/** The models a parent or step may be put on: the provider's chat models. */
export async function listedModels(
	context: HostContext,
): Promise<ListedModel[]> {
	return (await providerModels(context)).map((model) => ({
		id: model.id,
		...(model.label !== model.id ? { displayName: model.label } : {}),
		...(model.pricePerMillion
			? { pricePerMillion: model.pricePerMillion }
			: {}),
	}));
}

async function refineTitle(
	context: HostContext,
	client: HitchQuillClient,
	root: string,
	folderId: string,
	parentId: string,
	objective: string,
	placeholder: string,
): Promise<void> {
	try {
		const { title } = await client.generateTitle({
			prompt: objective.slice(0, 4_000),
			sessionId: parentId,
		});
		const cleaned = title
			.replace(/\s+/g, " ")
			.trim()
			.replace(/^["'“”]+|["'“”]+$/g, "")
			.slice(0, 70);
		if (!cleaned || cleaned === placeholder) return;
		const folder = readChatFolders(root).folders.find(
			(item) => item.id === folderId,
		);
		if (!folder || folder.name !== placeholder) return;
		renameChatFolder(root, folderId, cleaned);
		await client.renameSession({ sessionId: parentId, title: cleaned });
		changed(context);
	} catch {
		// The readable name is a fine fallback.
	}
}

// ---------------------------------------------------------------- checks

function folderOf(input: Record<string, unknown>): string | undefined {
	return optionalText(input.folder, "folder", 4096);
}

function stage(entry: unknown, name: string) {
	const value = record(entry, name);
	return {
		title: text(value.title, `${name}.title`, { max: 120 }),
		...(value.after !== undefined && value.after !== null
			? {
					after: list(
						value.after,
						`${name}.after`,
						(item, label) => text(item, label, { max: 120 }),
						20,
					),
				}
			: {}),
	};
}

function image(entry: unknown, name: string) {
	const value = record(entry, name);
	return {
		id: id(value.id, `${name}.id`),
		name: optionalText(value.name, `${name}.name`, 200),
		mimeType: oneOf(value.mimeType, `${name}.mimeType`, IMAGE_TYPES),
		dataBase64: text(value.dataBase64, `${name}.dataBase64`, {
			max: 14_000_000,
		}),
	};
}

function file(entry: unknown, name: string) {
	const value = record(entry, name);
	return {
		name: text(value.name, `${name}.name`, { max: 200 }),
		content: text(value.content, `${name}.content`, {
			max: 400_000,
			empty: true,
		}),
	};
}

/** The "New orchestration" form's answers, checked. */
export function startCheck(input: Record<string, unknown>) {
	const budget = optionalText(input.budgetUsd, "budgetUsd", 40);
	const problem = spendLimitProblem(budget);
	if (problem) throw new RequestError(problem);
	return {
		folder: folderOf(input),
		objective: text(input.objective, "objective", { max: 20_000 }),
		permissionMode:
			optionalOneOf(input.permissionMode, "permissionMode", PERMISSION_MODES) ??
			"review",
		budgetUsd: parseSpendLimit(budget),
		parentModel:
			optionalText(input.parentModel, "parentModel", 200) || undefined,
		childMode:
			optionalOneOf(input.childMode, "childMode", CHILD_MODES) ??
			"parent-picks",
		childModel: optionalText(input.childModel, "childModel", 200) || undefined,
		stages:
			input.stages === undefined || input.stages === null
				? undefined
				: list(input.stages, "stages", stage, 8),
		images:
			input.images === undefined || input.images === null
				? []
				: list(input.images, "images", image, 10),
		files:
			input.files === undefined || input.files === null
				? []
				: list(input.files, "files", file, 20),
	};
}

const target = (input: Record<string, unknown>) => ({
	folder: folderOf(input),
	id: id(input.id, "id"),
});

const onChat = (input: Record<string, unknown>) => ({
	...target(input),
	sessionId: id(input.sessionId, "sessionId"),
});

/** History encrypted with a key this computer no longer has. */
export function lockedHistory(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	const text = `${typeof code === "string" ? code : ""} ${(error as Error | undefined)?.message ?? ""}`;
	return /SESSION_STORE_KEY_(MISSING|MISMATCH|INVALID)|RUN_STORE_KEY_(MISSING|MISMATCH)/.test(
		text,
	);
}

/** An error as a sentence, without a leading error code. */
function plainError(error: unknown): string {
	return String((error as Error | undefined)?.message ?? error).replace(
		/^[A-Z][A-Z0-9_]{3,}:\s*/,
		"",
	);
}

// ---------------------------------------------------------------- handlers

export const orchestrationHandlers: Handlers = {
	/** Every orchestration in every folder (or one folder), newest first. */
	"orchestrations.list": handler(
		(input) => ({ folder: folderOf(input), fresh: input.fresh === true }),
		async ({ folder, fresh }, context) => {
			const folders = folder
				? [await folderFor(context, folder)]
				: await context.folders();
			const items: Array<ReturnType<typeof listItem>> = [];
			const failures: string[] = [];
			const { archiveDays } = automationSettings(context).orchestrations;
			let archived = 0;
			for (const entry of folders) {
				try {
					for (const { summary } of await folderSummaries(
						context,
						entry,
						fresh,
					)) {
						if (archiveDays && archivedSince(summary, archiveDays)) {
							archived += 1;
							continue;
						}
						items.push(listItem(entry, summary));
					}
				} catch (error) {
					// A folder whose old history is locked with a key this computer
					// no longer has: nothing in it can be read, and a banner of
					// error codes helps nobody. The rest of the list still shows.
					if (lockedHistory(error)) continue;
					failures.push(`${entry.name}: ${plainError(error)}`);
				}
			}
			items.sort((a, b) =>
				String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
			);
			return {
				business: isBusiness(context),
				items,
				...(archived ? { archived, archiveDays } : {}),
				...(failures.length ? { error: failures.join("; ") } : {}),
				now: Date.now(),
			};
		},
	),

	/** The models a parent or a step may run on. */
	"orchestrations.models": handler(
		() => ({}),
		(_params, context) => listedModels(context),
	),

	/** The shell's "New orchestration" form, submitted. */
	"orchestrations.start": handler(startCheck, async (params, context) => {
		const business = isBusiness(context);
		const folder = await folderFor(context, params.folder);
		const client = await context.client(folder.path);
		const MODELS = await listedModels(context).catch(() => []);
		const preferred = automationSettings(context).orchestrations;
		const childMode = business ? "same" : params.childMode;
		const childModels =
			childMode === "fixed" && params.childModel
				? { mode: "fixed", model: params.childModel }
				: { mode: childMode };
		const title = orchestrationFallbackTitle(params.objective);
		const stageModels =
			childMode === "parent-picks"
				? pinnedStageModels(
						params.stages,
						MODELS.map((model) => model.id),
					)
				: {};
		const parent = await client.createSession({
			title,
			...(params.parentModel ? { model: params.parentModel } : {}),
			mode: "agent",
			contextMetadata: {
				orchestrationParent: true,
				orchestrationChildModels: childModels,
				...(params.stages?.length
					? {
							orchestrationPlannedSteps: params.stages.map((item) => ({
								title: item.title,
								...(item.after?.length ? { after: item.after } : {}),
							})),
						}
					: {}),
				...(params.budgetUsd
					? { orchestrationBudgetUsd: params.budgetUsd }
					: {}),
				...(Object.keys(stageModels).length
					? { orchestrationStageModels: stageModels }
					: {}),
				orchestrationPermissionMode: params.permissionMode,
				// Library → Scheduled & Orchestrations: the daemon holds a step
				// past the limit and does what the person chose when one fails.
				...(preferred.maxParallel
					? { orchestrationMaxParallel: preferred.maxParallel }
					: {}),
				orchestrationOnFailure: preferred.onFailure,
				// The home folder's orchestrations keep living in the person's own
				// store, as they always have, whichever view started them.
				...(folder.home
					? { orchestrationFolderRoot: businessFolderRoot(folder.path) }
					: {}),
			},
		});
		const root = writeRoot(folder, true);
		const filed = createOrchestrationFolder(
			root,
			title,
			params.objective.trim(),
			parent.id,
		);
		const attachedNames = [
			...params.files.map((item) => item.name),
			...params.images.map((item) => item.name || "image"),
		];
		const handle = await client.prompt(
			PromptParams.parse({
				sessionId: parent.id,
				prompt: orchestratorPrompt({
					objective: params.objective,
					business,
					stages: params.stages,
					childModels,
					models: MODELS,
					budgetUsd: params.budgetUsd,
					attachedNames,
				}),
				context: params.files.map((item) => ({
					path: item.name,
					content: item.content,
					reason: "user-selected",
				})),
				images: params.images.map((item) => ({
					id: item.id,
					mimeType: item.mimeType,
					dataBase64: item.dataBase64,
					...(item.name ? { name: item.name } : {}),
				})),
				...(params.parentModel ? { model: params.parentModel } : {}),
				mode: "agent",
				permissionMode: params.permissionMode,
			}),
		);
		void drain(context, handle);
		void refineTitle(
			context,
			client,
			root,
			filed.id,
			parent.id,
			params.objective,
			title,
		);
		changed(context);
		return {
			id: filed.id,
			folder: folder.path,
			title,
			parentSessionId: parent.id,
		};
	}),

	/** Stop: every run ends, each step's work saved as a commit. */
	"orchestrations.stop": handler(target, async (params, context) => {
		const { client, parentId } = await findOne(
			context,
			params.folder,
			params.id,
		);
		const result = await client.orchestrationStop({ sessionId: parentId });
		changed(context);
		const saved = result.committed.filter((item) => item.committed).length;
		return {
			stopped: result.stopped,
			saved,
			message: saved
				? `Orchestration stopped. Saved the work of ${saved} step${saved === 1 ? "" : "s"} as commits.`
				: "Orchestration stopped.",
		};
	}),

	/** Finish the rest, accept as done, nudge, restart or try again. */
	"orchestrations.step": handler(
		(input) => ({
			...onChat(input),
			action: oneOf(input.action, "action", STEP_ACTIONS),
			model: optionalText(input.model, "model", 200) || undefined,
		}),
		async (params, context) => {
			const { client, parentId, summary } = await findOne(
				context,
				params.folder,
				params.id,
			);
			stepOf(summary, params.sessionId);
			try {
				await client.orchestrationStep({
					sessionId: parentId,
					chatId: params.sessionId,
					action: params.action,
					...(params.action === "retry" && params.model
						? { model: params.model }
						: {}),
				});
			} catch (error) {
				throw new RequestError(
					`Could not ${STEP_ACTION_WORDS[params.action]}: ${(error as Error).message}`,
				);
			}
			changed(context);
			return { ok: true };
		},
	),

	/** The tell box: the orchestrator relays it to the step. */
	"orchestrations.tell": handler(
		(input) => ({
			...onChat(input),
			text: text(input.text, "text", { max: 4_000 }),
		}),
		async (params, context) => {
			const { client, parentId, summary } = await findOne(
				context,
				params.folder,
				params.id,
			);
			const step = stepOf(summary, params.sessionId);
			const note = params.text.trim();
			told.set(step.id, [
				...(told.get(step.id) ?? []).slice(-9),
				{ at: new Date().toISOString(), from: "you", text: note.slice(0, 400) },
			]);
			changed(context);
			try {
				const handle = await client.prompt(
					PromptParams.parse({
						sessionId: parentId,
						prompt: tellPrompt(step.title, step.id, note),
						...(summary.parentModel ? { model: summary.parentModel } : {}),
						mode: "agent",
						delivery: "next_step",
					}),
				);
				void drain(context, handle);
			} catch (error) {
				throw new RequestError(
					`Could not reach the orchestrator: ${(error as Error).message}`,
				);
			}
			return { ok: true };
		},
	),

	/** A question a chat of the orchestration asked, answered in place. */
	"orchestrations.answer": handler(
		(input) => ({
			...onChat(input),
			runId: id(input.runId, "runId"),
			requestId: id(input.requestId, "requestId"),
			answer: text(input.answer, "answer", { max: 4_000 }),
		}),
		async (params, context) => {
			const { client, summary } = await findOne(
				context,
				params.folder,
				params.id,
			);
			const pending = chatOf(summary, params.sessionId).question;
			if (
				!pending ||
				pending.runId !== params.runId ||
				pending.requestId !== params.requestId
			)
				throw new RequestError("That question has already been answered");
			const result = await client.answerClarification({
				sessionId: params.sessionId,
				runId: params.runId,
				requestId: params.requestId,
				answer: params.answer.trim(),
			});
			changed(context);
			return result;
		},
	),

	/** Allow or deny an approval a chat of the orchestration waits on. */
	"orchestrations.decide": handler(
		(input) => {
			if (typeof input.approved !== "boolean")
				throw new RequestError("approved is not yes or no");
			return {
				...onChat(input),
				runId: id(input.runId, "runId"),
				requestId: id(input.requestId, "requestId"),
				approved: input.approved,
			};
		},
		async (params, context) => {
			const { client, summary } = await findOne(
				context,
				params.folder,
				params.id,
			);
			const pending = chatOf(summary, params.sessionId).approval;
			if (
				!pending ||
				pending.runId !== params.runId ||
				pending.requestId !== params.requestId
			)
				throw new RequestError("That approval is no longer waiting");
			const result = await client.decideApproval({
				sessionId: params.sessionId,
				runId: params.runId,
				requestId: params.requestId,
				decision: params.approved ? "approve" : "deny",
				choice: params.approved ? "this-time" : "deny",
			});
			changed(context);
			return result;
		},
	),

	/** Clears a failed run from "Needs you"; a later failure shows again. */
	"orchestrations.dismiss": handler(onChat, async (params, context) => {
		const { summary } = await findOne(context, params.folder, params.id);
		const chat = chatOf(summary, params.sessionId);
		const key = `${params.sessionId}:${chat.runId ?? ""}`;
		const known = context.settings.get<string[]>(DISMISSED_SETTING) ?? [];
		await context.settings.set(
			DISMISSED_SETTING,
			[...new Set([...known, key])].slice(-500),
		);
		changed(context);
		return { ok: true };
	}),

	/** What a follow-up chat for a step would be told, for the page to show. */
	"orchestrations.followUpDraft": handler(onChat, async (params, context) => {
		const { summary } = await findOne(context, params.folder, params.id);
		const step = stepOf(summary, params.sessionId);
		const result = step.result as
			| { detail?: string; accepted?: { detail?: string } }
			| undefined;
		return {
			prompt: followUpPrompt({
				orchestration: summary.title,
				step: step.title,
				left: result?.accepted?.detail || result?.detail,
				worktreePath: step.worktreePath,
			}),
		};
	}),

	/** A new chat that carries on what a step left undone, started with the
	 * prompt the person read and edited. */
	"orchestrations.followUp": handler(
		(input) => ({
			...onChat(input),
			prompt: text(input.prompt, "prompt", { max: 20_000 }),
		}),
		async (params, context) => {
			const { client, summary, folder } = await findOne(
				context,
				params.folder,
				params.id,
			);
			const step = stepOf(summary, params.sessionId);
			const chat = await client.createSession({
				title: `Follow up: ${step.title}`.slice(0, 200),
			});
			const handle = await client.prompt(
				PromptParams.parse({ sessionId: chat.id, prompt: params.prompt }),
			);
			void drain(context, handle);
			return { sessionId: chat.id, folder: folder.path };
		},
	),

	/** The saved plans, newest first. */
	"orchestrations.templates": handler(
		() => ({}),
		(_params, context) =>
			(
				context.settings.get<OrchestrationTemplate[]>(TEMPLATES_SETTING) ?? []
			).map((item) => ({
				name: item.name,
				objective: item.objective,
				stages: item.stages,
				savedAt: item.savedAt,
			})),
	),

	/** Keeps an orchestration's plan to start another one like it. */
	"orchestrations.saveTemplate": handler(
		(input) => ({
			...target(input),
			name: text(input.name, "name", { max: 120 }),
		}),
		async (params, context) => {
			const { summary } = await findOne(context, params.folder, params.id);
			const template = templateFrom({
				name: params.name,
				objective: summary.objective,
				plannedSteps: summary.plannedSteps,
				children: summary.children,
			});
			await context.settings.set(
				TEMPLATES_SETTING,
				withTemplate(
					context.settings.get<OrchestrationTemplate[]>(TEMPLATES_SETTING),
					template,
				),
			);
			return { name: template.name };
		},
	),
};
