import { createHash } from "node:crypto";
import type { TaskEvent } from "@hitchquill/protocol";
import { TaskGraph } from "./index.js";
import {
	type PersistedTaskRecord,
	TaskSchedulerStore,
} from "./task-scheduler-store.js";

export { TaskSchedulerStore } from "./task-scheduler-store.js";

export function deterministicTaskId(
	parentRunId: string,
	commandId: string,
): string {
	return `task-${createHash("sha256")
		.update(`${parentRunId}\0${commandId}`)
		.digest("hex")
		.slice(0, 12)}`;
}

export type TaskSpawnInput = {
	commandId: string;
	parentRunId: string;
	sessionId: string;
	description: string;
	subagentType: string;
	definitionId: string;
	prompt: string;
	model?: string;
	runInBackground: boolean;
	dependsOn?: string[];
	// Set when the task must run in its own isolated git worktree rather than
	// the parent run's working directory (e.g. a follow-up task spawned
	// alongside an in-flight run, where both could otherwise edit the same
	// files concurrently). Caller creates/removes the worktree; the scheduler
	// only threads the path through to the subagent.
	worktreePath?: string;
	// The commit the worktree branched from, so the caller can later diff the
	// worktree against it and fold the task's changes back into the main
	// working tree before the worktree is discarded.
	worktreeBaseCommit?: string;
};

export type ManagedTask = {
	taskId: string;
	commandId: string;
	parentRunId: string;
	sessionId: string;
	description: string;
	subagentType: string;
	definitionId: string;
	runInBackground?: boolean;
	status:
		| "queued"
		| "running"
		| "completed"
		| "failed"
		| "cancelled"
		| "interrupted";
	subagentRunId?: string;
	result?: string;
	error?: string;
	recovery?: {
		status: "interrupted" | "blocked";
		reason: string;
		actions: Array<"retry" | "cancel" | "inspect-child-run">;
	};
	archivedAt?: string;
	worktreePath?: string;
	worktreeBaseCommit?: string;
	createdAt: string;
	updatedAt: string;
};

export type TaskSpawnResult = {
	subagentRunId: string;
	result?: string;
};

export type TaskSpawnHandler = (
	input: TaskSpawnInput & { taskId: string },
) => Promise<TaskSpawnResult>;

export type RecoveredSubagentState =
	| { status: "completed"; result?: string }
	| { status: "failed"; error: string }
	| { status: "cancelled" }
	| { status: "running" | "queued" }
	| undefined;

export type TaskEventEmitter = (
	sessionId: string,
	parentRunId: string,
	event: TaskEvent,
) => void;

export class TaskGraphScheduler {
	private readonly tasks = new Map<string, ManagedTask>();
	private readonly spawnInputs = new Map<string, TaskSpawnInput>();
	private readonly graph = new TaskGraph();
	private readonly parentIndex = new Map<string, Set<string>>();
	private activeCount = 0;
	// taskIds currently counted in `activeCount` -- decremented exactly once,
	// from whichever of completeTask/failTask/cancel reaches the task first,
	// by checking membership here rather than the task's own `status` field.
	// `cancel()` used to skip the decrement entirely (only completeTask/
	// failTask did it), permanently inflating activeCount for any task
	// cancelled after drain() already counted it -- silently shrinking real
	// concurrency for the rest of the daemon's lifetime. Tracking membership
	// instead of re-deriving "was this counted" from `status` also survives
	// the narrow window in drain() where activeCount has already been
	// incremented but the task is still nominally "queued" (spawn() hasn't
	// resolved into markRunning() yet).
	private readonly countedTaskIds = new Set<string>();
	private draining = false;
	private readonly store?: TaskSchedulerStore;
	private readonly initialized: Promise<void>;
	private persistence = Promise.resolve();
	private persistenceError: unknown;

	constructor(
		private readonly options: {
			maxConcurrency?: number;
			spawn: TaskSpawnHandler;
			emit?: TaskEventEmitter;
			cancelSubagent?: (subagentRunId: string) => Promise<boolean>;
			persistencePath?: string;
			retentionDays?: number;
			maxArchivedTasks?: number;
			encryptionKey?: string | Uint8Array;
			/** See `TaskSchedulerStore`: false keeps the file as plain JSON. */
			encryptWrites?: boolean;
			recoverSubagent?: (
				subagentRunId: string,
			) => Promise<RecoveredSubagentState>;
		},
	) {
		if (options.persistencePath) {
			this.store = new TaskSchedulerStore(options.persistencePath, {
				retentionDays: options.retentionDays,
				maxArchivedTasks: options.maxArchivedTasks,
				encryptionKey: options.encryptionKey,
				encryptWrites: options.encryptWrites,
			});
			this.initialized = this.restore();
		} else {
			this.initialized = Promise.resolve();
		}
	}

