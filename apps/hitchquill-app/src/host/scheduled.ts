/**
 * The Scheduled screen's requests: saved tasks that start a chat on a
 * schedule, their runs, and (with a HitchQuill server) cloud tasks and the
 * page of a cloud run. The tasks and their timing are HitchQuill Code's own
 * (`@shell/scheduledTasks`); this file joins them to the app's daemons, one
 * per folder, the way HitchQuill Code's scheduledService.ts joins them to the
 * editor's.
 *
 * Events to the page: `{ topic: "scheduled" }` when anything changed (the page
 * asks for `scheduled.snapshot` again), `{ topic: "scheduled.note", message,
 * warn, taskId, sessionId?, folder?, cloudTaskId? }` when a run ends the way
 * the task asked to be told, and `{ topic: "scheduled.link", url, message }`
 * when a cloud task's new link is made (shown once).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import { priceRun } from "@hitchquill/core/pricing";
import {
	isValidTimezone,
	parseSchedule,
	previousRun,
} from "@hitchquill/core/schedule";
import { PromptParams } from "@hitchquill/protocol";
import { businessFolderRoot } from "@shell/chatDirectory";
import { createChatFolder, readChatFolders } from "@shell/chatFolders";
import {
	ensureTaskFolder,
	fileScheduledChat,
	filingChoices,
	schedulingRoot,
} from "@shell/scheduledFiling";
import {
	type AccessChange,
	type CloudChatChoice,
	checkSlackAsk,
	EFFORTS,
	FAILURES_BEFORE_PAUSE,
	keepRunsPerTask,
	NOTIFY_CHOICES,
	type NotifyWhen,
	type ScheduledRun,
	type ScheduledTask,
	ScheduledTaskError,
	ScheduledTaskStore,
	Scheduler,
	type SlackAsk,
	type TaskInput,
	taskSummary,
	validateTaskInput,
} from "@shell/scheduledTasks";
import {
	type AutomationSettings,
	automationSettings,
} from "./automation-settings.js";
import { providerModels } from "./chat.js";
import { placeOf } from "./chat-sync.js";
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
import {
	detached,
	isRemote,
	isRemoteOnComputer,
	refuseOnComputer,
	remoteProblem,
} from "./remote.js";
import type { Folder, Handlers, HostContext } from "./types.js";
import { handler } from "./types.js";

// ---------------------------------------------------------------- the cloud

/** A cloud run's row, as the cloud task page draws it (HitchQuill Code's
 * CloudTaskRow, without the Review panel's own log state). */
export type CloudTaskRow = Record<string, unknown> & {
	id: string;
	title: string;
	live?: boolean;
	model?: string;
	approval?: { requestId: string; summary: string; always?: string };
};

export type CloudLogOptions = {
	stream: "activity" | "pod";
	after?: number;
	limit?: number;
	tail?: boolean;
	q?: string;
};

export const CLOUD_ACT_KINDS = [
	"openMergeRequest",
	"openBranch",
	"cancel",
	"approve",
	"deny",
	"always",
	"openResults",
	"terminal",
	"copyBranch",
	"model",
] as const;
export type CloudActKind = (typeof CLOUD_ACT_KINDS)[number];

/**
 * Cloud scheduled tasks and cloud runs, held by a HitchQuill server: the
 * shape of HitchQuill Code's CloudSchedules, plus what its cloud task page
 * asks. The app has none until a server is set up and signed in to
 * (`useScheduledCloud`); without one the screen says cloud tasks are not
 * available, as HitchQuill Code does.
 */
/** How far back the runs of a cloud task with no choice on this computer
 * are brought into chats, the first time it is seen. */
export const UNCHOSEN_BACK_MS = 7 * 86_400_000;

export interface ScheduledCloud {
	availability(): Promise<{ ok: boolean; reason?: string }>;
	list(more?: { id: string; limit: number }): Promise<
		Array<{
			task: ScheduledTask;
			runs: ScheduledRun[];
			runsTotal?: number;
			note?: string;
		}>
	>;
	find?(id: string): Promise<ScheduledTask | undefined>;
	answer?(cloudTaskId: string): Promise<string | undefined>;
	save(task: ScheduledTask, input: TaskInput): Promise<ScheduledTask>;
	rememberedFiles?(taskId: string): string[] | undefined;
	setEnabled(task: ScheduledTask, enabled: boolean): Promise<void>;
	remove(task: ScheduledTask): Promise<void>;
	runNow(task: ScheduledTask): Promise<void>;
	signIns?(): Promise<Snapshot["signins"] | undefined>;
	cancelRun?(task: ScheduledTask, runId: string): Promise<void>;
	setWebhook?(
		task: ScheduledTask,
		on: boolean,
	): Promise<{ url?: string } | undefined>;
	/** Picks a cloud task's files (a file dialog) and says what they are. */
	pickFiles?(startAt?: string): Promise<string[] | undefined>;
	describeFiles?(paths: string[]): Promise<{ text: string; problem?: string }>;
	/** A cloud run's row and the models it may be switched to. */
	task?(cloudTaskId: string): Promise<{
		task: CloudTaskRow | null;
		models: Array<{ id: string; label: string }>;
	}>;
	readLog?(cloudTaskId: string, options: CloudLogOptions): Promise<unknown>;
	act?(
		cloudTaskId: string,
		kind: CloudActKind,
		extra: { modelId?: string; requestId?: string },
	): Promise<{ url?: string; text?: string } | undefined>;
	/** Downloads what a run saved; the folder it went to. */
	downloadFiles?(cloudTaskId: string): Promise<string | undefined>;
	/** One delivery of a run's result across every place the person is
	 * signed in to (the app on each computer, the cloud workspace), kept by
	 * the server: true when `place` may bring it in, false when another place
	 * has or did, undefined when the server keeps no claims (it predates
	 * them), and each place decides alone as before. */
	claimDelivery?(
		task: ScheduledTask,
		run: ScheduledRun,
		place: string,
	): Promise<boolean | undefined>;
	/** Records the chat a claimed run's result was brought into. */
	deliveredTo?(
		task: ScheduledTask,
		run: ScheduledRun,
		sessionId: string,
		place: string,
	): Promise<void>;
	/** Gives up a claim whose result could not be brought in. */
	releaseDelivery?(
		task: ScheduledTask,
		run: ScheduledRun,
		place: string,
	): Promise<void>;
}

/** Why the screen shows no cloud: HitchQuill Code's words when it has none. */
export const NO_CLOUD = "Cloud tasks are not available here.";

let cloudSource: ScheduledCloud | undefined;
const services = new Map<HostContext, ScheduledService>();

/** Turns cloud tasks on (a server signed in to) or off (undefined). */
export function useScheduledCloud(cloud: ScheduledCloud | undefined): void {
	cloudSource = cloud;
	for (const service of services.values()) service.cloudChanged();
}

// ---------------------------------------------------------------- the data

/** What the Scheduled screen is drawn from (HitchQuill Code's ScheduledTabData). */
export type Snapshot = {
	tasks: Array<Record<string, unknown>>;
	template?: TaskTemplate;
	signins?: {
		connections: Array<{
			id: string;
			name: string;
			host: string;
			status: string;
			kind?: string;
		}>;
		consent: string;
	};
	draftFiles?: { key: string; text: string; problem?: string };
	canCloud: boolean;
	cloudUnavailable?: string;
	timezone: string;
	sandboxAvailable: boolean;
	folders: Array<{ path: string; name: string }>;
	chats: Array<{ id: string; title: string }>;
	chatFolders: Array<{
		project: string;
		hasSchedulingFolder: boolean;
		folders: Array<{ id: string; label: string }>;
	}>;
	models: string[];
	modelEfforts: Record<string, string[]>;
	/** Library → Scheduled settings: what new tasks start with. */
	defaults?: AutomationSettings["scheduled"];
	error?: string;
};

/** The form's fields, checked for type here; their meaning is checked by
 * validateTaskInput when it is saved. */
export type ScheduledForm = {
	id?: string;
	name: string;
	prompt: string;
	folder: string;
	place: "computer" | "cloud";
	schedule: Record<string, unknown>;
	permissions: "read-only" | "trusted";
	postMessages: boolean;
	model?: string;
	effort?: string;
	chatMode: "new" | "existing" | "none";
	chatId?: string;
	filingFolderId?: string;
	fileInNewFolder: boolean;
	runAfterSave: boolean;
	access?: AccessChange;
	files?: "none" | "keep" | "chosen";
	notify?: NotifyWhen;
	enabled?: boolean;
	spendCapUsd?: number;
	webhook: boolean;
	webhookFilter?: "any" | "gitlab-merge-request-opened";
	onDemand?: boolean;
	slackAsk?: SlackAsk;
};

const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,99}$/;

/** A form's secrets and sign-ins, checked. */
export function checkAccess(value: unknown): AccessChange | undefined {
	if (value === undefined || value === null) return undefined;
	const raw = record(value, "access");
	const change: AccessChange = {};
	if (raw.secrets !== undefined) {
		const secrets = record(raw.secrets, "access.secrets");
		if (Object.keys(secrets).length > 50)
			throw new RequestError("access.secrets has too many entries");
		const values: Record<string, string> = {};
		for (const [name, secret] of Object.entries(secrets)) {
			if (!SECRET_NAME.test(name))
				throw new RequestError("A secret's name is not valid");
			values[name] = text(secret, "A secret's value", { max: 20_000 });
		}
		if (Object.keys(values).length) change.secrets = values;
	}
	if (raw.removeSecrets !== undefined) {
		const names = list(
			raw.removeSecrets,
			"access.removeSecrets",
			(entry, name) => {
				const value = text(entry, name, { max: 100 });
				if (!SECRET_NAME.test(value))
					throw new RequestError(`${name} is not valid`);
				return value;
			},
			50,
		);
		if (names.length) change.removeSecrets = names;
	}
	if (raw.connections !== undefined) {
		change.connections = list(
			raw.connections,
			"access.connections",
			(entry, name) => {
				const item = record(entry, name);
				return {
					id: id(item.id, `${name}.id`),
					...(flag(item.default, `${name}.default`) ? { default: true } : {}),
					...(flag(item.post, `${name}.post`) ? { post: true } : {}),
				};
			},
			20,
		);
		change.connectionsConsent = flag(
			raw.connectionsConsent,
			"access.connectionsConsent",
		);
	}
	return Object.keys(change).length ? change : undefined;
}

/** The form the page sends, every field checked. */
/** A task's fields an edit keeps when it does not name them. */
const KEPT_ON_EDIT = [
	"name",
	"prompt",
	"folder",
	"place",
	"schedule",
	"permissions",
	"postMessages",
	"model",
	"effort",
	"chatMode",
	"chatId",
	"filingFolderId",
	"notify",
	"enabled",
	"spendCapUsd",
	"webhook",
	"webhookFilter",
	"onDemand",
	"slackAsk",
] as const;

