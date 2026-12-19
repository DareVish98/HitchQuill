import { execFile } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	BUNDLE_REPORT_FILE,
	extractBundle,
} from "@hitchquill/core/task-bundle";
import {
	branchUrl,
	type CloudMcpChoice,
	type CloudSpend,
	type CloudTask,
	type CloudTaskForChat,
	type CloudTerminal,
	chooseCloudBranches,
	chooseMergeTarget,
	describeCloudMcp,
	describeCloudTasksForChat,
	describeEvent,
	describeSpend,
	describeTaskProblem,
	HitchQuillAgent,
	inspectBranch,
	inspectLocalRepository,
	isLiveStatus,
	memoryMentionsBranches,
	pickEnvironment,
	pollDelay,
	pushSnapshot,
	RebaseConflictError,
	readGitAuthor,
	readGlabCredential,
	readUserMemory,
	rebaseCheckout,
	remoteBranchCommit,
	remoteHasBranch,
	signInToDatabricks,
	splitCloudOptions,
	statusLabel,
	summarizeCloudSpend,
	tasksToAnnounce,
	taskTitle,
	toolchainHint,
} from "@hitchquill/sdk";
import * as vscode from "vscode";
import { artifactServerUrl, serverConfigured } from "./artifacts";
import { type CloudBase, type CloudBaseChoice, isFarBehind } from "./cloudBase";
import {
	cloudApprovalAsked,
	cloudApprovalSettled,
	cloudTaskEnded,
} from "./cloudEvents";
import {
	type AgentLogRequest,
	describeLogError,
	type LogTask,
	readLogForAgent,
	requestFromEvent,
} from "./cloudLogs";
import { taskOutcome } from "./cloudOutcome";
import { isBusiness, onEditionChanged } from "./edition";
import { notifyAttention } from "./notifications";
import type { AgentEvent } from "./rpc";
import { statusName } from "./statusName";
import {
	CLOUD_FILES_NOTE,
	type FilesUi,
	type PreparedFiles,
	prepareTaskFiles,
} from "./taskFiles";
import { editorFilesUi } from "./taskFilesUi";

/** Runs a command in a terminal the person can see (and answer, for a
 * sign-in). Resolves to its exit code when the shell reports one, or
 * undefined when it cannot tell (no shell integration, or the terminal was
 * closed): then the person says when it is done. */
export async function runInTerminal(
	command: string,
	options: { cwd?: string; name: string },
): Promise<number | undefined> {
	const terminal = vscode.window.createTerminal({
		name: options.name,
		...(options.cwd ? { cwd: options.cwd } : {}),
		iconPath: new vscode.ThemeIcon("cloud"),
	});
	terminal.show();
	const integration =
		terminal.shellIntegration ??
		(await new Promise<vscode.TerminalShellIntegration | undefined>(
			(resolve) => {
				const timer = setTimeout(() => {
					listener.dispose();
					resolve(undefined);
				}, 5_000);
				const listener = vscode.window.onDidChangeTerminalShellIntegration(
					(event) => {
						if (event.terminal !== terminal) return;
						clearTimeout(timer);
						listener.dispose();
						resolve(event.shellIntegration);
					},
				);
			},
		));
	if (!integration) {
		terminal.sendText(command);
		return undefined;
	}
	const execution = integration.executeCommand(command);
	return new Promise((resolve) => {
		const ended = vscode.window.onDidEndTerminalShellExecution((event) => {
			if (event.execution !== execution) return;
			ended.dispose();
			closed.dispose();
			resolve(event.exitCode);
		});
		const closed = vscode.window.onDidCloseTerminal((gone) => {
			if (gone !== terminal) return;
			ended.dispose();
			closed.dispose();
			resolve(undefined);
		});
	});
}

/**
 * Tasks that run in the cloud while this computer is off (docs/remote-tasks.md).
 *
 * Started by typing `/cloud <task>` in a chat, and watched and controlled from
 * the Cloud tab of the Review panel. Nothing here opens a dialog or a picker:
 * the chat says what happened in its banner, and the panel shows the rest.
 *
 * The control plane keeps only a hash of what was asked, so this computer
 * remembers the first words of each request to give the list real titles. It
 * is the same server and sign-in the artifacts and usage features use.
 */

const REMEMBERED_KEY = "hitchquill.cloudTasks.remembered";
const ANNOUNCED_KEY = "hitchquill.cloudTasks.announced";
const HIDDEN_KEY = "hitchquill.cloudTasks.hidden";
const FILES_KEY = "hitchquill.cloudTasks.files";

/** What the person is told about a task that has no repository to work from. */
export const FILES_TASK_NOTE = CLOUD_FILES_NOTE;
/** Activity lines kept per task; the panel shows the newest. */
const ACTIVITY_KEPT = 60;
/** How long after a task ends its terminal is still offered. Staging keeps
 * pods 15 minutes; the server says when one is gone. */
const TERMINAL_AFTER_END_MS = 15 * 60_000;
/** A task whose work could not be pushed keeps its pod up much longer (the
 * worker's UNSAVED_LINGER_SECONDS), because the work is only there. */
const UNSAVED_TERMINAL_AFTER_END_MS = 24 * 60 * 60_000;

/** The worker's message when the final push failed. */
export function workNotSaved(task: {
	status: string;
	error?: unknown;
}): boolean {
	return (
		task.status === "failed" &&
		typeof task.error === "string" &&
		task.error.startsWith("could not push the branch")
	);
}
/** What a task started from this folder would start from: the branch, how far
 * behind the default branch it is (fetched just now), and the uncommitted
 * files its snapshot would carry. Every answer is best effort. */
async function describeCloudBase(folder: string): Promise<CloudBase> {
	const info = await inspectBranch(folder).catch(() => undefined);
	let uncommitted = 0;
	try {
		const status = await promisify(execFile)("git", ["status", "--porcelain"], {
			cwd: folder,
			timeout: 15_000,
		});
		uncommitted = status.stdout.split("\n").filter(Boolean).length;
	} catch {
		// Unknown counts as none: the line then leaves it out.
	}
	return {
		...(info?.branch ? { branch: info.branch } : {}),
		...(info?.defaultBranch ? { defaultBranch: info.defaultBranch } : {}),
		...(info?.behindDefault !== undefined
			? { behindDefault: info.behindDefault }
			: {}),
		uncommitted,
	};
}

/** Events after which a task does nothing more. */
const ENDINGS = new Set(["completed", "failed", "cancelled", "interrupted"]);

type Remembered = {
	objective?: string;
	chatId?: string;
	startedAt: string;
};

/** What the chat gets back from `/cloud`: shown in its banner. */
export type CloudStartResult =
	| {
			ok: true;
			branch: string;
			taskId: string;
			note?: string;
			/** The same facts as `note`, one per entry, for a list. */
			details?: string[];
			/** Where its merge request will point, when known. */
			mergeTarget?: string;
			/** What it started from, for the banner's headline. */
			base?: CloudBase;
			/** The person's memory goes with the task and talks about branches,
			 * so the branch may not be `hitchquill/<id>` once it starts. */
			namedByMemory?: boolean;
	  }
	| {
			ok: false;
			message: string;
			/** The person chose not to start it: nothing to report. */
			cancelled?: boolean;
			/** A one-click fix the banner offers. */
			fix?: "sign-in" | "run-command" | "databricks-host" | "retry";
			/** For `run-command`: what the button runs, in a terminal in `cwd`,
			 * and its label. The chat starts the task again when it succeeds. */
			command?: string;
			cwd?: string;
			label?: string;
			/** Updating the branch from the default branch hit conflicts in these
			 * files; nothing was changed. The chat offers to resolve them. */
			conflict?: { files: string[]; onto: string };
	  };

/** What a task is waiting for the person to approve, when it is. */
function waitingOn(
	task: CloudTask,
): { requestId: string; summary: string; always?: string } | undefined {
	if (task.status !== "waiting-approval") return undefined;
	const requestId = field(task, "approvalRequestId");
	const summary = field(task, "approvalSummary");
	if (!requestId || !summary) return undefined;
	const always = field(task, "approvalAlways");
	return { requestId, summary, ...(always ? { always } : {}) };
}

/** One task as the Review panel draws it. */
export type CloudTaskRow = {
	id: string;
	title: string;
	status: string;
	label: string;
	/** For the dot: running, done, failed or stopped. */
	state: "running" | "done" | "failed" | "stopped";
	live: boolean;
	/** Empty for a task that brought files: it has no branch. */
	branch: string;
	/** The repository it was cloned from (empty for a task that brought
	 * files), so Headquarters can put it in that repository's city. */
	repository?: string;
	/** What a task that brought files has saved so far (its report and `outputs/`). */
	results?: { files: number; bytes: number };
	branchUrl?: string;
	createdAt?: string;
	updatedAt?: string;
	fromChat?: string;
	error?: string;
	/** What it has cost against its dollar budget: "$3.20 of $20". */
	spend?: string;
	/** The person took it off the list; the panel shows it only on request. */
	hidden: boolean;
	/** The model it is using (the last one asked for); empty when the pod
	 * chose its own. */
	model: string;
	/** The merge request it opened into the chat's branch, and the branch. */
	mergeRequestUrl?: string;
	mergeTarget?: string;
	cancelling: boolean;
	/** The task is waiting for the person to approve this. */
	approval?: { requestId: string; summary: string; always?: string };
	/** Whether to offer a terminal: the pod is likely still up (it stays a
	 * while after the task ends where the deployment keeps it). The server
	 * says when it is not. */
	terminal: boolean;
	activity: Array<{ at: string; text: string }>;
	/** The task's log (the pod's output, or what the agent did), once the person opened it. */
	log?: CloudLogState;
	/** Sub-agents the agent started, how many are still going, and how many of
	 * those wait for an approval (counts the worker reports). */
	subAgents?: { started: number; running: number; waiting: number };
	/** The agent's activity log so far, for the "Now / So far" block of an open
	 * row; the page reads what it is doing from it. */
	now?: {
		chunks: Array<{ seq: number; at: string; text: string }>;
		next: number;
		truncated: boolean;
	};
};

/** The log the Cloud tab shows for one task: the newest text, or the lines
 * that match a search. */
export type CloudLogStream = "pod" | "activity";