	get maxConcurrency(): number {
		const configured = this.options.maxConcurrency;
		return configured === undefined || configured <= 0
			? Number.POSITIVE_INFINITY
			: configured;
	}

	/** Stamps the task's title on every event so a card is never nameless. */
	private emitTask(
		sessionId: string,
		parentRunId: string,
		event: TaskEvent,
	): void {
		const title =
			event.type === "started"
				? event.title
				: (this.tasks.get(event.taskId)?.description ??
					this.spawnInputs.get(event.taskId)?.description);
		this.options.emit?.(
			sessionId,
			parentRunId,
			title && event.type !== "started" ? { ...event, title } : event,
		);
	}

	async ready(): Promise<void> {
		await this.initialized;
	}

	async flush(): Promise<void> {
		await this.initialized;
		await this.persistence;
		await this.store?.flush();
		if (this.persistenceError) throw this.persistenceError;
	}

	register(input: TaskSpawnInput): ManagedTask {
		const taskId = deterministicTaskId(input.parentRunId, input.commandId);
		const existing = this.tasks.get(taskId);
		if (existing) return existing;

		const now = new Date().toISOString();
		const task: ManagedTask = {
			taskId,
			commandId: input.commandId,
			parentRunId: input.parentRunId,
			sessionId: input.sessionId,
			description: input.description,
			subagentType: input.subagentType,
			definitionId: input.definitionId,
			runInBackground: input.runInBackground,
			status: "queued",
			worktreePath: input.worktreePath,
			worktreeBaseCommit: input.worktreeBaseCommit,
			createdAt: now,
			updatedAt: now,
		};
		this.graph.add({
			id: taskId,
			objective: input.prompt,
			dependsOn: input.dependsOn ?? [],
			tools: [],
			budgetTokens: 32_000,
			acceptance: [],
			model: input.model,
		});
		this.addToIndexes(task, input);

		this.emitTask(input.sessionId, input.parentRunId, {
			type: "started",
			taskId,
			title: input.description,
			model: input.model,
		});

		void this.persist("task.registered", taskId)
			.then(() => this.drain())
			.catch(() => undefined);
		return task;
	}

	get(taskId: string): ManagedTask | undefined {
		const task = this.tasks.get(taskId);
		return task ? { ...task } : undefined;
	}

	list(parentRunId?: string): ManagedTask[] {
		const tasks = [...this.tasks.values()];
		return (
			parentRunId
				? tasks.filter((task) => task.parentRunId === parentRunId)
				: tasks
		).map((task) => ({ ...task }));
	}

	private releaseActiveSlot(taskId: string): void {
		if (this.countedTaskIds.delete(taskId)) {
			this.activeCount = Math.max(0, this.activeCount - 1);
		}
	}

	async cancel(taskId: string, reason = "cancelled"): Promise<boolean> {
		const task = this.tasks.get(taskId);
		if (!task || ["completed", "failed", "cancelled"].includes(task.status)) {
			return false;
		}
		// A child may have a large event log. Its cancellation can take time to
		// replay/persist, but the parent and UI must settle immediately. Mark the
		// scheduler task terminal before awaiting that secondary cleanup.
		const childRunId = task.subagentRunId;
		task.status = "cancelled";
		task.error = reason;
		task.recovery = undefined;
		task.updatedAt = new Date().toISOString();
		this.releaseActiveSlot(taskId);
		this.emitTask(task.sessionId, task.parentRunId, {
			type: "failed",
			taskId,
			error: reason,
		});
		const childCancellation =
			childRunId && this.options.cancelSubagent
				? this.options.cancelSubagent(childRunId)
				: undefined;
		await this.persist("task.updated", taskId);
		// Cancellation of the child is still requested, but a slow child log
		// cannot hold the task card or its parent run in Cancelling forever.
		void childCancellation?.catch(() => undefined);
		void this.drain();
		return true;
	}

