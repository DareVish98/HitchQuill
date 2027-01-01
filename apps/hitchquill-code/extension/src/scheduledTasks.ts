import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	describeSchedule,
	dueRun,
	nextRun,
	parseSchedule,
	type Schedule,
} from "@hitchquill/core/schedule";

/**
 * Scheduled tasks that run on this computer: a saved prompt that starts a new
 * chat when it is due. This file holds the tasks and their run history, and the
 * scheduler that decides what is due. It knows nothing about the editor, so it
 * can be tested with a fake clock and a fake launcher.
 *
 * Several HitchQuill windows share one file. Every change is made under a lock,
 * and a run is claimed by moving the task's `handledThrough` past its moment
 * in the same step that records it, so two windows never start the same run.
 */

export type TaskPermissions = "read-only" | "trusted";
/** `none`: a cloud task whose results stay in the Library, with no chat. */
export type ChatMode = "new" | "existing" | "none";
export type TaskPlace = "computer" | "cloud";
export type RunStatus =
	"running" | "completed" | "failed" | "skipped" | "waiting";
export type RunKind =
	| "scheduled"
	| "catch-up"
	| "manual"
	/** Started again once, five minutes after its run could not start. */
	| "retry"
	/** A cloud task started by a call to its link. */
	| "webhook"
	/** A cloud task someone asked for in Slack. */
	| "slack";
/** When this computer says a run finished: `failures` (the default) only for
 * a failed run, `changes` when its answer differs from the run before. */
export type NotifyWhen = "failures" | "always" | "changes" | "never";
export const NOTIFY_CHOICES: NotifyWhen[] = [
	"failures",
	"always",
	"changes",
	"never",
];
/** Failed runs in a row after which a task pauses itself. */
export const FAILURES_BEFORE_PAUSE = 3;
/** How long after a run could not start it is tried once more. */
export const RETRY_AFTER_MS = 5 * 60_000;
/** A run still marked running this long after it started, whose chat is
 * doing nothing, stopped without saying so (HitchQuill closed while it ran). */
export const STUCK_AFTER_MS = 10 * 60_000;

export type ScheduledTask = {
	id: string;
	name: string;
	/** What the new chat is started with each time. */
	prompt: string;
	/** The project the chat works in. */
	folder: string;
	place: TaskPlace;
	schedule: Schedule;
	/** `read-only` can look but not change anything; `trusted` may edit files
	 * and run commands with nobody there to approve them. */
	permissions: TaskPermissions;
	/** The owner approved this task to post chat messages (Slack) as them with
	 * nobody there. Without it each post waits for their approval. Tasks that
	 * run on this computer only. */
	postMessages?: boolean;
	model?: string;
	/** How hard the model thinks: one of EFFORTS; absent leaves it to the model. */
	effort?: string;
	/** `new`: each run starts a chat of its own. `existing`: every run is sent
	 * to the one chat in `chatId`, which then holds the whole history. A cloud
	 * task runs on the server, so for it this is where each run's result is
	 * brought (or `none`: only the Library). */
	chatMode: ChatMode;
	chatId?: string;
	/** The chat folder new chats are filed in. Absent: filed by the folder
	 * named "Scheduled tasks", if the person has made one (see scheduledFiling). */
	filingFolderId?: string;
	enabled: boolean;
	/** Why it paused itself (failed runs in a row, or the server's reason).
	 * Cleared when the person resumes it. */
	pausedReason?: string;
	/** When this computer says a run finished. Absent: `failures`. */
	notify?: NotifyWhen;
	/** A run that could not start is tried once more at this moment. */
	retryAt?: string;
	/** Cloud only: a run stops when it has cost this much. */
	spendCapUsd?: number;
	/** Cloud only: a link can start it too, and which calls count. */
	webhook?: boolean;
	webhookFilter?: "any" | "gitlab-merge-request-opened";
	/** Cloud only: never on a timetable; runs only when someone asks. */
	onDemand?: boolean;
	/** Cloud only: people in Slack may ask the HitchQuill app for a run. */
	slackAsk?: SlackAsk;
	/** Cloud only: what its runs cost in the last 30 days. */
	costMicros30d?: number;
	/** The same over 7 days and over every run (cloud tasks, from the server). */
	costMicros7d?: number;
	costMicrosAll?: number;
	createdAt: string;
	updatedAt: string;
	/** Every moment up to this one has been started or deliberately skipped. */
	handledThrough: string;
	/** For a cloud task: its id on the server. */
	cloudId?: string;
	/** For a cloud task that brings files instead of a repository: the bundle
	 * the server keeps with it. */
	bundleId?: string;
	/** Neither a repository nor files, said outright. */
	emptyWorkspace?: boolean;
	/** For a cloud task: the names of its saved secrets (never the values) and
	 * the sign-ins it uses. */
	access?: {
		secrets: string[];
		connections: Array<{ id: string; default: boolean; post?: boolean }>;
	};
};