export type CloudLogState = {
	state: "loading" | "ready" | "error";
	/** "pod": what the pod itself wrote to its output (as `kubectl logs` shows).
	 * "activity": what the agent did and printed. */
	stream: CloudLogStream;
	/** The log so far, oldest first, each chunk with when it was stored. New
	 * chunks are added at the end; what is already shown never moves. */
	chunks?: Array<{ at: string; text: string }>;
	/** The newest chunk number held; the next look starts after it. */
	next?: number;
	matches?: Array<{ at: string; line: string }>;
	truncated?: boolean;
	truncatedMatches?: boolean;
	q?: string;
	error?: string;
};

/** The most text of a log the tab holds; the oldest is dropped first. */
const LOG_VIEW_CHARS = 60_000;
/** How often an open log of a running task looks for new text. */
const LOG_POLL_MS = 4_000;

/** Everything the Review panel's Cloud tab shows. */
export type CloudView = {
	state: "ready" | "signed-out" | "unavailable" | "loading";
	message?: string;
	/** Every model a task's model can be changed to. */
	models?: Array<{ id: string; label: string }>;
	/** What would fix "unavailable": the tab then offers Sign in, not just
	 * "Try again" (which would ask the same server with the same token). */
	fix?: "sign-in";
	/** The server could not be reached the last time it was asked: what the tab
	 * shows is from `since`, not from now. */
	offline?: { since: string };
	tasks: CloudTaskRow[];
};

/** What the Cloud tab can ask for. */
export type CloudAction =
	| { type: "cloudCancel"; id: string }
	| { type: "cloudOpenBranch"; id: string }
	/** A task that brought files: download what it saved and open the report. */
	| { type: "cloudOpenResults"; id: string }
	| { type: "cloudCopyBranch"; id: string }
	| { type: "cloudOpenMergeRequest"; id: string }
	| { type: "cloudActivity"; id: string }
	/** Open the task's own tab: its progress and output in full. */
	| { type: "cloudOpenDetail"; id: string }
	| {
			type: "cloudLog";
			id: string;
			q?: string;
			stream?: CloudLogStream;
			/** Start over with the newest text (clears a search). */
			reset?: boolean;
	  }
	| { type: "cloudLogClose"; id: string }
	/** An open row asks to be told what the task is doing (and stops asking). */
	| { type: "cloudWatch"; id: string; on: boolean }
	| { type: "cloudTerminal"; id: string }
	| {
			type: "cloudApprove";
			id: string;
			requestId: string;
			decision: "approve" | "deny";
			always?: boolean;
	  }
	| { type: "cloudSignIn" }
	| { type: "cloudRefresh" }
	/** Take finished tasks off the list (they stay on their branches, and in
	 * the Usage totals); the second brings them back. */
	/** Change the model a running task uses. */
	| { type: "cloudModel"; id: string; modelId: string }
	| { type: "cloudHide"; ids: string[] }
	| { type: "cloudUnhide"; ids: string[] };

export function parseCloudAction(value: unknown): CloudAction | undefined {
	if (!value || typeof value !== "object") return undefined;
	const action = value as Record<string, unknown>;
	switch (action.type) {
		case "cloudCancel":
		case "cloudOpenBranch":
		case "cloudOpenResults":
		case "cloudCopyBranch":
		case "cloudOpenMergeRequest":
		case "cloudActivity":
		case "cloudOpenDetail":
		case "cloudTerminal":
			return typeof action.id === "string" && /^[\w-]{1,80}$/.test(action.id)
				? { type: action.type, id: action.id }
				: undefined;
		case "cloudLog":
			return typeof action.id === "string" && /^[\w-]{1,80}$/.test(action.id)
				? {
						type: "cloudLog",
						id: action.id,
						...(typeof action.q === "string" && action.q.trim()
							? { q: action.q.trim().slice(0, 200) }
							: {}),
						...(action.stream === "pod" || action.stream === "activity"
							? { stream: action.stream }
							: {}),
						...(action.reset === true ? { reset: true } : {}),
					}
				: undefined;
		case "cloudLogClose":
			return typeof action.id === "string" && /^[\w-]{1,80}$/.test(action.id)
				? { type: "cloudLogClose", id: action.id }
				: undefined;
		case "cloudWatch":
			return typeof action.id === "string" &&
				/^[\w-]{1,80}$/.test(action.id) &&
				typeof action.on === "boolean"
				? { type: "cloudWatch", id: action.id, on: action.on }
				: undefined;
		case "cloudApprove":
			return typeof action.id === "string" &&
				/^[\w-]{1,80}$/.test(action.id) &&
				typeof action.requestId === "string" &&
				/^[\w.:-]{1,200}$/.test(action.requestId) &&
				(action.decision === "approve" || action.decision === "deny")
				? {
						type: "cloudApprove",
						id: action.id,
						requestId: action.requestId,
						decision: action.decision,
						...(action.always === true ? { always: true } : {}),
					}
				: undefined;
		case "cloudSignIn":
		case "cloudRefresh":
			return { type: action.type };
		case "cloudModel":
			return typeof action.id === "string" &&
				/^[\w-]{1,80}$/.test(action.id) &&
				typeof action.modelId === "string" &&
				/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(action.modelId)
				? { type: "cloudModel", id: action.id, modelId: action.modelId }
				: undefined;
		case "cloudHide":
		case "cloudUnhide":
			return Array.isArray(action.ids) &&
				action.ids.length > 0 &&
				action.ids.length <= 200 &&
				action.ids.every(
					(id) => typeof id === "string" && /^[\w-]{1,80}$/.test(id),
				)
				? { type: action.type, ids: action.ids as string[] }
				: undefined;
		default:
			return undefined;
	}
}

/** What the service needs from the rest of the extension. */
export type CloudTaskAuth = {
	token(): Promise<string | undefined>;
	onChanged(listener: () => void): vscode.Disposable;
};

function field(task: CloudTask, name: string): string | undefined {
	const value = task[name];
	return typeof value === "string" && value ? value : undefined;
}

/** The branch a task pushes to: the name the agent gave it from the person's
 * memory when it has one, else the name the app chose for it, else
 * `hitchquill/<id>`. */
function branchOf(task: {
	id: string;
	branch?: unknown;
	taskBranch?: unknown;
	bundleId?: unknown;
	permissionMode?: unknown;
}): string {
	// A task that brought files has no branch to name, nor has a read-only one
	// (a review, a report), nor one that ended having pushed nothing (its
	// worker cleared the branch).
	if (typeof task.bundleId === "string" && task.bundleId) return "";
	if (task.permissionMode === "read-only" || task.branch === "") return "";
	if (typeof task.branch === "string" && task.branch) return task.branch;
	if (typeof task.taskBranch === "string" && task.taskBranch)
		return task.taskBranch;
	return `hitchquill/${task.id}`;
}

/** Whether a cloud run was started by a scheduled task: their runs are keyed
 * `scheduled:<task>:<slot>`, whether the server's timer or this app started
 * them. */
export function fromSchedule(task: object): boolean {
	const key = (task as { idempotencyKey?: unknown }).idempotencyKey;
	return typeof key === "string" && key.startsWith("scheduled:");
}

/** What a task that brought files has saved so far, when it has saved any. */
function resultsOf(
	task: CloudTask,
): { files: number; bytes: number } | undefined {
	const files = task.outputFiles;
	const bytes = task.outputBytes;
	return typeof files === "number" && files > 0
		? { files, bytes: typeof bytes === "number" ? bytes : 0 }
		: undefined;
}

/** The merge request a finished task opened, when it is an https link. */
function mergeRequestOf(task: {
	mergeRequestUrl?: unknown;
}): string | undefined {
	return typeof task.mergeRequestUrl === "string" &&
		/^https:\/\/\S+$/.test(task.mergeRequestUrl)
		? task.mergeRequestUrl
		: undefined;
}

function dotState(status: string): CloudTaskRow["state"] {
	if (isLiveStatus(status)) return "running";
	if (status === "completed") return "done";
	if (status === "failed") return "failed";
	return "stopped";
}

function sentence(text: string): string {
	return text ? text[0].toUpperCase() + text.slice(1) : text;
}

/** The profile a repository looks like it needs (`toolchainHint` says ".NET",
 * "Python" or ".NET and Python"): the one whose description names all of
 * that, else any profile other than the default, which has only git and Node.
 * Never asked: a guess is good enough, and the wrong one only costs time. */
export function chooseProfile(
	hint: string | undefined,
	profiles: ReadonlyArray<{ name: string; description?: string }>,
): string | undefined {
	if (!hint) return undefined;
	const others = profiles.filter((p) => p.name !== "default");
	const needs = hint.toLowerCase().split(" and ");
	const named = others.find((p) => {
		const text = `${p.name} ${p.description ?? ""}`.toLowerCase();
		return needs.every((need) => text.includes(need));
	});
	return (named ?? others[0])?.name;
}

/** Whether the server holds a Databricks sign-in for this person that it can
 * use for a task's model calls. A failed lookup counts as none, so the task
 * falls back to its own browser sign-in. */
async function hasStoredDatabricksSignIn(
	agent: HitchQuillAgent,
): Promise<boolean> {
	try {
		const { connections } = await agent.listCloudConnections();
		return connections.some(
			(connection) =>
				connection.kind === "databricks" && connection.status === "active",
		);
	} catch {
		return false;
	}
}

export class CloudTasks implements vscode.Disposable {
	private tasks: CloudTask[] = [];
	private loaded = false;
	private signedIn = false;
	private modelList: Array<{ id: string; label: string }> = [];
	private modelListAt = 0;
	/** Why tasks cannot be used on this server, once it has said so. Polling
	 * stops while this is set; a sign-in change or a refresh tries again. */
	private unavailable?: string;
	private unavailableFix?: "sign-in";
	/** When the server first could not be reached, until it answers again. */
	private offlineSince?: number;
	private timer?: NodeJS.Timeout;
	private readonly item: vscode.StatusBarItem;
	/** The logs the tab shows, per task and stream, once opened. */
	private readonly logs = new Map<string, CloudLogState>();
	/** Which log each task's row shows ("pod" until the person picks). */
	private readonly logStream = new Map<string, CloudLogStream>();
	/** Tasks whose log is open on screen: a running one is looked at again. */
	private readonly logsOpen = new Set<string>();
	private logPoll: NodeJS.Timeout | undefined;
	/** Open rows that want to know what their task is doing, and what the agent's
	 * activity log held when last read (all of it, oldest dropped past a limit). */
	private readonly nowWatch = new Set<string>();
	private readonly nowEnded = new Set<string>();
	private readonly nowLogs = new Map<
		string,
		{
			chunks: Array<{ seq: number; at: string; text: string }>;
			next: number;
			truncated: boolean;
		}
	>();
	/** Tasks whose log was looked at once more after they ended. */
	private readonly logEnded = new Set<string>();
	private readonly activity = new Map<
		string,
		Array<{ at: string; text: string }>
	>();
	/** Tasks whose activity is being followed, while the Cloud tab is open. */
	private readonly followers = new Map<string, AbortController>();
	private readonly cancelling = new Set<string>();
	private watching = false;
	private readonly announced: Set<string>;
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly disposables: vscode.Disposable[] = [];
	/** Opens the Review panel on its Cloud tab. Set by the extension. */
	showPanel: () => void = () => undefined;
	/** Opens a task's own tab (progress and output in full). Set by the extension. */
	showDetail: (taskId: string) => void = () => undefined;