export function checkForm(value: unknown): ScheduledForm {
	const form = record(value, "form");
	const cap = form.spendCapUsd;
	let spendCapUsd: number | undefined;
	if (cap !== undefined && cap !== null && cap !== "") {
		spendCapUsd = typeof cap === "string" ? Number(cap) : (cap as number);
		if (typeof spendCapUsd !== "number" || !Number.isFinite(spendCapUsd))
			throw new RequestError("spendCapUsd is not a valid number");
	}
	if (form.enabled !== undefined && typeof form.enabled !== "boolean")
		throw new RequestError("enabled is not yes or no");
	const effort = optionalText(form.effort, "effort", 20)?.trim();
	const model = optionalText(form.model, "model", 200)?.trim();
	const chatId = optionalText(form.chatId, "chatId", 200)?.trim();
	const filing = optionalText(
		form.filingFolderId,
		"filingFolderId",
		200,
	)?.trim();
	const taskId = optionalId(form.id, "id");
	const access = checkAccess(form.access);
	return {
		...(taskId ? { id: taskId } : {}),
		name: optionalText(form.name, "name", 500) ?? "",
		prompt: optionalText(form.prompt, "prompt", 100_000) ?? "",
		folder: optionalText(form.folder, "folder", 4096) ?? "",
		place:
			optionalOneOf(form.place, "place", ["computer", "cloud"] as const) ??
			"computer",
		schedule: record(form.schedule, "schedule"),
		permissions:
			optionalOneOf(form.permissions, "permissions", [
				"read-only",
				"trusted",
			] as const) ?? "read-only",
		postMessages: flag(form.postMessages, "postMessages"),
		...(model ? { model } : {}),
		...(effort ? { effort: oneOf(effort, "effort", EFFORTS) } : {}),
		chatMode:
			optionalOneOf(form.chatMode, "chatMode", [
				"new",
				"existing",
				"none",
			] as const) ?? "new",
		...(chatId ? { chatId: id(chatId, "chatId") } : {}),
		...(filing ? { filingFolderId: id(filing, "filingFolderId") } : {}),
		fileInNewFolder: flag(form.fileInNewFolder, "fileInNewFolder"),
		runAfterSave: flag(form.runAfterSave, "runAfterSave"),
		...(access ? { access } : {}),
		...(form.files !== undefined
			? {
					files: oneOf(form.files, "files", [
						"none",
						"keep",
						"chosen",
					] as const),
				}
			: {}),
		...(form.notify !== undefined
			? { notify: oneOf(form.notify, "notify", NOTIFY_CHOICES) }
			: {}),
		...(typeof form.enabled === "boolean" ? { enabled: form.enabled } : {}),
		...(spendCapUsd !== undefined ? { spendCapUsd } : {}),
		webhook: flag(form.webhook, "webhook"),
		...(form.onDemand !== undefined
			? { onDemand: flag(form.onDemand, "onDemand") }
			: {}),
		...(form.slackAsk !== undefined && form.slackAsk !== null
			? { slackAsk: slackAskOf(form.slackAsk) }
			: {}),
		...(form.webhookFilter !== undefined
			? {
					webhookFilter: oneOf(form.webhookFilter, "webhookFilter", [
						"any",
						"gitlab-merge-request-opened",
					] as const),
				}
			: {}),
	};
}

/** The form as a task's fields. */
export function inputOf(form: ScheduledForm): TaskInput {
	const schedule = parseSchedule(form.schedule);
	if (!schedule.ok) throw new ScheduledTaskError(schedule.error);
	if (!isValidTimezone(schedule.schedule.timezone))
		throw new ScheduledTaskError("The time zone is not one HitchQuill knows.");
	const cloud = form.place === "cloud";
	return {
		name: form.name,
		prompt: form.prompt,
		folder: form.folder,
		place: form.place,
		schedule: schedule.schedule,
		permissions: form.permissions,
		...(form.postMessages && !cloud ? { postMessages: true } : {}),
		...(form.model ? { model: form.model } : {}),
		...(form.effort ? { effort: form.effort } : {}),
		chatMode:
			form.chatMode === "existing"
				? "existing"
				: form.chatMode === "none" && cloud
					? "none"
					: "new",
		...(form.chatId ? { chatId: form.chatId } : {}),
		...(form.filingFolderId ? { filingFolderId: form.filingFolderId } : {}),
		...(cloud && form.access ? { access: form.access } : {}),
		...(form.notify ? { notify: form.notify } : {}),
		...(cloud && form.spendCapUsd !== undefined
			? { spendCapUsd: form.spendCapUsd }
			: {}),
		...(cloud && form.webhook
			? { webhook: true, webhookFilter: form.webhookFilter ?? "any" }
			: {}),
		...(cloud && form.onDemand ? { onDemand: true } : {}),
		...(cloud && form.onDemand && form.slackAsk?.enabled
			? { slackAsk: form.slackAsk }
			: {}),
	};
}

/** A form's Slack settings, as sent by the page. */
function slackAskOf(value: unknown): SlackAsk {
	const raw = record(value, "slackAsk");
	const channels = Array.isArray(raw.channels)
		? raw.channels.map((id) => String(id))
		: typeof raw.channels === "string"
			? raw.channels.split(/[\s,]+/)
			: [];
	return checkSlackAsk({
		enabled: raw.enabled === true,
		description: typeof raw.description === "string" ? raw.description : "",
		mayComment: raw.mayComment === true,
		channels,
	});
}

// ------------------------------------------------------------- templates

/** A task as a template: what it does and when, nothing private. */
export type TaskTemplate = {
	name: string;
	prompt: string;
	schedule: ScheduledTask["schedule"];
	permissions: ScheduledTask["permissions"];
	place: ScheduledTask["place"];
	model?: string;
	effort?: string;
};

const TEMPLATE_KIND = "hitchquill-scheduled-task";

/** The text a template is copied as (HitchQuill Code's own format, so a
 * template copied in either app pastes in the other). */
export function templateText(task: ScheduledTask): string {
	return JSON.stringify(
		{
			kind: TEMPLATE_KIND,
			version: 1,
			name: task.name,
			prompt: task.prompt,
			schedule: task.schedule,
			permissions: task.permissions,
			place: task.place,
			...(task.model ? { model: task.model } : {}),
			...(task.effort ? { effort: task.effort } : {}),
		},
		null,
		2,
	);
}

/** A pasted template, checked; undefined for anything else. */
export function parseTemplate(source: string): TaskTemplate | undefined {
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(source.trim()) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	if (!raw || raw.kind !== TEMPLATE_KIND) return undefined;
	const schedule = parseSchedule(raw.schedule);
	if (
		typeof raw.name !== "string" ||
		typeof raw.prompt !== "string" ||
		!schedule.ok
	)
		return undefined;
	return {
		name: raw.name.slice(0, 120),
		prompt: raw.prompt.slice(0, 100_000),
		schedule: schedule.schedule,
		// A pasted template never brings the power to change things by itself.
		permissions: "read-only",
		place: raw.place === "cloud" ? "cloud" : "computer",
		...(typeof raw.model === "string" ? { model: raw.model } : {}),
		...(typeof raw.effort === "string" && EFFORTS.includes(raw.effort)
			? { effort: raw.effort }
			: {}),
	};
}

// --------------------------------------------------------------- helpers

/** The allowed folder a task's folder belongs to: itself, or one it is in. */
export function projectOf(
	open: readonly string[],
	folder: string | undefined,
): string | undefined {
	if (!folder) return undefined;
	const target = resolve(folder);
	return open.find((candidate) => {
		const root = resolve(candidate);
		return target === root || target.startsWith(`${root}${sep}`);
	});
}

/** The mode a task's chat starts in: read-only looks without changing anything. */
export function modeFor(permissions: ScheduledTask["permissions"]) {
	return permissions === "read-only" ? "ask" : undefined;
}

/** How much a task may do with nobody there. */
export function permissionFor(
	permissions: ScheduledTask["permissions"],
	sandboxAvailable = true,
): "review" | "sandbox" | "unrestricted" {
	if (permissions === "read-only") return "review";
	return sandboxAvailable ? "sandbox" : "unrestricted";
}

/** The name of a scheduled run's own chat. */
export function runChatTitle(
	name: string,
	startedAt: string | Date,
	costUsd?: number,
): string {
	const when = new Date(startedAt);
	const stamp = Number.isNaN(when.getTime())
		? ""
		: ` · ${when.toLocaleString("en-US", {
				month: "short",
				day: "numeric",
				hour: "numeric",
				minute: "2-digit",
			})}`;
	const cost =
		typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0
			? ` · ${costUsd < 0.01 ? "<$0.01" : `$${costUsd.toFixed(2)}`}`
			: "";
	return `Scheduled: ${name}${stamp}${cost}`.slice(0, 200);
}

/** "Cloud run: started …, cost $5.25" (the chat reads this line). */
export function cloudRunLine(
	runs: ReadonlyArray<Pick<ScheduledRun, "startedAt" | "costMicros">>,
): string {
	const micros = runs.reduce((sum, run) => sum + (run.costMicros ?? 0), 0);
	const cost = micros > 0 ? ` · cost $${(micros / 1_000_000).toFixed(2)}` : "";
	return runs.length === 1
		? `Cloud run: started ${runs[0]?.startedAt}${cost}`
		: `Cloud runs: ${runs.length}${cost}`;
}

type RunFacts = Pick<
	ScheduledRun,
	| "id"
	| "status"
	| "reason"
	| "finishedAt"
	| "startedAt"
	| "costMicros"
	| "mergeRequestUrl"
	| "outputFiles"
	| "artifactUrls"
>;

/** What a chat is told when one cloud run's result is brought into it. */
export function deliveryPrompt(
	task: Pick<ScheduledTask, "name">,
	run: Omit<RunFacts, "id">,
	answer: string | undefined,
): string {
	const when = run.finishedAt ?? run.startedAt;
	const lines = [
		`[Scheduled task result] "${task.name}" ran in the cloud and ${
			run.status === "failed"
				? `failed${run.reason ? `: ${run.reason}` : "."}`
				: "finished."
		} (${when})`,
		cloudRunLine([run]),
		"",
		"Show me what it found or did, keeping every finding, in a short, readable form. Don't redo its work or run anything: it is done. Then I may ask about it here.",
		"",
		answer?.trim()
			? `What it reported:\n\n${answer.trim()}`
			: "It left no written answer.",
	];
	const facts: string[] = [];
	if (run.mergeRequestUrl) facts.push(`Merge request: ${run.mergeRequestUrl}`);
	if (run.outputFiles)
		facts.push(
			`It saved ${run.outputFiles} file${run.outputFiles === 1 ? "" : "s"} on the HitchQuill server: they can be downloaded from Scheduled (its files).`,
		);
	for (const url of run.artifactUrls ?? [])
		facts.push(`Published page: ${url}`);
	if (facts.length) lines.push("", ...facts);
	return lines.join("\n");
}