/** What the form changed about a cloud task's secrets and sign-ins. */
export type AccessChange = {
	/** Secrets to set or replace. */
	secrets?: Record<string, string>;
	removeSecrets?: string[];
	/** The task's whole list of sign-ins, when it changed. */
	connections?: Array<{ id: string; default?: boolean; post?: boolean }>;
	/** The person agreed to the sentence the server gives. */
	connectionsConsent?: boolean;
};

export type ScheduledRun = {
	id: string;
	taskId: string;
	/** The moment the run was meant for. */
	slot: string;
	startedAt: string;
	kind: RunKind;
	status: RunStatus;
	sessionId?: string;
	runId?: string;
	reason?: string;
	finishedAt?: string;
	/** What the run produced (a cloud run's closing answer, or where its changes
	 * went). A local run's answer is read from its chat when the tab is drawn,
	 * not kept here. */
	result?: string;
	/** A cloud run's task on the server, whose progress and output can be
	 * opened. */
	cloudTaskId?: string;
	/** A cloud run's merge request, when it opened one. */
	mergeRequestUrl?: string;
	/** How many files a cloud run saved on the server (to download). */
	outputFiles?: number;
	/** Pages a cloud run published (private to the person). */
	artifactUrls?: string[];
	/** What a cloud run cost, in millionths of a dollar. */
	costMicros?: number;
};

/**
 * Where a cloud task's results are brought on this computer. The server knows
 * nothing of chats (they are this computer's), so the choice is kept here.
 * `since`: runs that finished before the choice was made are not brought.
 */
export type CloudChatChoice = {
	chatMode: ChatMode;
	/** When this computer says one of its runs finished. */
	notify?: NotifyWhen;
	chatId?: string;
	filingFolderId?: string;
	since: string;
};

type Contents = {
	version: 1;
	tasks: ScheduledTask[];
	runs: ScheduledRun[];
	/** By cloud task id. */
	cloudChats?: Record<string, CloudChatChoice>;
	/** Cloud runs whose result was brought into a chat (newest last), so no
	 * window brings one twice. */
	delivered?: string[];
	/** The chat each delivered cloud run's result went to, by run id (at
	 * most DELIVERED_KEPT), so its run can open it. */
	deliveredTo?: Record<string, string>;
};

/** How many delivered run ids are remembered. */
const DELIVERED_KEPT = 500;

/** How many runs of each task are kept. */
export const RUNS_KEPT_PER_TASK = 30;
/** How many runs each task keeps; an app may keep more (its settings). */
let runsKept = RUNS_KEPT_PER_TASK;
export function keepRunsPerTask(count: number): void {
	runsKept =
		Number.isInteger(count) && count >= RUNS_KEPT_PER_TASK
			? count
			: RUNS_KEPT_PER_TASK;
}
/** Most tasks a person can have. */
export const MAX_TASKS = 25;
const LOCK_STALE_MS = 30_000;
const NAME_MAX = 120;
const PROMPT_MAX = 100_000;

export type TaskInput = {
	name: string;
	prompt: string;
	folder: string;
	place?: TaskPlace;
	schedule: unknown;
	permissions?: TaskPermissions;
	postMessages?: boolean;
	model?: string;
	effort?: string;
	chatMode?: ChatMode;
	chatId?: string;
	filingFolderId?: string;
	enabled?: boolean;
	notify?: NotifyWhen;
	spendCapUsd?: number | null;
	webhook?: boolean;
	webhookFilter?: "any" | "gitlab-merge-request-opened";
	onDemand?: boolean;
	slackAsk?: SlackAsk | null;
	/** For a cloud task: the files it brings. Absent: none. `keep`: the files
	 * it already has. Paths: chosen in the form, shown as a list and sent when
	 * it is saved. */
	files?: "keep" | { paths: string[] };
	/** Only for a cloud task: secrets and sign-ins changed in the form. */
	access?: AccessChange;
};

export class ScheduledTaskError extends Error {}

/** The thinking efforts a task can ask for (the daemon's reasoning efforts). */
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

/** A task's fields checked and tidied, or the reason they cannot be saved. */
export function validateTaskInput(
	input: TaskInput,
): Omit<
	ScheduledTask,
	"id" | "createdAt" | "updatedAt" | "handledThrough" | "enabled"