	/**
	 * Opens the tab of a task a scheduled task started. The server keeps only a
	 * hash of what was asked, so the task is remembered here by the scheduled
	 * task's name (unless this computer already knows it better), and the list
	 * is read again when it does not have the task yet: the tab shows what the
	 * list knows.
	 */
	async openRun(taskId: string, title: string): Promise<void> {
		const known = this.remembered()[taskId];
		if (!known?.objective)
			await this.remember(taskId, {
				...known,
				objective: title,
				startedAt: known?.startedAt ?? new Date().toISOString(),
			});
		if (!this.tasks.some((task) => task.id === taskId)) await this.refresh();
		// Remembering a task is what has the app announce its end. One that has
		// already ended, opened now, is not announced as news.
		const task = this.tasks.find((entry) => entry.id === taskId);
		if (
			!known &&
			task &&
			!["queued", "running", "waiting-approval"].includes(task.status) &&
			!this.announced.has(taskId)
		) {
			this.announced.add(taskId);
			await this.context.globalState.update(ANNOUNCED_KEY, [...this.announced]);
		}
		this.showDetail(taskId);
	}

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly auth: CloudTaskAuth,
		private readonly output: vscode.LogOutputChannel,
		/** The person's MCP servers that can work from a pod, for a folder. */
		private readonly mcp?: (folder: string) => Promise<CloudMcpChoice>,
		/** Every model the person can choose, for changing a task's model. */
		private readonly models?: () => Promise<
			Array<{ id: string; label: string }>
		>,
	) {
		this.item = vscode.window.createStatusBarItem(
			"hitchquill.cloudTasks",
			vscode.StatusBarAlignment.Left,
			0,
		);
		this.item.name = statusName("cloud tasks");
		this.item.command = "hitchquill.cloudTask.show";
		this.announced = new Set(context.globalState.get<string[]>(ANNOUNCED_KEY));
	}

	start(): void {
		this.disposables.push(
			this.item,
			this.changed,
			this.auth.onChanged(() => {
				this.unavailable = undefined;
				this.unavailableFix = undefined;
				void this.refresh();
			}),
			// Signing in can change the window's edition: start or stop asking.
			{ dispose: onEditionChanged(() => void this.refresh()) },
		);
		void this.refresh();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		if (this.logPoll) clearInterval(this.logPoll);
		this.logPoll = undefined;
		for (const abort of this.followers.values()) abort.abort();
		this.followers.clear();
		for (const disposable of this.disposables) disposable.dispose();
	}

	// ---- server and sign-in -------------------------------------------------

	private async agent(): Promise<HitchQuillAgent | undefined> {
		const token = await this.auth.token();
		this.signedIn = Boolean(token);
		if (!token) return undefined;
		try {
			return HitchQuillAgent.create({ baseUrl: artifactServerUrl(), token });
		} catch {
			return undefined;
		}
	}

	// ---- logs ---------------------------------------------------------------

	/** The tasks the server says this chat started: it filters by the signed-in
	 * owner and the chat, and a task is only kept here if it names this chat. */
	private async tasksOfChat(
		agent: HitchQuillAgent,
		chatId: string,
	): Promise<LogTask[]> {
		return (await agent.listCloudTasks({ chatId })).map((task) => ({
			id: task.id,
			status: task.status,
			...(field(task, "chatId") ? { chatId: field(task, "chatId") } : {}),
			title: this.title(task),
		}));
	}

	/** A task's log as the server gives it (raw). With `chatId` the task must be
	 * one of that chat's; without, the server's owner check is the only one. Used
	 * by the Review log viewer; the agent goes through {@link readLogForChat}. */
	async readLog(
		taskId: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			q?: string;
			stream?: "activity" | "pod";
		} = {},
		chatId?: string,
	) {
		if (isBusiness())
			throw new Error("Cloud task logs are not available in this window.");
		const agent = await this.agent();
		if (!agent) throw new Error("Sign in to read cloud task logs.");
		if (chatId) {
			const mine = await this.tasksOfChat(agent, chatId);
			if (!mine.some((task) => task.id === taskId && task.chatId === chatId))
				throw new Error("That task was not started from this chat.");
		}
		return agent.readCloudTaskLog(taskId, {
			...options,
			...(chatId ? { chatId } : {}),
		});
	}

	/** What the agent in a chat asks for, as text for it. The chat is the
	 * session the request came from, never something the model said. */
	async readLogForChat(
		chatId: string,
		request: AgentLogRequest,
	): Promise<string> {
		if (isBusiness())
			return "Cloud task logs are not available in this window.";
		const agent = await this.agent();
		if (!agent)
			return "The person is not signed in to cloud tasks, so logs cannot be read. Ask them to sign in.";
		return readLogForAgent(
			{
				chatId,
				tasks: (id) => this.tasksOfChat(agent, id),
				read: (taskId, options) => agent.readCloudTaskLog(taskId, options),
			},
			request,
		);
	}

	// ---- what is running ----------------------------------------------------

	private remembered(): Record<string, Remembered> {
		return this.context.globalState.get<Record<string, Remembered>>(
			REMEMBERED_KEY,
			{},
		);
	}

	/** The questions asked when a task brings files; the editor's own unless a
	 * test passes others. */
	filesUi: () => FilesUi = () => editorFilesUi();

	/** What was chosen last time for a folder, so it is shown again, not asked. */
	private rememberedFiles(folder: string): string[] | undefined {
		const all = this.context.globalState.get<Record<string, string[]>>(
			FILES_KEY,
			{},
		);
		return all[folder];
	}

	private async rememberFiles(folder: string, paths: string[]): Promise<void> {
		const all = this.context.globalState.get<Record<string, string[]>>(
			FILES_KEY,
			{},
		);
		await this.context.globalState.update(FILES_KEY, {
			...all,
			[folder]: paths,
		});
	}

	private async remember(id: string, entry: Remembered): Promise<void> {
		const all = { ...this.remembered(), [id]: entry };
		// Keep the newest 200; the list only ever shows recent work.
		const keep = Object.entries(all)
			.sort((a, b) => b[1].startedAt.localeCompare(a[1].startedAt))
			.slice(0, 200);
		await this.context.globalState.update(
			REMEMBERED_KEY,
			Object.fromEntries(keep),
		);
	}

	private title(task: CloudTask): string {
		return taskTitle(task, this.remembered()[task.id]);
	}

	/** The models the person can pick from, asked for at most every ten
	 * minutes and never at the cost of the task list. */
	private async loadModels(): Promise<void> {
		if (!this.models || Date.now() - this.modelListAt < 10 * 60_000) return;
		this.modelListAt = Date.now();
		try {
			this.modelList = (await this.models()).filter((m) => m.id);
		} catch (error) {
			this.output.warn(
				"Cloud tasks: could not list models: " + String(error).slice(0, 200),
			);
			// Try again at the next look, not in ten minutes.
			this.modelListAt = 0;
		}
	}

	async refresh(): Promise<void> {
		// Cloud tasks are a developer feature. A business window neither asks
		// the server about them nor shows anything for them.
		if (isBusiness()) {
			if (this.timer) clearTimeout(this.timer);
			this.timer = undefined;
			this.tasks = [];
			this.loaded = true;
			this.render();
			return;
		}
		const agent = await this.agent();
		if (!agent) {
			this.tasks = [];
			this.loaded = true;
			this.render();
			return;
		}
		try {
			// A server that lists tasks may still be unable to run them (it
			// said so when one was started): that stands until a sign-in change
			// or "Try again".
			this.tasks = await agent.listCloudTasks();
			this.offlineSince = undefined;
			await this.loadModels();
		} catch (error) {
			const problem = describeTaskProblem(error);
			this.output.warn(`Cloud tasks: ${problem.message}`);
			// What the tab shows is now old: it says so, and keeps asking.
			if (problem.kind === "unreachable") this.offlineSince ??= Date.now();
			if (problem.kind !== "unreachable" && problem.kind !== "other") {
				this.unavailable = problem.message;
				this.unavailableFix =
					problem.kind === "sign-in" ? "sign-in" : undefined;
				this.tasks = [];
			}
			this.loaded = true;
			this.render();
			this.schedule();
			return;
		}
		this.loaded = true;
		for (const id of this.cancelling)
			if (!this.tasks.some((t) => t.id === id && isLiveStatus(t.status)))
				this.cancelling.delete(id);
		this.render();
		this.syncFollowers(agent);
		this.announceApprovals();
		await this.announceFinished();
		this.schedule();
	}

	/** Often while something is running, rarely otherwise, never while the
	 * server has said cloud tasks are not available to this person. The
	 * Cloud tab being open makes it as often as while something runs. */
	private schedule(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const delay = pollDelay(this.tasks, Boolean(this.unavailable));
		if (delay === undefined) return;
		this.timer = setTimeout(
			() => void this.refresh(),
			this.watching ? Math.min(delay, 30_000) : delay,
		);
		this.timer.unref?.();
	}

	private render(): void {
		const live = this.tasks.filter((task) => isLiveStatus(task.status));
		if (live.length === 0) this.item.hide();
		else {
			this.item.text = `$(cloud) ${live.length}`;
			this.item.tooltip =
				live.length === 1
					? "1 cloud task is running. Click to see it in Review."
					: `${live.length} cloud tasks are running. Click to see them in Review.`;
			this.item.show();
		}
		this.changed.fire();
	}

	/** The Review panel's Cloud tab is showing (or stopped showing): follow
	 * what live tasks are doing only while someone can see it. */
	setWatching(watching: boolean): void {
		if (this.watching === watching) return;
		this.watching = watching;
		if (watching) void this.refresh();
		else {
			for (const abort of this.followers.values()) abort.abort();
			this.followers.clear();
		}
	}

	private syncFollowers(agent: HitchQuillAgent): void {
		if (!this.watching) return;
		for (const task of this.tasks)
			if (isLiveStatus(task.status) && !this.followers.has(task.id))
				void this.followActivity(agent, task.id);
	}

	/** Reads a task's events into its activity list, until it ends or the tab
	 * closes. A finished task's events are read once. */
	private async followActivity(
		agent: HitchQuillAgent,
		id: string,
	): Promise<void> {
		const abort = new AbortController();
		this.followers.set(id, abort);
		const lines: Array<{ at: string; text: string }> = [];
		this.activity.set(id, lines);
		let ended = false;
		try {
			for await (const event of agent.followCloudTask(id, {
				signal: abort.signal,
				pollMs: 4_000,
			})) {
				const text = describeEvent(event);
				if (!text) continue;
				lines.push({ at: event.recordedAt, text: sentence(text) });
				if (lines.length > ACTIVITY_KEPT) lines.shift();
				this.changed.fire();
				// Interrupted is not a status the SDK's follow ends on.
				if (ENDINGS.has(event.type.replace(/^agent-run\./, ""))) break;
			}
			ended = true;
		} catch (error) {
			if (!abort.signal.aborted)
				this.output.warn(
					`Cloud task ${id.slice(0, 8)}: stopped reading activity: ${describeTaskProblem(error).message}`,
				);
		} finally {
			if (this.followers.get(id) === abort) this.followers.delete(id);
		}
		// It ended: pick up its final status now rather than at the next poll.
		if (ended && !abort.signal.aborted) void this.refresh();
	}

	/** What cloud tasks have cost, for the Usage page to show beside the chats
	 * on this computer. Nothing when there is nothing to show: a business
	 * window, not signed in, tasks unavailable, or no tasks. */
	usage(): CloudSpend | undefined {
		if (isBusiness() || !this.loaded || !this.signedIn || this.unavailable)
			return undefined;
		if (this.tasks.length === 0) return undefined;
		return summarizeCloudSpend(
			this.tasks.map((task) => ({
				id: task.id,
				title: this.title(task),
				status: task.status,
				modelCostMicros: task.modelCostMicros,
				spendBudgetUsd: task.spendBudgetUsd,
				updatedAt: field(task, "updatedAt"),
				createdAt: field(task, "createdAt"),
			})),
		);
	}

	/** What the agent in a chat should know about the cloud tasks started from
	 * it, as text for its context; nothing when there are none. The chat's
	 * conversation has no record of them (the app handles /cloud itself), so
	 * without this "is it done?" gets "I don't know what task". The status is
	 * freshly asked for when a task of this chat may still be running. */
	async chatContext(chatId: string): Promise<string | undefined> {
		if (isBusiness() || !chatId || !this.signedIn) return undefined;
		const remembered = this.remembered();
		const mine = () =>
			this.tasks.filter(
				(task) =>
					(field(task, "chatId") ?? remembered[task.id]?.chatId) === chatId,
			);
		if (mine().some((task) => isLiveStatus(task.status)))
			await Promise.race([
				this.refresh(),
				new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
			]);
		const rows: CloudTaskForChat[] = mine().map((task) => {
			const spend = describeSpend(task);
			return {
				id: task.id,
				objective: remembered[task.id]?.objective ?? this.title(task),
				status: task.status,
				branch: branchOf(task),
				...(field(task, "modelId") ? { model: field(task, "modelId") } : {}),
				...(mergeRequestOf(task)
					? { mergeRequestUrl: mergeRequestOf(task) }
					: {}),
				...(field(task, "mergeRequestError")
					? { mergeRequestError: field(task, "mergeRequestError") }
					: {}),
				...(field(task, "mergeTarget")
					? { mergeTarget: field(task, "mergeTarget") }
					: {}),
				...(spend ? { spend } : {}),
				...(field(task, "error") ? { error: field(task, "error") } : {}),
				...(field(task, "updatedAt")
					? { updatedAt: field(task, "updatedAt") }
					: {}),
				...(field(task, "createdAt")
					? { createdAt: field(task, "createdAt") }
					: {}),
			};
		});
		return describeCloudTasksForChat(rows);
	}

	/** What the Review panel's Cloud tab draws. */
	/** The Cloud tab's rows; `include` adds that one task when the list leaves
	 * it out (a scheduled run, or an older one), for its own tab. */
	view(include?: string): CloudView {
		if (!this.loaded) return { state: "loading", tasks: [] };
		if (!this.signedIn) return { state: "signed-out", tasks: [] };
		if (this.unavailable)
			return {
				state: "unavailable",
				message: this.unavailable,
				...(this.unavailableFix ? { fix: this.unavailableFix } : {}),
				tasks: [],
			};
		const remembered = this.remembered();
		const hidden = new Set(
			this.context.globalState.get<string[]>(HIDDEN_KEY, []),
		);
		// A scheduled task's runs are shown with the task (Library → Scheduled),
		// not here: one that runs every half hour would soon fill the list. A
		// run's own tab (`include`) still finds it.
		const listed = this.tasks
			.filter((task) => !fromSchedule(task))
			.sort((a, b) =>
				(field(b, "createdAt") ?? "").localeCompare(
					field(a, "createdAt") ?? "",
				),
			)
			.slice(0, 30);
		const extra = include
			? this.tasks.find(
					(task) =>
						task.id === include &&
						!listed.some((shown) => shown.id === include),
				)
			: undefined;
		const tasks = (extra ? [...listed, extra] : listed).map(
			(task): CloudTaskRow => {
				const url = branchUrl(field(task, "repository") ?? "", branchOf(task));
				// The chat the server recorded, else the one remembered here.
				const chat = field(task, "chatId") ?? remembered[task.id]?.chatId;
				const error = field(task, "error");
				const repository = field(task, "repository");
				return {
					id: task.id,
					...(repository ? { repository } : {}),
					title: this.title(task),
					status: task.status,
					label: statusLabel(task.status),
					state: dotState(task.status),
					live: isLiveStatus(task.status),
					branch: branchOf(task),
					...(resultsOf(task) ? { results: resultsOf(task) } : {}),
					...(url ? { branchUrl: url } : {}),
					...(field(task, "createdAt")
						? { createdAt: field(task, "createdAt") }
						: {}),
					...(field(task, "updatedAt")
						? { updatedAt: field(task, "updatedAt") }
						: {}),
					...(chat ? { fromChat: chat } : {}),
					hidden: hidden.has(task.id),
					model: field(task, "modelId") ?? "",
					...(mergeRequestOf(task)
						? { mergeRequestUrl: mergeRequestOf(task) }
						: {}),
					...(field(task, "mergeTarget")
						? { mergeTarget: field(task, "mergeTarget") }
						: {}),
					...(error ? { error: error.slice(0, 300) } : {}),
					...(describeSpend(task) ? { spend: describeSpend(task) } : {}),
					cancelling: this.cancelling.has(task.id),
					...(waitingOn(task)
						? {
								approval: waitingOn(task) as NonNullable<
									CloudTaskRow["approval"]
								>,
							}
						: {}),
					terminal:
						isLiveStatus(task.status) ||
						(task.status !== "cancelled" &&
							Date.now() -
								Date.parse(
									field(task, "updatedAt") ?? field(task, "createdAt") ?? "",
								) <
								(workNotSaved(task)
									? UNSAVED_TERMINAL_AFTER_END_MS
									: TERMINAL_AFTER_END_MS)),
					activity: (this.activity.get(task.id) ?? []).slice(-20),
					...subAgentsOf(task),
					...(this.logs.get(this.logKey(task.id))
						? { log: this.logs.get(this.logKey(task.id)) }
						: {}),
					...(this.nowWatch.has(task.id) && this.nowLogs.get(task.id)
						? { now: this.nowLogs.get(task.id) }
						: {}),
				};
			},
		);
		return {
			state: "ready",
			tasks,
			...(this.modelList.length ? { models: this.modelList } : {}),
			...(this.offlineSince
				? { offline: { since: new Date(this.offlineSince).toISOString() } }
				: {}),
		};
	}

	/** A click in the Cloud tab. */
	async act(action: CloudAction): Promise<void> {
		if (action.type === "cloudSignIn") {
			await vscode.commands.executeCommand("hitchquill.signInArtifacts");
			return;
		}
		if (action.type === "cloudModel") {
			const agent = await this.agent();
			if (!agent) return;
			try {
				await agent.changeCloudTaskModel(action.id, action.modelId);
				// Show it at once; the next look at the server confirms it.
				const task = this.tasks.find((t) => t.id === action.id);
				if (task) task.modelId = action.modelId;
				this.output.info(
					"Cloud task " + action.id + ": model changed to " + action.modelId,
				);
				this.render();
				void this.refresh();
			} catch (error) {
				const problem = describeTaskProblem(error);
				this.output.warn("Cloud task: changing the model: " + problem.message);
				void vscode.window.showWarningMessage(
					"Couldn't change the model: " + problem.message,
				);
			}
			return;
		}
		if (action.type === "cloudHide" || action.type === "cloudUnhide") {
			// Only what has finished: a running task is not something to put away.
			const live = new Set(
				this.tasks.filter((t) => isLiveStatus(t.status)).map((t) => t.id),
			);
			const hidden = new Set(
				this.context.globalState.get<string[]>(HIDDEN_KEY, []),
			);
			for (const id of action.ids) {
				if (action.type === "cloudHide" && !live.has(id)) hidden.add(id);
				if (action.type === "cloudUnhide") hidden.delete(id);
			}
			// Remember at most the newest few hundred: older tasks are gone from
			// the list anyway.
			await this.context.globalState.update(
				HIDDEN_KEY,
				[...hidden].slice(-500),
			);
			this.render();
			return;
		}
		if (action.type === "cloudRefresh") {
			this.unavailable = undefined;
			this.unavailableFix = undefined;
			await this.refresh();
			return;
		}
		const task = this.tasks.find((t) => t.id === action.id);
		if (!task) return;
		if (action.type === "cloudCopyBranch") {
			await vscode.env.clipboard.writeText(branchOf(task));
		} else if (action.type === "cloudOpenMergeRequest") {
			const url = mergeRequestOf(task);
			if (url) await vscode.env.openExternal(vscode.Uri.parse(url, true));
		} else if (action.type === "cloudOpenResults") {
			await this.openResults(task.id);
		} else if (action.type === "cloudOpenBranch") {
			const url = branchUrl(field(task, "repository") ?? "", branchOf(task));
			if (url) await vscode.env.openExternal(vscode.Uri.parse(url, true));
		} else if (action.type === "cloudTerminal") {
			await this.openTerminal(task);
		} else if (action.type === "cloudOpenDetail") {
			this.showDetail(task.id);
		} else if (action.type === "cloudActivity") {
			if (this.followers.has(task.id) || this.activity.has(task.id)) return;
			const agent = await this.agent();
			if (agent) void this.followActivity(agent, task.id);
		} else if (action.type === "cloudLog") {
			await this.loadLog(task.id, {
				...(action.q ? { q: action.q } : {}),
				...(action.stream ? { stream: action.stream } : {}),
				...(action.reset ? { reset: true } : {}),
			});
		} else if (action.type === "cloudLogClose") {
			this.logsOpen.delete(task.id);
			this.stopLogPollingIfIdle();
		} else if (action.type === "cloudWatch") {
			if (action.on) {
				this.nowWatch.add(task.id);
				this.startLogPolling();
				void this.refreshNow(task.id);
			} else {
				this.nowWatch.delete(task.id);
				this.nowLogs.delete(task.id);
				this.nowEnded.delete(task.id);
				this.stopLogPollingIfIdle();
			}
		} else if (action.type === "cloudApprove") {
			await this.answerApproval(
				task.id,
				action.requestId,
				action.decision,
				action.always === true,
			);
		} else if (action.type === "cloudCancel") {
			// The panel already asked "Cancel this task?" inline.
			const agent = await this.agent();
			if (!agent || !isLiveStatus(task.status)) return;
			this.cancelling.add(task.id);
			this.changed.fire();
			try {
				await agent.cancelCloudTask(task.id);
				// The chat that started it says so in its transcript too: it
				// recorded the start, and a cancelled task is not announced
				// like a finished one (the person did it themselves).
				const chatId =
					field(task, "chatId") ?? this.remembered()[task.id]?.chatId;
				if (chatId)
					cloudTaskEnded.fire({
						chatId,
						taskId: task.id,
						message: `Cloud task "${this.title(task)}" was cancelled.${branchOf(task) ? ` Anything it had saved is on ${branchOf(task)}.` : ""}`,
					});
			} catch (error) {
				this.cancelling.delete(task.id);
				const problem = describeTaskProblem(error);
				this.output.warn(`Cloud task: cancelling failed: ${problem.message}`);
				void vscode.window.showWarningMessage(problem.message);
			}
			await this.refresh();
		}
	}

	private logKey(id: string, stream?: CloudLogStream): string {
		return `${id}:${stream ?? this.logStream.get(id) ?? "pod"}`;
	}

	/** Reads a task's log for the Cloud tab (its owner's own: the server checks).
	 * Opening or switching shows the newest text; looking again only adds what is
	 * new at the end, so what is on screen never jumps. `q` searches instead. */
	private async loadLog(
		id: string,
		options: { q?: string; stream?: CloudLogStream; reset?: boolean } = {},
	): Promise<void> {
		const stream = options.stream ?? this.logStream.get(id) ?? "pod";
		this.logStream.set(id, stream);
		this.logsOpen.add(id);
		this.startLogPolling();
		const key = this.logKey(id, stream);
		const before = this.logs.get(key);
		const q = options.q;
		const appending =
			!q && !options.reset && before?.state === "ready" && !before.q;
		// Only the first look shows "reading"; later ones keep what is there.
		if (!appending) {
			this.logs.set(key, { state: "loading", stream, ...(q ? { q } : {}) });
			this.render();
		}
		try {
			const agent = await this.agent();
			if (!agent) throw new Error("Sign in to read cloud task logs.");
			if (q) {
				const page = await agent.readCloudTaskLog(id, {
					q,
					limit: 100,
					stream,
				});
				if (!("matches" in page)) return;
				this.logs.set(key, {
					state: "ready",
					stream,
					q,
					matches: page.matches.map((match) => ({
						at: match.at,
						line: match.line,
					})),
					truncatedMatches: page.truncated,
				});
			} else if (appending && before?.chunks) {
				// Everything after the last chunk already held, oldest first.
				const next = before.next ?? 0;
				const page = await agent.readCloudTaskLog(id, {
					after: next,
					limit: 100,
					stream,
				});
				if (!("chunks" in page) || page.chunks.length === 0) return;
				const chunks = [
					...before.chunks,
					...page.chunks.map((chunk) => ({ at: chunk.at, text: chunk.text })),
				];
				// Past the limit the oldest goes, at the top, out of sight.
				let size = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
				while (size > LOG_VIEW_CHARS && chunks.length > 1)
					size -= (chunks.shift() as { text: string }).text.length;
				this.logs.set(key, {
					...before,
					chunks,
					next: page.next,
					truncated: before.truncated || page.truncated,
				});
			} else {
				const page = await agent.readCloudTaskLog(id, {
					tail: true,
					limit: 60,
					stream,
				});
				if (!("chunks" in page)) return;
				this.logs.set(key, {
					state: "ready",
					stream,
					chunks: page.chunks.map((chunk) => ({
						at: chunk.at,
						text: chunk.text,
					})),
					next: page.next,
					truncated: page.truncated,
				});
			}
		} catch (error) {
			this.logs.set(key, {
				state: "error",
				stream,
				error: describeTaskProblem(error).message,
				...(q ? { q } : {}),
			});
		}
		this.render();
	}

	/** Reads the task's activity log into what the open row shows about it: the
	 * first time all of it (so "so far" counts the whole run), then only what is
	 * new. Best effort: on a failure the row keeps what it had. */
	private async refreshNow(id: string): Promise<void> {
		try {
			const agent = await this.agent();
			if (!agent) return;
			const held = this.nowLogs.get(id);
			const chunks = held ? [...held.chunks] : [];
			let after = held?.next ?? 0;
			let truncated = held?.truncated ?? false;
			let changed = false;
			for (let pages = 0; pages < 6; pages++) {
				const page = await agent.readCloudTaskLog(id, {
					after,
					limit: 200,
					stream: "activity",
				});
				if (!("chunks" in page)) return;
				if (!held && pages === 0) truncated = page.truncated;
				for (const chunk of page.chunks)
					chunks.push({ seq: chunk.seq, at: chunk.at, text: chunk.text });
				if (page.chunks.length > 0) {
					after = page.next;
					changed = true;
				}
				if (page.chunks.length < 200) break;
			}
			let size = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
			while (size > LOG_VIEW_CHARS && chunks.length > 1) {
				size -= (chunks.shift() as { text: string }).text.length;
				truncated = true;
			}
			if (!changed && held) return;
			if (!this.nowWatch.has(id)) return;
			this.nowLogs.set(id, { chunks, next: after, truncated });
			this.render();
		} catch {
			// The block stays as it was.
		}
	}

	/** While a log is open on a running task, look for new text every few
	 * seconds; a finished task is looked at once more when it ends. */
	private startLogPolling(): void {
		if (this.logPoll) return;
		this.logPoll = setInterval(() => {
			for (const id of this.logsOpen) {
				const task = this.tasks.find((candidate) => candidate.id === id);
				if (!task) continue;
				const stream = this.logStream.get(id) ?? "pod";
				const shown = this.logs.get(this.logKey(id, stream));
				if (!shown || shown.state !== "ready" || shown.q) continue;
				if (isLiveStatus(task.status)) void this.loadLog(id, { stream });
				else if (!this.logEnded.has(id)) {
					this.logEnded.add(id);
					void this.loadLog(id, { stream });
				}
			}
			for (const id of this.nowWatch) {
				const task = this.tasks.find((candidate) => candidate.id === id);
				if (!task) continue;
				if (isLiveStatus(task.status)) void this.refreshNow(id);
				else if (!this.nowEnded.has(id)) {
					this.nowEnded.add(id);
					void this.refreshNow(id);
				}
			}
		}, LOG_POLL_MS);
		this.logPoll.unref?.();
	}

	private stopLogPollingIfIdle(): void {
		if (this.logsOpen.size > 0 || this.nowWatch.size > 0 || !this.logPoll)
			return;
		clearInterval(this.logPoll);
		this.logPoll = undefined;
	}

	/** A terminal in the editor on the task's pod, in its checkout. */
	private async openTerminal(task: CloudTask): Promise<void> {
		const agent = await this.agent();
		if (!agent) return;
		const title = this.title(task);
		const write = new vscode.EventEmitter<string>();
		const closed = new vscode.EventEmitter<number | void>();
		const decoder = new TextDecoder();
		let session: CloudTerminal | undefined;
		let size: { columns: number; rows: number } | undefined;
		let ended = false;
		const finish = (text: string) => {
			ended = true;
			write.fire(`\r\n\x1b[2m${text} Press any key to close.\x1b[0m\r\n`);
		};
		const pty: vscode.Pseudoterminal = {
			onDidWrite: write.event,
			onDidClose: closed.event,
			open: (dimensions) => {
				size = dimensions;
				write.fire(
					`\x1b[2mA shell on the cloud task's pod, in its checkout${branchOf(task) ? ` (${branchOf(task)})` : ""}. The task's agent may be working here too.\x1b[0m\r\n`,
				);
				agent
					.openCloudTerminal(task.id, {
						onOutput: (data) =>
							write.fire(decoder.decode(data, { stream: true })),
						onReady: () => {
							if (size) session?.resize(size.columns, size.rows);
						},
						onExit: ({ code, message }) =>
							finish(
								message ??
									(code === 0
										? "The shell exited."
										: `The shell exited with code ${code}.`),
							),
					})
					.then(
						(opened) => {
							session = opened;
							if (size) opened.resize(size.columns, size.rows);
						},
						(error: unknown) => finish(describeTaskProblem(error).message),
					);
			},
			close: () => session?.close(),
			handleInput: (data) => {
				if (ended) closed.fire();
				else session?.write(data);
			},
			setDimensions: (dimensions) => {
				size = dimensions;
				session?.resize(dimensions.columns, dimensions.rows);
			},
		};
		const terminal = vscode.window.createTerminal({
			name: `Cloud: ${title.length > 30 ? `${title.slice(0, 29)}…` : title}`,
			pty,
			iconPath: new vscode.ThemeIcon("cloud"),
		});
		terminal.show();
		this.output.info(`Cloud task ${task.id.slice(0, 8)}: opened a terminal.`);
	}

	/** The request each task is waiting on that the person has been told about. */
	private readonly asking = new Map<string, string>();

	/** Asks the person, once per request, when a task is waiting on them: in the
	 * chat that started it, and in a notification for when that is not in view.
	 * A request that is gone (answered, timed out, the task ended) settles the
	 * card that was asking. */
	private announceApprovals(): void {
		const waiting = new Map<
			string,
			NonNullable<ReturnType<typeof waitingOn>>
		>();
		for (const task of this.tasks) {
			const wanted = waitingOn(task);
			if (wanted && isLiveStatus(task.status)) waiting.set(task.id, wanted);
		}
		for (const [taskId, requestId] of [...this.asking]) {
			if (waiting.get(taskId)?.requestId === requestId) continue;
			this.asking.delete(taskId);
			cloudApprovalSettled.fire({ taskId, requestId });
		}
		for (const [taskId, wanted] of waiting) {
			if (this.asking.get(taskId) === wanted.requestId) continue;
			this.asking.set(taskId, wanted.requestId);
			const task = this.tasks.find((candidate) => candidate.id === taskId);
			if (!task) continue;
			const title = this.title(task);
			const chatId = field(task, "chatId") ?? this.remembered()[taskId]?.chatId;
			if (chatId)
				cloudApprovalAsked.fire({
					chatId,
					taskId,
					requestId: wanted.requestId,
					title,
					summary: wanted.summary,
					...(wanted.always ? { always: wanted.always } : {}),
				});
			void vscode.window
				.showWarningMessage(
					`Cloud task "${title}" wants to run: ${wanted.summary}`,
					"Approve",
					"Deny",
					"Show in Review",
				)
				.then((choice) => {
					if (choice === "Approve" || choice === "Deny")
						void this.answerApproval(
							taskId,
							wanted.requestId,
							choice === "Approve" ? "approve" : "deny",
							false,
						);
					else if (choice === "Show in Review") this.showPanel();
				});
		}
	}

	/** The person's answer to what a task is waiting on, from the chat, the
	 * notification or Review. */
	async answerApproval(
		taskId: string,
		requestId: string,
		decision: "approve" | "deny",
		always: boolean,
	): Promise<void> {
		const agent = await this.agent();
		if (!agent) return;
		const task = this.tasks.find((candidate) => candidate.id === taskId);
		const summary = task ? waitingOn(task)?.summary : undefined;
		const chatId = task
			? (field(task, "chatId") ?? this.remembered()[taskId]?.chatId)
			: undefined;
		try {
			await agent.answerCloudApproval(taskId, {
				requestId,
				decision,
				...(always ? { always: true } : {}),
			});
			this.asking.delete(taskId);
			cloudApprovalSettled.fire({
				...(chatId ? { chatId } : {}),
				taskId,
				requestId,
				decision,
				...(always ? { always: true } : {}),
				...(summary ? { summary } : {}),
			});
		} catch (error) {
			const problem = describeTaskProblem(error);
			this.output.warn(`Cloud task: answering failed: ${problem.message}`);
			// Already answered, timed out or moved on: the list will say so.
			void vscode.window.showWarningMessage(
				/not waiting for that approval/.test(problem.message)
					? "That request is no longer waiting: it was answered, timed out, or the task moved on."
					: problem.message,
			);
		}
		await this.refresh();
	}

	/** Tells the person when a task they started here has ended, including one
	 * that ended while the editor was closed, once and not for a task they
	 * cancelled themselves. One button: show it in Review. */
	private async announceFinished(): Promise<void> {
		const fresh = tasksToAnnounce(
			this.tasks,
			this.remembered(),
			this.announced,
		);
		for (const task of fresh) {
			this.announced.add(task.id);
			if (task.status === "cancelled") continue;
			const title = this.title(task);
			const { message, wake } = taskOutcome(
				{
					status: task.status,
					error: field(task, "error"),
					branch: branchOf(task),
					mergeRequestUrl: mergeRequestOf(task),
					mergeRequestError: field(task, "mergeRequestError"),
					changed: (task as Record<string, unknown>).changed,
					toolCalls: (task as Record<string, unknown>).toolCalls,
					approvalsDenied: (task as Record<string, unknown>).approvalsDenied,
					elapsedSeconds: (task as Record<string, unknown>).elapsedSeconds,
					modelCostMicros: (task as Record<string, unknown>).modelCostMicros,
					workNotSaved: workNotSaved(task),
				},
				title,
			);
			// The chat that started it says so in its transcript too.
			const chatId =
				field(task, "chatId") ?? this.remembered()[task.id]?.chatId;
			if (chatId)
				cloudTaskEnded.fire({ chatId, taskId: task.id, message, wake });
			const mr = mergeRequestOf(task);
			notifyAttention({
				key: `${chatId ?? "cloud"}:cloud:${task.id}`,
				message,
				urgent: task.status !== "completed",
				warning: task.status !== "completed",
				kind: task.status === "completed" ? "finished" : "failed",
				open: () => this.showPanel(),
				openLabel: "Show in Review",
				extra: mr
					? {
							label: "Open merge request",
							run: () =>
								void vscode.env.openExternal(vscode.Uri.parse(mr, true)),
						}
					: undefined,
			});
		}
		if (fresh.length > 0)
			await this.context.globalState.update(ANNOUNCED_KEY, [...this.announced]);
	}

	// ---- starting a task ----------------------------------------------------

	/** `/cloud <task>` from a chat. Asks nothing: anything that stops it comes
	 * back as a sentence (and maybe a one-click fix) for the chat's banner. */
	async startFromChat(args: {
		objective: string;
		chatId?: string;
		folder?: string;
		/** What to start from; asked when the branch is far behind and not given. */
		base?: CloudBaseChoice;
		/** The model the chat is on, so the task uses it too. */
		modelId?: string;
		/** Asks the person, in the chat, what to start from (the branch is far
		 * behind). Not given: the branch as it is. */
		chooseBase?: (base: CloudBase) => Promise<CloudBaseChoice | undefined>;
		/** One line saying what the start is doing now, for the chat to show. */
		progress?: (text: string) => void;
	}): Promise<CloudStartResult> {
		const progress = (text: string) => {
			try {
				args.progress?.(text);
			} catch {
				// Only a display.
			}
		};
		if (isBusiness())
			return {
				ok: false,
				message: "Cloud tasks are available to developers.",
			};
		// "--budget 20 fix the tests": the dollars the task may spend, then the task.
		const split = splitCloudOptions(args.objective);
		if ("error" in split) return { ok: false, message: split.error };
		const objective = split.objective;
		const spendBudgetUsd = split.spendBudgetUsd;
		// The model: --model on this task, else the cloud-task setting, else the
		// one the chat is on. A task has to be told: left to choose, the pod takes
		// the first endpoint its workspace lists, which may not be callable.
		const modelId =
			split.modelId ||
			vscode.workspace
				.getConfiguration("hitchquill")
				.get<string>("cloudTask.model", "")
				.trim() ||
			args.modelId ||
			undefined;
		if (!objective)
			return {
				ok: false,
				message:
					"Say what the cloud task should do after /cloud, for example: /cloud fix the failing tests.",
			};
		if (!serverConfigured())
			return {
				ok: false,
				message:
					"Cloud tasks run on a HitchQuill server, and this install has none. Set hitchquill.artifacts.serverUrl to your team's server to use them.",
			};
		const agent = await this.agent();
		if (!agent)
			return {
				ok: false,
				message: "Sign in to HitchQuill to run tasks in the cloud.",
				fix: "sign-in",
			};

		const folder =
			args.folder ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!folder)
			return {
				ok: false,
				message:
					"Open a folder first. A cloud task starts from this folder's repository.",
			};
		let local: Awaited<ReturnType<typeof inspectLocalRepository>> | undefined;
		try {
			local = await inspectLocalRepository(folder);
		} catch {
			// No repository with an origin here (a super folder, say): the task
			// brings the files the person chooses instead.
			local = undefined;
		}
		// Files are optional and explicit. With no repository the person is asked
		// once whether the task needs any (no files starts it empty); with one
		// they are offered only when asked for outright (/cloud --files). What is
		// chosen is shown, and agreed to, before anything else is signed in or sent.
		let files: Extract<PreparedFiles, { ok: true }> | undefined;
		if (!local || split.withFiles) {
			const ui = this.filesUi();
			const answer =
				local && split.withFiles
					? "choose"
					: await ui.ask({ hasRepository: Boolean(local) });
			if (answer === "cancel")
				return {
					ok: false,
					cancelled: true,
					message: "Cloud task not started.",
				};
			if (answer === "choose") {
				const prepared = await prepareTaskFiles({
					ui,
					startAt: folder,
					remembered: this.rememberedFiles(folder),
					what: "cloud task",
					prompt: objective,
				});
				if (!prepared.ok) return prepared;
				files = prepared;
				await this.rememberFiles(folder, prepared.paths);
			}
		}
		let credential: Awaited<ReturnType<typeof readGlabCredential>>;
		if (local) {
			const host = new URL(local.repository).hostname;
			try {
				credential = await readGlabCredential(host);
			} catch {
				credential = undefined;
			}
			if (!credential) {
				return {
					ok: false,
					message: `The cloud task pushes as you, so it needs your GitLab sign-in for ${host}.`,
					fix: "run-command",
					command: `glab auth login --hostname ${host}`,
					label: "Sign In to GitLab",
				};
			}
		}

		// A branch far behind the default branch: the person says what the task
		// starts from, before anything is signed in or pushed.
		let baseChoice: CloudBaseChoice = args.base ?? "branch";
		let early: Awaited<ReturnType<typeof inspectBranch>> | undefined;
		if (local && !args.base) {
			early = await inspectBranch(folder).catch(() => undefined);
			if (early && isFarBehind({ behindDefault: early.behindDefault })) {
				const picked = await (
					args.chooseBase ?? (async () => "branch" as const)
				)({
					branch: early.branch,
					defaultBranch: early.defaultBranch,
					behindDefault: early.behindDefault,
					uncommitted: (await describeCloudBase(folder)).uncommitted,
				});
				if (!picked)
					return {
						ok: false,
						cancelled: true,
						message: "Cloud task not started.",
					};
				baseChoice = picked;
			}
		}

		progress("Checking the task options");
		let available: Awaited<ReturnType<HitchQuillAgent["listCloudProfiles"]>>;
		try {
			available = await agent.listCloudProfiles();
		} catch (error) {
			return this.failure(error, "reading the task options");
		}
		const profile = chooseProfile(
			await toolchainHint(folder),
			available.profiles,
		);
		// A Databricks sign-in already stored with the server (Library, Sign-ins)
		// is used as scheduled tasks use it: the server renews it itself, so no
		// browser round-trip and nothing shared with the editor's own sign-in.
		const storedModelSignIn = await hasStoredDatabricksSignIn(agent);
		// Otherwise the task's own Databricks sign-in, made now in the browser.
		// Not the editor's: Databricks revokes a refresh token when it renews, so a
		// shared one would sign the editor out the first time the pod renewed.
		let modelCredential:
			| Awaited<ReturnType<typeof signInToDatabricks>>
			| undefined;
		if (!storedModelSignIn) {
			const workspaceUrl = vscode.workspace
				.getConfiguration("hitchquill.provider")
				.get<string>("databricksHost", "")
				.trim();
			if (!workspaceUrl)
				return {
					ok: false,
					message:
						"A cloud task signs in to Databricks as you, and no Databricks workspace is set.",
					fix: "databricks-host",
				};
			progress("Waiting for the Databricks sign-in in your browser");
			try {
				modelCredential = await signInToDatabricks({
					workspaceUrl,
					openBrowser: (url) =>
						Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
				});
			} catch (error) {
				return {
					ok: false,
					message: `The cloud task could not get its own Databricks sign-in: ${error instanceof Error ? error.message : String(error)}`,
					fix: "retry",
				};
			}
		}
		// The MCP servers that can work from a pod go with the task, tokens and
		// all; the rest stay here and the banner says so.
		let mcp: CloudMcpChoice = { servers: [], skipped: [] };
		try {
			mcp = (await this.mcp?.(folder)) ?? mcp;
		} catch (error) {
			this.output.warn(
				`Cloud task: could not read your MCP servers: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (mcp.servers.length > 0)
			this.output.info(
				`Cloud task: sending MCP servers ${mcp.servers.map((server) => server.id).join(", ")} (tokens are not logged).`,
			);
		// The person's HitchQuill memory, so the agent in the pod follows the same
		// preferences it does here (and may name its branch by them).
		const memory = await readUserMemory().catch(() => undefined);
		const forwarded = pickEnvironment(available.forwardedEnv, process.env);
		if (Object.keys(forwarded).length > 0)
			this.output.info(
				`Cloud task: sending ${Object.keys(forwarded).join(", ")} with the task (values are not logged).`,
			);
		const author = await readGitAuthor(folder);

		const uploadFiles = async (): Promise<
			string | CloudStartResult | undefined
		> => {
			if (!files) return undefined;
			// The person saw the list and said yes; only now do the files leave.
			progress(
				`Sending ${files.plan.files.length} file${files.plan.files.length === 1 ? "" : "s"} to HitchQuill's server`,
			);
			try {
				return (await agent.uploadTaskBundle(files.packed.data)).id;
			} catch (error) {
				return this.failure(error, "sending the files");
			}
		};
		if (!local) {
			const uploaded = await uploadFiles();
			if (typeof uploaded === "object") return uploaded;
			try {
				const result = await agent.startCloudTask({
					// No files is said outright: a task with no source is never an accident.
					...(uploaded
						? { bundleId: uploaded }
						: { workspace: "empty" as const }),
					objective,
					...(modelCredential
						? {
								modelCredential: {
									provider: "databricks" as const,
									workspaceUrl: modelCredential.workspaceUrl,
									refreshToken: modelCredential.refreshToken,
									clientId: modelCredential.clientId,
								},
							}
						: {}),
					...(profile ? { profile } : {}),
					...(Object.keys(forwarded).length > 0
						? { forwardedEnv: forwarded }
						: {}),
					...(mcp.servers.length > 0 ? { mcpServers: mcp.servers } : {}),
					...(memory ? { memory } : {}),
					...(spendBudgetUsd ? { spendBudgetUsd } : {}),
					...(modelId ? { modelId } : {}),
					liveApprovals: true,
					...(args.chatId ? { chatId: args.chatId } : {}),
				});
				const id = result.run.id;
				await this.remember(id, {
					objective,
					...(args.chatId ? { chatId: args.chatId } : {}),
					startedAt: new Date().toISOString(),
				});
				void this.refresh();
				const notes = [
					FILES_TASK_NOTE,
					files?.skills.length
						? `Skills sent: ${files.skills.join(", ")}.`
						: "",
					files && files.plan.left.length
						? `Left out: ${files.plan.left.length} item${files.plan.left.length === 1 ? "" : "s"} (secrets, dependencies, build output).`
						: "",
					memory ? "Your HitchQuill memory goes with it." : "",
					modelId ? `It uses ${modelId}.` : "",
					spendBudgetUsd
						? `It stops at $${spendBudgetUsd} of model spend; what it has done by then is kept in its results.`
						: "",
					describeCloudMcp(mcp),
					...result.warnings,
				].filter(Boolean);
				return {
					ok: true,
					taskId: id,
					// No branch: the answer is a report and files, not a merge request.
					branch: "",
					note: notes.join(" "),
					details: notes as string[],
				};
			} catch (error) {
				return this.failure(error, "starting the task");
			}
		}
		if (!local || !credential)
			return { ok: false, message: "This folder has no repository." };

		// Last, once the task can really start: a pod only gets code from
		// GitLab, so what is here (uncommitted work and unpushed commits too) is
		// pushed to a branch of its own and the task starts from that.
		// The task works on a branch of its own, named from the branch this chat
		// is on and what the task does, and its work comes back as a merge
		// request into that branch. What the chat's worktree holds is what it
		// starts from (a snapshot of it, when it has work the remote lacks).
		const info =
			early ??
			(await inspectBranch(folder).catch(
				() =>
					({
						remoteHasBranch: false,
					}) as Awaited<ReturnType<typeof inspectBranch>>,
			));
		if (baseChoice !== "branch" && !info.defaultBranch)
			return {
				ok: false,
				message:
					"Couldn't find this repository's default branch to start from. Start from this branch as it is, or try again.",
			};
		const names = await chooseCloudBranches({
			// A fresh branch off the default branch is named like any other task
			// from the trunk (cloud/<what it does>), not after this branch.
			currentBranch: baseChoice === "main" ? undefined : info.branch,
			objective,
			exists: (name) => remoteHasBranch(folder, name),
		}).catch(() => undefined);
		let snapshot: Awaited<ReturnType<typeof pushSnapshot>>;
		let rebase: Awaited<ReturnType<typeof rebaseCheckout>> | undefined;
		if (baseChoice === "rebased") {
			// The chat's own branch is brought up to date first, in place; the task
			// then starts from it like from any other state of this checkout.
			progress(`Updating this branch from ${info.defaultBranch}`);
			try {
				rebase = await rebaseCheckout(folder, `origin/${info.defaultBranch}`);
			} catch (error) {
				if (error instanceof RebaseConflictError)
					return {
						ok: false,
						message: error.message,
						conflict: { files: error.files, onto: error.onto },
					};
				return {
					ok: false,
					message: error instanceof Error ? error.message : String(error),
				};
			}
			if (rebase.stashConflicts.length > 0)
				return {
					ok: false,
					message: `This branch was updated from ${info.defaultBranch}, but your uncommitted changes collide with it in ${rebase.stashConflicts.slice(0, 3).join(", ")}. They are safe in \`git stash\` and the old branch is kept as ${rebase.backupRef}. Nothing was started: resolve the files, then start again.`,
				};
		}
		progress("Pushing your work to GitLab");
		try {
			if (baseChoice === "main") {
				// Nothing of this checkout goes: the pod clones main as GitLab has it.
				const tip = await remoteBranchCommit(
					folder,
					`origin/${info.defaultBranch}`,
				);
				if (!tip)
					throw new Error(`origin/${info.defaultBranch} could not be read`);
				snapshot = { commit: tip, included: 0, leftOut: [] };
			} else {
				snapshot = await pushSnapshot(folder, {
					...(names ? { branch: names.startBranch } : {}),
				});
			}
		} catch (error) {
			return {
				ok: false,
				message: `Your work could not be pushed for the cloud task to start from: ${error instanceof Error ? error.message : String(error)}.`,
				fix: "retry",
			};
		}
		if (snapshot.branch)
			this.output.info(
				`Cloud task: pushed your work to ${snapshot.branch} (${snapshot.included} uncommitted files, ${snapshot.leftOut.length} left out).`,
			);

		const mergeTarget =
			baseChoice === "main"
				? info.defaultBranch
				: baseChoice === "rebased"
					? snapshot.branch
					: chooseMergeTarget({
							branch: info.branch,
							defaultBranch: info.defaultBranch,
							remoteHasBranch: info.remoteHasBranch,
							snapshotBranch: snapshot.branch,
						});
		// Files that go beside the clone, when the person asked for them.
		const alsoUploaded = await uploadFiles();
		if (typeof alsoUploaded === "object") return alsoUploaded;
		try {
			const result = await agent.startCloudTask({
				repository: local.repository,
				...(alsoUploaded ? { bundleId: alsoUploaded } : {}),
				baseRef: snapshot.commit,
				...(names ? { taskBranch: names.taskBranch } : {}),
				...(mergeTarget ? { mergeTarget } : {}),
				...(snapshot.branch ? { startBranch: snapshot.branch } : {}),
				objective,
				gitCredential: credential,
				...(modelCredential
					? {
							modelCredential: {
								provider: "databricks" as const,
								workspaceUrl: modelCredential.workspaceUrl,
								refreshToken: modelCredential.refreshToken,
								clientId: modelCredential.clientId,
							},
						}
					: {}),
				...(author ? { author } : {}),
				...(profile ? { profile } : {}),
				...(Object.keys(forwarded).length > 0
					? { forwardedEnv: forwarded }
					: {}),
				...(mcp.servers.length > 0 ? { mcpServers: mcp.servers } : {}),
				...(memory ? { memory } : {}),
				...(spendBudgetUsd ? { spendBudgetUsd } : {}),
				...(modelId ? { modelId } : {}),
				// This app asks the person about anything the task wants to do that
				// needs approval, so the pod waits for the answer.
				liveApprovals: true,
				...(args.chatId ? { chatId: args.chatId } : {}),
			});
			const id = result.run.id;
			await this.remember(id, {
				objective,
				...(args.chatId ? { chatId: args.chatId } : {}),
				startedAt: new Date().toISOString(),
			});
			void this.refresh();
			const notes = [
				files
					? `${files.plan.files.length} file${files.plan.files.length === 1 ? "" : "s"} go beside the repository (never committed).`
					: "",
				names ? `It works on ${names.taskBranch}.` : "",
				mergeTarget
					? `When it finishes it opens a merge request into ${mergeTarget}; nothing changes in this worktree.`
					: "",
				baseChoice === "main"
					? `It starts from a fresh branch off ${info.defaultBranch}; this branch's work and your uncommitted files are not included.`
					: "",
				baseChoice === "rebased"
					? `This branch was updated from ${info.defaultBranch} first${rebase ? ` (the old branch is kept as ${rebase.backupRef})` : ""}, and the task's merge request goes into ${snapshot.branch}, so it shows only what the task changed.`
					: "",
				baseChoice === "branch" && info.behindDefault && info.defaultBranch
					? `This branch is ${info.behindDefault} commit${info.behindDefault === 1 ? "" : "s"} behind ${info.defaultBranch} (fetched just now); the task starts from your branch as it is.`
					: "",
				snapshot.branch
					? `It starts from a snapshot of your work, pushed to ${snapshot.branch}${snapshot.included ? ` (${snapshot.included} uncommitted file${snapshot.included === 1 ? "" : "s"} included)` : ""}.`
					: "",
				snapshot.leftOut.length
					? `Left out: ${snapshot.leftOut.slice(0, 3).join(", ")}${snapshot.leftOut.length > 3 ? ` and ${snapshot.leftOut.length - 3} more` : ""} (they look like secrets, or are very large).`
					: "",
				memory ? "Your HitchQuill memory goes with it." : "",
				modelId ? `It uses ${modelId}.` : "",
				spendBudgetUsd
					? `It stops at $${spendBudgetUsd} of model spend; what it has done by then stays on its branch.`
					: "",
				describeCloudMcp(mcp),
				credential.refreshToken
					? "When it renews your GitLab sign-in, glab on this computer signs out."
					: "",
				...result.warnings,
			].filter(Boolean);
			return {
				ok: true,
				taskId: id,
				branch: branchOf(result.run),
				...(memoryMentionsBranches(memory) ? { namedByMemory: true } : {}),
				...(notes.length
					? { note: notes.join(" "), details: notes as string[] }
					: {}),
				...(mergeTarget ? { mergeTarget } : {}),
				base: {
					// "main" is a fresh start and "rebased" is up to date: neither is
					// behind anything, so the banner has no warning to give.
					...((baseChoice === "main" ? info.defaultBranch : info.branch)
						? {
								branch:
									baseChoice === "main" ? info.defaultBranch : info.branch,
							}
						: {}),
					...(info.defaultBranch ? { defaultBranch: info.defaultBranch } : {}),
					...(baseChoice === "branch" && info.behindDefault !== undefined
						? { behindDefault: info.behindDefault }
						: baseChoice === "branch"
							? {}
							: { behindDefault: 0 }),
					uncommitted: snapshot.included,
				},
			};
		} catch (error) {
			return this.failure(error, "starting the task");
		}
	}

	/** Downloads what a task that brought files saved, into a folder of its own,
	 * and opens the report (or the folder when there is none). */
	/** Downloads the files a task saved on the server and opens them: its
	 * report when it wrote one, else the folder they are in. */
	async openResults(taskId: string): Promise<void> {
		const agent = await this.agent();
		if (!agent) return;
		try {
			const data = await agent.downloadTaskOutputs(taskId);
			const folder = join(
				this.context.globalStorageUri.fsPath,
				"cloud-results",
				taskId.replace(/[^\w-]/g, "_"),
			);
			await rm(folder, { recursive: true, force: true });
			await extractBundle(data, folder);
			const report = vscode.Uri.file(join(folder, BUNDLE_REPORT_FILE));
			const hasReport = await stat(report.fsPath).then(
				() => true,
				() => false,
			);
			if (hasReport)
				await vscode.commands.executeCommand("vscode.open", report);
			// No report: the folder itself (the report's path would not exist).
			else
				await vscode.commands.executeCommand(
					"revealFileInOS",
					vscode.Uri.file(folder),
				);
		} catch (error) {
			void vscode.window.showWarningMessage(
				`Couldn't open the results: ${describeTaskProblem(error).message}`,
			);
		}
	}

	private failure(error: unknown, doing: string): CloudStartResult {
		const problem = describeTaskProblem(error);
		this.output.warn(`Cloud task: ${doing} failed: ${problem.message}`);
		if (
			problem.kind === "not-enabled" ||
			problem.kind === "developers-only" ||
			problem.kind === "sign-in"
		) {
			this.unavailable = problem.message;
			this.unavailableFix = problem.kind === "sign-in" ? "sign-in" : undefined;
		}
		return {
			ok: false,
			message: problem.message,
			...(problem.kind === "sign-in" ? { fix: "sign-in" as const } : {}),
		};
	}
}

