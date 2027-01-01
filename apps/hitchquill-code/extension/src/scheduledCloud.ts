import { basename } from "node:path";
import type { Schedule } from "@hitchquill/core/schedule";
import type {
	CloudScheduledRun,
	CloudScheduledTask,
	CloudScheduledTaskInput,
	CloudWaitingRun,
	HitchQuillAgent,
} from "@hitchquill/sdk";
import type { CloudSchedules, ScheduledTabData } from "./scheduledService";
import type {
	RunStatus,
	ScheduledRun,
	ScheduledTask,
	TaskInput,
} from "./scheduledTasks";

/**
 * Scheduled tasks that run in the cloud. The server keeps the schedule and
 * starts each run itself, on its own sign-ins when the deployment has them. When
 * it has none, a run waits "for your computer": the person's app starts it with
 * their own GitLab and Databricks sign-ins, which are never stored on the
 * server. Everything here is a thin translation between the server's shapes and
 * the Library's.
 */

export type CloudScheduleDeps = {
	/** A client for the person's server, or undefined when not signed in. */
	agent(): Promise<HitchQuillAgent | undefined>;
	/** True for the business edition, which has no cloud tasks. */
	isBusiness(): boolean;
	/** Project folders open in this window. */
	openFolders(): string[];
	/** The https address of a folder's `origin`, or undefined if it has none. */
	repositoryOf(folder: string): Promise<string | undefined>;
	/** Starts a waiting run with this person's own sign-ins. */
	startWithOwnSignIns(
		agent: HitchQuillAgent,
		waiting: CloudWaitingRun,
		folder: string | undefined,
	): Promise<
		{ ok: true; remoteRunId: string } | { ok: false; message: string }
	>;
	/**
	 * For a task with no repository: has the person choose the files (starting
	 * where `startAt` says, or from `remembered`), shows exactly what would be
	 * sent, and returns the packed bundle only after a yes. Nothing is sent here.
	 */
	chooseFiles(args: {
		startAt?: string;
		remembered?: string[];
		/** The task's instructions, checked for paths and skills they name. */
		prompt?: string;
	}): Promise<
		| { ok: true; data: Uint8Array; paths: string[] }
		| { ok: false; message: string }
	>;
	/** The files chosen for a task last time, on this computer. */
	rememberedFiles(taskId: string): string[] | undefined;
	rememberFiles(taskId: string, paths: string[]): Promise<void>;
};

/** A server run as the Library's run record. */
function toRun(taskId: string, run: CloudScheduledRun): ScheduledRun {
	let status: RunStatus;
	switch (run.status) {
		case "started": {
			const remote = run.remote?.status;
			status =
				remote === "completed"
					? "completed"
					: remote === "failed" ||
							remote === "cancelled" ||
							remote === "interrupted"
						? "failed"
						: "running";
			break;
		}
		case "waiting":
			status = "waiting";
			break;
		case "failed":
			status = "failed";
			break;
		default:
			status = "skipped";
	}
	const reason = run.reason ?? run.remote?.error;
	const result = cloudResult(run, status);
	// Read as the server may or may not send them (an older server has none).
	const extra = (run.remote ?? {}) as {
		outputFiles?: unknown;
		artifactUrls?: unknown;
	};
	const outputFiles =
		typeof extra.outputFiles === "number" && extra.outputFiles > 0
			? extra.outputFiles
			: undefined;
	const artifactUrls = Array.isArray(extra.artifactUrls)
		? extra.artifactUrls
				.filter(
					(url): url is string =>
						typeof url === "string" && /^https:\/\/\S+$/.test(url),
				)
				.slice(0, 20)
		: [];
	return {
		id: run.id,
		taskId,
		slot: run.slot,
		startedAt: run.createdAt,
		// How it started: on time, after a missed time, by hand, by its link,
		// or tried again after it could not start.
		kind:
			run.trigger === "catch-up" ||
			run.trigger === "manual" ||
			run.trigger === "webhook" ||
			run.trigger === "slack" ||
			run.trigger === "retry"
				? run.trigger
				: "scheduled",
		status,
		...(reason ? { reason } : {}),
		...(result ? { result } : {}),
		...(run.runId ? { cloudTaskId: run.runId } : {}),
		// The chat its result went to, brought in by whichever place did.
		...(typeof run.deliveredSessionId === "string" && run.deliveredSessionId
			? { sessionId: run.deliveredSessionId }
			: {}),
		...(run.remote?.mergeRequestUrl
			? { mergeRequestUrl: run.remote.mergeRequestUrl }
			: {}),
		...(outputFiles ? { outputFiles } : {}),
		...(artifactUrls.length ? { artifactUrls } : {}),
		...(typeof run.costMicros === "number"
			? { costMicros: run.costMicros }
			: {}),
		...(run.remote && status !== "running"
			? { finishedAt: run.updatedAt }
			: {}),
	};
}