	async completeTask(taskId: string, result?: string): Promise<void> {
		const task = this.tasks.get(taskId);
		if (!task || !["queued", "running"].includes(task.status)) return;
		task.status = "completed";
		task.result = result;
		task.error = undefined;
		task.recovery = undefined;
		task.updatedAt = new Date().toISOString();
		await this.persist("task.updated", taskId);
		this.emitTask(task.sessionId, task.parentRunId, {
			type: "completed",
			taskId,
			result,
		});
		this.releaseActiveSlot(taskId);
		void this.drain();
	}

	async failTask(taskId: string, error: string): Promise<void> {
		const task = this.tasks.get(taskId);
		if (!task || !["queued", "running"].includes(task.status)) return;
		task.status = "failed";
		task.error = error;
		task.recovery = undefined;
		task.updatedAt = new Date().toISOString();
		await this.persist("task.updated", taskId);
		this.emitTask(task.sessionId, task.parentRunId, {
			type: "failed",
			taskId,
			error,
		});
		this.releaseActiveSlot(taskId);
		void this.drain();
	}

	async markRunning(taskId: string, subagentRunId: string): Promise<void> {
		const task = this.tasks.get(taskId);
		if (!task) return;
		// spawnManagedTask now calls this as soon as the subagent run is
		// created, and drain() below also calls it once its spawn() promise
		// resolves — idempotent-guard so a task that's already running doesn't
		// re-emit a duplicate "X running" progress message into its transcript.
		if (task.status === "running" && task.subagentRunId === subagentRunId) {
			return;
		}
		if (task.status !== "queued" && task.status !== "running") return;
		task.status = "running";
		task.subagentRunId = subagentRunId;
		task.updatedAt = new Date().toISOString();
		await this.persist("task.updated", taskId);
		const input = this.spawnInputs.get(taskId);
		this.emitTask(task.sessionId, task.parentRunId, {
			type: "progress",
			taskId,
			message: `${input?.description ?? task.description} running`,
		});
	}

	async retry(taskId: string): Promise<boolean> {
		await this.initialized;
		const task = this.tasks.get(taskId);
		if (
			!task ||
			!["interrupted", "failed", "cancelled"].includes(task.status)
		) {
			return false;
		}
		task.status = "queued";
		task.subagentRunId = undefined;
		task.result = undefined;
		task.error = undefined;
		task.recovery = undefined;
		task.archivedAt = undefined;
		task.updatedAt = new Date().toISOString();
		await this.persist("task.updated", taskId);
		this.emitTask(task.sessionId, task.parentRunId, {
			type: "started",
			taskId,
			title: task.description,
		});
		void this.drain();
		return true;
	}

	private async drain(): Promise<void> {
		await this.initialized;
		if (this.draining) return;
		this.draining = true;
		try {
			while (this.activeCount < this.maxConcurrency) {
				await this.failBlockedTasks();
				const readyIds = [...this.tasks.values()]
					.filter((task) => task.status === "queued")
					// One that already has a slot is being started: its status stays
					// "queued" until spawn() resolves, and it must not start twice.
					.filter((task) => !this.countedTaskIds.has(task.taskId))
					.filter((task) => {
						const input = this.spawnInputs.get(task.taskId);
						return (input?.dependsOn ?? []).every(
							(id) => this.tasks.get(id)?.status === "completed",
						);
					})
					.map((task) => task.taskId);
				const taskId = readyIds[0];
				if (!taskId) break;
				const input = this.spawnInputs.get(taskId);
				const task = this.tasks.get(taskId);
				if (!input || !task) break;

				this.activeCount++;
				this.countedTaskIds.add(taskId);
				// Start it without waiting for it to finish. A foreground task's
				// spawn only resolves when its whole run is done, and this loop is
				// shared by every chat in the daemon: awaiting it here held every
				// other queued task at "Queued" for as long as it ran (and made the
				// parallel tasks of one response run one after another). The
				// concurrency limit still applies: the slot taken above is only
				// released when the task finishes, and that calls drain() again.
				void this.start(taskId, input);
			}
		} finally {
			this.draining = false;
		}
	}