> & { enabled: boolean } {
	const name = input.name?.trim() ?? "";
	if (!name) throw new ScheduledTaskError("Give the task a name.");
	if (name.length > NAME_MAX)
		throw new ScheduledTaskError(`The name is over ${NAME_MAX} characters.`);
	const prompt = input.prompt?.trim() ?? "";
	if (!prompt) throw new ScheduledTaskError("Write what the task should do.");
	if (prompt.length > PROMPT_MAX)
		throw new ScheduledTaskError("The prompt is too long.");
	const parsed = parseSchedule(input.schedule);
	if (!parsed.ok) throw new ScheduledTaskError(parsed.error);
	const place = input.place ?? "computer";
	if (place !== "computer" && place !== "cloud")
		throw new ScheduledTaskError("Run it on this computer or in the cloud.");
	// A task on this computer needs no project. A cloud task needs a project's
	// repository OR files: with no project (or one with no repository) it brings
	// the files the person chooses when they save it (see scheduledCloud.ts).
	const effort = input.effort?.trim();
	if (effort && !EFFORTS.includes(effort))
		throw new ScheduledTaskError("Pick a thinking effort from the list.");
	const permissions = input.permissions ?? "read-only";
	if (permissions !== "read-only" && permissions !== "trusted")
		throw new ScheduledTaskError("Choose read-only or trusted.");
	const chatMode = input.chatMode ?? "new";
	if (
		chatMode !== "new" &&
		chatMode !== "existing" &&
		!(chatMode === "none" && place === "cloud")
	)
		throw new ScheduledTaskError("Start a new chat each time, or pick a chat.");
	// "Always one chat" with no chat picked starts one on its first run and
	// keeps using it.
	const chatId = input.chatId?.trim();
	const filingFolderId = input.filingFolderId?.trim();
	const notify = input.notify ?? "failures";
	if (!NOTIFY_CHOICES.includes(notify))
		throw new ScheduledTaskError("Pick when to be told about a run.");
	const cap = input.spendCapUsd ?? undefined;
	if (
		cap !== undefined &&
		(place !== "cloud" || !Number.isFinite(cap) || cap <= 0 || cap > 1000)
	)
		throw new ScheduledTaskError(
			"A spending cap is for a cloud task, from $0.01 to $1,000.",
		);
	const webhookFilter = input.webhookFilter ?? "any";
	if (
		webhookFilter !== "any" &&
		webhookFilter !== "gitlab-merge-request-opened"
	)
		throw new ScheduledTaskError("Pick which calls start it.");
	const webhook = place === "cloud" && input.webhook === true;
	const onDemand = place === "cloud" && input.onDemand === true;
	const slackAsk =
		place === "cloud" && input.slackAsk ? checkSlackAsk(input.slackAsk) : null;
	if (slackAsk?.enabled && !onDemand)
		throw new ScheduledTaskError(
			"Only a task that runs when asked can be asked for in Slack.",
		);
	return {
		name,
		prompt,
		folder: (input.folder ?? "").trim(),
		place,
		schedule: parsed.schedule,
		permissions,
		...(place === "computer" && input.postMessages === true
			? { postMessages: true }
			: {}),
		...(input.model?.trim() ? { model: input.model.trim() } : {}),
		...(effort ? { effort } : {}),
		chatMode,
		...(chatMode === "existing" && chatId ? { chatId } : {}),
		// Where a new chat is filed means nothing when the chat already exists.
		...(chatMode === "new" && filingFolderId ? { filingFolderId } : {}),
		...(notify !== "failures" ? { notify } : {}),
		...(cap !== undefined ? { spendCapUsd: Math.round(cap * 100) / 100 } : {}),
		...(webhook ? { webhook: true, webhookFilter } : {}),
		...(onDemand ? { onDemand: true } : {}),
		...(slackAsk?.enabled ? { slackAsk } : {}),
		enabled: input.enabled ?? true,
	};
}

/** Who may ask for a task from Slack, and what they are told it does. */
export type SlackAsk = {
	enabled: boolean;
	/** What the task does, in plain words: the model that reads requests
	 * picks a task by this. */
	description: string;
	/** Whether a run may comment on the merge request itself. Off: it only
	 * answers in the Slack thread. */
	mayComment: boolean;
	/** Slack channel IDs it may be asked in. Empty: anywhere. */
	channels: string[];
};

const SLACK_CHANNEL = /^[CGD][A-Z0-9]{6,20}$/;