/**
 * Where a cloud run's changes went, when it made any. A branch is named only
 * once the run has finished and changed something: a run is told its branch
 * name when it starts, long before anything (if ever) is pushed there. What
 * the agent said is read from the task's activity log (`answer`).
 */
function cloudResult(
	run: CloudScheduledRun,
	status: RunStatus,
): string | undefined {
	const remote = run.remote;
	if (status !== "completed" || remote?.changed !== true || !remote.branch)
		return undefined;
	return remote.mergeRequestUrl
		? `Its changes are on ${remote.branch}, with a merge request.`
		: `Its changes are on ${remote.branch}.`;
}

/** Lines the worker writes that are not the agent's own words: a step it
 * took (▶), a step's result (◀), an approval asked for (?), sub-agents
 * (▷ ↳ ◁), an error (!), the worker's notes (·) and the agent's reasoning
 * (∴, a line each, shown before its answer). */
const STEP_LINE = /^(?:▶|◀|\? asked for approval|▷|↳|◁|! error|· |∴(?: |$))/;

/** Chunks of a log read at a time. */
const ANSWER_CHUNKS = 100;

/** True when a step or note line is in `log`: the answer starts after it. */
function hasStepLine(log: string): boolean {
	return log.split("\n").some((line) => STEP_LINE.test(line));
}

/**
 * The agent's closing answer in a task's activity log: the lines after its
 * last step, without the worker's own notes at the end. A step's result can
 * run on over indented lines; those are not the answer either. Undefined when
 * the log ends on a step (the agent said nothing after it).
 */
export function closingAnswer(log: string): string | undefined {
	const lines = log.replace(/\r\n/g, "\n").split("\n");
	let end = lines.length;
	while (end > 0 && (!lines[end - 1].trim() || lines[end - 1].startsWith("· ")))
		end--;
	let start = end;
	while (start > 0 && !STEP_LINE.test(lines[start - 1])) start--;
	// Right after a step's result, its indented continuation lines.
	if (start > 0 && lines[start - 1].startsWith("◀"))
		while (start < end && lines[start].startsWith("  ")) start++;
	const answer = lines.slice(start, end).join("\n").trim();
	return answer || undefined;
}

export class CloudScheduleClient implements CloudSchedules {
	constructor(private readonly deps: CloudScheduleDeps) {}

	async availability(): Promise<{ ok: boolean; reason?: string }> {
		if (this.deps.isBusiness())
			return { ok: false, reason: "Cloud tasks are for developers." };
		const agent = await this.deps.agent();
		if (!agent)
			return { ok: false, reason: "Sign in to HitchQuill to use cloud tasks." };
		try {
			await agent.listScheduledTasks();
			return { ok: true };
		} catch (error) {
			const status = (error as { status?: number }).status;
			if (status === 403)
				return { ok: false, reason: "Cloud tasks are for developers." };
			if (status === 404 || status === 503)
				return {
					ok: false,
					reason: "This HitchQuill server does not run cloud tasks.",
				};
			throw error;
		}
	}

	private async require(): Promise<HitchQuillAgent> {
		const agent = await this.deps.agent();
		if (!agent) throw new Error("Sign in to HitchQuill to use cloud tasks.");
		return agent;
	}

	/** The open folder whose `origin` is this repository, if any. */
	private async folderFor(
		repository: string | null | undefined,
	): Promise<string | undefined> {
		if (!repository) return undefined;
		for (const folder of this.deps.openFolders())
			if (same(await this.deps.repositoryOf(folder), repository)) return folder;
		return undefined;
	}

	/** What a cloud task keeps: secret names and sign-in ids. Nothing when the
	 * server does not keep them. */
	private async accessOf(
		agent: HitchQuillAgent,
		id: string,
	): Promise<ScheduledTask["access"]> {
		try {
			const [secrets, connections] = await Promise.all([
				agent.listScheduledTaskSecrets(id),
				agent.getScheduledTaskConnections(id),
			]);
			return { secrets: secrets.map((item) => item.name), connections };
		} catch {
			return undefined;
		}
	}