	private async start(taskId: string, input: TaskSpawnInput): Promise<void> {
		try {
			const outcome = await this.options.spawn({ ...input, taskId });
			await this.markRunning(taskId, outcome.subagentRunId);
			if (!input.runInBackground && outcome.result !== undefined) {
				await this.completeTask(taskId, outcome.result);
			}
			// A foreground spawn without an inline result is completed externally.
		} catch (error) {
			// failTask() releases the slot via releaseActiveSlot -- no separate
			// decrement here, or this would double-release it.
			await this.failTask(
				taskId,
				error instanceof Error ? error.message : String(error),
			).catch(() => undefined);
		}
	}

	private async restore(): Promise<void> {
		const records = (await this.store?.load()) ?? [];
		for (const record of records) {
			const expectedId = deterministicTaskId(
				record.spawnInput.parentRunId,
				record.spawnInput.commandId,
			);
			if (record.task.taskId !== expectedId) {
				throw new Error(
					`task scheduler store contains invalid task id: ${record.task.taskId}`,
				);
			}
			this.graph.add({
				id: record.task.taskId,
				objective: record.spawnInput.prompt,
				dependsOn: record.spawnInput.dependsOn ?? [],
				tools: [],
				budgetTokens: 32_000,
				acceptance: [],
				model: record.spawnInput.model,
			});
			this.addToIndexes(
				{ ...record.task, archivedAt: record.archivedAt },
				record.spawnInput,
			);
		}

		for (const task of this.tasks.values()) {
			if (task.status !== "running") continue;
			const recovered = task.subagentRunId
				? await this.options.recoverSubagent?.(task.subagentRunId)
				: undefined;
			if (recovered?.status === "completed") {
				task.status = "completed";
				task.result = recovered.result;
				task.error = undefined;
				task.updatedAt = new Date().toISOString();
			} else if (recovered?.status === "failed") {
				task.status = "failed";
				task.error = recovered.error;
				task.updatedAt = new Date().toISOString();
			} else if (recovered?.status === "cancelled") {
				task.status = "cancelled";
				task.error = "child run was cancelled before daemon restart";
				task.updatedAt = new Date().toISOString();
			} else {
				this.interrupt(task);
			}
			await this.persist("task.updated", task.taskId);
			if (task.status === "completed") {
				this.emitTask(task.sessionId, task.parentRunId, {
					type: "completed",
					taskId: task.taskId,
					result: task.result,
				});
			} else {
				this.emitTask(task.sessionId, task.parentRunId, {
					type: "failed",
					taskId: task.taskId,
					error: task.error ?? `task recovered with status ${task.status}`,
				});
			}
		}
		await this.failBlockedTasks();
		void this.drain();
	}

	private interrupt(task: ManagedTask): void {
		const child = task.subagentRunId
			? ` Child run ${task.subagentRunId} can still be inspected.`
			: "";
		const reason = `Daemon restarted before task completion could be verified.${child}`;
		task.status = "interrupted";
		task.error = reason;
		task.recovery = {
			status: "interrupted",
			reason,
			actions: task.subagentRunId
				? ["retry", "cancel", "inspect-child-run"]
				: ["retry", "cancel"],
		};
		task.updatedAt = new Date().toISOString();
	}

	private async failBlockedTasks(): Promise<void> {
		let changed = true;
		while (changed) {
			changed = false;
			for (const task of this.tasks.values()) {
				if (task.status !== "queued") continue;
				const dependencies = this.spawnInputs.get(task.taskId)?.dependsOn ?? [];
				const blockingId = dependencies.find((id) => {
					const dependency = this.tasks.get(id);
					return (
						!dependency ||
						["failed", "cancelled", "interrupted"].includes(dependency.status)
					);
				});
				if (!blockingId) continue;
				const dependency = this.tasks.get(blockingId);
				const reason = dependency
					? `Dependency ${blockingId} ended with status ${dependency.status}; retry the dependency, then retry this task.`
					: `Dependency ${blockingId} is missing from durable scheduler state.`;
				task.status = "failed";
				task.error = reason;
				task.recovery = {
					status: "blocked",
					reason,
					actions: ["retry", "cancel"],
				};
				task.updatedAt = new Date().toISOString();
				await this.persist("task.updated", task.taskId);
				this.emitTask(task.sessionId, task.parentRunId, {
					type: "failed",
					taskId: task.taskId,
					error: reason,
				});
				changed = true;
			}
		}
	}