/** Several cloud runs that waited, as one catch-up message, oldest first. */
export function catchUpPrompt(
	task: Pick<ScheduledTask, "name">,
	runs: RunFacts[],
	answers: Map<string, string | undefined>,
): string {
	const failed = runs.filter((run) => run.status === "failed").length;
	const when = (run: RunFacts) => run.finishedAt ?? run.startedAt;
	const lines = [
		`[Scheduled task results] "${task.name}" ran ${runs.length} times in the cloud while you were away (${when(runs[0] as RunFacts)} to ${when(runs[runs.length - 1] as RunFacts)}): ${runs.length - failed} finished, ${failed} failed.`,
		cloudRunLine(runs),
		"",
		"Show me what they found or did, oldest first, keeping every finding. Put the runs that found or changed nothing together in one line, and say which failed and why. Don't redo their work or run anything: it is done. Then I may ask about it here.",
	];
	for (const run of runs) {
		lines.push(
			"",
			`## Run at ${when(run)}: ${
				run.status === "failed"
					? `failed${run.reason ? `: ${run.reason}` : ""}`
					: "finished"
			}`,
		);
		if (answers.has(run.id)) {
			const answer = answers.get(run.id)?.trim();
			lines.push(answer ? answer : "It left no written answer.");
		} else lines.push("(An older run: its report is in its log.)");
		if (run.mergeRequestUrl)
			lines.push(`Merge request: ${run.mergeRequestUrl}`);
		if (run.outputFiles)
			lines.push(
				`It saved ${run.outputFiles} file${run.outputFiles === 1 ? "" : "s"} on the HitchQuill server (Scheduled, its files).`,
			);
		for (const url of run.artifactUrls ?? [])
			lines.push(`Published page: ${url}`);
	}
	return lines.join("\n");
}