	async signIns(): Promise<ScheduledTabData["signins"] | undefined> {
		const agent = await this.deps.agent();
		if (!agent) return undefined;
		try {
			const listed = await agent.listCloudConnections();
			return {
				connections: listed.connections.map((item) => ({
					id: item.id,
					name: item.name,
					host: item.host,
					status: item.status,
					kind: item.kind,
				})),
				consent: listed.consent,
			};
		} catch {
			return undefined;
		}
	}

	private async toTask(
		task: CloudScheduledTask,
		agent?: HitchQuillAgent,
	): Promise<ScheduledTask> {
		const access = agent ? await this.accessOf(agent, task.id) : undefined;
		return {
			...(access ? { access } : {}),
			id: task.id,
			name: task.name,
			prompt: task.prompt,
			// The open folder for the repository when there is one; else its
			// address. A task with no repository has no project.
			folder: task.repository
				? ((await this.folderFor(task.repository)) ?? task.repository)
				: "",
			...(task.bundleId ? { bundleId: task.bundleId } : {}),
			...(task.workspace === "empty" ? { emptyWorkspace: true } : {}),
			place: "cloud",
			schedule: task.schedule as Schedule,
			permissions: task.permissions,
			// A cloud task is a task of its own, not a chat.
			chatMode: "new",
			...(task.modelId ? { model: task.modelId } : {}),
			...(task.effort ? { effort: task.effort } : {}),
			...(task.spendCapUsd ? { spendCapUsd: Number(task.spendCapUsd) } : {}),
			...(task.webhook
				? { webhook: true, webhookFilter: task.webhookFilter ?? "any" }
				: {}),
			...(task.onDemand ? { onDemand: true } : {}),
			...(task.slackAsk?.enabled ? { slackAsk: task.slackAsk } : {}),
			...(task.pausedReason ? { pausedReason: task.pausedReason } : {}),
			...(typeof task.costMicros30d === "number"
				? { costMicros30d: task.costMicros30d }
				: {}),
			...(typeof task.costMicros7d === "number"
				? { costMicros7d: task.costMicros7d }
				: {}),
			...(typeof task.costMicrosAll === "number"
				? { costMicrosAll: task.costMicrosAll }
				: {}),
			enabled: task.enabled,
			createdAt: task.createdAt,
			updatedAt: task.updatedAt,
			handledThrough: task.updatedAt,
			cloudId: task.id,
		};
	}

	/** Every cloud task with its latest runs; `more` asks for up to that
	 * many runs of one task (a task page reading its older runs). */
	async list(more?: { id: string; limit: number }): Promise<
		Array<{
			task: ScheduledTask;
			runs: ScheduledRun[];
			runsTotal?: number;
			note?: string;
		}>
	> {
		const agent = await this.require();
		const tasks = await agent.listScheduledTasks();
		return Promise.all(
			tasks.map(async (task) => {
				const wanted = more?.id === task.id ? more.limit : 10;
				const runs: ScheduledRun[] = [];
				let total: number | undefined;
				while (runs.length < wanted) {
					const size = Math.min(100, wanted - runs.length);
					const page =
						typeof agent.scheduledRunsPage === "function"
							? await agent.scheduledRunsPage(task.id, size, runs.length)
							: {
									runs: await agent.listScheduledRuns(task.id, size),
									total: undefined,
								};
					if (typeof page.total === "number") total = page.total;
					runs.push(...page.runs.map((run) => toRun(task.id, run)));
					// An older client reads one page only: it has no offset.
					if (
						page.runs.length < size ||
						typeof agent.scheduledRunsPage !== "function"
					)
						break;
				}
				return {
					task: await this.toTask(task, agent),
					runs,
					...(typeof total === "number" ? { runsTotal: total } : {}),
				};
			}),
		);
	}