	private addToIndexes(task: ManagedTask, input: TaskSpawnInput): void {
		this.tasks.set(task.taskId, structuredClone(task));
		this.spawnInputs.set(task.taskId, structuredClone(input));
		const parentSet = this.parentIndex.get(input.parentRunId) ?? new Set();
		parentSet.add(task.taskId);
		this.parentIndex.set(input.parentRunId, parentSet);
	}

	private persist(
		type: "task.registered" | "task.updated",
		taskId: string,
	): Promise<void> {
		if (!this.store) return Promise.resolve();
		const task = this.tasks.get(taskId);
		const spawnInput = this.spawnInputs.get(taskId);
		if (!task || !spawnInput) return Promise.resolve();
		const record: PersistedTaskRecord = {
			task: structuredClone(task),
			spawnInput: structuredClone(spawnInput),
		};
		const write = this.persistence.then(() => this.store?.append(type, record));
		this.persistence = write.then(
			() => undefined,
			(error) => {
				this.persistenceError = error;
			},
		);
		// A failed write is kept for flush() to report. It must not stop the task
		// it describes: the task already lives in memory, and a caller that
		// threw here used to leave it queued (or fail it) for good.
		return write.then(
			() => undefined,
			() => undefined,
		);
	}
}

const REPORT_SECTION =
	/^(?:#{1,6}\s*|\*\*)?(conclusion|summary|evidence|files changed|checks run|remaining work)\b[^\n]*$/i;

/** Share of the budget each section of a sub-agent's report may use. The
 * conclusion is what the parent needs; evidence is the first thing to trim. */
const REPORT_WEIGHTS: Record<string, number> = {
	conclusion: 0.4,
	summary: 0.4,
	"files changed": 0.2,
	"checks run": 0.15,
	"remaining work": 0.15,
	evidence: 0.1,
};

function trimBlock(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const lines = text.split("\n");
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		if (used + line.length + 1 > limit && kept.length > 0) break;
		kept.push(line.length > limit ? `${line.slice(0, limit)}…` : line);
		used += line.length + 1;
	}
	const omitted = lines.length - kept.length;
	return omitted > 0
		? `${kept.join("\n")}\n… ${omitted} more line(s)`
		: kept.join("\n");
}

function splitReport(
	result: string,
): Array<{ name: string; heading: string; body: string }> | undefined {
	const sections: Array<{ name: string; heading: string; body: string }> = [];
	let preamble: string[] = [];
	for (const line of result.split("\n")) {
		const match = REPORT_SECTION.exec(line.trim());
		const current = sections[sections.length - 1];
		if (match?.[1]) {
			sections.push({ name: match[1].toLowerCase(), heading: line, body: "" });
		} else if (current) {
			current.body += `${current.body ? "\n" : ""}${line}`;
		} else preamble.push(line);
	}
	if (sections.length < 2) return undefined;
	if (preamble.join("").trim())
		sections.unshift({
			name: "conclusion",
			heading: "",
			body: preamble.join("\n"),
		});
	preamble = [];
	return sections;
}

/**
 * What the parent agent sees of a sub-agent's report. It is resent on every
 * later model call, so it stays small: a structured report keeps each of its
 * sections within a share of the budget (conclusion first, evidence last to
 * survive); anything else keeps its beginning and its end, where findings
 * usually are. The daemon saves the full text and appends where to read it.
 */
export function summarizeTaskResult(result: string, maxLength = 4_000): string {
	if (result.length <= maxLength) return result;
	const omitted = result.length - maxLength;
	const sections = splitReport(result);
	if (sections) {
		const body = sections
			.map((section) => {
				const share = Math.max(
					200,
					Math.floor(maxLength * (REPORT_WEIGHTS[section.name] ?? 0.1)),
				);
				return `${section.heading ? `${section.heading}\n` : ""}${trimBlock(section.body.trim(), share)}`;
			})
			.join("\n\n");
		return `${body}\n\n[Truncated to the key points of a ${result.length}-character report. Use task/result with includeTranscript=true for full output.]`;
	}
	const head = Math.floor(maxLength * 0.65);
	const tail = maxLength - head;
	return `${result.slice(0, head)}\n\n[… ${omitted} characters omitted …]\n\n${result.slice(-tail)}\n\n[Truncated ${omitted} characters. Use task/result with includeTranscript=true for full output.]`;
}