/** The sub-agent counts a worker reports on a run, when it started any. */
export function subAgentsOf(task: unknown): {
	subAgents?: { started: number; running: number; waiting: number };
} {
	const run = task as Record<string, unknown>;
	const count = (key: string) => {
		const value = run[key];
		return typeof value === "number" && Number.isFinite(value) && value >= 0
			? Math.floor(value)
			: 0;
	};
	const started = count("subAgentsStarted");
	if (started <= 0) return {};
	return {
		subAgents: {
			started,
			running: count("subAgentsRunning"),
			waiting: count("subAgentsWaiting"),
		},
	};
}

/** The options a caller may pass to read a log: numbers, a flag and search text only. */
export function cleanLogOptions(value: unknown): {
	after?: number;
	limit?: number;
	tail?: boolean;
	q?: string;
} {
	if (!value || typeof value !== "object") return {};
	const input = value as Record<string, unknown>;
	const number = (name: string) =>
		typeof input[name] === "number" && Number.isFinite(input[name])
			? Math.max(0, Math.floor(input[name] as number))
			: undefined;
	const after = number("after");
	const limit = number("limit");
	return {
		...(after !== undefined ? { after } : {}),
		...(limit !== undefined && limit > 0
			? { limit: Math.min(limit, 200) }
			: {}),
		...(typeof input.tail === "boolean" ? { tail: input.tail } : {}),
		...(typeof input.q === "string" && input.q.trim()
			? { q: input.q.trim().slice(0, 200) }
			: {}),
	};
}

