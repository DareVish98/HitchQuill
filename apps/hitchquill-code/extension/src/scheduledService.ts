import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { priceRun } from "@hitchquill/core/pricing";
import {
	isValidTimezone,
	parseSchedule,
	previousRun,
} from "@hitchquill/core/schedule";
import type { ReasoningEffort } from "@hitchquill/protocol";
import * as vscode from "vscode";
import { businessFolderRoot } from "./chatDirectory";
import { createChatFolder, readChatFolders } from "./chatFolders";
import { showModalWarning } from "./dialogs";
import type { DaemonClient } from "./rpc";
import { repositoryName } from "./scheduledCloud";
import {
	ensureTaskFolder,
	fileScheduledChat,
	filingChoices,
	schedulingRoot,
} from "./scheduledFiling";
import {
	type AccessChange,
	type CloudChatChoice,
	EFFORTS,
	FAILURES_BEFORE_PAUSE,
	NOTIFY_CHOICES,
	type NotifyWhen,
	type ScheduledRun,
	type ScheduledTask,
	ScheduledTaskError,
	type ScheduledTaskStore,
	Scheduler,
	type TaskInput,
	taskSummary,
	validateTaskInput,
} from "./scheduledTasks";

/**
 * Scheduled tasks as the Library and the editor see them: the saved tasks and
 * their runs, a scheduler that starts what is due, and what to ask before a
 * task is allowed to change things. The files and the timing live in
 * `scheduledTasks.ts`; this file joins them to the daemon and the screen.
 */

/** What the Library's Scheduled tab is drawn from. */
export type ScheduledTabData = {
	tasks: Array<{
		id: string;
		name: string;
		prompt: string;
		folder: string;
		folderName: string;
		place: ScheduledTask["place"];
		schedule: ScheduledTask["schedule"];
		when: string;
		next?: string;
		enabled: boolean;
		permissions: ScheduledTask["permissions"];
		/** Approved to post messages with nobody there. */
		postMessages?: boolean;
		model?: string;
		effort?: string;
		/** `new`: a chat of its own each run; `existing`: always `chatId`. */
		chatMode: ScheduledTask["chatMode"];
		chatId?: string;
		/** The chat's title, or a note that it is gone. */
		chatTitle?: string;
		/** The folder chosen for the task's chats; absent: filed by the rules. */
		filingFolderId?: string;
		last?: ScheduledRun;
		runs: ScheduledRun[];
		cloudNote?: string;
		/** A cloud task's secret names and sign-ins (never values or tokens). */
		access?: ScheduledTask["access"];
		/** A cloud task that keeps files on the server, and what they are. */
		hasFiles?: boolean;
		filesText?: string;
		/** Why it paused itself (failed runs in a row, or the server's reason). */
		pausedReason?: string;
		notify?: ScheduledTask["notify"];
		spendCapUsd?: number;
		webhook?: boolean;
		webhookFilter?: ScheduledTask["webhookFilter"];
		costMicros30d?: number;
		/** Something stops it running that the person should know (its project
		 * is not open in any HitchQuill window). */
		notice?: string;
		/** A run that could not start is tried again at this moment. */
		retryAt?: string;
	}>;
	/** A template pasted from the clipboard, for the form (sent once). */
	template?: TaskTemplate;
	/** The person's sign-ins a cloud task can use, and what they agree to. */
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
	/** Files chosen in the form but not sent yet (they go when the task is
	 * saved, after the list is shown). `key` is the task's id, or "new". */
	draftFiles?: { key: string; text: string; problem?: string };
	canCloud: boolean;
	cloudUnavailable?: string;
	timezone: string;
	/** False where a task's commands have no sandbox to run in (macOS, Windows). */
	sandboxAvailable: boolean;
	folders: Array<{ path: string; name: string }>;
	/** Chats a task can be pointed at, newest first. */
	chats: Array<{ id: string; title: string }>;
	/** The chat folders of each project, as paths ("Scheduled tasks / Weekly"). */
	chatFolders: Array<{
		project: string;
		/** Whether the project has a "Scheduled tasks" folder to file chats in. */
		hasSchedulingFolder: boolean;
		folders: Array<{ id: string; label: string }>;
	}>;
	models: string[];
	/** The thinking efforts each model takes, for models known to take one. */
	modelEfforts: Record<string, string[]>;
	error?: string;
};

/** What the screen sends when a task is saved. */
export type ScheduledForm = {
	id?: string;
	name?: unknown;
	prompt?: unknown;
	folder?: unknown;
	place?: unknown;
	schedule?: unknown;
	permissions?: unknown;
	postMessages?: unknown;
	model?: unknown;
	effort?: unknown;
	chatMode?: unknown;
	chatId?: unknown;
	filingFolderId?: unknown;
	/** File new chats in "Scheduled tasks / <name>", made on save if needed. */
	fileInNewFolder?: unknown;
	/** Start a run as soon as it is saved. */
	runAfterSave?: unknown;
	/** Secrets and sign-ins changed in the form (cloud tasks only). */
	access?: unknown;
	/** A cloud task's files: "none" (default), "keep" (what it has) or
	 * "chosen" (the draft chosen in the form). */
	files?: unknown;
	/** When to be told about a run: failures, always, changes, never. */
	notify?: unknown;
	/** False: a new task is made paused (and is not run on save). */
	enabled?: unknown;
	/** Cloud only: stop a run at this cost, in dollars. */
	spendCapUsd?: unknown;
	/** Cloud only: a link can start it, and which calls count. */
	webhook?: unknown;
	webhookFilter?: unknown;
};

/** The daemon calls the scheduler needs. */
type Daemon = Pick<
	DaemonClient,
	| "prompt"
	| "onUpdate"
	| "renameSession"
	| "databricksSignInNeeded"
	| "getSession"
	| "listSessionSummaries"
	| "getCommandPolicy"
	| "sessionActivity"
	| "cancel"
>;

/** A note for the person about a run, with buttons. */
export type RunNote = {
	message: string;
	warn: boolean;
	actions: Array<{ label: string; run: () => void }>;
};

/** The name of a scheduled run's own chat: the task, when it started and, once
 * it has finished, what it cost. Only a chat of its own gets the extras; a
 * chat shared by every run keeps the task's plain name. */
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
	return `Scheduled: ${name}${stamp}${cost}`;
}

export type ScheduledServiceOptions = {
	store: ScheduledTaskStore;
	daemon: Daemon;
	/** The project folders open in this window. */
	openFolders: () => string[];
	/** Where tasks with no project work; defaults to ~/.hitchquill/scheduled. */
	scheduledHome?: () => string;
	/** Where cloud tasks are kept, when the server supports them. */
	cloud?: CloudSchedules;
	/** Models a task can be given, with the thinking efforts each takes
	 * (none listed: it takes none, or that is not known). */
	models?: () => Promise<
		Array<string | { id: string; effortLevels?: string[] }>
	>;
	/** Picking and describing the files a cloud task brings (the editor's). */
	files?: {
		pick(startAt?: string): Promise<string[] | undefined>;
		summarize(paths: string[]): Promise<{ text: string; problem?: string }>;
	};
	/** Files a new chat in a chat folder; the default follows scheduledFiling. */
	fileChat?: (task: ScheduledTask, sessionId: string) => void;
	/** Opens a cloud run's progress and output (what the agent did, its log),
	 * in a tab named for the task. */
	openCloudRun?: (cloudTaskId: string, title: string) => Promise<void>;
	/** Downloads and opens the files a cloud run saved on the server. */
	openCloudFiles?: (cloudTaskId: string) => Promise<void>;
	/** Tells the person a run finished or failed (an editor notification). */
	notify?: (note: RunNote) => void;
	/** Opens the Library on this task. */
	showTask?: (taskId: string) => void;
	/** Calls back when the computer may have woken (the window got focus). */
	onWake?: (look: () => void) => vscode.Disposable;
	/** The clipboard, for copying a task as a template and pasting one. */
	clipboard?: {
		readText(): Thenable<string>;
		writeText(text: string): Thenable<void>;
	};
	now?: () => Date;
	/** A window shows, and brings results in for, only the tasks of its own
	 * projects (developers in the classic layout). Off, it sees every task
	 * (business, and the app layout, which has no project window). Read on
	 * every call, since the layout can change while the window is open. */
	windowOnly?: boolean | (() => boolean);
	/** The app layout has no project window, so a task of a project that is
	 * not open runs in that project's own HitchQuill (its daemon) instead of
	 * waiting for a window. `on` is read on every call; absent or off, only
	 * the open projects' tasks run here. */
	projects?: { on(): boolean; daemon(folder: string): Promise<Daemon> };
};

