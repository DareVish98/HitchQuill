/**
 * A cloud run's own page in the app: its row, its logs and the few things the
 * page may do with it, read from the HitchQuill server as HitchQuill Code's
 * cloud task tab reads them (cloudTasks.ts), without the editor. The app has
 * no terminals, so a run never offers one here.
 */
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	BUNDLE_REPORT_FILE,
	extractBundle,
} from "@hitchquill/core/task-bundle";
import {
	branchUrl,
	type CloudTask,
	describeSpend,
	describeTaskProblem,
	type HitchQuillAgent,
	HitchQuillApiError,
	isLiveStatus,
	statusLabel,
	taskTitle,
} from "@hitchquill/sdk";
import type {
	CloudActKind,
	CloudLogOptions,
	CloudTaskRow,
	ScheduledCloud,
} from "./scheduled.js";

/** What the run page needs from the app. */
export type CloudRunHost = {
	/** The signed-in server, or undefined when there is none. */
	agent(): Promise<HitchQuillAgent | undefined>;
	/** Where one run's saved files are put. */
	resultsFolder(taskId: string): string;
	/** Shows downloaded results: the report when there is one, else the folder. */
	open(path: string, isFolder: boolean): Promise<void>;
	/** The models a running task may be switched to (none when unknown). */
	models?(): Promise<Array<{ id: string; label: string }>>;
	now?(): number;
};

export const NO_TERMINALS =
	"This app has no terminals. Use HitchQuill Code to open a terminal on the task's pod.";

/** How long a scheduled task's name is trusted before it is asked for again. */
const NAMES_FOR_MS = 5 * 60_000;

function field(task: CloudTask, name: string): string | undefined {
	const value = (task as Record<string, unknown>)[name];
	return typeof value === "string" && value ? value : undefined;
}

/** The branch a task pushes to, or "" when it has none (as in HitchQuill Code). */
export function branchOf(task: CloudTask): string {
	const run = task as Record<string, unknown>;
	if (typeof run.bundleId === "string" && run.bundleId) return "";
	if (run.permissionMode === "read-only" || run.branch === "") return "";
	if (typeof run.branch === "string" && run.branch) return run.branch;
	if (typeof run.taskBranch === "string" && run.taskBranch)
		return run.taskBranch;
	return `hitchquill/${task.id}`;
}

function mergeRequestOf(task: CloudTask): string | undefined {
	const url = (task as Record<string, unknown>).mergeRequestUrl;
	return typeof url === "string" && /^https:\/\/\S+$/.test(url)
		? url
		: undefined;
}

function resultsOf(
	task: CloudTask,
): { files: number; bytes: number } | undefined {
	const { outputFiles: files, outputBytes: bytes } = task;
	return typeof files === "number" && files > 0
		? { files, bytes: typeof bytes === "number" ? bytes : 0 }
		: undefined;
}

function dotState(status: string): "running" | "done" | "failed" | "stopped" {
	if (isLiveStatus(status)) return "running";
	if (status === "completed") return "done";
	if (status === "failed") return "failed";
	return "stopped";
}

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