/** A form's Slack settings, checked. */
export function checkSlackAsk(value: SlackAsk): SlackAsk {
	const description = String(value.description ?? "").trim();
	if (value.enabled && !description)
		throw new ScheduledTaskError(
			"Say what the task does, so HitchQuill knows when someone is asking for it.",
		);
	if (description.length > 500)
		throw new ScheduledTaskError("Keep what it does under 500 characters.");
	const channels = (Array.isArray(value.channels) ? value.channels : [])
		.map((id) => String(id).trim().toUpperCase())
		.filter(Boolean);
	if (channels.length > 50)
		throw new ScheduledTaskError("Pick at most 50 channels.");
	for (const id of channels)
		if (!SLACK_CHANNEL.test(id))
			throw new ScheduledTaskError(
				`${id} is not a Slack channel ID. In Slack, open the channel's details: the ID starts with C.`,
			);
	return {
		enabled: value.enabled === true,
		description,
		mayComment: value.mayComment === true,
		channels: [...new Set(channels)],
	};
}

export class ScheduledTaskStore {
	constructor(
		private readonly path: string,
		private readonly now: () => Date = () => new Date(),
	) {}

	private async read(): Promise<Contents> {
		// Only a missing file is an empty store. One that could not be read
		// just now is tried again, then the caller hears of it: taken as empty,
		// every run already brought into its chat would be brought in again.
		let text: string | undefined;
		for (let attempt = 0; text === undefined; attempt++) {
			try {
				text = await readFile(this.path, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return { version: 1, tasks: [], runs: [] };
				if (attempt >= 2) throw error;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
		try {
			const parsed = JSON.parse(text) as Contents;
			if (parsed?.version === 1 && Array.isArray(parsed.tasks))
				return {
					version: 1,
					tasks: parsed.tasks,
					runs: Array.isArray(parsed.runs) ? parsed.runs : [],
					...(parsed.cloudChats && typeof parsed.cloudChats === "object"
						? { cloudChats: parsed.cloudChats }
						: {}),
					...(Array.isArray(parsed.delivered)
						? { delivered: parsed.delivered }
						: {}),
					...(parsed.deliveredTo && typeof parsed.deliveredTo === "object"
						? { deliveredTo: parsed.deliveredTo }
						: {}),
				};
		} catch {
			// Not this store's shape (not JSON, another version): start with
			// nothing, as before.
		}
		return { version: 1, tasks: [], runs: [] };
	}

	private async write(contents: Contents): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(contents, null, 2), {
			mode: 0o600,
		});
		await rename(temporary, this.path);
	}

	/** Runs `change` on the file's contents with other windows kept out. */
	private async locked<T>(
		change: (contents: Contents) => T | Promise<T>,
		save = true,
	): Promise<T> {
		const lock = `${this.path}.lock`;
		await mkdir(dirname(this.path), { recursive: true });
		const until = Date.now() + 10_000;
		for (;;) {
			try {
				await mkdir(lock);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				// A window that crashed holding the lock must not block the others.
				const held = await stat(lock).catch(() => undefined);
				if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS)
					await rm(lock, { recursive: true, force: true });
				else if (Date.now() > until)
					throw new ScheduledTaskError(
						"Scheduled tasks are busy in another window. Try again.",
					);
				else await new Promise((resolve) => setTimeout(resolve, 25));
			}
		}
		try {
			const contents = await this.read();
			const result = await change(contents);
			if (save) await this.write(prune(contents));
			return result;
		} finally {
			await rm(lock, { recursive: true, force: true });
		}
	}

	async list(): Promise<{ tasks: ScheduledTask[]; runs: ScheduledRun[] }> {
		const contents = await this.read();
		return { tasks: contents.tasks, runs: contents.runs };
	}

	/** Where each cloud task's results go on this computer, by task id. */
	async cloudChats(): Promise<Record<string, CloudChatChoice>> {
		return (await this.read()).cloudChats ?? {};
	}

	/** Keeps (or, with undefined, forgets) where a cloud task's results go. A
	 * choice that did not change keeps its `since`, so runs are not skipped. */
	async setCloudChat(
		taskId: string,
		choice: (Omit<CloudChatChoice, "since"> & { since?: string }) | undefined,
	): Promise<void> {
		await this.locked((contents) => {
			const all = { ...(contents.cloudChats ?? {}) };
			if (!choice) delete all[taskId];
			else {
				const before = all[taskId];
				const same =
					before &&
					before.chatMode === choice.chatMode &&
					(before.chatId ?? "") === (choice.chatId ?? "");
				all[taskId] = {
					chatMode: choice.chatMode,
					...(choice.chatMode === "existing" && choice.chatId
						? { chatId: choice.chatId }
						: {}),
					...(choice.chatMode === "new" && choice.filingFolderId
						? { filingFolderId: choice.filingFolderId }
						: {}),
					...(choice.notify && choice.notify !== "failures"
						? { notify: choice.notify }
						: {}),
					since: same
						? before.since
						: new Date(choice.since ?? this.now()).toISOString(),
				};
			}
			contents.cloudChats = all;
		});
	}