/** Cloud scheduled tasks, held by the server (see `scheduledCloud.ts`). */
export interface CloudSchedules {
	/** Whether this person can use them, and the reason when they cannot. */
	availability(): Promise<{ ok: boolean; reason?: string }>;
	list(): Promise<
		Array<{ task: ScheduledTask; runs: ScheduledRun[]; note?: string }>
	>;
	/** One task, without its runs: quicker than `list` for an action on it. */
	find?(id: string): Promise<ScheduledTask | undefined>;
	/** What a finished cloud run's agent said last, from its activity log. */
	answer?(cloudTaskId: string): Promise<string | undefined>;
	save(task: ScheduledTask, input: TaskInput): Promise<ScheduledTask>;
	/** What was chosen for a task's files last time, on this computer. */
	rememberedFiles?(taskId: string): string[] | undefined;
	setEnabled(task: ScheduledTask, enabled: boolean): Promise<void>;
	remove(task: ScheduledTask): Promise<void>;
	/** Runs it now; a run waiting for this computer is started here instead. */
	runNow(task: ScheduledTask): Promise<void>;
	/** Ids of tasks with a run the server could not start without this computer. */
	waitingTaskIds?(): Promise<string[]>;
	/** Starts that run with this person's own sign-ins. */
	startWaiting?(taskId: string): Promise<boolean>;
	/** The sign-ins a task can use, when the server keeps them. */
	signIns?(): Promise<ScheduledTabData["signins"] | undefined>;
	/** Stops one of its runs that is going (or waiting). */
	cancelRun?(task: ScheduledTask, runId: string): Promise<void>;
	/** Turns its link on (a new one each time, given once) or off. */
	setWebhook?(
		task: ScheduledTask,
		on: boolean,
	): Promise<{ url?: string } | undefined>;
}

/** The secrets and sign-ins a form changed, checked; or undefined for none.
 * The server checks them again; this only keeps a malformed message out. */
export function accessChange(value: unknown): AccessChange | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const change: AccessChange = {};
	if (raw.secrets && typeof raw.secrets === "object") {
		const values: Record<string, string> = {};
		for (const [name, secret] of Object.entries(raw.secrets))
			if (typeof secret === "string") values[name] = secret;
		if (Object.keys(values).length) change.secrets = values;
	}
	if (Array.isArray(raw.removeSecrets)) {
		const names = raw.removeSecrets.filter(
			(name): name is string => typeof name === "string",
		);
		if (names.length) change.removeSecrets = names;
	}
	if (Array.isArray(raw.connections)) {
		change.connections = raw.connections
			.filter(
				(item): item is { id: string; default?: unknown; post?: unknown } =>
					Boolean(item) && typeof (item as { id?: unknown }).id === "string",
			)
			.map((item) => ({
				id: item.id,
				...(item.default === true ? { default: true } : {}),
				...(item.post === true ? { post: true } : {}),
			}));
		change.connectionsConsent = raw.connectionsConsent === true;
	}
	return Object.keys(change).length ? change : undefined;
}

const same = (a: string, b: string) => resolve(a) === resolve(b);

/** The open folder a task's folder belongs to: the folder itself, or one it
 * is inside (a worktree under the project, say). Its chats live there. */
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

/** How much a task may do with nobody there to approve things. Read-only asks
 * for nothing because it can change nothing; trusted works in the sandbox. */
export function permissionFor(
	permissions: ScheduledTask["permissions"],
	sandboxAvailable = true,
) {
	if (permissions === "read-only") return "review";
	// A trusted task's commands run in the sandbox. Where this computer has none
	// (macOS and Windows have no supported one), "sandbox" would refuse every
	// command and the task could do nothing; the person chose a task that runs
	// commands with nobody there, so it runs them, and the form says so.
	return sandboxAvailable ? "sandbox" : "unrestricted";
}