function runsOf(runs: ScheduledRun[], taskId: string): ScheduledRun[] {
	return runs
		.filter((run) => run.taskId === taskId)
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The runs a task page lists by default, and the most it may ask for. */
export const HISTORY_RUNS = 10;
export const HISTORY_MAX = 2000;
/** Which runs a task page's history shows. */
export const HISTORY_FILTERS = [
	"all",
	"completed",
	"failed",
	"skipped",
] as const;
export type HistoryFilter = (typeof HISTORY_FILTERS)[number];
export type HistoryQuery = { id: string; limit: number; status: HistoryFilter };

/** A task's runs, newest first, filtered and cut to the page's length, with
 * how many match in all (so the page knows whether older ones are left). */
export function historyPage(
	runs: readonly ScheduledRun[],
	query: { limit: number; status: HistoryFilter },
): { runs: ScheduledRun[]; runsTotal: number } {
	const matching =
		query.status === "all"
			? runs
			: runs.filter((run) => run.status === query.status);
	return { runs: matching.slice(0, query.limit), runsTotal: matching.length };
}

/** A cloud task's costs as the server added them up over every run it
 * has, rather than over the few runs this computer has loaded. */
export function serverCosts(
	task: Pick<ScheduledTask, "costMicros30d" | "costMicros7d" | "costMicrosAll">,
	local?: { d7: number; d30: number; all: number },
): { d7: number; d30: number; all: number } | undefined {
	if (typeof task.costMicros30d !== "number") return undefined;
	// An older server sends only the 30-day figure: the other two come from
	// the runs loaded here, never below what the server already counted.
	return {
		d7: task.costMicros7d ?? Math.min(local?.d7 ?? 0, task.costMicros30d),
		d30: task.costMicros30d,
		all: task.costMicrosAll ?? Math.max(local?.all ?? 0, task.costMicros30d),
	};
}

/** What a task's runs cost over the last 7 and 30 days and since it was
 * made, in millionths of a dollar; none when no run has a cost. */
export function costTotals(
	runs: ReadonlyArray<Pick<ScheduledRun, "startedAt" | "costMicros">>,
	now: Date,
): { d7: number; d30: number; all: number } | undefined {
	const priced = runs.filter(
		(run) => typeof run.costMicros === "number" && run.costMicros >= 0,
	);
	if (!priced.length) return undefined;
	const since = (days: number) => now.getTime() - days * 86_400_000;
	const sum = (from: number) =>
		priced
			.filter((run) => {
				const at = Date.parse(run.startedAt);
				return Number.isFinite(at) ? at >= from : from <= 0;
			})
			.reduce((total, run) => total + (run.costMicros ?? 0), 0);
	return { d7: sum(since(7)), d30: sum(since(30)), all: sum(0) };
}

function clipText(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max).trimEnd()}…` : value;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const RESULT_CHARS = 1500;
const CATCH_UP_ANSWERS = 10;
const DELIVERY_EVERY_MS = 2 * 60_000;

/** Where the app keeps its own files (the scheduled tasks). */
async function defaultDataDir(home: string): Promise<string> {
	try {
		const electron = (await import("electron")) as unknown as {
			app?: { getPath(name: string): string };
			default?: { app?: { getPath(name: string): string } };
		};
		const app = electron.app ?? electron.default?.app;
		const path = app?.getPath("userData");
		if (path) return path;
	} catch {
		// Not in Electron (tests): the home folder's own.
	}
	return join(home, ".hitchquill", "app");
}

/** A daemon's answer, or `fallback` when it has not answered in `ms`: a
 * daemon that hangs must not leave the screen loading for ever. */
export function within<T>(
	answer: Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	return new Promise<T>((done) => {
		const timer = setTimeout(() => done(fallback), ms);
		timer.unref?.();
		answer.then(
			(value) => {
				clearTimeout(timer);
				done(value);
			},
			() => {
				clearTimeout(timer);
				done(fallback);
			},
		);
	});
}

const DAEMON_WAIT_MS = 8_000;

/** Electron's own type: when its clipboard changes again, typecheck says so. */
type SystemClipboard = Pick<
	typeof import("electron").clipboard,
	"readText" | "writeText"
>;

/** The app's clipboard (Electron's, which works whether or not the window
 * has focus); undefined outside Electron, where the page copies instead. */
async function systemClipboard(): Promise<SystemClipboard | undefined> {
	// A browser tab copies and pastes in the browser.
	if (isRemote()) return undefined;
	try {
		const electron = (await import("electron")) as unknown as {
			clipboard?: SystemClipboard;
			default?: { clipboard?: SystemClipboard };
		};
		return electron.clipboard ?? electron.default?.clipboard;
	} catch {
		return undefined;
	}
}

type Follow = { runId: string; events: AsyncIterable<unknown> };

// --------------------------------------------------------------- the service

type Options = {
	/** The tasks file; defaults to the app's own folder. */
	storePath?: string;
	now?: () => Date;
	/** How often the scheduler looks; 0 leaves it to `tick` (tests). */
	everyMs?: number;
	cloud?: () => ScheduledCloud | undefined;
};

/** Scheduled tasks for one app: its store, scheduler and daemons. */
export class ScheduledService {
	private store: ScheduledTaskStore | undefined;
	private storing: Promise<ScheduledTaskStore> | undefined;
	private scheduler: Scheduler | undefined;
	private starting: Promise<void> | undefined;
	private lastError: string | undefined;
	private template: TaskTemplate | undefined;
	private filesDraft:
		| { key: string; paths: string[]; text: string; problem?: string }
		| undefined;
	private readonly resultCache = new Map<string, string | undefined>();
	private deliveryTimer: ReturnType<typeof setInterval> | undefined;
	private delivering: Promise<void> | undefined;
	private readonly watchingSince: Date;
	private readonly now: () => Date;
	/** Runs being followed to their end (tests wait on them). */
	readonly following = new Set<Promise<void>>();

	constructor(
		private readonly context: HostContext,
		private readonly options: Options = {},
	) {
		this.now = options.now ?? (() => new Date());
		this.watchingSince = new Date(this.now().getTime() - 10 * 60_000);
	}

	private cloud(): ScheduledCloud | undefined {
		return (this.options.cloud ?? (() => cloudSource))();
	}

	private changed(): void {
		this.context.send("scheduled", {});
	}

	cloudChanged(): void {
		this.startDelivery();
		this.changed();
	}

	private async home(): Promise<string> {
		const folders = await this.context.folders();
		return (folders.find((folder) => folder.home) ?? folders[0])?.path ?? "";
	}

	/** The folders a task may name: every folder the app works in but home. */
	private async projectFolders(): Promise<Folder[]> {
		return (await this.context.folders()).filter((folder) => !folder.home);
	}

	private async projects(): Promise<string[]> {
		return (await this.projectFolders()).map((folder) => folder.path);
	}

	private everyCache?: {
		at: number;
		value: Promise<{ tasks: ScheduledTask[]; runs: ScheduledRun[] }>;
	};

	/** Every task Headquarters shows: this computer's, and the cloud ones
	 * with their latest runs when the server can be reached. The cloud part
	 * is read at most every 30 seconds. */
	async everyTask(): Promise<{ tasks: ScheduledTask[]; runs: ScheduledRun[] }> {
		const own = await (await this.storeOf()).list();
		const cloud = this.cloud();
		if (!cloud) return own;
		const now = Date.now();
		if (!this.everyCache || now - this.everyCache.at > 30_000)
			this.everyCache = {
				at: now,
				value: (async () => {
					if (!(await cloud.availability()).ok) return { tasks: [], runs: [] };
					const rows = await cloud.list();
					return {
						tasks: rows.map((row) => row.task),
						runs: rows.flatMap((row) => row.runs),
					};
				})().catch(() => ({ tasks: [], runs: [] })),
			};
		const remote = await this.everyCache.value;
		return {
			tasks: [...own.tasks, ...remote.tasks],
			runs: [...own.runs, ...remote.runs],
		};
	}

	async storeOf(): Promise<ScheduledTaskStore> {
		if (this.store) return this.store;
		this.storing ??= (async () => {
			const path =
				this.options.storePath ??
				join(await defaultDataDir(await this.home()), "scheduled-tasks.json");
			this.store = new ScheduledTaskStore(path, this.now);
			return this.store;
		})();
		return this.storing;
	}

	/** Starts the scheduler (once). */
	start(): Promise<void> {
		this.starting ??= (async () => {
			keepRunsPerTask(automationSettings(this.context).scheduled.keepRuns);
			const store = await this.storeOf();
			this.scheduler = new Scheduler({
				store,
				now: this.now,
				// The app works in every folder it lists: a task runs when its
				// folder is one of them, or it has none (launch says otherwise).
				handles: () => true,
				launch: (task, run) => this.launch(task, run),
				missed: () => automationSettings(this.context).scheduled.missed,
				onMissed: (task, ask) => {
					if (ask)
						this.context.send("scheduled.note", {
							message: `"${task.name}" was missed while this computer was off. Run it now from its page if you still want it.`,
							warn: false,
							taskId: task.id,
						});
					this.changed();
				},
				active: async (sessionId) => {
					const { tasks, runs } = await store.list();
					const run = runs.find((entry) => entry.sessionId === sessionId);
					const task = tasks.find((entry) => entry.id === run?.taskId);
					if (!task) return false;
					const client = await this.clientFor(task);
					return (await client.sessionActivity(sessionId)).active;
				},
				onEnded: (task, run, then) => {
					void this.tell(task, run, then);
					this.changed();
				},
			});
			if (this.options.everyMs !== 0)
				this.scheduler.start(this.options.everyMs ?? 30_000);
			this.startDelivery();
		})();
		return this.starting;
	}

	private startDelivery(): void {
		if (this.deliveryTimer || !this.cloud() || this.options.everyMs === 0)
			return;
		const look = () => void this.deliverCloudResults();
		setTimeout(look, 15_000).unref?.();
		this.deliveryTimer = setInterval(look, DELIVERY_EVERY_MS);
		this.deliveryTimer.unref?.();
	}

	/** Stops looking for due runs (the app is quitting, or a test ends). */
	shutdown(): void {
		this.scheduler?.stop();
		if (this.deliveryTimer) clearInterval(this.deliveryTimer);
		this.deliveryTimer = undefined;
	}

	/** Looks for due runs now (tests, and after the computer wakes). */
	async tick(): Promise<ScheduledRun[]> {
		await this.start();
		return (this.scheduler as Scheduler).tick();
	}

	/** The folder whose daemon a task's chats live in (undefined: home). */
	private async daemonFolder(
		task: Pick<ScheduledTask, "folder">,
	): Promise<string | undefined> {
		return projectOf(await this.projects(), task.folder);
	}

	private async clientFor(
		task: Pick<ScheduledTask, "folder">,
	): Promise<HitchQuillClient> {
		const folder = await this.daemonFolder(task);
		if (task.folder && !folder)
			throw new ScheduledTaskError(
				`Its project, ${basename(task.folder)}, is not one HitchQuill works in. Add the folder in Workspace, or edit the task.`,
			);
		return this.context.client(folder);
	}

	/** Where a task with no project works: its own folder, the same each run. */
	private async scheduledFolder(task: ScheduledTask): Promise<string> {
		const slug =
			task.name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 40)
				.replace(/-+$/g, "") || "task";
		const folder = join(
			await this.home(),
			".hitchquill",
			"scheduled",
			`${slug}-${task.id.slice(0, 8)}`,
		);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		return folder;
	}

	/** Files a new chat among its project's chat folders. */
	private async fileChat(
		task: ScheduledTask,
		sessionId: string,
		/** The project the chat was made in, when the caller found it. */
		found?: string,
	) {
		const project = found ?? (await this.daemonFolder(task));
		if (project) {
			fileScheduledChat(project, sessionId, task);
			return;
		}
		const own = businessFolderRoot(await this.home());
		try {
			mkdirSync(own, { recursive: true });
		} catch {
			return;
		}
		fileScheduledChat(own, sessionId, task);
	}

	private async sandboxAvailable(): Promise<boolean> {
		try {
			const policy = await within(
				(await this.context.client()).getCommandPolicy(),
				DAEMON_WAIT_MS,
				undefined,
			);
			return policy?.sandbox.available ?? true;
		} catch {
			return true;
		}
	}

	/** The chat a run goes to; `keep`: remember it as the task's one chat. */
	private async chatFor(
		task: ScheduledTask,
		client: HitchQuillClient,
	): Promise<{ sessionId: string; reuse: boolean; keep: boolean }> {
		if (task.chatMode !== "existing")
			return { sessionId: randomUUID(), reuse: false, keep: false };
		if (
			task.chatId &&
			(await client.getSession(task.chatId).catch(() => undefined))
		)
			return { sessionId: task.chatId, reuse: true, keep: false };
		return { sessionId: randomUUID(), reuse: false, keep: true };
	}

	/** Starts a task's chat and follows it to its end. */
	private async launch(
		task: ScheduledTask,
		run: ScheduledRun,
	): Promise<{ sessionId: string; runId?: string }> {
		const store = await this.storeOf();
		const client = await this.clientFor(task);
		const chat = await this.chatFor(task, client);
		const sandbox = await this.sandboxAvailable();
		const working =
			!chat.reuse && !task.folder ? await this.scheduledFolder(task) : "";
		const mode = modeFor(task.permissions);
		const handle = await client.prompt(
			PromptParams.parse({
				sessionId: chat.sessionId,
				clientMessageId: run.id,
				prompt: task.prompt,
				...(task.model ? { model: task.model } : {}),
				...(mode ? { mode } : {}),
				// Nobody is there: it may run while the computer is otherwise idle.
				unattendedEligible: true,
				...(task.effort ? { reasoningEffort: task.effort } : {}),
				permissionMode: permissionFor(task.permissions, sandbox),
				// A chat that is busy takes this after what it is doing.
				...(chat.reuse ? { delivery: "after_run" } : {}),
				...(working ? { contextMetadata: { workspaceRoot: working } } : {}),
				...(task.place === "computer" && task.postMessages === true
					? { allowMessagePosting: true }
					: {}),
				maxFixIterations: 0,
			}),
		);
		await store.updateRun(run.id, {
			sessionId: chat.sessionId,
			runId: handle.runId,
		});
		const following = this.follow(task, chat.sessionId, handle);
		this.following.add(following);
		void following.finally(() => this.following.delete(following));
		if (!chat.reuse) {
			void client
				.renameSession({
					sessionId: chat.sessionId,
					title:
						task.chatMode === "existing"
							? `Scheduled: ${task.name}`.slice(0, 200)
							: runChatTitle(task.name, run.startedAt),
				})
				.catch(() => undefined);
			void this.fileChat(task, chat.sessionId).catch(() => undefined);
		}
		if (chat.keep) await store.setChatFor(task.id, chat.sessionId);
		this.changed();
		return { sessionId: chat.sessionId, runId: handle.runId };
	}

	/** Reads a run's events until it ends, then marks its run. */
	private async follow(
		task: ScheduledTask,
		sessionId: string,
		handle: Follow,
	): Promise<void> {
		let status: "completed" | "failed" = "failed";
		let reason: string | undefined = "The run ended without an answer.";
		let usage: Parameters<typeof priceRun>[0] | undefined;
		try {
			for await (const raw of handle.events) {
				const event = raw as {
					type?: string;
					message?: string;
					usage?: Parameters<typeof priceRun>[0];
				};
				if (event.type === "done") {
					status = "completed";
					reason = undefined;
					usage = event.usage;
					break;
				}
				if (event.type === "error") {
					reason = event.message;
					break;
				}
			}
		} catch (error) {
			reason = message(error);
		}
		const store = await this.storeOf();
		const run = await store.finishBySession(
			sessionId,
			status,
			reason,
			handle.runId,
		);
		if (!run) return;
		if (status === "completed" && usage && task.chatMode !== "existing") {
			const client = await this.clientFor(task).catch(() => undefined);
			const cost = priceRun(usage, undefined, run.startedAt).usd;
			void client
				?.renameSession({
					sessionId,
					title: runChatTitle(task.name, run.startedAt, cost),
				})
				.catch(() => undefined);
		}
		await this.ended(run);
	}

	/** A run finished: a failure may pause the task, and the person is told. */
	private async ended(run: ScheduledRun): Promise<void> {
		const store = await this.storeOf();
		const { tasks } = await store.list();
		const task = tasks.find((entry) => entry.id === run.taskId);
		if (task) {
			const then =
				run.status === "failed"
					? await store.afterFailure(task.id, run, false)
					: undefined;
			await this.tell(task, run, then).catch(() => undefined);
		}
		this.changed();
	}

	/** Tells the person about a finished run, as the task asks. */
	private async tell(
		task: ScheduledTask,
		run: ScheduledRun,
		then?: "paused" | "retry",
		previous?: ScheduledRun,
	): Promise<void> {
		await this.guardCost(task);
		const when =
			task.notify ?? automationSettings(this.context).scheduled.notify;
		const failed = run.status === "failed";
		if (run.status !== "completed" && !failed) return;
		if (when === "never" && then !== "paused") return;
		if (!failed && when === "failures") return;
		let note: string;
		if (failed) {
			note = `"${task.name}" failed${run.reason ? `: ${run.reason}` : "."}`;
			if (then === "paused")
				note += ` It paused itself after ${FAILURES_BEFORE_PAUSE} failed runs in a row.`;
			else if (then === "retry") note += " It will try again in 5 minutes.";
		} else if (when === "changes") {
			const answer = await this.resultOf(task, run);
			const before = previous ?? (await this.previousFinished(task, run));
			const earlier = before ? await this.resultOf(task, before) : undefined;
			if (!answer || answer === earlier) return;
			note = `"${task.name}" has something new.`;
		} else note = `"${task.name}" finished.`;
		const folder = await this.daemonFolder(task);
		this.context.send("scheduled.note", {
			message: note,
			warn: failed,
			taskId: task.id,
			...(run.sessionId ? { sessionId: run.sessionId } : {}),
			...(run.sessionId && folder ? { folder } : {}),
			...(run.cloudTaskId ? { cloudTaskId: run.cloudTaskId } : {}),
		});
	}

	/** Library → Scheduled settings: a task whose cost over the chosen
	 * days passes the person's limit is paused, and they are told why. */
	private async guardCost(task: ScheduledTask): Promise<void> {
		const { costLimitUsd, costWindow } = automationSettings(
			this.context,
		).scheduled;
		if (!costLimitUsd || !task.enabled) return;
		try {
			const now = this.now();
			const { runs } = await (await this.storeOf()).list();
			const local = costTotals(runsOf(runs, task.id), now);
			const costs = serverCosts(task, local) ?? local;
			const spent = costWindow === "7d" ? costs?.d7 : costs?.d30;
			if (spent === undefined || spent < costLimitUsd * 1_000_000) return;
			await this.setEnabled(task.id, false);
			const days = costWindow === "7d" ? 7 : 30;
			const dollars = (spent / 1_000_000).toFixed(2);
			this.context.send("scheduled.note", {
				message: `Paused "${task.name}": it cost ${"$"}${dollars} in the last ${days} days, over your limit of ${"$"}${costLimitUsd}. Resume it on its page, or change the limit in Library, Scheduled settings.`,
				warn: true,
				taskId: task.id,
			});
		} catch (error) {
			console.log(`[scheduled] cost check: ${message(error)}`);
		}
	}

	private async previousFinished(
		task: ScheduledTask,
		run: ScheduledRun,
	): Promise<ScheduledRun | undefined> {
		const { runs } = await (await this.storeOf()).list();
		return runsOf(runs, task.id).find(
			(entry) =>
				entry.id !== run.id &&
				entry.status === "completed" &&
				entry.startedAt < run.startedAt,
		);
	}

	private remember(key: string, value: string | undefined): void {
		if (this.resultCache.size > 60)
			this.resultCache.delete(this.resultCache.keys().next().value as string);
		this.resultCache.set(key, value);
	}

	/** A finished cloud run's answer, read once. */
	private async cloudResultOf(
		run: ScheduledRun,
		limit = RESULT_CHARS,
	): Promise<string | undefined> {
		const cloud = this.cloud();
		if (
			!cloud?.answer ||
			!run.cloudTaskId ||
			(run.status !== "completed" && run.status !== "failed")
		)
			return run.result;
		const key = `cloud:${run.id}:${run.status}:${limit}`;
		let answer: string | undefined;
		if (this.resultCache.has(key)) answer = this.resultCache.get(key);
		else {
			try {
				const found = await cloud.answer(run.cloudTaskId);
				answer = found ? clipText(found, limit) : undefined;
			} catch {
				return run.result;
			}
			this.remember(key, answer);
		}
		if (answer && run.result) return `${answer}\n\n${run.result}`;
		return answer ?? run.result;
	}

	/** What a task's latest run answered: its chat's last reply for that run. */
	private async resultOf(
		task: ScheduledTask,
		run: ScheduledRun | undefined,
	): Promise<string | undefined> {
		if (!run) return undefined;
		if (task.place === "cloud") return this.cloudResultOf(run);
		if (run.result) return run.result;
		if (!run.sessionId) return undefined;
		if (run.status === "skipped" || run.status === "waiting") return undefined;
		if (task.chatMode === "existing" && !run.runId) return undefined;
		const key = `${run.id}:${run.status}`;
		if (run.status !== "running" && this.resultCache.has(key))
			return this.resultCache.get(key);
		let found: string | undefined;
		let answered = true;
		try {
			const client = await this.clientFor(task);
			const session = await within(
				client.getSession(run.sessionId),
				DAEMON_WAIT_MS,
				null,
			);
			// No answer in time: say nothing now, and ask again next time.
			if (session === null) answered = false;
			const replies = (session?.messages ?? []).filter(
				(entry) =>
					entry.role === "assistant" &&
					entry.content.trim() &&
					(!run.runId || entry.runId === run.runId),
			);
			const last = replies.at(-1)?.content.trim();
			found = last ? clipText(last, RESULT_CHARS) : undefined;
		} catch {
			found = undefined;
		}
		if (run.status !== "running" && answered) this.remember(key, found);
		return found;
	}

	/** Recent chats a task can be pointed at, from one folder's daemon. */
	async chats(folder?: string): Promise<Array<{ id: string; title: string }>> {
		try {
			const client = await this.clientFor({ folder: folder ?? "" });
			return (
				await within(
					client.listSessionSummaries({ limit: 100 }),
					DAEMON_WAIT_MS,
					[],
				)
			)
				.filter((chat) => !chat.parentSessionId && !chat.sideChat)
				.map((chat) => ({
					id: chat.id,
					title: chat.title || "Untitled chat",
				}));
		} catch {
			return [];
		}
	}

	/** Why a task on this computer is not running: its folder is not one the
	 * app works in, and a run was due. */
	private notRunning(
		task: ScheduledTask,
		projects: string[],
		now: Date,
	): string | undefined {
		if (task.place !== "computer" || !task.enabled || !task.folder)
			return undefined;
		if (projectOf(projects, task.folder)) return undefined;
		let due: Date | undefined;
		try {
			due = previousRun(
				task.schedule,
				new Date(now.getTime() - 120_000),
				new Date(task.handledThrough),
			);
		} catch {
			return undefined;
		}
		if (!due) return undefined;
		return `Not running: its project, ${basename(task.folder)}, is not open in HitchQuill. Add it in Workspace, or edit the task.`;
	}

	private filesText(task: ScheduledTask): string {
		const paths = this.cloud()?.rememberedFiles?.(task.id);
		return paths?.length
			? `Kept with this task: ${paths
					.slice(0, 3)
					.map((path) => basename(path))
					.join(
						", ",
					)}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`
			: "Files are kept with this task";
	}

	/** Cloud tasks with where their results go on this computer. */
	private async withCloudChats<
		T extends { task: ScheduledTask; runs: ScheduledRun[]; note?: string },
	>(rows: T[]): Promise<T[]> {
		if (!rows.length) return rows;
		const store = await this.storeOf();
		const chosen: Record<string, CloudChatChoice> = await store
			.cloudChats()
			.catch(() => ({}));
		const deliveredTo: Record<string, string> = await store
			.deliveredTo()
			.catch(() => ({}));
		return rows.map((row) => {
			const choice = chosen[row.task.id];
			return {
				...row,
				// A run whose result was brought into a chat opens that chat too.
				runs: row.runs.map((run) =>
					!run.sessionId && Object.hasOwn(deliveredTo, run.id)
						? { ...run, sessionId: deliveredTo[run.id] as string }
						: run,
				),
				task: {
					...row.task,
					// Saved somewhere else: a new chat a run, as delivery does.
					chatMode: choice?.chatMode ?? "new",
					...(choice?.chatId ? { chatId: choice.chatId } : {}),
					...(choice?.filingFolderId
						? { filingFolderId: choice.filingFolderId }
						: {}),
					...(choice?.notify ? { notify: choice.notify } : {}),
				},
			};
		});
	}

	/** Everything the Scheduled screen shows. `history` asks for more of one
	 * task's runs (its page's "Show older runs" and filter). */
	async snapshot(history?: HistoryQuery): Promise<Snapshot> {
		await this.start();
		const now = this.now();
		const store = await this.storeOf();
		const { tasks, runs } = await store.list();
		const projectFolders = await this.projectFolders();
		const projects = projectFolders.map((folder) => folder.path);
		const cloud = this.cloud();
		let cloudRows: Awaited<ReturnType<ScheduledCloud["list"]>> = [];
		let canCloud = false;
		let signins: Snapshot["signins"];
		let cloudUnavailable: string | undefined = NO_CLOUD;
		let error = this.lastError;
		if (cloud) {
			try {
				const availability = await cloud.availability();
				canCloud = availability.ok;
				cloudUnavailable = availability.ok ? undefined : availability.reason;
				if (availability.ok) {
					cloudRows = await cloud.list(
						history ? { id: history.id, limit: history.limit } : undefined,
					);
					signins = await cloud.signIns?.().catch(() => undefined);
				}
			} catch (cause) {
				canCloud = false;
				cloudUnavailable = "HitchQuill could not reach the server.";
				error ??= `Cloud tasks could not be loaded: ${message(cause)}`;
			}
		}
		const rows: Array<{
			task: ScheduledTask;
			runs: ScheduledRun[];
			runsTotal?: number;
			note?: string;
		}> = [
			...tasks
				.filter((task) => task.place === "computer")
				.map((task) => ({ task, runs: runsOf(runs, task.id) })),
			...(await this.withCloudChats(cloudRows)),
		];
		const results = new Map<string, string>();
		await Promise.all(
			rows.map(async ({ task, runs: own }) => {
				const found = await this.resultOf(task, own[0]);
				if (found) results.set(task.id, found);
			}),
		);
		// The titles of the chats tasks always go to, from their own daemons.
		const homeChats = await this.chats();
		const titles = new Map(homeChats.map((chat) => [chat.id, chat.title]));
		const elsewhere = new Set<string>();
		for (const { task } of rows) {
			if (task.chatMode !== "existing" || !task.chatId) continue;
			const project =
				task.place === "computer"
					? projectOf(projects, task.folder)
					: undefined;
			if (project) elsewhere.add(project);
		}
		await Promise.all(
			[...elsewhere].map(async (folder) => {
				for (const chat of await this.chats(folder))
					titles.set(chat.id, chat.title);
			}),
		);
		return {
			tasks: rows.map(({ task, runs: own, runsTotal: known, note }) => {
				const summary = taskSummary(task, own, now);
				const page = historyPage(
					own,
					history?.id === task.id
						? history
						: { limit: HISTORY_RUNS, status: "all" },
				);
				const local = costTotals(own, now);
				const costs = serverCosts(task, local) ?? local;
				const problem = this.notRunning(task, projects, now);
				return {
					id: task.id,
					name: task.name,
					prompt: task.prompt,
					folder: task.folder,
					folderName: !task.folder
						? task.place === "cloud" && task.bundleId
							? "Files you chose"
							: "No project"
						: /^https?:\/\//.test(task.folder)
							? basename(task.folder).replace(/\.git$/i, "") || task.folder
							: (projectFolders.find(
									(folder) => resolve(folder.path) === resolve(task.folder),
								)?.name ?? basename(task.folder)),
					place: task.place,
					schedule: task.schedule,
					when: summary.when,
					...(summary.next ? { next: summary.next } : {}),
					enabled: task.enabled,
					permissions: task.permissions,
					...(task.postMessages ? { postMessages: true } : {}),
					...(task.model ? { model: task.model } : {}),
					...(task.effort ? { effort: task.effort } : {}),
					chatMode: task.chatMode ?? "new",
					...(task.chatId ? { chatId: task.chatId } : {}),
					...(task.chatId
						? { chatTitle: titles.get(task.chatId) ?? "A chat that is gone" }
						: {}),
					...(task.filingFolderId
						? { filingFolderId: task.filingFolderId }
						: {}),
					...(own[0]
						? {
								last: {
									...own[0],
									...(results.get(task.id)
										? { result: results.get(task.id) }
										: {}),
								},
							}
						: {}),
					runs: page.runs,
					// A cloud task's runs come a page at a time; the server says
					// how many it has had in all.
					runsTotal:
						typeof known === "number" &&
						(history?.id !== task.id || history.status === "all")
							? Math.max(known, page.runsTotal)
							: page.runsTotal,
					...(history?.id === task.id && history.status !== "all"
						? { runsFilter: history.status }
						: {}),
					...(costs ? { costs } : {}),
					...(note ? { cloudNote: note } : {}),
					...(task.access ? { access: task.access } : {}),
					...(task.bundleId
						? { hasFiles: true, filesText: this.filesText(task) }
						: {}),
					...(task.pausedReason && !task.enabled
						? { pausedReason: task.pausedReason }
						: {}),
					...(task.notify ? { notify: task.notify } : {}),
					...(task.spendCapUsd ? { spendCapUsd: task.spendCapUsd } : {}),
					...(task.webhook
						? { webhook: true, webhookFilter: task.webhookFilter ?? "any" }
						: {}),
					...(task.onDemand ? { onDemand: true } : {}),
					...(task.slackAsk?.enabled ? { slackAsk: task.slackAsk } : {}),
					...(typeof task.costMicros30d === "number"
						? { costMicros30d: task.costMicros30d }
						: {}),
					...(task.retryAt && task.enabled ? { retryAt: task.retryAt } : {}),
					...(problem ? { notice: problem } : {}),
				};
			}),
			...this.takeTemplate(),
			...(signins ? { signins } : {}),
			canCloud,
			...(this.filesDraft
				? {
						draftFiles: {
							key: this.filesDraft.key,
							text: this.filesDraft.text,
							...(this.filesDraft.problem
								? { problem: this.filesDraft.problem }
								: {}),
						},
					}
				: {}),
			...(cloudUnavailable ? { cloudUnavailable } : {}),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			sandboxAvailable: await this.sandboxAvailable(),
			folders: projectFolders.map((folder) => ({
				path: folder.path,
				name: folder.name,
			})),
			chats: homeChats,
			chatFolders: projects.map((project) => {
				const layout = readChatFolders(project);
				return {
					project,
					hasSchedulingFolder: Boolean(schedulingRoot(layout)),
					folders: filingChoices(layout),
				};
			}),
			...(await this.modelChoices()),
			defaults: automationSettings(this.context).scheduled,
			...(error ? { error } : {}),
		};
	}

	/** The models a task may run on (the provider's), and each one's efforts. */
	private async modelChoices(): Promise<{
		models: string[];
		modelEfforts: Record<string, string[]>;
	}> {
		const models = await providerModels(this.context).catch(() => []);
		return {
			models: models.map((model) => model.id),
			modelEfforts: Object.fromEntries(
				models.map((model) => [model.id, [...model.efforts]]),
			),
		};
	}

	private takeTemplate(): { template?: TaskTemplate } {
		const template = this.template;
		this.template = undefined;
		return template ? { template } : {};
	}

	/** The cloud task an action is about, or undefined for one on this computer. */
	/**
	 * An edit that names only what changes: every field it left out is the
	 * task's own, so a partial edit never turns a task read-only, moves it off
	 * the cloud, switches its link off or drops its files.
	 */
	async filled(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
		const id = typeof raw.id === "string" ? raw.id : "";
		const before = id
			? ((await this.localTask(id)) ??
				(await this.cloudTask(id).catch(() => undefined)))
			: undefined;
		if (!before) return raw;
		const saved = before as unknown as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of KEPT_ON_EDIT)
			if (saved[key] !== undefined) out[key] = saved[key];
		if (before.place === "cloud") out.files = "keep";
		return { ...out, ...raw };
	}

	private async cloudTask(taskId: string): Promise<ScheduledTask | undefined> {
		const cloud = this.cloud();
		if (!cloud) return undefined;
		if (await this.localTask(taskId)) return undefined;
		const found = cloud.find
			? await cloud.find(taskId)
			: (await cloud.list()).find((row) => row.task.id === taskId)?.task;
		if (!found)
			throw new ScheduledTaskError(
				"That task no longer exists. It may have been deleted elsewhere.",
			);
		return found;
	}

	private async localTask(taskId: string): Promise<ScheduledTask | undefined> {
		return (await (await this.storeOf()).list()).tasks.find(
			(task) => task.id === taskId && task.place === "computer",
		);
	}

	/**
	 * Saves a task. `allowChanges` and `allowPosting`: the person agreed, in
	 * the page's own question, to a task that changes things or posts as them.
	 * Without that the answer names the question to ask (`ask`).
	 */
	async save(
		form: ScheduledForm,
		consent: { allowChanges: boolean; allowPosting: boolean },
	): Promise<{ error?: string; ask?: "changes" | "posting"; id?: string }> {
		this.lastError = undefined;
		try {
			const store = await this.storeOf();
			const input = inputOf(form);
			const projects = await this.projects();
			if (input.folder && !projectOf(projects, input.folder))
				throw new ScheduledTaskError(
					"That project is not one HitchQuill works in.",
				);
			if (input.place === "cloud") {
				if (form.files === "chosen") {
					const draft = this.filesDraft;
					if (!draft || draft.key !== (form.id ?? "new"))
						throw new ScheduledTaskError("Choose the files again.");
					if (draft.problem) throw new ScheduledTaskError(draft.problem);
					input.files = { paths: draft.paths };
				} else if (form.files === "keep") input.files = "keep";
			}
			validateTaskInput(input);
			const existing = form.id ? await this.localTask(form.id) : undefined;
			const cloudExisting =
				form.id && !existing ? await this.cloudTask(form.id) : undefined;
			const before = existing ?? cloudExisting;
			if (cloudExisting) refuseOnComputer("Changing a cloud task");
			if (form.id && !before)
				throw new ScheduledTaskError(
					"That task no longer exists. It may have been deleted elsewhere.",
				);
			if (
				input.permissions === "trusted" &&
				before?.permissions !== "trusted" &&
				!consent.allowChanges
			)
				return { ask: "changes" };
			if (
				input.postMessages === true &&
				before?.postMessages !== true &&
				!consent.allowPosting
			)
				return { ask: "posting" };
			const filingProject = projectOf(projects, input.folder);
			if (form.fileInNewFolder && input.chatMode !== "none" && filingProject) {
				try {
					input.filingFolderId = ensureTaskFolder(filingProject, input.name);
				} catch {
					// A folder file that cannot be written leaves the chats unfiled.
				}
			}
			const paused = form.enabled === false && !form.id;
			let savedId: string;
			if (input.place === "cloud") {
				const cloud = this.cloud();
				if (!cloud) throw new ScheduledTaskError(NO_CLOUD);
				const availability = await cloud.availability();
				if (!availability.ok)
					throw new ScheduledTaskError(availability.reason ?? NO_CLOUD);
				const base = cloudExisting ?? this.draft(input, form.id);
				const saved = await cloud.save(base, input);
				savedId = saved.id;
				if (paused) await cloud.setEnabled(saved, false);
				await store.setCloudChat(saved.id, {
					chatMode: input.chatMode ?? "new",
					...(input.chatId ? { chatId: input.chatId } : {}),
					...(input.filingFolderId
						? { filingFolderId: input.filingFolderId }
						: {}),
					...(input.notify ? { notify: input.notify } : {}),
				});
				const wasOn = cloudExisting?.webhook === true;
				if (input.webhook === true && !wasOn)
					await this.showWebhook(saved, true);
				else if (input.webhook !== true && wasOn)
					await cloud.setWebhook?.(saved, false);
				if (existing && form.id) {
					try {
						await store.remove(form.id);
					} catch (error) {
						await cloud.remove(saved);
						throw error;
					}
				}
				this.filesDraft = undefined;
			} else if (form.id && cloudExisting) {
				const saved = await store.create({ ...input, enabled: false }, form.id);
				try {
					await this.cloud()?.remove(cloudExisting);
				} catch (error) {
					throw new ScheduledTaskError(
						`A paused copy is saved on this computer, but cloud removal could not be confirmed: ${message(error)}`,
					);
				}
				await store.setEnabled(saved.id, cloudExisting.enabled);
				await store.setCloudChat(saved.id, undefined);
				savedId = saved.id;
			} else if (form.id && existing) {
				savedId = (await store.update(form.id, input)).id;
			} else {
				savedId = (
					await store.create({
						...input,
						...(paused ? { enabled: false } : {}),
					})
				).id;
			}
			this.changed();
			if (form.runAfterSave && !paused) {
				try {
					await this.runNow(savedId);
				} catch (error) {
					this.lastError = `Saved, but it could not start: ${message(error)}`;
					this.changed();
				}
			}
			return { id: savedId };
		} catch (error) {
			this.lastError =
				error instanceof Error ? error.message : "The task could not be saved.";
			this.changed();
			return { error: this.lastError };
		}
	}

	private draft(input: TaskInput, taskId?: string): ScheduledTask {
		const at = this.now().toISOString();
		return {
			id: taskId ?? randomUUID(),
			name: input.name,
			prompt: input.prompt,
			folder: input.folder,
			place: input.place ?? "computer",
			schedule: input.schedule as ScheduledTask["schedule"],
			permissions: input.permissions ?? "read-only",
			chatMode: input.chatMode ?? "new",
			enabled: true,
			createdAt: at,
			updatedAt: at,
			handledThrough: at,
		};
	}

	async runNow(taskId: string): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(taskId);
		if (cloud) await this.cloud()?.runNow(cloud);
		else {
			await this.start();
			await (this.scheduler as Scheduler).runNow(taskId);
		}
		this.changed();
	}

	async setEnabled(taskId: string, enabled: boolean): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(taskId);
		if (cloud) await this.cloud()?.setEnabled(cloud, enabled);
		else {
			if (!(await this.localTask(taskId)))
				throw new ScheduledTaskError("That task no longer exists.");
			await (await this.storeOf()).setEnabled(taskId, enabled);
		}
		this.changed();
	}

	/** Deletes a task (the page asked the person first). */
	async remove(taskId: string): Promise<void> {
		const cloud = await this.cloudTask(taskId);
		const store = await this.storeOf();
		if (cloud) {
			await this.cloud()?.remove(cloud);
			await store.setCloudChat(taskId, undefined);
		} else if (await this.localTask(taskId)) await store.remove(taskId);
		this.changed();
	}

	/** Stops the task's run that is going. */
	async stop(taskId: string): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(taskId);
		const store = await this.storeOf();
		if (cloud) {
			const source = this.cloud();
			const row = (await source?.list())?.find(
				(entry) => entry.task.id === taskId,
			);
			const going = row?.runs.find(
				(run) => run.status === "running" || run.status === "waiting",
			);
			if (!going) throw new ScheduledTaskError("Nothing of it is running.");
			if (!source?.cancelRun)
				throw new ScheduledTaskError("This server cannot stop a run.");
			await source.cancelRun(cloud, going.id);
		} else {
			const { tasks, runs } = await store.list();
			const task = tasks.find((entry) => entry.id === taskId);
			const going = runsOf(runs, taskId).find(
				(run) => run.status === "running",
			);
			if (!task || !going)
				throw new ScheduledTaskError("Nothing of it is running.");
			if (going.sessionId) {
				const client = await this.clientFor(task).catch(() => undefined);
				await client
					?.interruptNow(going.sessionId, going.runId)
					.catch(() => undefined);
			}
			await store.updateRun(going.id, {
				status: "failed",
				reason: "Stopped.",
				finishedAt: this.now().toISOString(),
			});
		}
		this.changed();
	}

	/** A task as a template, to copy: what it does and when. */
	async copyTemplate(
		taskId: string,
	): Promise<{ text: string; name: string; copied: boolean }> {
		const task =
			(await this.localTask(taskId)) ?? (await this.cloudTask(taskId));
		if (!task) throw new ScheduledTaskError("That task no longer exists.");
		const text = templateText(task);
		return { text, name: task.name, copied: await this.copy(text) };
	}

	/** Text onto the app's clipboard; false when there is none here. */
	private async copy(text: string): Promise<boolean> {
		const clipboard = await systemClipboard();
		if (!clipboard) return false;
		return clipboard.writeText(text).then(
			() => true,
			() => false,
		);
	}

	/** Pasted text (or, without any, the clipboard's) as a new task's form
	 * (sent once), or the screen's error. */
	async pasteTemplate(source?: string): Promise<{ ok: boolean }> {
		const pasted =
			source ?? (await (await systemClipboard())?.readText()) ?? "";
		const template = parseTemplate(pasted);
		if (!template) {
			this.lastError =
				"The clipboard has no scheduled task template. Copy one from a task first.";
			this.template = undefined;
		} else {
			this.lastError = undefined;
			this.template = template;
		}
		this.changed();
		return { ok: Boolean(template) };
	}

	/** Makes a new link for a cloud task; it is shown once. */
	async showWebhook(
		task: ScheduledTask,
		on = true,
	): Promise<{ url?: string; note?: string }> {
		const cloud = this.cloud();
		if (!cloud?.setWebhook)
			throw new ScheduledTaskError(
				"This server cannot start tasks from a link.",
			);
		const made = await cloud.setWebhook(task, on);
		if (!made?.url) return {};
		const note =
			task.webhookFilter === "gitlab-merge-request-opened"
				? `The link for "${task.name}" is copied. In GitLab, open the project's Settings → Webhooks, paste it, and tick Merge request events. It is shown only now; keep it private.`
				: `The private link for "${task.name}" is copied. Give it to the tool that should start the task (a Slack workflow, a script). It is shown only now; keep it private, like a password.`;
		const copied = await this.copy(made.url);
		this.context.send("scheduled.link", {
			url: made.url,
			message: note,
			copied,
		});
		return { url: made.url, note };
	}

	async newWebhook(taskId: string): Promise<{ url?: string; note?: string }> {
		const cloud = await this.cloudTask(taskId);
		if (!cloud) throw new ScheduledTaskError("Only cloud tasks have a link.");
		const made = await this.showWebhook(cloud, true);
		this.changed();
		return made;
	}

	/** Picks the files a cloud task needs; they are sent only when it is saved. */
	async chooseFiles(key: string, startAt?: string): Promise<void> {
		const cloud = this.cloud();
		if (!cloud?.pickFiles || !cloud.describeFiles)
			throw new ScheduledTaskError(NO_CLOUD);
		refuseOnComputer("Choosing files");
		const paths = await cloud.pickFiles(startAt);
		if (!paths?.length) return;
		this.filesDraft = { key, paths, ...(await cloud.describeFiles(paths)) };
		this.changed();
	}

	clearFiles(): void {
		if (!this.filesDraft) return;
		this.filesDraft = undefined;
		this.changed();
	}

	/** Makes the "Scheduled tasks" chat folder in a project. */
	async createSchedulingFolder(project: string): Promise<void> {
		const root = projectOf(await this.projects(), project);
		if (!root || resolve(root) !== resolve(project))
			throw new ScheduledTaskError(
				"That project is not one HitchQuill works in.",
			);
		if (!schedulingRoot(readChatFolders(root)))
			createChatFolder(root, "Scheduled tasks");
		this.changed();
	}

	/** Downloads what a cloud run saved and shows it in Finder. */
	async openFiles(cloudTaskId: string): Promise<void> {
		const cloud = this.cloud();
		if (!cloud?.downloadFiles)
			throw new ScheduledTaskError("Saved files are not available here.");
		const path = await cloud.downloadFiles(cloudTaskId);
		if (path) await this.context.openExternal(path);
	}

	/** The cloud run page's task. */
	async cloudTaskRow(cloudTaskId: string): Promise<{
		task: CloudTaskRow | null;
		models: Array<{ id: string; label: string }>;
		unavailable?: string;
	}> {
		const cloud = this.cloud();
		if (!cloud?.task) return { task: null, models: [], unavailable: NO_CLOUD };
		return cloud.task(cloudTaskId);
	}

	async cloudLog(cloudTaskId: string, options: CloudLogOptions) {
		const cloud = this.cloud();
		if (!cloud?.readLog) throw new ScheduledTaskError(NO_CLOUD);
		const page = ((await cloud.readLog(cloudTaskId, options)) ?? {}) as Record<
			string,
			unknown
		>;
		if (Array.isArray(page.matches))
			return {
				type: "logMatches",
				matches: page.matches,
				truncated: page.truncated === true,
			};
		return {
			type: "logPage",
			chunks: Array.isArray(page.chunks) ? page.chunks : [],
			next: typeof page.next === "number" ? page.next : 0,
			first: typeof page.first === "number" ? page.first : 0,
			truncated: page.truncated === true,
		};
	}

	/** One of the few things the cloud run page may do with its task. The
	 * approval answered is the one the task waits on now, never one the page
	 * names; a model switch only to one the server offers, while it runs. */
	async cloudAct(
		cloudTaskId: string,
		kind: CloudActKind,
		modelId?: string,
	): Promise<{ text?: string }> {
		const cloud = this.cloud();
		if (!cloud?.act || !cloud.task) throw new ScheduledTaskError(NO_CLOUD);
		const { task: row, models } = await cloud.task(cloudTaskId);
		if (!row) throw new ScheduledTaskError("That cloud task is gone.");
		if (kind === "model") {
			if (
				!modelId ||
				!row.live ||
				modelId === row.model ||
				!models.some((model) => model.id === modelId)
			)
				return {};
			await cloud.act(cloudTaskId, kind, { modelId });
			return {};
		}
		if (kind === "approve" || kind === "deny" || kind === "always") {
			if (!row.approval) return {};
			await cloud.act(cloudTaskId, kind, {
				requestId: row.approval.requestId,
			});
			return {};
		}
		const done = await cloud.act(cloudTaskId, kind, {});
		if (done?.url && /^https:\/\//.test(done.url))
			await this.context.openExternal(done.url);
		return done?.text ? { text: done.text } : {};
	}

	/** Brings finished cloud runs into the chats their tasks name: one run as
	 * itself, several that waited as one catch-up chat. Once each. */
	deliverCloudResults(): Promise<void> {
		if (this.delivering) return this.delivering;
		this.delivering = (async () => {
			const cloud = this.cloud();
			if (!cloud) return;
			const store = await this.storeOf();
			const chosen: Record<string, CloudChatChoice> = await store
				.cloudChats()
				.catch(() => ({}));
			let rows: Awaited<ReturnType<ScheduledCloud["list"]>>;
			try {
				if (!(await cloud.availability()).ok) return;
				rows = await cloud.list();
			} catch {
				return;
			}
			await this.tellCloudRuns(rows, chosen).catch(() => undefined);
			const place = placeOf(this.context);
			// A task saved somewhere else (the browser, another computer) has
			// no choice here: its runs come into a new chat each, as a task
			// saved here would by default, from a week back.
			for (const row of rows)
				if (!Object.hasOwn(chosen, row.task.id)) {
					const since = new Date(
						this.now().getTime() - UNCHOSEN_BACK_MS,
					).toISOString();
					await store
						.setCloudChat(row.task.id, { chatMode: "new", since })
						.catch(() => undefined);
					chosen[row.task.id] = { chatMode: "new", since };
				}
			for (const [taskId, choice] of Object.entries(chosen)) {
				if (choice.chatMode === "none") continue;
				const row = rows.find((entry) => entry.task.id === taskId);
				if (!row) continue;
				const finished = row.runs
					.filter(
						(run) =>
							(run.status === "completed" || run.status === "failed") &&
							run.cloudTaskId &&
							(run.finishedAt ?? run.startedAt) >= choice.since,
					)
					.sort((a, b) =>
						(a.finishedAt ?? a.startedAt).localeCompare(
							b.finishedAt ?? b.startedAt,
						),
					);
				if (!finished.some((run) => !run.sessionId)) continue;
				// A place without the task's project (the cloud workspace, for a
				// task of a folder only a computer has) leaves its runs to one
				// that has it, rather than claiming them and giving them back.
				const client = await this.clientFor(row.task).catch(() => undefined);
				if (!client) continue;
				// Brought in here before the server kept the chat (older
				// versions): tell it, so every place opens that chat. Only a chat
				// still here: one deleted since is not worth pointing to.
				if (cloud.deliveredTo) {
					const mine = await store.deliveredTo().catch(() => ({}));
					for (const run of finished) {
						const sessionId = (mine as Record<string, string>)[run.id];
						if (run.sessionId || !sessionId) continue;
						const here = await client.getSession(sessionId).catch(() => null);
						if (!here) continue;
						await cloud
							.deliveredTo(row.task, run, sessionId, place)
							.then(() => {
								run.sessionId = sessionId;
							})
							.catch(() => undefined);
					}
				}
				const due: ScheduledRun[] = [];
				// Runs the server holds for this place: their chat is recorded
				// there, or their claim given back, once this pass is done.
				const held: ScheduledRun[] = [];
				for (const run of finished) {
					// Another place brought it in already: its chat syncs here.
					if (run.sessionId) continue;
					if (!(await store.claimDelivery(run.id))) continue;
					const server = await this.claimOnServer(cloud, row.task, run, place);
					if (server === "no") {
						// Another place holds it; look again next pass, in case it
						// gives the claim back.
						await store.releaseDelivery(run.id).catch(() => undefined);
						continue;
					}
					if (server === "yes") held.push(run);
					due.push(run);
				}
				if (!due.length) continue;
				try {
					const sessionId = await this.deliver(
						{
							...row.task,
							chatMode: choice.chatMode,
							...(choice.chatId ? { chatId: choice.chatId } : {}),
							...(choice.filingFolderId
								? { filingFolderId: choice.filingFolderId }
								: {}),
						},
						due,
					);
					await store
						.setDeliveredTo(
							due.map((run) => run.id),
							sessionId,
						)
						.catch(() => undefined);
					await Promise.all(
						held.map((run) =>
							cloud
								.deliveredTo?.(row.task, run, sessionId, place)
								.catch(() => undefined),
						),
					);
				} catch (error) {
					await Promise.all(
						due.map((run) =>
							store.releaseDelivery(run.id).catch(() => undefined),
						),
					);
					await Promise.all(
						held.map((run) =>
							cloud
								.releaseDelivery?.(row.task, run, place)
								.catch(() => undefined),
						),
					);
					this.lastError = `The result of "${row.task.name}" could not be brought into its chat: ${message(error)}`;
					this.changed();
				}
			}
		})().finally(() => {
			this.delivering = undefined;
		});
		return this.delivering;
	}

	/** The server's say on whether this place brings a run's result in:
	 * "yes" (this place holds it), "no" (another place does, or the server
	 * could not be asked: try again next pass), or "alone" (the server keeps no
	 * claims, so this place's own record decides, as before). */
	private async claimOnServer(
		cloud: ScheduledCloud,
		task: ScheduledTask,
		run: ScheduledRun,
		place: string,
	): Promise<"yes" | "no" | "alone"> {
		if (!cloud.claimDelivery) return "alone";
		try {
			const claimed = await cloud.claimDelivery(task, run, place);
			return claimed === undefined ? "alone" : claimed ? "yes" : "no";
		} catch {
			return "no";
		}
	}

	private async tellCloudRuns(
		rows: Awaited<ReturnType<ScheduledCloud["list"]>>,
		chosen: Record<string, CloudChatChoice>,
	): Promise<void> {
		const store = await this.storeOf();
		const since = this.watchingSince.toISOString();
		for (const row of rows) {
			const notify = chosen[row.task.id]?.notify;
			const task: ScheduledTask = {
				...row.task,
				...(notify ? { notify } : {}),
			};
			// A task that paused itself while nothing was open here has stopped
			// until someone turns it on: its last failure is told however long
			// ago it was.
			const stopped =
				!task.enabled && task.pausedReason
					? row.runs
							.filter((entry) => entry.status === "failed")
							.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.id
					: undefined;
			for (const run of row.runs.filter(
				(entry) =>
					entry.id === stopped ||
					((entry.status === "completed" || entry.status === "failed") &&
						(entry.finishedAt ?? entry.startedAt) >= since),
			)) {
				if (!(await store.claimDelivery(`notify:${run.id}`))) continue;
				const previous = row.runs.find(
					(entry) =>
						entry.id !== run.id &&
						entry.status === "completed" &&
						entry.startedAt < run.startedAt,
				);
				// Only the failure that stopped it says so, not each before it.
				const paused = run.id === stopped ? "paused" : undefined;
				await this.tell(task, run, paused, previous);
			}
		}
	}

	/** Brings cloud runs' results into their task's chat. */
	async deliver(task: ScheduledTask, runs: ScheduledRun[]): Promise<string> {
		const store = await this.storeOf();
		const project = await this.daemonFolder(task);
		// A task of a project not listed just now (its daemon's registry was
		// being rewritten) waits for the next pass: made in the home folder,
		// its chat would land in Personal instead of among the task's runs.
		const client = await this.clientFor(task);
		const chat = await this.chatFor(task, client);
		const first = runs[0] as ScheduledRun;
		const last = runs[runs.length - 1] as ScheduledRun;
		const answers = new Map<string, string | undefined>();
		for (const run of runs.slice(-CATCH_UP_ANSWERS))
			answers.set(
				run.id,
				await this.cloudResultOf(run, Number.POSITIVE_INFINITY),
			);
		const prompt =
			runs.length === 1
				? deliveryPrompt(task, first, answers.get(first.id))
				: catchUpPrompt(task, runs, answers);
		const working =
			!chat.reuse && !project ? await this.scheduledFolder(task) : "";
		const handle = await client.prompt(
			PromptParams.parse({
				sessionId: chat.sessionId,
				clientMessageId:
					runs.length === 1
						? `delivery-${first.id}`
						: `delivery-${first.id}-${last.id}`,
				prompt,
				...(task.model ? { model: task.model } : {}),
				// It only shows what the run did: it looks, and changes nothing.
				mode: "ask",
				unattendedEligible: true,
				permissionMode: "review",
				...(chat.reuse ? { delivery: "after_run" } : {}),
				...(working ? { contextMetadata: { workspaceRoot: working } } : {}),
				maxFixIterations: 0,
			}),
		);
		void (async () => {
			for await (const _event of handle.events) {
				// Read to its end so the daemon's stream is not left waiting.
			}
		})().catch(() => undefined);
		if (!chat.reuse) {
			void client
				.renameSession({
					sessionId: chat.sessionId,
					title:
						runs.length === 1
							? task.chatMode === "existing"
								? `Scheduled: ${task.name}`.slice(0, 200)
								: runChatTitle(
										task.name,
										first.startedAt,
										first.costMicros ? first.costMicros / 1_000_000 : undefined,
									)
							: `Scheduled: ${task.name} (${runs.length} runs)`.slice(0, 200),
				})
				.catch(() => undefined);
			void this.fileChat(task, chat.sessionId, project).catch(() => undefined);
		}
		if (chat.keep) await store.setChatFor(task.id, chat.sessionId);
		return chat.sessionId;
	}
}