	/**
	 * Remembers the chat an "Always one chat" task started because it had none
	 * (or its chat was deleted), so later runs go there. A cloud task's choice
	 * keeps its `since`: the chat changed, not what it wants.
	 */
	async setChatFor(taskId: string, chatId: string): Promise<void> {
		await this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === taskId);
			if (task?.chatMode === "existing") task.chatId = chatId;
			const choice = contents.cloudChats?.[taskId];
			if (choice?.chatMode === "existing") choice.chatId = chatId;
		});
	}

	/**
	 * Claims bringing one cloud run's result into a chat: true the first time,
	 * false after (in this window or another), so each result comes once.
	 */
	async claimDelivery(runId: string): Promise<boolean> {
		return this.locked((contents) => {
			const delivered = contents.delivered ?? [];
			if (delivered.includes(runId)) return false;
			contents.delivered = [...delivered, runId].slice(-DELIVERED_KEPT);
			return true;
		});
	}

	/** Remembers the chat cloud runs' results were brought into. */
	async setDeliveredTo(runIds: string[], sessionId: string): Promise<void> {
		await this.locked((contents) => {
			const map = { ...(contents.deliveredTo ?? {}) };
			for (const id of runIds) {
				delete map[id];
				map[id] = sessionId;
			}
			const keys = Object.keys(map);
			for (const id of keys.slice(0, Math.max(0, keys.length - DELIVERED_KEPT)))
				delete map[id];
			contents.deliveredTo = map;
		});
	}

	/** The chat each delivered cloud run went to, by run id. */
	async deliveredTo(): Promise<Record<string, string>> {
		return (await this.read()).deliveredTo ?? {};
	}

	/** Gives a claim back, so a result that could not be delivered is tried again. */
	async releaseDelivery(runId: string): Promise<void> {
		await this.locked((contents) => {
			contents.delivered = (contents.delivered ?? []).filter(
				(id) => id !== runId,
			);
		});
	}

	async create(
		input: TaskInput,
		id: string = randomUUID(),
	): Promise<ScheduledTask> {
		const fields = validateTaskInput(input);
		return this.locked((contents) => {
			if (contents.tasks.some((task) => task.id === id))
				throw new ScheduledTaskError("That task already exists.");
			if (contents.tasks.length >= MAX_TASKS)
				throw new ScheduledTaskError(
					`You can have ${MAX_TASKS} scheduled tasks. Delete one first.`,
				);
			const now = this.now().toISOString();
			const task: ScheduledTask = {
				...fields,
				id,
				createdAt: now,
				updatedAt: now,
				// Runs start from now: a new task never runs for moments before it.
				handledThrough: now,
			};
			contents.tasks.push(task);
			return task;
		});
	}

	async update(
		id: string,
		input: TaskInput & { cloudId?: string },
	): Promise<ScheduledTask> {
		const fields = validateTaskInput(input);
		return this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === id);
			if (!task) throw new ScheduledTaskError("That task no longer exists.");
			const changedSchedule =
				JSON.stringify(task.schedule) !== JSON.stringify(fields.schedule);
			Object.assign(task, fields, { updatedAt: this.now().toISOString() });
			// A field the person cleared is gone, not left as it was.
			for (const key of [
				"model",
				"effort",
				"chatId",
				"filingFolderId",
				"postMessages",
				"notify",
				"spendCapUsd",
				"webhook",
				"webhookFilter",
			] as const)
				if (!(key in fields)) delete task[key];
			if (input.cloudId !== undefined) task.cloudId = input.cloudId;
			// A new schedule starts from now, not from the old one's missed moments.
			if (changedSchedule) task.handledThrough = this.now().toISOString();
			return task;
		});
	}

	async setCloudId(id: string, cloudId: string | undefined): Promise<void> {
		await this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === id);
			if (task) {
				if (cloudId) task.cloudId = cloudId;
				else delete task.cloudId;
			}
		});
	}

	async setEnabled(id: string, enabled: boolean): Promise<ScheduledTask> {
		return this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === id);
			if (!task) throw new ScheduledTaskError("That task no longer exists.");
			task.enabled = enabled;
			task.updatedAt = this.now().toISOString();
			delete task.retryAt;
			// Resuming does not replay what was missed while it was paused.
			if (enabled) {
				task.handledThrough = this.now().toISOString();
				delete task.pausedReason;
			}
			return task;
		});
	}

	async remove(id: string): Promise<void> {
		await this.locked((contents) => {
			contents.tasks = contents.tasks.filter((entry) => entry.id !== id);
			contents.runs = contents.runs.filter((run) => run.taskId !== id);
		});
	}

	/**
	 * After a run failed: pauses the task when its last runs (skips aside) all
	 * failed, or, for a run that could not even start, tries it once more in
	 * five minutes. Returns what it did, for the person to be told.
	 */
	async afterFailure(
		taskId: string,
		run: ScheduledRun,
		couldNotStart: boolean,
	): Promise<"paused" | "retry" | undefined> {
		return this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === taskId);
			if (!task?.enabled) return undefined;
			const recent = contents.runs
				.filter(
					(entry) =>
						entry.taskId === taskId &&
						entry.status !== "skipped" &&
						entry.status !== "running",
				)
				.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
				.slice(0, FAILURES_BEFORE_PAUSE);
			if (
				recent.length === FAILURES_BEFORE_PAUSE &&
				recent.every((entry) => entry.status === "failed")
			) {
				task.enabled = false;
				task.pausedReason = `Paused after ${FAILURES_BEFORE_PAUSE} failed runs in a row. Fix what went wrong, then resume it.`;
				delete task.retryAt;
				task.updatedAt = this.now().toISOString();
				return "paused";
			}
			if (couldNotStart && run.kind !== "retry" && run.kind !== "manual") {
				task.retryAt = new Date(
					this.now().getTime() + RETRY_AFTER_MS,
				).toISOString();
				return "retry";
			}
			return undefined;
		});
	}

	/** Claims a task's retry, if it is due and no window has. */
	async claimRetry(taskId: string): Promise<ScheduledRun | undefined> {
		return this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === taskId);
			if (!task?.enabled || !task.retryAt) return undefined;
			if (new Date(task.retryAt).getTime() > this.now().getTime())
				return undefined;
			delete task.retryAt;
			const now = this.now().toISOString();
			const run: ScheduledRun = {
				id: randomUUID(),
				taskId,
				slot: now,
				startedAt: now,
				kind: "retry",
				status: "running",
			};
			contents.runs.push(run);
			return run;
		});
	}

	/**
	 * Fails runs that stopped without saying so: still "running" long after they
	 * started, with no chat (it never started) or a chat doing nothing (HitchQuill
	 * closed while it ran). `active` says whether a chat is doing something.
	 */
	async settleStuck(
		active: (sessionId: string) => Promise<boolean>,
	): Promise<ScheduledRun[]> {
		const { runs } = await this.list();
		const cutoff = this.now().getTime() - STUCK_AFTER_MS;
		const suspects = runs.filter(
			(run) =>
				run.status === "running" &&
				!run.cloudTaskId &&
				new Date(run.startedAt).getTime() < cutoff,
		);
		const stuck: ScheduledRun[] = [];
		for (const run of suspects) {
			if (run.sessionId && (await active(run.sessionId).catch(() => true)))
				continue;
			stuck.push(run);
		}
		if (!stuck.length) return [];
		const ids = new Set(stuck.map((run) => run.id));
		return this.locked((contents) => {
			const settled: ScheduledRun[] = [];
			for (const run of contents.runs)
				if (ids.has(run.id) && run.status === "running") {
					run.status = "failed";
					run.finishedAt = this.now().toISOString();
					run.reason = run.sessionId
						? "It stopped without finishing, likely because HitchQuill closed while it ran."
						: "It never started.";
					settled.push(run);
				}
			return settled;
		});
	}

	/** Whether a run of the task is still going. */
	async isRunning(taskId: string): Promise<boolean> {
		const { runs } = await this.list();
		return runs.some(
			(run) => run.taskId === taskId && run.status === "running",
		);
	}

	/**
	 * Claims the run for `slot`, if no window has. The claim and the run's record
	 * are one step, so a second window finds the moment already handled.
	 */
	async claim(
		taskId: string,
		slot: Date,
		kind: RunKind,
		status: RunStatus = "running",
		reason?: string,
	): Promise<ScheduledRun | undefined> {
		return this.locked((contents) => {
			const task = contents.tasks.find((entry) => entry.id === taskId);
			if (!task || !task.enabled) return undefined;
			if (new Date(task.handledThrough).getTime() >= slot.getTime())
				return undefined;
			task.handledThrough = slot.toISOString();
			const run: ScheduledRun = {
				id: randomUUID(),
				taskId,
				slot: slot.toISOString(),
				startedAt: this.now().toISOString(),
				kind,
				status,
				...(reason ? { reason } : {}),
				...(status !== "running"
					? { finishedAt: this.now().toISOString() }
					: {}),
			};
			contents.runs.push(run);
			return run;
		});
	}

	/** A run started by hand: recorded, but the schedule is left alone. */
	async recordManual(taskId: string): Promise<ScheduledRun> {
		return this.locked((contents) => {
			if (!contents.tasks.some((entry) => entry.id === taskId))
				throw new ScheduledTaskError("That task no longer exists.");
			const now = this.now().toISOString();
			const run: ScheduledRun = {
				id: randomUUID(),
				taskId,
				slot: now,
				startedAt: now,
				kind: "manual",
				status: "running",
			};
			contents.runs.push(run);
			return run;
		});
	}

	async updateRun(
		id: string,
		patch: Partial<
			Pick<
				ScheduledRun,
				"status" | "sessionId" | "runId" | "reason" | "finishedAt"
			>
		>,
	): Promise<void> {
		await this.locked((contents) => {
			const run = contents.runs.find((entry) => entry.id === id);
			if (run) Object.assign(run, patch);
		});
	}

	/**
	 * Marks the run a chat's turn belongs to as finished. A task that keeps
	 * running in one chat has many runs on one session, so the daemon's run id
	 * picks the right one; with no match on it, the oldest run still going in
	 * that chat (a chat of its own has only one).
	 */
	async finishBySession(
		sessionId: string,
		status: "completed" | "failed",
		reason?: string,
		runId?: string,
	): Promise<ScheduledRun | undefined> {
		return this.locked((contents) => {
			const going = contents.runs.filter(
				(entry) => entry.sessionId === sessionId && entry.status === "running",
			);
			const run =
				(runId ? going.find((entry) => entry.runId === runId) : undefined) ??
				going.find((entry) => !entry.runId || !runId);
			if (!run) return undefined;
			run.status = status;
			run.finishedAt = this.now().toISOString();
			if (reason) run.reason = reason;
			return run;
		});
	}
}