/** Answers the agent's `cloud_log_request` events. The chat is the session the
 * event came from: the request carries no chat id, so the model cannot ask for
 * another chat's tasks. */
export function answerAgentLogRequests(
	service: CloudTasks,
	daemon: {
		onUpdate(
			listener: (sessionId: string, runId: string, event: AgentEvent) => void,
		): vscode.Disposable;
		answerCloudLog(
			sessionId: string,
			runId: string,
			requestId: string,
			text: string,
		): Promise<void>;
	},
): vscode.Disposable {
	return daemon.onUpdate((sessionId, runId, event) => {
		if (event.type !== "cloud_log_request") return;
		void service
			.readLogForChat(sessionId, requestFromEvent(event))
			.catch((error: unknown) => describeLogError(error))
			.then((text) =>
				daemon.answerCloudLog(
					sessionId,
					runId,
					event.requestId,
					text.slice(0, 60_000),
				),
			)
			.catch(() => undefined);
	});
}

export function registerCloudTaskCommands(
	context: vscode.ExtensionContext,
	service: CloudTasks,
): void {
	context.subscriptions.push(
		service,
		// Internal: what a chat's agent should know about its cloud tasks.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.chatContext",
			(chatId?: string) =>
				service.chatContext(typeof chatId === "string" ? chatId : ""),
		),
		// Internal: a task's log, raw, for the Review viewer.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.readLog",
			(taskId?: unknown, options?: unknown, chatId?: unknown) =>
				service.readLog(
					typeof taskId === "string" ? taskId : "",
					cleanLogOptions(options),
					typeof chatId === "string" && chatId ? chatId : undefined,
				),
		),
		vscode.commands.registerCommand("hitchquill.cloudTask.show", () =>
			service.showPanel(),
		),
		// Internal: the fix a /cloud banner offers, run where it can be seen.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.runCommand",
			(args?: { command?: string; cwd?: string; name?: string }) =>
				typeof args?.command === "string"
					? runInTerminal(args.command, {
							name: args.name ?? "HitchQuill",
							...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
						})
					: undefined,
		),
		// Internal: what a task started from this folder would start from, for
		// the card the model's suggestion shows before it is started.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.describeBase",
			async (folder?: string) =>
				typeof folder === "string" && folder
					? await describeCloudBase(folder)
					: undefined,
		),
		// Internal: the chat's answer to a task waiting for approval.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.answerApproval",
			(args?: {
				taskId?: string;
				requestId?: string;
				decision?: string;
				always?: boolean;
			}) =>
				typeof args?.taskId === "string" &&
				typeof args?.requestId === "string" &&
				(args.decision === "approve" || args.decision === "deny")
					? service.answerApproval(
							args.taskId,
							args.requestId,
							args.decision,
							args.always === true,
						)
					: undefined,
		),
		// Internal: the chat's /cloud. Not in the palette.
		vscode.commands.registerCommand(
			"hitchquill.cloudTask.start",
			(args?: {
				objective?: string;
				chatId?: string;
				folder?: string;
				modelId?: string;
				base?: CloudBaseChoice;
				chooseBase?: (base: CloudBase) => Promise<CloudBaseChoice | undefined>;
				progress?: (text: string) => void;
			}) =>
				service.startFromChat({
					...(args?.base ? { base: args.base } : {}),
					...(typeof args?.chooseBase === "function"
						? { chooseBase: args.chooseBase }
						: {}),
					...(typeof args?.progress === "function"
						? { progress: args.progress }
						: {}),
					objective: typeof args?.objective === "string" ? args.objective : "",
					...(typeof args?.modelId === "string" && args.modelId
						? { modelId: args.modelId }
						: {}),
					...(typeof args?.chatId === "string" ? { chatId: args.chatId } : {}),
					...(typeof args?.folder === "string" ? { folder: args.folder } : {}),
				}),
		),
	);
}