// ---------------------------------------------------------------- requests

/** The app's scheduled tasks (made on first use). */
export function scheduledService(context: HostContext): ScheduledService {
	let service = services.get(context);
	if (!service) {
		service = new ScheduledService(context);
		services.set(context, service);
	}
	return service;
}

/** Starts the scheduler when the app starts, so tasks run without the
 * Scheduled screen ever being opened. */
export function startScheduled(context: HostContext): Promise<void> {
	const service = scheduledService(context);
	return service.start().then(() => {
		// One read in the background, so the server line, the chats' daemons
		// and the code are ready before the Scheduled screen first asks.
		setTimeout(
			() => void service.snapshot().catch(() => undefined),
			WARM_MS,
		).unref?.();
	});
}

/** How long after start the Scheduled screen's first read is made ahead. */
const WARM_MS = 8_000;

/** A task page's ask for more of its runs: which task, how many, which kind. */
function historyField(value: unknown): HistoryQuery | undefined {
	if (value === undefined || value === null) return undefined;
	const input = record(value, "history");
	return {
		id: id(input.id, "history.id"),
		limit:
			input.limit === undefined
				? HISTORY_RUNS
				: count(input.limit, "history.limit", 1, HISTORY_MAX),
		status:
			optionalOneOf(input.status, "history.status", HISTORY_FILTERS) ?? "all",
	};
}