/** Keeps each task's newest runs, and drops runs of tasks that are gone. */
function prune(contents: Contents): Contents {
	const ids = new Set(contents.tasks.map((task) => task.id));
	const seen = new Map<string, number>();
	const kept: ScheduledRun[] = [];
	for (const run of [...contents.runs]
		.filter((entry) => ids.has(entry.taskId))
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt))) {
		const count = (seen.get(run.taskId) ?? 0) + 1;
		seen.set(run.taskId, count);
		if (count <= runsKept) kept.push(run);
	}
	return { ...contents, runs: kept.reverse() };
}

/** What starts a run: the editor's daemon, or a fake one in tests. */
export type RunLauncher = (
	task: ScheduledTask,
	run: ScheduledRun,
) => Promise<{ sessionId: string; runId?: string }>;

export type SchedulerOptions = {
	store: ScheduledTaskStore;
	launch: RunLauncher;
	/** Whether this window is the one for the task's project. */
	handles(task: ScheduledTask): boolean;
	/** False while nothing can start a chat (not signed in, the agent still
	 * starting). Due runs wait and start once it is true, instead of failing. */
	canRun?: () => Promise<boolean>;
	/** Whether a chat is doing something now, to find runs that stopped
	 * without saying so. Without it none are looked for. */
	active?: (sessionId: string) => Promise<boolean>;
	/** A run ended in this window's look (failed to start, or found stuck),
	 * with what the task did about it. */
	onEnded?: (
		task: ScheduledTask,
		run: ScheduledRun,
		then: "paused" | "retry" | undefined,
	) => void;
	/** What to do with a run missed while the computer was off: start it
	 * once (the default), skip it, or skip it and tell the person. */
	missed?: () => "once" | "skip" | "ask";
	/** A missed run was skipped as `missed` chose; `ask`: tell the person. */
	onMissed?: (task: ScheduledTask, ask: boolean) => void;
	now?: () => Date;
};