	async save(task: ScheduledTask, input: TaskInput): Promise<ScheduledTask> {
		const agent = await this.require();
		const repository = input.folder
			? await this.deps.repositoryOf(input.folder)
			: undefined;
		const existing = (await agent.listScheduledTasks()).find(
			(entry) => entry.id === task.id,
		);
		// Files are optional and explicit. None (the default) with no repository
		// is an empty task, said outright to the server. Chosen files (picked in
		// the form) are shown once more as a list, sent only on a yes, and kept
		// once on the server with the task, whether or not it also has a
		// repository. "keep" leaves the files the task already has.
		let bundleId: string | undefined;
		let uploaded: string | undefined;
		let chosen: string[] | undefined;
		if (input.files === "keep") {
			bundleId = existing?.bundleId ?? undefined;
		} else if (input.files) {
			const prepared = await this.deps.chooseFiles({
				...(input.folder ? { startAt: input.folder } : {}),
				remembered: input.files.paths,
				prompt: input.prompt,
			});
			if (!prepared.ok) throw new Error(prepared.message);
			chosen = prepared.paths;
			uploaded = (await agent.uploadTaskBundle(prepared.data)).id;
			bundleId = uploaded;
		}
		const body: CloudScheduledTaskInput = {
			name: input.name,
			prompt: input.prompt,
			...(repository ? { repository } : {}),
			...(bundleId ? { bundleId } : {}),
			...(!repository && !bundleId ? { workspace: "empty" as const } : {}),
			...(input.model ? { modelId: input.model } : {}),
			// An update replaces the whole task: leaving these out clears them.
			...(input.spendCapUsd ? { spendCapUsd: input.spendCapUsd } : {}),
			// The link itself is made and removed by its own calls (its address
			// is shown once); only which calls count goes with the task.
			...(input.webhook && input.webhookFilter
				? { webhookFilter: input.webhookFilter }
				: {}),
			...(input.effort
				? { effort: input.effort as CloudScheduledTaskInput["effort"] }
				: {}),
			// Sent every time: an update replaces the whole task.
			onDemand: input.onDemand === true,
			slackAsk: input.slackAsk?.enabled ? input.slackAsk : null,
			permissions: input.permissions ?? "read-only",
			schedule: input.schedule as Record<string, unknown>,
		};
		let saved: CloudScheduledTask;
		try {
			saved = existing
				? await agent.updateScheduledTask(existing.id, {
						...body,
						enabled: existing.enabled,
						version: existing.version,
					})
				: await agent.createScheduledTask(body);
		} catch (error) {
			// The files were sent for a task that was not saved: take them back.
			if (uploaded) await agent.deleteTaskBundle(uploaded).catch(() => {});
			throw error;
		}
		if (chosen) await this.deps.rememberFiles(saved.id, chosen);
		if (input.access) {
			try {
				await applyAccess(agent, saved.id, input.access);
			} catch (error) {
				throw new Error(
					`The task was saved, but its secrets or sign-ins were not: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return this.toTask(saved, agent);
	}

	/** What was chosen for a task's files last time, on this computer. */
	rememberedFiles(taskId: string): string[] | undefined {
		return this.deps.rememberedFiles(taskId);
	}

	/** What the agent of a finished cloud run said last, from the end of its
	 * activity log (the server keeps it; only its owner may read it). The log
	 * is read newest first; while the text has no step before the answer and
	 * older chunks exist, earlier ones are read, so a long report is whole. */
	async answer(cloudTaskId: string): Promise<string | undefined> {
		const agent = await this.require();
		const read = async (options: {
			tail?: boolean;
			after?: number;
			limit: number;
		}) => {
			const page = await agent.readCloudTaskLog(cloudTaskId, {
				...options,
				stream: "activity",
			});
			return "chunks" in page ? page : undefined;
		};
		const first = await read({ tail: true, limit: ANSWER_CHUNKS });
		let chunks = first?.chunks ?? [];
		// Stop at a step line (the answer starts after it) or the log's start.
		for (let pages = 0; pages < 500; pages++) {
			const oldest = chunks[0]?.seq;
			if (
				!first ||
				oldest === undefined ||
				oldest <= first.first ||
				hasStepLine(chunks.map((chunk) => chunk.text).join(""))
			)
				break;
			const after = Math.max(first.first - 1, oldest - 1 - ANSWER_CHUNKS);
			const older = await read({ after, limit: oldest - 1 - after });
			if (!older?.chunks.length) break;
			chunks = [...older.chunks, ...chunks];
		}
		return closingAnswer(chunks.map((chunk) => chunk.text).join(""));
	}

	/** One task, without its runs, secrets or sign-ins: what an action on it
	 * needs, in one request. Undefined when the server has no such task. */
	async find(id: string): Promise<ScheduledTask | undefined> {
		const agent = await this.require();
		const task = (await agent.listScheduledTasks()).find(
			(entry) => entry.id === id,
		);
		return task ? this.toTask(task) : undefined;
	}

	async setEnabled(task: ScheduledTask, enabled: boolean): Promise<void> {
		await (await this.require()).setScheduledTaskEnabled(task.id, enabled);
	}

	async cancelRun(task: ScheduledTask, runId: string): Promise<void> {
		await (await this.require()).cancelScheduledRun(task.id, runId);
	}

	/** Claims bringing a run's result into a chat for `place`, on the server,
	 * so every place the person is signed in to brings it in once: true when
	 * this place may, false when another has or did. Undefined when the server
	 * does not keep claims (it predates them): the caller decides alone. */
	async claimDelivery(
		task: ScheduledTask,
		run: ScheduledRun,
		place: string,
	): Promise<boolean | undefined> {
		return (await this.delivery(task, run, { place }))?.claimed;
	}

	/** Records the chat a run's result was brought into. */
	async deliveredTo(
		task: ScheduledTask,
		run: ScheduledRun,
		sessionId: string,
		place: string,
	): Promise<void> {
		await this.delivery(task, run, { place, sessionId });
	}

	/** Gives up a claim whose result could not be brought in. */
	async releaseDelivery(
		task: ScheduledTask,
		run: ScheduledRun,
		place: string,
	): Promise<void> {
		await this.delivery(task, run, { place, release: true });
	}

	private async delivery(
		task: ScheduledTask,
		run: ScheduledRun,
		body: { place: string; sessionId?: string; release?: boolean },
	): Promise<{ claimed: boolean } | undefined> {
		const agent = await this.require();
		if (typeof agent.scheduledRunDelivery !== "function") return undefined;
		try {
			return await agent.scheduledRunDelivery(task.id, run.id, body);
		} catch (error) {
			if ((error as { status?: unknown } | undefined)?.status === 404)
				return undefined;
			throw error;
		}
	}

	async setWebhook(
		task: ScheduledTask,
		on: boolean,
	): Promise<{ url?: string } | undefined> {
		const agent = await this.require();
		if (!on) {
			await agent.disableScheduledTaskWebhook(task.id);
			return undefined;
		}
		const made = await agent.enableScheduledTaskWebhook(task.id);
		return { url: made.url };
	}

	async remove(task: ScheduledTask): Promise<void> {
		await (await this.require()).deleteScheduledTask(task.id);
	}

	async runNow(task: ScheduledTask): Promise<void> {
		const agent = await this.require();
		// A run that is waiting for this computer starts here, now, instead of
		// queueing a second one behind it.
		if (await this.startWaitingFor(agent, task.id)) return;
		const run = await agent.runScheduledTaskNow(task.id);
		// The server could not start it without the person's own sign-ins, so
		// it waits for this computer: start it now, as the person just asked,
		// rather than leaving it waiting for a second click.
		if (run.status === "waiting") await this.startWaitingFor(agent, task.id);
	}

	/** Ids of the cloud tasks that have a run waiting for this computer. */
	async waitingTaskIds(): Promise<string[]> {
		const agent = await this.deps.agent();
		if (!agent) return [];
		try {
			return (await agent.listWaitingScheduledRuns()).map(
				(entry) => entry.task.id,
			);
		} catch {
			return [];
		}
	}

	/** Starts a task's waiting run with this person's sign-ins. True if there was one. */
	async startWaiting(taskId: string): Promise<boolean> {
		return this.startWaitingFor(await this.require(), taskId);
	}

	private async startWaitingFor(
		agent: HitchQuillAgent,
		taskId: string,
	): Promise<boolean> {
		const waiting = (await agent.listWaitingScheduledRuns()).find(
			(entry) => entry.task.id === taskId,
		);
		if (!waiting) return false;
		// A task that brings files has no folder to look up.
		const folder = await this.folderFor(waiting.launch.repository);
		const started = await this.deps.startWithOwnSignIns(agent, waiting, folder);
		if (!started.ok) throw new Error(started.message);
		await agent.markScheduledRunStarted(
			waiting.task.id,
			waiting.run.id,
			started.remoteRunId,
		);
		return true;
	}
}

/** Sets, replaces and removes a saved task's secrets and sign-ins. */
export async function applyAccess(
	agent: HitchQuillAgent,
	taskId: string,
	change: NonNullable<TaskInput["access"]>,
): Promise<void> {
	if (change.connections)
		await agent.setScheduledTaskConnections(
			taskId,
			change.connections,
			change.connectionsConsent === true,
		);
	if (change.secrets && Object.keys(change.secrets).length)
		await agent.setScheduledTaskSecrets(taskId, change.secrets);
	for (const name of change.removeSecrets ?? [])
		await agent.deleteScheduledTaskSecret(taskId, name);
}

/** Two repository addresses name the same repository. */
function same(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return false;
	const norm = (value: string) =>
		value
			.replace(/\.git$/i, "")
			.replace(/\/+$/, "")
			.toLowerCase();
	return norm(a) === norm(b);
}

/** A short name for a repository address, for a task whose folder is not open. */
export function repositoryName(repository: string): string {
	return basename(repository).replace(/\.git$/i, "") || repository;
}