function subAgentsOf(task: CloudTask): {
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

/** The scheduled task a run belongs to (`scheduled:<task>:<slot>`). */
function scheduleOf(task: CloudTask): string | undefined {
	const key = (task as Record<string, unknown>).idempotencyKey;
	if (typeof key !== "string" || !key.startsWith("scheduled:")) return;
	const id = key.slice("scheduled:".length).split(":")[0];
	return id || undefined;
}

/** What the server said, as a sentence a person can act on. */
function problem(error: unknown): Error {
	return new Error(describeTaskProblem(error).message);
}

/** One cloud run as the page draws it. */
export function cloudRunRow(
	task: CloudTask,
	options: { title?: string; cancelling?: boolean } = {},
): CloudTaskRow {
	const branch = branchOf(task);
	const repository = field(task, "repository");
	const url = branch ? branchUrl(repository ?? "", branch) : undefined;
	const error = field(task, "error");
	const results = resultsOf(task);
	const spend = describeSpend(task);
	const approval = waitingOn(task);
	const mergeRequestUrl = mergeRequestOf(task);
	const live = isLiveStatus(task.status);
	return {
		id: task.id,
		...(repository ? { repository } : {}),
		title: options.title || taskTitle(task),
		status: task.status,
		label: statusLabel(task.status),
		state: dotState(task.status),
		live,
		branch,
		...(results ? { results } : {}),
		...(url ? { branchUrl: url } : {}),
		...(field(task, "createdAt")
			? { createdAt: field(task, "createdAt") }
			: {}),
		...(field(task, "updatedAt")
			? { updatedAt: field(task, "updatedAt") }
			: {}),
		...(field(task, "chatId") ? { fromChat: field(task, "chatId") } : {}),
		model: field(task, "modelId") ?? "",
		...(mergeRequestUrl ? { mergeRequestUrl } : {}),
		...(field(task, "mergeTarget")
			? { mergeTarget: field(task, "mergeTarget") }
			: {}),
		...(error ? { error: error.slice(0, 300) } : {}),
		...(spend ? { spend } : {}),
		cancelling: live && options.cancelling === true,
		...(approval ? { approval } : {}),
		// The app has no terminals: never offered.
		terminal: false,
		activity: [],
		...subAgentsOf(task),
	};
}

type RunMethods = Required<
	Pick<ScheduledCloud, "task" | "readLog" | "act" | "downloadFiles">
>;

/** The run page's methods of the app's ScheduledCloud. */
export function createCloudRun(host: CloudRunHost): RunMethods {
	const cancelling = new Set<string>();
	const names = new Map<string, string>();
	let namesAt = Number.NEGATIVE_INFINITY;
	const now = () => (host.now ? host.now() : Date.now());

	const require = async (): Promise<HitchQuillAgent> => {
		const agent = await host.agent();
		if (!agent)
			throw new Error("Sign in to a HitchQuill server to see cloud runs.");
		return agent;
	};

	/** The run, or undefined when the server has no such task. */
	const read = async (
		agent: HitchQuillAgent,
		id: string,
	): Promise<CloudTask | undefined> => {
		try {
			return (await agent.getCloudTask(id)).run;
		} catch (error) {
			if (error instanceof HitchQuillApiError && error.status === 404)
				return undefined;
			throw problem(error);
		}
	};

	/** A scheduled run is called by its task's name; best effort. */
	const nameOf = async (
		agent: HitchQuillAgent,
		task: CloudTask,
	): Promise<string | undefined> => {
		const schedule = scheduleOf(task);
		if (!schedule) return undefined;
		if (!names.has(schedule) && now() - namesAt > NAMES_FOR_MS) {
			namesAt = now();
			try {
				names.clear();
				for (const entry of await agent.listScheduledTasks())
					if (entry.name) names.set(entry.id, entry.name);
			} catch {
				// The run's own title will do.
			}
		}
		return names.get(schedule);
	};

	const downloadFiles = async (cloudTaskId: string): Promise<string> => {
		const agent = await require();
		let data: Buffer;
		try {
			data = await agent.downloadTaskOutputs(cloudTaskId);
		} catch (error) {
			throw problem(error);
		}
		const folder = host.resultsFolder(cloudTaskId);
		await rm(folder, { recursive: true, force: true });
		await extractBundle(data, folder);
		return folder;
	};

	return {
		async task(cloudTaskId) {
			const agent = await require();
			const [task, models] = await Promise.all([
				read(agent, cloudTaskId),
				host.models
					? host.models().catch(() => [])
					: Promise.resolve<Array<{ id: string; label: string }>>([]),
			]);
			if (!task) return { task: null, models };
			if (!isLiveStatus(task.status)) cancelling.delete(task.id);
			const title = await nameOf(agent, task);
			return {
				task: cloudRunRow(task, {
					...(title ? { title } : {}),
					cancelling: cancelling.has(task.id),
				}),
				models: models.filter((model) => model.id),
			};
		},

		async readLog(cloudTaskId, options: CloudLogOptions) {
			const agent = await require();
			try {
				return await agent.readCloudTaskLog(cloudTaskId, options);
			} catch (error) {
				throw problem(error);
			}
		},

		async act(cloudTaskId, kind: CloudActKind, extra) {
			const agent = await require();
			if (kind === "terminal") return { text: NO_TERMINALS };
			const task = await read(agent, cloudTaskId);
			if (!task) throw new Error("That cloud task is gone.");
			try {
				switch (kind) {
					case "openMergeRequest": {
						const url = mergeRequestOf(task);
						return url ? { url } : { text: "This task has no merge request." };
					}
					case "openBranch": {
						const branch = branchOf(task);
						const url = branch
							? branchUrl(field(task, "repository") ?? "", branch)
							: undefined;
						return url && /^https:\/\//.test(url)
							? { url }
							: { text: "This task has no branch to open." };
					}
					case "copyBranch": {
						const branch = branchOf(task);
						return branch
							? { text: branch }
							: { text: "This task has no branch." };
					}
					case "cancel": {
						if (!isLiveStatus(task.status)) return undefined;
						cancelling.add(task.id);
						try {
							await agent.cancelCloudTask(task.id);
						} catch (error) {
							cancelling.delete(task.id);
							throw error;
						}
						return undefined;
					}
					case "approve":
					case "deny":
					case "always": {
						const waiting = waitingOn(task);
						if (!extra.requestId || waiting?.requestId !== extra.requestId)
							return {
								text: "That request is no longer waiting: it was answered, timed out, or the task moved on.",
							};
						await agent.answerCloudApproval(task.id, {
							requestId: extra.requestId,
							decision: kind === "deny" ? "deny" : "approve",
							...(kind === "always" ? { always: true } : {}),
						});
						return undefined;
					}
					case "model": {
						if (!extra.modelId || !isLiveStatus(task.status)) return undefined;
						await agent.changeCloudTaskModel(task.id, extra.modelId);
						return undefined;
					}
					case "openResults": {
						const folder = await downloadFiles(task.id);
						const report = join(folder, BUNDLE_REPORT_FILE);
						const hasReport = await stat(report).then(
							() => true,
							() => false,
						);
						await host.open(hasReport ? report : folder, !hasReport);
						return undefined;
					}
					default:
						return undefined;
				}
			} catch (error) {
				throw error instanceof HitchQuillApiError ? problem(error) : error;
			}
		},

		downloadFiles,
	};
}