/**
 * Starts what is due. It looks at every task on this computer, and starts a
 * run only for a project this window has open. After the computer was off, the
 * latest missed run starts once; a missed run over a day old is recorded as
 * skipped instead.
 */
export class Scheduler {
	private timer: ReturnType<typeof setInterval> | undefined;
	private ticking = false;

	constructor(private readonly options: SchedulerOptions) {}

	start(everyMs = 30_000): void {
		this.stop();
		void this.tick();
		this.timer = setInterval(() => void this.tick(), everyMs);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Starts every run that is due. Returns the runs it started. */
	async tick(): Promise<ScheduledRun[]> {
		if (this.ticking) return [];
		this.ticking = true;
		const started: ScheduledRun[] = [];
		try {
			if (this.options.canRun && !(await this.options.canRun())) return [];
			const now = (this.options.now ?? (() => new Date()))();
			if (this.options.active) {
				const stuck = await this.options.store.settleStuck(this.options.active);
				const { tasks: all } = await this.options.store.list();
				for (const run of stuck) {
					const task = all.find((entry) => entry.id === run.taskId);
					if (!task) continue;
					const then = await this.options.store.afterFailure(
						task.id,
						run,
						false,
					);
					this.options.onEnded?.(task, run, then);
				}
			}
			const { tasks } = await this.options.store.list();
			for (const task of tasks) {
				if (!task.enabled || task.place !== "computer") continue;
				if (!this.options.handles(task)) continue;
				// A run that could not start is tried once more.
				if (task.retryAt && new Date(task.retryAt).getTime() <= now.getTime()) {
					const retry = await this.options.store.claimRetry(task.id);
					if (retry) {
						await this.launch(task, retry);
						started.push(retry);
						continue;
					}
				}
				const due = dueRun(task.schedule, new Date(task.handledThrough), now);
				if (!due) continue;
				// One run at a time: a run due while the last is still going is
				// skipped, as in the cloud.
				if (!due.expired && (await this.options.store.isRunning(task.id))) {
					await this.options.store.claim(
						task.id,
						due.slot,
						due.late ? "catch-up" : "scheduled",
						"skipped",
						"Skipped: the run before it was still going.",
					);
					continue;
				}
				if (due.expired) {
					await this.options.store.claim(
						task.id,
						due.slot,
						"catch-up",
						"skipped",
						"Missed: this computer was off for more than a day.",
					);
					continue;
				}
				// Missed means the computer was off or asleep, not a slow tick.
				const missed =
					due.late && now.getTime() - due.slot.getTime() > 10 * 60_000;
				const policy = missed ? (this.options.missed?.() ?? "once") : "once";
				if (policy !== "once") {
					await this.options.store.claim(
						task.id,
						due.slot,
						"catch-up",
						"skipped",
						policy === "ask"
							? "Missed: this computer was off. You are asked before a missed run starts."
							: "Missed: this computer was off, and missed runs are skipped.",
					);
					this.options.onMissed?.(task, policy === "ask");
					continue;
				}
				const run = await this.options.store.claim(
					task.id,
					due.slot,
					due.late ? "catch-up" : "scheduled",
				);
				if (!run) continue;
				await this.launch(task, run);
				started.push(run);
			}
		} finally {
			this.ticking = false;
		}
		return started;
	}

	/** Runs a task now, without touching its schedule. */
	async runNow(taskId: string): Promise<ScheduledRun> {
		const { tasks } = await this.options.store.list();
		const task = tasks.find((entry) => entry.id === taskId);
		if (!task) throw new ScheduledTaskError("That task no longer exists.");
		const run = await this.options.store.recordManual(taskId);
		await this.launch(task, run);
		return run;
	}

	private async launch(task: ScheduledTask, run: ScheduledRun): Promise<void> {
		try {
			const started = await this.options.launch(task, run);
			await this.options.store.updateRun(run.id, {
				sessionId: started.sessionId,
				...(started.runId ? { runId: started.runId } : {}),
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const finishedAt = (
				this.options.now ?? (() => new Date())
			)().toISOString();
			await this.options.store.updateRun(run.id, {
				status: "failed",
				reason,
				finishedAt,
			});
			const failed = { ...run, status: "failed" as const, reason, finishedAt };
			const then = await this.options.store.afterFailure(task.id, failed, true);
			this.options.onEnded?.(task, failed, then);
		}
	}
}

/** The task as a row in the Library: its schedule in words and when it next runs. */
export function taskSummary(
	task: ScheduledTask,
	runs: ScheduledRun[],
	now: Date,
): {
	id: string;
	when: string;
	next?: string;
	last?: ScheduledRun;
} {
	const own = runs
		.filter((run) => run.taskId === task.id)
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
	return {
		id: task.id,
		when: task.onDemand
			? task.slackAsk?.enabled
				? "When asked in Slack"
				: "When asked"
			: describeSchedule(task.schedule),
		...(task.enabled && !task.onDemand
			? { next: nextRun(task.schedule, now).toISOString() }
			: {}),
		...(own[0] ? { last: own[0] } : {}),
	};
}