export class ScheduledTasksService implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly scheduler: Scheduler;
	private readonly listener: vscode.Disposable;
	private lastError: string | undefined;
	private filesDraft:
		| { key: string; paths: string[]; text: string; problem?: string }
		| undefined;

	private readonly launching = new Set<{
		sessionId: string;
		terminals: Map<string, { status: "completed" | "failed"; reason?: string }>;
	}>();

	constructor(private readonly options: ScheduledServiceOptions) {
		this.scheduler = new Scheduler({
			store: options.store,
			now: options.now,
			// A task with no project is for any window: the runs are claimed in
			// the shared store, so only one window starts each.
			handles: (task) =>
				!task.folder ||
				Boolean(projectOf(options.openFolders(), task.folder)) ||
				this.runsElsewhere(task),
			launch: (task, run) => this.launch(task, run),
			// Not signed in, or the agent still starting: wait, don't fail the run.
			canRun: async () =>
				!(await options.daemon.databricksSignInNeeded().catch(() => false)),
			// A run whose chat is doing nothing long after it started has stopped.
			...(typeof options.daemon.sessionActivity === "function"
				? {
						active: async (sessionId: string) =>
							(
								await (
									this.sessionDaemons.get(sessionId) ?? options.daemon
								).sessionActivity(sessionId)
							).active,
					}
				: {}),
			onEnded: (task, run, then) => {
				void this.tell(task, run, then);
				this.changed.fire();
			},
		});
		// A chat the scheduler started ends: mark its run.
		this.listener = this.watch(options.daemon);
	}

	/** The daemons a task of a project that is not open ran in, by folder. */
	private readonly projectDaemons = new Map<string, Daemon>();
	/** Which daemon holds each chat a run started in one of those. */
	private readonly sessionDaemons = new Map<string, Daemon>();
	private readonly watching = new Map<Daemon, vscode.Disposable>();

	/** Whether a task runs in its project's own daemon from here: the app
	 * layout, a project on this computer that no window here has open. */
	private runsElsewhere(task: Pick<ScheduledTask, "folder">): boolean {
		const folder = task.folder;
		if (!folder || !this.options.projects?.on()) return false;
		if (projectOf(this.options.openFolders(), folder)) return false;
		return isAbsolute(folder) && existsSync(folder);
	}

	/** The daemon a task's chat lives in. `start` false: only one already in
	 * use, so listing tasks never starts a project's HitchQuill. */
	private async daemonFor(
		task: Pick<ScheduledTask, "folder">,
		start = true,
	): Promise<Daemon> {
		if (!this.runsElsewhere(task) || !task.folder) return this.options.daemon;
		const key = resolve(task.folder);
		const known = this.projectDaemons.get(key);
		if (known || !start || !this.options.projects)
			return known ?? this.options.daemon;
		const daemon = await this.options.projects.daemon(key);
		this.projectDaemons.set(key, daemon);
		if (!this.watching.has(daemon))
			this.watching.set(daemon, this.watch(daemon));
		return daemon;
	}

	/** Marks the runs a daemon's chats finish. */
	private watch(daemon: Daemon): vscode.Disposable {
		return daemon.onUpdate((sessionId, runId, event) => {
			if (event.type !== "done" && event.type !== "error") return;
			const terminal = {
				status:
					event.type === "done" ? ("completed" as const) : ("failed" as const),
				reason: event.type === "error" ? errorMessage(event) : undefined,
			};
			let buffered = false;
			for (const pending of this.launching)
				if (pending.sessionId === sessionId) {
					pending.terminals.set(runId, terminal);
					buffered = true;
				}
			if (buffered) return;
			void this.options.store
				.finishBySession(sessionId, terminal.status, terminal.reason, runId)
				.then((run) => {
					if (!run) return;
					if (event.type === "done" && event.usage)
						this.nameWithCost(run, sessionId, event.usage);
					return this.ended(run);
				});
		});
	}

	/** A run in a chat of its own: add what it cost to the chat's name. */
	private nameWithCost(
		run: ScheduledRun,
		sessionId: string,
		usage: Parameters<typeof priceRun>[0],
	): void {
		void this.options.store
			.list()
			.then(({ tasks }) => {
				const task = tasks.find((entry) => entry.id === run.taskId);
				if (!task || task.chatMode === "existing") return;
				const cost = priceRun(usage, undefined, run.startedAt).usd;
				return (
					this.sessionDaemons.get(sessionId) ?? this.options.daemon
				).renameSession(
					sessionId,
					runChatTitle(task.name, run.startedAt, cost),
				);
			})
			.catch(() => undefined);
	}

	/** When this window started watching cloud runs: runs that finished
	 * before it are not told about (they were, or are old news). */
	private readonly watchingSince = new Date(Date.now() - 10 * 60_000);

	/** Tells the person about cloud runs that finished since the last look,
	 * once across windows. */
	private async tellCloudRuns(
		rows: Awaited<ReturnType<CloudSchedules["list"]>>,
		chosen: Record<string, CloudChatChoice>,
	): Promise<void> {
		if (!this.options.notify) return;
		const since = this.watchingSince.toISOString();
		for (const row of rows) {
			const task: ScheduledTask = {
				...row.task,
				...(chosen[row.task.id]?.notify
					? { notify: chosen[row.task.id]?.notify }
					: {}),
			};
			const done = row.runs.filter(
				(run) =>
					(run.status === "completed" || run.status === "failed") &&
					(run.finishedAt ?? run.startedAt) >= since,
			);
			for (const run of done) {
				if (!(await this.options.store.claimDelivery(`notify:${run.id}`)))
					continue;
				const previous = row.runs.find(
					(entry) =>
						entry.id !== run.id &&
						entry.status === "completed" &&
						entry.startedAt < run.startedAt,
				);
				const paused =
					run.status === "failed" && !task.enabled && task.pausedReason
						? "paused"
						: undefined;
				await this.tell(task, run, paused, previous);
			}
		}
	}

	/** A run on this computer finished: a failure may pause the task, and the
	 * person is told as the task asks. */
	private async ended(run: ScheduledRun): Promise<void> {
		const { tasks } = await this.options.store.list();
		const task = tasks.find((entry) => entry.id === run.taskId);
		if (task) {
			const then =
				run.status === "failed"
					? await this.options.store.afterFailure(task.id, run, false)
					: undefined;
			await this.tell(task, run, then).catch(() => undefined);
		}
		this.changed.fire();
	}

	/** Tells the person about a finished run, as the task asks: failures (the
	 * default), every run, only a new answer, or never. A pause always is. */
	private async tell(
		task: ScheduledTask,
		run: ScheduledRun,
		then?: "paused" | "retry",
		previous?: ScheduledRun,
	): Promise<void> {
		const notify = this.options.notify;
		if (!notify) return;
		const when = task.notify ?? "failures";
		const failed = run.status === "failed";
		if (run.status !== "completed" && !failed) return;
		if (when === "never" && then !== "paused") return;
		if (!failed && when === "failures") return;
		let message: string;
		if (failed) {
			message = `"${task.name}" failed${run.reason ? `: ${run.reason}` : "."}`;
			if (then === "paused")
				message += ` It paused itself after ${FAILURES_BEFORE_PAUSE} failed runs in a row.`;
			else if (then === "retry") message += " It will try again in 5 minutes.";
		} else if (when === "changes") {
			const answer = await this.resultOf(task, run);
			const before = previous ?? (await this.previousFinished(task, run));
			const earlier = before ? await this.resultOf(task, before) : undefined;
			if (!answer || answer === earlier) return;
			message = `"${task.name}" has something new.`;
		} else message = `"${task.name}" finished.`;
		const actions: RunNote["actions"] = [];
		if (run.sessionId)
			actions.push({
				label: "Open chat",
				run: () =>
					void vscode.commands.executeCommand(
						"hitchquill.openSession",
						run.sessionId,
					),
			});
		else if (run.cloudTaskId && this.options.openCloudRun)
			actions.push({
				label: "See the run",
				run: () =>
					void this.options.openCloudRun?.(
						run.cloudTaskId as string,
						task.name,
					),
			});
		if (this.options.showTask)
			actions.push({
				label: "Open task",
				run: () => this.options.showTask?.(task.id),
			});
		notify({ message, warn: failed, actions });
	}

	/** The run before this one that finished, for a task on this computer. */
	private async previousFinished(
		task: ScheduledTask,
		run: ScheduledRun,
	): Promise<ScheduledRun | undefined> {
		const { runs } = await this.options.store.list();
		return runsOf(runs, task.id).find(
			(entry) =>
				entry.id !== run.id &&
				entry.status === "completed" &&
				entry.startedAt < run.startedAt,
		);
	}

	private deliveryTimer: ReturnType<typeof setInterval> | undefined;
	private delivering: Promise<void> | undefined;

	private wake: vscode.Disposable | undefined;

	start(): void {
		this.scheduler.start();
		// After sleep the next look may be up to 30 s away; look as soon as the
		// window is used again.
		this.wake = this.options.onWake?.(() => void this.scheduler.tick());
		// Finished cloud runs are brought into their chats while HitchQuill is open;
		// one that finished while it was closed comes in at the first look.
		if (this.options.cloud) {
			const look = () => void this.deliverCloudResults();
			setTimeout(look, 15_000).unref?.();
			this.deliveryTimer = setInterval(look, DELIVERY_EVERY_MS);
			this.deliveryTimer.unref?.();
		}
	}

	dispose(): void {
		this.scheduler.stop();
		this.wake?.dispose();
		if (this.deliveryTimer) clearInterval(this.deliveryTimer);
		this.listener.dispose();
		for (const watch of this.watching.values()) watch.dispose();
		this.changed.dispose();
	}

	/** Cloud tasks with where their results go on this computer. A task with
	 * no choice made here (made elsewhere, or before results could go to a
	 * chat) keeps them in the Library. */
	private async withCloudChats<
		T extends { task: ScheduledTask; runs: ScheduledRun[]; note?: string },
	>(rows: T[]): Promise<T[]> {
		if (!rows.length) return rows;
		const chosen = await this.options.store.cloudChats().catch(() => ({}));
		return rows.map((row) => {
			const choice = (chosen as Record<string, CloudChatChoice>)[row.task.id];
			return {
				...row,
				task: {
					...row.task,
					chatMode: choice?.chatMode ?? "none",
					...(choice?.chatId ? { chatId: choice.chatId } : {}),
					...(choice?.filingFolderId
						? { filingFolderId: choice.filingFolderId }
						: {}),
				},
			};
		});
	}

	/**
	 * Brings each finished cloud run's result into the chat its task names:
	 * a new chat for the run, or the one chat it was pointed at. The chat's
	 * agent is told what the run did (its answer, its branch and merge request,
	 * the files it saved, the pages it published) and shows the person, who
	 * can then ask about it there. Each run comes once, across windows, and
	 * only runs that finished after the choice was made.
	 */
	async deliverCloudResults(): Promise<void> {
		if (this.delivering) return this.delivering;
		this.delivering = (async () => {
			const cloud = this.options.cloud;
			if (!cloud) return;
			const chosen = await this.options.store.cloudChats().catch(() => ({}));
			const wanted = Object.entries(
				chosen as Record<string, CloudChatChoice>,
			).filter(([, choice]) => choice.chatMode !== "none");
			if (!wanted.length && !this.options.notify) return;
			let rows: Awaited<ReturnType<CloudSchedules["list"]>>;
			try {
				if (!(await cloud.availability()).ok) return;
				rows = await cloud.list();
			} catch {
				return;
			}
			await this.tellCloudRuns(
				rows,
				chosen as Record<string, CloudChatChoice>,
			).catch(() => undefined);
			for (const [taskId, choice] of wanted) {
				const row = rows.find((entry) => entry.task.id === taskId);
				if (!row) continue;
				// Each window's chats live in its own project. A window with the
				// task's project open brings its results in; another one does
				// only once they have waited a while, so a result still arrives
				// when that project is open nowhere.
				const here = this.inThisWindow(row.task);
				// A developer's window never brings in another project's results.
				if (!here && this.windowOnly()) continue;
				const at = (this.options.now ?? (() => new Date()))().getTime();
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
				// Every run waiting goes in together: one that finished while
				// HitchQuill was closed does not make a chat of its own, so a task
				// that ran all night arrives as one catch-up chat.
				const due: ScheduledRun[] = [];
				for (const run of finished) {
					if (
						!here &&
						at - Date.parse(run.finishedAt ?? run.startedAt) <
							ELSEWHERE_DELIVERY_WAIT_MS
					)
						continue;
					if (await this.options.store.claimDelivery(run.id)) due.push(run);
				}
				if (!due.length) continue;
				try {
					await this.deliver(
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
					// A result that arrived answers an earlier failure for this task.
					if (this.lastError?.startsWith(deliveryErrorPrefix(row.task.name))) {
						this.lastError = undefined;
						this.changed.fire();
					}
				} catch (error) {
					// Let the next poll try these runs again once it can work.
					await Promise.all(
						due.map((run) =>
							this.options.store.releaseDelivery(run.id).catch(() => undefined),
						),
					);
					this.lastError = `${deliveryErrorPrefix(row.task.name)} ${
						error instanceof Error ? error.message : String(error)
					}`;
					this.changed.fire();
				}
			}
		})().finally(() => {
			this.delivering = undefined;
		});
		return this.delivering;
	}

	/**
	 * The chat a run goes to. `reuse` is true when it goes to a chat that
	 * already exists. An "Always one chat" task with no chat yet, or whose chat
	 * was deleted, starts one, which `keep` then makes its chat for later runs.
	 */
	private async chatFor(
		task: ScheduledTask,
		daemon: Daemon = this.options.daemon,
	): Promise<{ sessionId: string; reuse: boolean; keep: boolean }> {
		if (task.chatMode !== "existing")
			return { sessionId: randomUUID(), reuse: false, keep: false };
		if (
			task.chatId &&
			(await daemon.getSession(task.chatId).catch(() => undefined))
		)
			return { sessionId: task.chatId, reuse: true, keep: false };
		return { sessionId: randomUUID(), reuse: false, keep: true };
	}

	/** Brings cloud runs' results into their task's chat: one run as itself,
	 * several (oldest first) as one catch-up. Returns the chat. */
	private async deliver(
		task: ScheduledTask,
		runs: ScheduledRun[],
	): Promise<string> {
		// The task's own project HitchQuill keeps its chats, as a run on this
		// computer does: never the window's, which with no folder is Personal.
		const daemon = await this.daemonFor(task);
		const chat = await this.chatFor(task, daemon);
		const existing = chat.reuse;
		const sessionId = chat.sessionId;
		const first = runs[0] as ScheduledRun;
		const last = runs[runs.length - 1] as ScheduledRun;
		// The newest reports are read whole; older runs show as a line each.
		const answers = new Map<string, string | undefined>();
		for (const run of runs.slice(-CATCH_UP_ANSWERS))
			answers.set(
				run.id,
				await this.cloudResultOf(run, Number.POSITIVE_INFINITY),
			);
		const text =
			runs.length === 1
				? deliveryPrompt(task, first, answers.get(first.id))
				: catchUpPrompt(task, runs, answers);
		const project = projectOf(this.options.openFolders(), task.folder);
		const open = Boolean(project);
		if (daemon !== this.options.daemon)
			this.sessionDaemons.set(sessionId, daemon);
		await daemon.prompt(
			sessionId,
			text,
			[],
			task.model,
			// It only shows what the run did: it looks, and changes nothing.
			"ask",
			true,
			undefined,
			runs.length === 1
				? `delivery-${first.id}`
				: `delivery-${first.id}-${last.id}`,
			undefined,
			"review",
			undefined,
			undefined,
			existing ? "after_run" : undefined,
			undefined,
			undefined,
			// A new chat works in the task's project when it is open here, and
			// otherwise in the task's own folder.
			!existing && !open ? this.scheduledFolder(task) : undefined,
		);
		if (!existing) {
			void daemon
				.renameSession(
					sessionId,
					runs.length === 1
						? task.chatMode === "existing"
							? `Scheduled: ${task.name}`
							: runChatTitle(
									task.name,
									first.startedAt,
									first.costMicros ? first.costMicros / 1_000_000 : undefined,
								)
						: `Scheduled: ${task.name} (${runs.length} runs)`,
				)
				.catch(() => undefined);
			// Filed in the project the chat lives in (a worktree's chats are its
			// project's), or the task's own folder when no window has it open.
			(this.options.fileChat ?? defaultFileChat)(
				project ? { ...task, folder: project } : task,
				sessionId,
			);
		}
		if (chat.keep) await this.options.store.setChatFor(task.id, sessionId);
		return sessionId;
	}

	/** Starts a task's chat. */
	private async launch(
		task: ScheduledTask,
		run: ScheduledRun,
	): Promise<{ sessionId: string; runId?: string }> {
		// A project no window has open: its own HitchQuill runs the chat, in
		// the project, as a window with it open would.
		const daemon = await this.daemonFor(task);
		const chat = await this.chatFor(task, daemon);
		const existing = chat.reuse;
		const sessionId = chat.sessionId;
		const sandbox = await this.sandboxAvailable();
		// The daemon run ID differs from the client message ID. Buffer terminal
		// events until prompt returns that ID, without finishing unrelated turns
		// in an existing chat.
		const pending = {
			sessionId,
			terminals: new Map<
				string,
				{
					status: "completed" | "failed";
					reason?: string;
				}
			>(),
		};
		this.launching.add(pending);
		if (daemon !== this.options.daemon)
			this.sessionDaemons.set(sessionId, daemon);
		let started: Awaited<ReturnType<Daemon["prompt"]>>;
		try {
			started = await daemon.prompt(
				sessionId,
				task.prompt,
				[],
				task.model,
				modeFor(task.permissions),
				// Nobody is there: it may run while the Mac is otherwise idle.
				true,
				undefined,
				run.id,
				(task.effort as ReasoningEffort | undefined) || undefined,
				permissionFor(task.permissions, sandbox),
				undefined,
				undefined,
				// A chat that is busy takes this after what it is doing, never as a
				// steer or a side question.
				existing ? "after_run" : undefined,
				undefined,
				undefined,
				// A task with no project works in a folder of its own, not wherever
				// this window happens to be.
				!existing && !task.folder ? this.scheduledFolder(task) : undefined,
				// Prompt cache lifetime and work location: the defaults.
				undefined,
				undefined,
				task.place === "computer" && task.postMessages === true,
			);
			await this.options.store.updateRun(run.id, {
				sessionId,
				runId: started.runId,
			});
		} finally {
			this.launching.delete(pending);
			// Also flush older scheduled turns if this dispatch itself failed.
			for (const [runId, terminal] of pending.terminals)
				await this.options.store.finishBySession(
					sessionId,
					terminal.status,
					terminal.reason,
					runId,
				);
		}
		if (!existing) {
			// Name the chat for the task so it can be found in History, and file it.
			void daemon
				.renameSession(
					sessionId,
					task.chatMode === "existing"
						? `Scheduled: ${task.name}`
						: runChatTitle(task.name, run.startedAt),
				)
				.catch(() => undefined);
			// Filed in the project the chat lives in (a worktree's chats are its
			// project's).
			const project = projectOf(this.options.openFolders(), task.folder);
			(this.options.fileChat ?? defaultFileChat)(
				project ? { ...task, folder: project } : task,
				sessionId,
			);
		}
		if (chat.keep) await this.options.store.setChatFor(task.id, sessionId);
		this.changed.fire();
		return { sessionId, runId: started.runId };
	}

	/** Where a task with no project works: its own folder under
	 * ~/.hitchquill/scheduled, the same one every run, so what a run leaves for the
	 * next stays. Made on first use, readable by the person only. */
	private scheduledFolder(task: ScheduledTask): string {
		const slug =
			task.name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 40)
				.replace(/-+$/g, "") || "task";
		const folder = join(
			this.options.scheduledHome?.() ??
				join(homedir(), ".hitchquill", "scheduled"),
			`${slug}-${task.id.slice(0, 8)}`,
		);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		return folder;
	}

	/** Whether this computer has a sandbox to run a task's commands in. Not
	 * knowing counts as having one: the task then fails closed, as before. */
	private async sandboxAvailable(): Promise<boolean> {
		try {
			return (await this.options.daemon.getCommandPolicy()).sandbox.available;
		} catch {
			return true;
		}
	}

	/** Whether this window keeps to its own projects' tasks. */
	private windowOnly(): boolean {
		const value = this.options.windowOnly;
		return typeof value === "function" ? value() : value === true;
	}

	/** Whether a task belongs here: it has no project, or its project is open. */
	private inThisWindow(task: Pick<ScheduledTask, "folder">): boolean {
		return (
			!task.folder ||
			Boolean(projectOf(this.options.openFolders(), task.folder))
		);
	}

	/** Everything the Scheduled tab shows. */
	/** `everyWindow`: every project's tasks, even where a developer's window
	 * shows its own only (Headquarters' other cities). */
	async snapshot(
		options: { everyWindow?: boolean } = {},
	): Promise<ScheduledTabData> {
		const now = (this.options.now ?? (() => new Date()))();
		const { tasks, runs } = await this.options.store.list();
		let cloudRows: Awaited<ReturnType<CloudSchedules["list"]>> = [];
		let canCloud = false;
		let signins: ScheduledTabData["signins"];
		let cloudUnavailable: string | undefined =
			"Cloud tasks are not available here.";
		let error = this.lastError;
		if (this.options.cloud) {
			try {
				const availability = await this.options.cloud.availability();
				canCloud = availability.ok;
				cloudUnavailable = availability.ok ? undefined : availability.reason;
				if (availability.ok) {
					cloudRows = await this.options.cloud.list();
					signins = await this.options.cloud.signIns?.().catch(() => undefined);
				}
			} catch (cause) {
				canCloud = false;
				cloudUnavailable = "HitchQuill could not reach the server.";
				const reason = cause instanceof Error ? cause.message : String(cause);
				// A network failure says what it means, not "fetch failed".
				error ??= `Cloud tasks could not be loaded: ${
					/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network|socket/i.test(
						reason,
					)
						? "HitchQuill could not reach the server. Tasks on this computer still run."
						: reason
				}`;
			}
		}
		const rows: Array<{
			task: ScheduledTask;
			runs: ScheduledRun[];
			note?: string;
		}> = [
			...tasks
				.filter((task) => task.place === "computer")
				.map((task) => ({ task, runs: runsOf(runs, task.id) })),
			...(await this.withCloudChats(cloudRows)),
		].filter(
			({ task }) =>
				!this.windowOnly() ||
				options.everyWindow === true ||
				this.inThisWindow(task),
		);
		const listed = (await this.options.models?.().catch(() => [])) ?? [];
		const models = listed.map((item) =>
			typeof item === "string" ? item : item.id,
		);
		const modelEfforts: Record<string, string[]> = {};
		for (const item of listed)
			if (typeof item !== "string" && item.effortLevels?.length)
				modelEfforts[item.id] = item.effortLevels;
		const results = new Map<string, string>();
		await Promise.all(
			rows.map(async ({ task, runs: own }) => {
				const text = await this.resultOf(task, own[0]);
				if (text) results.set(task.id, text);
			}),
		);
		const chats = await this.recentChats();
		const chatTitles = new Map(chats.map((chat) => [chat.id, chat.title]));
		return {
			tasks: rows.map(({ task, runs: own, note }) => {
				const summary = taskSummary(task, own, now);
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
							? repositoryName(task.folder)
							: basename(task.folder),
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
						? {
								chatTitle: chatTitles.get(task.chatId) ?? "A chat that is gone",
							}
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
					runs: own.slice(0, 10),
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
					...(typeof task.costMicros30d === "number"
						? { costMicros30d: task.costMicros30d }
						: {}),
					...(task.retryAt && task.enabled ? { retryAt: task.retryAt } : {}),
					...(this.notRunning(task, now)
						? { notice: this.notRunning(task, now) }
						: {}),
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
			folders: this.options
				.openFolders()
				.map((path) => ({ path, name: basename(path) })),
			chats,
			chatFolders: this.options.openFolders().map((project) => {
				const layout = readChatFolders(project);
				return {
					project,
					hasSchedulingFolder: Boolean(schedulingRoot(layout)),
					folders: filingChoices(layout),
				};
			}),
			models,
			modelEfforts,
			...(error ? { error } : {}),
		};
	}

	/** Why a task on this computer is not running, when the reason is that no
	 * HitchQuill window has its project open: a run was due and none started it. */
	private notRunning(task: ScheduledTask, now: Date): string | undefined {
		if (task.place !== "computer" || !task.enabled || !task.folder)
			return undefined;
		if (projectOf(this.options.openFolders(), task.folder)) return undefined;
		if (this.runsElsewhere(task)) return undefined;
		// A run was due over two minutes ago and no window took it.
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
		return `Not running: its project, ${basename(task.folder)}, is not open in HitchQuill. Tasks on this computer run only in a window with their project open.`;
	}

	private takeTemplate(): { template?: TaskTemplate } {
		const template = this.template;
		this.template = undefined;
		return template ? { template } : {};
	}

	private readonly resultCache = new Map<string, string | undefined>();

	/** A finished cloud run's answer, read once (a run's log does not change
	 * after it ends). A log that cannot be read leaves the line it has. */
	private async cloudResultOf(
		run: ScheduledRun,
		limit = RESULT_CHARS,
	): Promise<string | undefined> {
		const answerOf = this.options.cloud?.answer?.bind(this.options.cloud);
		if (
			!answerOf ||
			!run.cloudTaskId ||
			(run.status !== "completed" && run.status !== "failed")
		)
			return run.result;
		const key = `cloud:${run.id}:${run.status}:${limit}`;
		let answer: string | undefined;
		if (this.resultCache.has(key)) answer = this.resultCache.get(key);
		else {
			try {
				const text = await answerOf(run.cloudTaskId);
				answer = text ? clipText(text, limit) : undefined;
			} catch {
				return run.result;
			}
			if (this.resultCache.size > 60)
				this.resultCache.delete(this.resultCache.keys().next().value as string);
			this.resultCache.set(key, answer);
		}
		if (answer && run.result) return `${answer}\n\n${run.result}`;
		return answer ?? run.result;
	}

	/**
	 * What a task's latest run answered: the last reply in its chat for that
	 * run, the first part of it. A chat that holds many runs is matched by the
	 * run's id, so an older run's answer is never shown as the latest. A cloud
	 * run has no chat: its answer is the end of its activity log, with where
	 * its changes went (when it made any) after it.
	 */
	private async resultOf(
		task: ScheduledTask,
		run: ScheduledRun | undefined,
	): Promise<string | undefined> {
		if (!run) return undefined;
		if (task.place === "cloud") return this.cloudResultOf(run);
		if (run.result) return run.result;
		if (task.place !== "computer" || !run.sessionId) return undefined;
		if (run.status === "skipped" || run.status === "waiting") return undefined;
		if (task.chatMode === "existing" && !run.runId) return undefined;
		const key = `${run.id}:${run.status}`;
		if (run.status !== "running" && this.resultCache.has(key))
			return this.resultCache.get(key);
		let text: string | undefined;
		try {
			const session = await (
				this.sessionDaemons.get(run.sessionId) ??
				(await this.daemonFor(task, false))
			).getSession(run.sessionId);
			const replies = (session?.messages ?? []).filter(
				(message) =>
					message.role === "assistant" &&
					message.content.trim() &&
					(!run.runId || message.runId === run.runId),
			);
			const last = replies.at(-1)?.content.trim();
			text = last ? clipText(last, RESULT_CHARS) : undefined;
		} catch {
			text = undefined;
		}
		if (run.status !== "running") {
			if (this.resultCache.size > 60)
				this.resultCache.delete(this.resultCache.keys().next().value as string);
			this.resultCache.set(key, text);
		}
		return text;
	}

	/** The person picks the files a cloud task needs, in the form. Nothing is
	 * read or sent: what is chosen is described, and sent when the task is
	 * saved, after the list is shown. */
	async chooseFiles(key: string, startAt?: string): Promise<void> {
		const files = this.options.files;
		if (!files) return;
		const paths = await files.pick(startAt);
		if (!paths?.length) return;
		const described = await files.summarize(paths);
		this.filesDraft = { key, paths, ...described };
		this.changed.fire();
	}

	/** Drops files chosen in the form (it was closed, or they were removed). */
	clearFiles(): void {
		if (!this.filesDraft) return;
		this.filesDraft = undefined;
		this.changed.fire();
	}

	/** What a cloud task keeps on the server, in words, from what was chosen
	 * for it on this computer. */
	private filesText(task: ScheduledTask): string {
		const paths = this.options.cloud?.rememberedFiles?.(task.id);
		return paths?.length
			? `Kept with this task: ${paths
					.slice(0, 3)
					.map((path) => basename(path))
					.join(
						", ",
					)}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`
			: "Files are kept with this task";
	}

	/** Makes the "Scheduled tasks" folder in a project, if it has none. */
	async createSchedulingFolder(project: string): Promise<void> {
		if (!this.options.openFolders().some((folder) => same(folder, project)))
			return;
		if (!schedulingRoot(readChatFolders(project)))
			createChatFolder(project, "Scheduled tasks");
		this.changed.fire();
	}

	/** Recent chats a task can be pointed at. */
	private async recentChats(): Promise<Array<{ id: string; title: string }>> {
		try {
			// Ids and titles only: the full list carries every transcript.
			const sessions = await this.options.daemon.listSessionSummaries({
				limit: 100,
			});
			return sessions.map((session) => ({
				id: session.id,
				title: session.title || "Untitled chat",
			}));
		} catch {
			return [];
		}
	}

	/** Saves a task from the screen. Returns an error to show, if any. */
	async save(form: ScheduledForm): Promise<string | undefined> {
		this.lastError = undefined;
		try {
			const input = this.input(form);
			if (input.place === "cloud") {
				if (form.files === "chosen") {
					const draft = this.filesDraft;
					if (!draft || draft.key !== (form.id ?? "new"))
						throw new ScheduledTaskError("Choose the files again.");
					if (draft.problem) throw new ScheduledTaskError(draft.problem);
					input.files = { paths: draft.paths };
				} else if (form.files === "keep") input.files = "keep";
			}
			// The same checks whether it is kept here or on the server, so the
			// messages are the same and nothing slips through to either.
			validateTaskInput(input);
			// A task that may change things is only made so on purpose.
			const existing = form.id
				? (await this.options.store.list()).tasks.find(
						(task) => task.id === form.id,
					)
				: undefined;
			const cloudExisting = form.id ? await this.cloudTask(form.id) : undefined;
			const before = existing ?? cloudExisting;
			if (
				input.permissions === "trusted" &&
				before?.permissions !== "trusted" &&
				!(await this.confirmTrusted(input.name))
			)
				return "Not saved: the task stays read-only until you allow changes.";
			if (
				input.postMessages === true &&
				before?.postMessages !== true &&
				!(await this.confirmPosting(input.name))
			)
				return "Not saved: the task cannot post messages until you approve it.";
			// The folder suggested for its chats is made now, once the save is
			// going ahead, in the project it runs in (when that is open here).
			const filingProject = projectOf(this.options.openFolders(), input.folder);
			if (
				form.fileInNewFolder === true &&
				input.chatMode !== "none" &&
				filingProject
			) {
				try {
					input.filingFolderId = ensureTaskFolder(filingProject, input.name);
				} catch {
					// A folder file that cannot be written leaves the chats unfiled.
				}
			}
			let savedId: string | undefined;
			// A new task can be made paused (from a chat); an edit keeps its state.
			const paused = form.enabled === false && !form.id;
			if (input.place === "cloud") {
				const cloud = this.options.cloud;
				if (!cloud)
					throw new ScheduledTaskError("Cloud tasks are not available.");
				const availability = await cloud.availability();
				if (!availability.ok)
					throw new ScheduledTaskError(
						availability.reason ?? "Cloud tasks are not available.",
					);
				const base: ScheduledTask = cloudExisting ?? this.draft(input, form.id);
				const saved = await cloud.save(base, input);
				savedId = saved.id;
				if (paused) await cloud.setEnabled(saved, false);
				// Where its results go is this computer's to know (chats are kept
				// here); the server keeps the task.
				await this.options.store.setCloudChat(saved.id, {
					chatMode: input.chatMode ?? "new",
					...(input.chatId ? { chatId: input.chatId } : {}),
					...(input.filingFolderId
						? { filingFolderId: input.filingFolderId }
						: {}),
					...(input.notify ? { notify: input.notify } : {}),
				});
				// A link that starts it: made when first turned on, and shown once.
				const wasOn = cloudExisting?.webhook === true;
				if (input.webhook === true && !wasOn)
					await this.showWebhook(saved, true);
				else if (input.webhook !== true && wasOn)
					await cloud.setWebhook?.(saved, false);
				if (existing && existing.place === "computer" && form.id) {
					try {
						await this.options.store.remove(form.id);
					} catch (error) {
						if (!cloudExisting) await cloud.remove(saved);
						throw error;
					}
				}
				this.filesDraft = undefined;
			} else if (form.id && cloudExisting) {
				// Keep one paused destination until cloud removal is confirmed. A
				// lost DELETE response must never cause the sole local copy to be
				// rolled back; retaining the ID also makes a retry reuse that copy.
				const saved = existing
					? await this.options.store.update(form.id, {
							...input,
							enabled: false,
						})
					: await this.options.store.create(
							{ ...input, enabled: false },
							form.id,
						);
				try {
					await this.options.cloud?.remove(cloudExisting);
				} catch (error) {
					throw new ScheduledTaskError(
						`A paused copy is saved on this computer, but cloud removal could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				await this.options.store.setEnabled(saved.id, cloudExisting.enabled);
				await this.options.store.setCloudChat(saved.id, undefined);
				savedId = saved.id;
			} else if (form.id && existing) {
				savedId = (await this.options.store.update(form.id, input)).id;
			} else {
				savedId = (
					await this.options.store.create({
						...input,
						...(paused ? { enabled: false } : {}),
					})
				).id;
			}
			this.changed.fire();
			// "Save and run now": the first run starts at once, to see it work.
			if (form.runAfterSave === true && savedId && !paused) {
				try {
					await this.runNow(savedId);
				} catch (error) {
					this.lastError = `Saved, but it could not start: ${
						error instanceof Error ? error.message : String(error)
					}`;
					this.changed.fire();
				}
			}
			return undefined;
		} catch (error) {
			this.lastError =
				error instanceof Error ? error.message : "The task could not be saved.";
			this.changed.fire();
			return this.lastError;
		}
	}

	/**
	 * Tells the person once, when HitchQuill opens, about cloud runs that were due
	 * while this computer was off and the server could not start without their
	 * own sign-ins. Starting one is their choice: it opens the browser to sign in.
	 */
	async offerWaiting(): Promise<void> {
		const cloud = this.options.cloud;
		if (!cloud?.waitingTaskIds || !cloud.startWaiting) return;
		let ids: string[];
		try {
			ids = await cloud.waitingTaskIds();
		} catch {
			return;
		}
		if (ids.length === 0) return;
		const rows = await cloud.list().catch(() => []);
		const names = ids
			.map((id) => rows.find((row) => row.task.id === id)?.task.name)
			.filter((name): name is string => Boolean(name));
		const what =
			names.length === 1
				? `The cloud task "${names[0]}" was due while your computer was off.`
				: `${ids.length} cloud tasks were due while your computer was off.`;
		const answer = await vscode.window.showInformationMessage(
			`${what} Start ${ids.length === 1 ? "it" : "them"} now?`,
			"Start now",
			"Not now",
		);
		if (answer !== "Start now") return;
		for (const id of ids) {
			try {
				await cloud.startWaiting(id);
			} catch (error) {
				this.lastError = error instanceof Error ? error.message : String(error);
			}
		}
		this.changed.fire();
	}

	/** Stops the task's run that is going: the chat's turn on this computer,
	 * or the run on the server. */
	async stop(id: string): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(id);
		if (cloud) {
			const row = (await this.options.cloud?.list())?.find(
				(entry) => entry.task.id === id,
			);
			const going = row?.runs.find(
				(run) => run.status === "running" || run.status === "waiting",
			);
			if (!going) throw new ScheduledTaskError("Nothing of it is running.");
			if (!this.options.cloud?.cancelRun)
				throw new ScheduledTaskError("This server cannot stop a run.");
			await this.options.cloud.cancelRun(cloud, going.id);
		} else {
			const { runs } = await this.options.store.list();
			const going = runsOf(runs, id).find((run) => run.status === "running");
			if (!going) throw new ScheduledTaskError("Nothing of it is running.");
			if (going.sessionId) {
				const { tasks } = await this.options.store.list();
				const task = tasks.find((entry) => entry.id === id);
				const daemon =
					this.sessionDaemons.get(going.sessionId) ??
					(task
						? await this.daemonFor(task).catch(() => undefined)
						: undefined) ??
					this.options.daemon;
				await daemon.cancel(going.sessionId).catch(() => false);
			}
			await this.options.store.updateRun(going.id, {
				status: "failed",
				reason: "Stopped.",
				finishedAt: (this.options.now ?? (() => new Date()))().toISOString(),
			});
		}
		this.changed.fire();
	}

	/** Makes a new link for a cloud task and shows it, once, to copy. The old
	 * link stops working. */
	async showWebhook(task: ScheduledTask, on = true): Promise<void> {
		const cloud = this.options.cloud;
		if (!cloud?.setWebhook)
			throw new ScheduledTaskError(
				"This server cannot start tasks from a link.",
			);
		const made = await cloud.setWebhook(task, on);
		if (!made?.url) return;
		await this.options.clipboard?.writeText(made.url);
		void vscode.window
			.showInformationMessage(
				task.webhookFilter === "gitlab-merge-request-opened"
					? `The link for "${task.name}" is copied. In GitLab, open the project's Settings → Webhooks, paste it, and tick Merge request events. It is shown only now; keep it private.`
					: `The private link for "${task.name}" is copied. Give it to the tool that should start the task (a Slack workflow, a script). It is shown only now; keep it private, like a password.`,
				"Copy again",
			)
			.then((answer) => {
				if (answer === "Copy again")
					void this.options.clipboard?.writeText(made.url as string);
			});
	}

	/** A new link for a task that has one (the old one stops working). */
	async newWebhook(id: string): Promise<void> {
		const cloud = await this.cloudTask(id);
		if (!cloud) throw new ScheduledTaskError("Only cloud tasks have a link.");
		await this.showWebhook(cloud, true);
		this.changed.fire();
	}

	/** Copies a task as a template someone else can paste into the form:
	 * what it does and when, never its chats, files, secrets or sign-ins. */
	async copyTemplate(id: string): Promise<void> {
		const cloud = await this.cloudTask(id);
		const task =
			cloud ??
			(await this.options.store.list()).tasks.find((entry) => entry.id === id);
		if (!task) throw new ScheduledTaskError("That task no longer exists.");
		await this.options.clipboard?.writeText(templateText(task));
		void vscode.window.showInformationMessage(
			`"${task.name}" is copied as a template. Anyone can paste it into a new scheduled task.`,
		);
	}

	/** The template on the clipboard, as the form's fields, for the screen. */
	async pasteTemplate(): Promise<void> {
		const text = (await this.options.clipboard?.readText()) ?? "";
		const template = parseTemplate(text);
		if (!template) {
			this.lastError =
				"The clipboard has no scheduled task template. Copy one from a task's menu first.";
			this.template = undefined;
		} else {
			this.lastError = undefined;
			this.template = template;
		}
		this.changed.fire();
	}

	/** A pasted template, sent to the screen once. */
	private template: TaskTemplate | undefined;

	async runNow(id: string): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(id);
		if (cloud) {
			await this.options.cloud?.runNow(cloud);
		} else {
			await this.scheduler.runNow(id);
		}
		this.changed.fire();
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		this.lastError = undefined;
		const cloud = await this.cloudTask(id);
		if (cloud) await this.options.cloud?.setEnabled(cloud, enabled);
		else await this.options.store.setEnabled(id, enabled);
		this.changed.fire();
	}

	/**
	 * Deletes a task. `confirmed`: the person already agreed elsewhere (the
	 * chat's approval), so the tab's own confirmation is not shown again.
	 */
	async remove(
		id: string,
		options: { confirmed?: boolean } = {},
	): Promise<void> {
		const cloud = await this.cloudTask(id);
		const local = (await this.options.store.list()).tasks.find(
			(task) => task.id === id,
		);
		const task = cloud ?? local;
		if (!task) return;
		const answer = options.confirmed
			? "Delete"
			: await showModalWarning(
					`Delete "${task.name}"?`,
					{
						modal: true,
						detail: "It stops running and its run history is removed.",
					},
					"Delete",
				);
		if (answer !== "Delete") return;
		if (cloud) {
			await this.options.cloud?.remove(cloud);
			await this.options.store.setCloudChat(id, undefined);
		} else await this.options.store.remove(id);
		this.changed.fire();
	}

	/** The screen's form as a task's fields, checked. */
	private input(form: ScheduledForm): TaskInput {
		const text = (value: unknown) => (typeof value === "string" ? value : "");
		const schedule = parseSchedule(form.schedule);
		if (!schedule.ok) throw new ScheduledTaskError(schedule.error);
		if (!isValidTimezone(schedule.schedule.timezone))
			throw new ScheduledTaskError(
				"The time zone is not one HitchQuill knows.",
			);
		return {
			name: text(form.name),
			prompt: text(form.prompt),
			folder: text(form.folder),
			place: form.place === "cloud" ? "cloud" : "computer",
			schedule: schedule.schedule,
			permissions: form.permissions === "trusted" ? "trusted" : "read-only",
			...(form.postMessages === true && form.place !== "cloud"
				? { postMessages: true }
				: {}),
			...(text(form.model).trim() ? { model: text(form.model).trim() } : {}),
			...(text(form.effort).trim() ? { effort: text(form.effort).trim() } : {}),
			chatMode:
				form.chatMode === "existing"
					? "existing"
					: form.chatMode === "none" && form.place === "cloud"
						? "none"
						: "new",
			...(text(form.chatId).trim() ? { chatId: text(form.chatId).trim() } : {}),
			...(text(form.filingFolderId).trim()
				? { filingFolderId: text(form.filingFolderId).trim() }
				: {}),
			...(form.place === "cloud" && accessChange(form.access)
				? { access: accessChange(form.access) as AccessChange }
				: {}),
			...(typeof form.notify === "string" &&
			NOTIFY_CHOICES.includes(form.notify as NotifyWhen)
				? { notify: form.notify as NotifyWhen }
				: {}),
			...(form.place === "cloud" &&
			form.spendCapUsd !== undefined &&
			form.spendCapUsd !== null &&
			form.spendCapUsd !== ""
				? { spendCapUsd: Number(form.spendCapUsd) }
				: {}),
			...(form.place === "cloud" && form.webhook === true
				? {
						webhook: true,
						webhookFilter:
							form.webhookFilter === "gitlab-merge-request-opened"
								? "gitlab-merge-request-opened"
								: "any",
					}
				: {}),
		};
	}

	private draft(input: TaskInput, id?: string): ScheduledTask {
		const now = new Date().toISOString();
		return {
			id: id ?? randomUUID(),
			name: input.name,
			prompt: input.prompt,
			folder: input.folder,
			place: input.place ?? "computer",
			schedule: input.schedule as ScheduledTask["schedule"],
			permissions: input.permissions ?? "read-only",
			chatMode: input.chatMode ?? "new",
			enabled: true,
			createdAt: now,
			updatedAt: now,
			handledThrough: now,
		};
	}

	/**
	 * The cloud task an action is about, or undefined for a task on this
	 * computer. A task this computer does not run is asked of the server, and
	 * a failure to ask is the action's failure: falling through to this
	 * computer's list only turned "the server did not answer" into "that task
	 * no longer exists", or into nothing at all.
	 */
	private async cloudTask(id: string): Promise<ScheduledTask | undefined> {
		const cloud = this.options.cloud;
		if (!cloud) return undefined;
		const local = (await this.options.store.list()).tasks.some(
			(task) => task.id === id && task.place === "computer",
		);
		if (local) return undefined;
		const found = cloud.find
			? await cloud.find(id)
			: (await cloud.list()).find((row) => row.task.id === id)?.task;
		if (!found)
			throw new ScheduledTaskError(
				"That task no longer exists. It may have been deleted elsewhere.",
			);
		return found;
	}

	/** Downloads and opens what a cloud run saved on the server. */
	async openFiles(cloudTaskId: string): Promise<void> {
		if (!this.options.openCloudFiles)
			throw new ScheduledTaskError("Saved files are not available here.");
		await this.options.openCloudFiles(cloudTaskId);
	}

	/** Opens a cloud run's progress and output, in a tab named for its task. */
	async openRun(cloudTaskId: string, name: string): Promise<void> {
		if (!this.options.openCloudRun)
			throw new ScheduledTaskError(
				"Cloud task details are not available here.",
			);
		await this.options.openCloudRun(
			cloudTaskId,
			name.trim() || "Scheduled task",
		);
	}

	private async confirmPosting(name: string): Promise<boolean> {
		const answer = await showModalWarning(
			`Let "${name}" post messages as you?`,
			{
				modal: true,
				detail:
					"Each time this task runs it can send Slack messages as you, in any channel you can post to, with nobody there to approve them. Messages cannot be taken back. Without this, the task waits for your approval before every post.",
			},
			"Approve message posting",
		);
		return answer === "Approve message posting";
	}

	private async confirmTrusted(name: string): Promise<boolean> {
		const answer = await showModalWarning(
			`Let "${name}" make changes?`,
			{
				modal: true,
				detail:
					"A trusted task can edit files and run commands in your project with nobody there to approve them. A read-only task can only look. Only choose this for a task you have checked.",
			},
			"Allow changes",
		);
		return answer === "Allow changes";
	}
}

function runsOf(runs: ScheduledRun[], taskId: string): ScheduledRun[] {
	return runs
		.filter((run) => run.taskId === taskId)
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function errorMessage(event: unknown): string | undefined {
	const message = (event as { message?: unknown; error?: unknown }).message;
	const error = (event as { error?: unknown }).error;
	if (typeof message === "string") return message;
	return typeof error === "string" ? error : undefined;
}

/** Files a scheduled task's new chat among the project's chat folders. */
/** How often finished cloud runs are looked for, to bring into their chats. */
const DELIVERY_EVERY_MS = 2 * 60_000;
/** How long a window without a task's project waits before bringing in its
 * result itself: several looks, so a window that has the project goes first. */
function deliveryErrorPrefix(name: string): string {
	return `The result of "${name}" could not be brought into its chat:`;
}

const ELSEWHERE_DELIVERY_WAIT_MS = 15 * 60_000;

/**
 * What a chat is told when a cloud run's result is brought into it: the facts
 * of the run, and to show them. Written as the app's note, not the person's
 * request: the run is done, and nothing is to be done again.
 */
export function deliveryPrompt(
	task: Pick<ScheduledTask, "name">,
	run: Pick<
		ScheduledRun,
		| "status"
		| "reason"
		| "finishedAt"
		| "startedAt"
		| "costMicros"
		| "mergeRequestUrl"
		| "outputFiles"
		| "artifactUrls"
	>,
	answer: string | undefined,
): string {
	const when = run.finishedAt ?? run.startedAt;
	const lines = [
		`[Scheduled task result] "${task.name}" ran in the cloud and ${
			run.status === "failed"
				? `failed${run.reason ? `: ${run.reason}` : "."}`
				: "finished."
		} (${when})`,
		// The chat reads this line to show the run's own start and cost under its
		// reply, not those of the short turn that summarises it.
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
			`It saved ${run.outputFiles} file${run.outputFiles === 1 ? "" : "s"} on the HitchQuill server: they can be downloaded from Library → Scheduled (Download files).`,
		);
	for (const url of run.artifactUrls ?? [])
		facts.push(`Published page: ${url}`);
	if (facts.length) lines.push("", ...facts);
	return lines.join("\n");
}

/** "Cloud run: started …, cost $5.25": the run's own facts, in one line the
 * chat reads (chat.js, scheduledCloudRun). Several runs give their count and
 * what they cost together. The cost is absent when the server did not say. */
export function cloudRunLine(
	runs: ReadonlyArray<Pick<ScheduledRun, "startedAt" | "costMicros">>,
): string {
	const micros = runs.reduce((sum, run) => sum + (run.costMicros ?? 0), 0);
	const cost = micros > 0 ? ` · cost $${(micros / 1_000_000).toFixed(2)}` : "";
	return runs.length === 1
		? `Cloud run: started ${runs[0]?.startedAt}${cost}`
		: `Cloud runs: ${runs.length}${cost}`;
}

/** How many of a catch-up's newest runs have their whole report read. */
const CATCH_UP_ANSWERS = 10;

/**
 * Several runs that waited (HitchQuill was closed while the task kept running)
 * as one message: what each did, oldest first, the quiet ones in a line. The
 * runs without a report read (`answers` has none for them) are listed by how
 * they ended.
 */
export function catchUpPrompt(
	task: Pick<ScheduledTask, "name">,
	runs: Pick<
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
	>[],
	answers: Map<string, string | undefined>,
): string {
	const failed = runs.filter((run) => run.status === "failed").length;
	const when = (run: (typeof runs)[number]) => run.finishedAt ?? run.startedAt;
	const lines = [
		`[Scheduled task results] "${task.name}" ran ${runs.length} times in the cloud while you were away (${when(runs[0] as (typeof runs)[number])} to ${when(runs[runs.length - 1] as (typeof runs)[number])}): ${runs.length - failed} finished, ${failed} failed.`,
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
				`It saved ${run.outputFiles} file${run.outputFiles === 1 ? "" : "s"} on the HitchQuill server (Library → Scheduled, Download files).`,
			);
		for (const url of run.artifactUrls ?? [])
			lines.push(`Published page: ${url}`);
	}
	return lines.join("\n");
}

function defaultFileChat(task: ScheduledTask, sessionId: string): void {
	// A task with no project files its chats in the person's own folders, the
	// ones the business view and a window with no folder show.
	if (task.folder) {
		fileScheduledChat(task.folder, sessionId, task);
		return;
	}
	const own = businessFolderRoot();
	try {
		mkdirSync(own, { recursive: true });
	} catch {
		return;
	}
	fileScheduledChat(own, sessionId, task);
}

/** How much of a run's answer the tab carries. */
const RESULT_CHARS = 1500;

/** The first `max` characters, for a preview. A report brought into a chat is
 * never clipped: the chat has no way to read the rest. */
function clipText(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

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

/** The text a template is copied as. Its chats, project, files, secrets and
 * sign-ins are left out: they are the owner's. */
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
export function parseTemplate(text: string): TaskTemplate | undefined {
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(text.trim()) as Record<string, unknown>;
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