const taskId = (input: Record<string, unknown>) => ({
	id: id(input.id, "id"),
});

export const scheduledHandlers: Handlers = {
	"scheduled.snapshot": handler(
		(input) => ({ history: historyField(input.history) }),
		({ history }, context) => scheduledService(context).snapshot(history),
	),
	"scheduled.chats": handler(
		(input) => ({ folder: optionalText(input.folder, "folder", 4096) }),
		({ folder }, context) =>
			scheduledService(context).chats(folder || undefined),
	),
	"scheduled.save": handler(
		(input) => {
			const raw = record(input.form, "form");
			return {
				// An edit may name only what changes: it is checked once the
				// rest is filled in from the task (run below).
				form: raw.id === undefined ? checkForm(raw) : undefined,
				raw,
				allowChanges: flag(input.allowChanges, "allowChanges"),
				allowPosting: flag(input.allowPosting, "allowPosting"),
			};
		},
		async ({ form: whole, raw, ...consent }, context) => {
			const service = scheduledService(context);
			const form = whole ?? checkForm(await service.filled(raw ?? {}));
			if (!isRemoteOnComputer()) return service.save(form, consent);
			// An edit that leaves out what the task may do still edits a task
			// that may do it: the filled-in form is held to the same rules.
			const problem = remoteProblem("scheduled.save", { form });
			if (problem) throw new RequestError(problem);
			// From a browser tab a task is saved paused, new or edited: only
			// the person at the computer turns it on (scheduled.setEnabled).
			if (!form.id) return service.save({ ...form, enabled: false }, consent);
			const saved = await service.save(
				{ ...form, runAfterSave: false },
				consent,
			);
			if (saved.id) await service.setEnabled(saved.id, false);
			return saved;
		},
	),
	"scheduled.runNow": handler(taskId, async ({ id: task }, context) => {
		// The run goes on after the request: not as the browser's (remote.ts).
		await detached(() => scheduledService(context).runNow(task));
		return { ok: true };
	}),
	"scheduled.setEnabled": handler(
		(input) => ({
			id: id(input.id, "id"),
			enabled: flag(input.enabled, "enabled"),
		}),
		async ({ id: task, enabled }, context) => {
			await scheduledService(context).setEnabled(task, enabled);
			return { ok: true };
		},
	),
	"scheduled.stop": handler(taskId, async ({ id: task }, context) => {
		await scheduledService(context).stop(task);
		return { ok: true };
	}),
	"scheduled.remove": handler(taskId, async ({ id: task }, context) => {
		await scheduledService(context).remove(task);
		return { ok: true };
	}),
	"scheduled.copyTemplate": handler(taskId, ({ id: task }, context) =>
		scheduledService(context).copyTemplate(task),
	),
	"scheduled.pasteTemplate": handler(
		(input) => ({
			text:
				input.text === undefined
					? undefined
					: text(input.text, "text", { max: 200_000, empty: true }),
		}),
		({ text: source }, context) => {
			// A browser tab sends its own clipboard's text; the computer's
			// clipboard is read only for the app's own window.
			if (source === undefined) refuseOnComputer("Reading the clipboard");
			return scheduledService(context).pasteTemplate(source);
		},
	),
	"scheduled.newWebhook": handler(taskId, ({ id: task }, context) =>
		scheduledService(context).newWebhook(task),
	),
	"scheduled.chooseFiles": handler(
		(input) => ({
			key: id(input.key, "key"),
			folder: optionalText(input.folder, "folder", 4096),
		}),
		async ({ key, folder }, context) => {
			await scheduledService(context).chooseFiles(key, folder || undefined);
			return { ok: true };
		},
	),
	"scheduled.clearFiles": handler(
		() => ({}),
		(_params, context) => {
			scheduledService(context).clearFiles();
			return { ok: true };
		},
	),
	"scheduled.createFolder": handler(
		(input) => ({ project: text(input.project, "project", { max: 4096 }) }),
		async ({ project }, context) => {
			await scheduledService(context).createSchedulingFolder(project);
			return { ok: true };
		},
	),
	"scheduled.openFiles": handler(
		(input) => ({ runId: id(input.runId, "runId") }),
		async ({ runId }, context) => {
			await scheduledService(context).openFiles(runId);
			return { ok: true };
		},
	),
	"scheduled.openLink": handler(
		(input) => {
			const url = text(input.url, "url", { max: 4096 });
			if (!/^https:\/\//.test(url))
				throw new RequestError("Only https links open");
			return { url };
		},
		async ({ url }, context) => {
			await context.openExternal(url);
			return { ok: true };
		},
	),
	"scheduled.cloudTask": handler(
		(input) => ({ id: id(input.id, "id") }),
		({ id: task }, context) => scheduledService(context).cloudTaskRow(task),
	),
	"scheduled.cloudLog": handler(
		(input) => {
			const options: CloudLogOptions = {
				stream: oneOf(input.stream, "stream", ["activity", "pod"] as const),
			};
			if (input.after !== undefined)
				options.after = count(input.after, "after");
			if (input.limit !== undefined)
				options.limit = count(input.limit, "limit", 1, 200);
			if (flag(input.tail, "tail")) options.tail = true;
			const q = optionalText(input.q, "q", 200)?.trim();
			if (q) options.q = q;
			return { id: id(input.id, "id"), options };
		},
		({ id: task, options }, context) =>
			scheduledService(context).cloudLog(task, options),
	),
	"scheduled.cloudAct": handler(
		(input) => ({
			id: id(input.id, "id"),
			kind: oneOf(input.action, "action", CLOUD_ACT_KINDS),
			modelId: optionalText(input.modelId, "modelId", 200),
		}),
		({ id: task, kind, modelId }, context) =>
			scheduledService(context).cloudAct(task, kind, modelId),
	),
};
