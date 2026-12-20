import { randomUUID } from "node:crypto";
import type { SandboxExecution } from "./command-policy.js";
import type { DurableEvent, DurableEventStore } from "./events.js";

export type SubagentKind =
	| "explore"
	| "shell"
	| "browser"
	| "verifier"
	| "test-runner"
	| "generalPurpose"
	| "custom";
export type SubagentMode = "foreground" | "background";
export type SubagentStatus =
	| "queued"
	| "running"
	| "waiting-approval"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type SubagentDefinition = {
	id: string;
	name: string;
	description?: string;
	kind: SubagentKind;
	instructions: string;
	tools: string[];
	mcpServers?: string[];
	skills?: string[];
	readOnly: boolean;
	executionProfile?: "read-only" | "verifier" | "writable";
	permissionMode?: "auto" | "acceptEdits" | "bypass";
	requireIsolation?: boolean;
	defaultModel?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
	maxTokens: number;
	maxRuntimeMs: number;
};

export type SubagentRun = {
	id: string;
	parentRunId: string;
	taskId?: string;
	// The chat session this subagent was spawned from, when it was spawned
	// from one (a "hitchquill.startSubagent" command-palette run has none). Lets
	// callers (e.g. the Multi-Agent Workspace's "View parent chat") jump back
	// to the actual chat — parentRunId is a run id, not a session id, and the
	// two are never interchangeable.
	sessionId?: string;
	definitionId: string;
	objective: string;
	/** A short name for lists (the Task call's description), when it had one. */
	title?: string;
	mode: SubagentMode;
	status: SubagentStatus;
	model?: string;
	tools: string[];
	tokenBudget: number;
	tokensUsed: number;
	worktreePath?: string;
	checkpointId?: string;
	executionProfile: "read-only" | "verifier" | "writable";
	createdAt: string;
	updatedAt: string;
	result?: string;
	error?: string;
	evidence: Array<{ criterion: string; artifact: string }>;
};

export type SubagentExecutionContext = {
	run: SubagentRun;
	definition: SubagentDefinition;
	signal: AbortSignal;
	/** Model/transport activity that is not necessarily persisted as a step. */
	heartbeat(): void;
	report(event: {
		type: "progress" | "thinking" | "evidence" | "artifact";
		message: string;
		criterion?: string;
	}): Promise<void>;
};

export type SubagentExecutor = (
	context: SubagentExecutionContext,
) => Promise<{ result: string; tokensUsed: number }>;

const BUILT_INS: SubagentDefinition[] = [
	{
		id: "explore",
		name: "Explore",
		description:
			"Looks through the code and reports what it finds. Changes nothing.",
		kind: "explore",
		instructions:
			"Inspect repository state and return evidence without mutations. You may run non-mutating CLI commands (git, gh, glab, curl, etc.) to gather information — e.g. reading a merge request's diff/comments — but never anything that writes to the workspace or a remote.",
		tools: ["read", "search", "process"],
		readOnly: true,
		executionProfile: "read-only",
		maxTokens: 32_000,
		// Narrating a sentence before each tool call (see the daemon's
		// system prompt) adds real wall-clock time per step -- the same
		// investigative work now genuinely takes longer, and this cap was
		// getting hit on ordinary review tasks, not just runaway loops.
		maxRuntimeMs: 15 * 60_000,
	},
	{
		id: "shell",
		name: "Shell",
		description: "Runs approved commands and reports their output.",
		kind: "shell",
		instructions: "Run allowlisted commands with bounded output.",
		tools: ["process"],
		readOnly: false,
		executionProfile: "writable",
		maxTokens: 16_000,
		maxRuntimeMs: 15 * 60_000,
	},
	{
		id: "browser",
		name: "Browser",
		description: "Reads web pages, merge requests and APIs. Changes nothing.",
		kind: "browser",
		// There is no actual browser-automation tool wired into the subagent
		// tool set (the model is only ever offered readFile/writeFile/run/
		// task/etc., never a "browser" literal) — a "browser" subagent told to
		// "navigate" a URL had no way to do that directly, so it called `task`
		// with subagentType "browser" to delegate the browsing to a nested
		// subagent, which did the same thing, recursing forever with no
		// progress until its runtime budget killed it. Until real browser
		// automation exists here, point this at CLI-based URL inspection
		// (curl, gh, glab) instead, and make it readOnly so it can't spawn
		// nested tasks at all (the existing readOnly + "task" guard in
		// executeSubagentTool denies that outright rather than hanging).
		instructions:
			"Inspect URLs and remote resources (GitLab/GitHub MRs, web pages, APIs) using non-mutating CLI commands only: curl, gh, glab, etc. There is no browser tool — do not attempt to spawn a nested task to do browsing for you.",
		tools: ["read", "search", "process"],
		readOnly: true,
		executionProfile: "read-only",
		maxTokens: 32_000,
		maxRuntimeMs: 25 * 60_000,
	},
	{
		id: "verifier",
		name: "Verifier",
		description:
			"Checks the work against what was asked and shows the evidence.",
		kind: "verifier",
		instructions: "Verify acceptance criteria and produce evidence.",
		tools: ["read", "search", "process"],
		readOnly: true,
		executionProfile: "verifier",
		maxTokens: 16_000,
		maxRuntimeMs: 15 * 60_000,
	},
	{
		id: "test-runner",
		name: "Test runner",
		description: "Finds and runs the tests, and fixes small failures.",
		kind: "test-runner",
		instructions: "Discover and run tests with bounded repair attempts.",
		tools: ["read", "process"],
		readOnly: true,
		executionProfile: "verifier",
		maxTokens: 16_000,
		maxRuntimeMs: 25 * 60_000,
	},
	{
		id: "general-purpose",
		name: "General purpose",
		description:
			"Researches, searches the code and works through multi-step tasks on its own.",
		kind: "generalPurpose",
		instructions:
			"Research complex questions, search code, and execute multi-step tasks autonomously.",
		tools: ["read", "search", "process", "mcp"],
		readOnly: false,
		executionProfile: "writable",
		maxTokens: 32_000,
		// Implementation tasks can legitimately include long test/build cycles.
		// Keep a finite guard, but do not kill ordinary work after 20 minutes.
		maxRuntimeMs: 60 * 60_000,
	},
];

export class SubagentManager {
	private readonly definitions = new Map<string, SubagentDefinition>();
	private readonly controllers = new Map<string, AbortController>();
	private readonly activeRuns = new Map<string, SubagentRun>();
	private readonly lastActivityAt = new Map<string, number>();
	private readonly pausedInactivity = new Set<string>();
	private readonly idleTimers = new Map<
		string,
		ReturnType<typeof setTimeout>
	>();
	private readonly idleTimeoutMs: number;

	constructor(
		private readonly events: DurableEventStore,
		private readonly executor: SubagentExecutor,
		options: { idleTimeoutMs?: number } = {},
	) {
		this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000;
		if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0)
			throw new Error("sub-agent inactivity timeout must be positive");
		for (const definition of BUILT_INS)
			this.definitions.set(definition.id, definition);
	}

	/** A stuck provider/tool may ignore AbortSignal. The parent can retire its
	 * scheduler task after this watchdog plus a short cancellation grace. */
	isUnresponsive(id: string, graceMs = 5_000): boolean {
		const last = this.lastActivityAt.get(id);
		return (
			last !== undefined &&
			!this.pausedInactivity.has(id) &&
			Date.now() - last >= this.idleTimeoutMs + graceMs
		);
	}

	pauseInactivity(id: string): void {
		if (!this.activeRuns.has(id)) return;
		this.pausedInactivity.add(id);
		clearTimeout(this.idleTimers.get(id));
		this.idleTimers.delete(id);
	}

	resumeInactivity(id: string): void {
		if (!this.activeRuns.has(id)) return;
		this.pausedInactivity.delete(id);
		this.touch(id);
	}

	heartbeat(id: string): void {
		this.touch(id);
	}

	private touch(id: string): void {
		if (this.pausedInactivity.has(id)) return;
		const controller = this.controllers.get(id);
		if (!controller || controller.signal.aborted) return;
		this.lastActivityAt.set(id, Date.now());
		clearTimeout(this.idleTimers.get(id));
		const limit =
			this.idleTimeoutMs >= 60_000
				? `${Math.round(this.idleTimeoutMs / 60_000)} minutes`
				: `${this.idleTimeoutMs} ms`;
		const timer = setTimeout(
			() =>
				controller.abort(
					new Error(
						`sub-agent made no progress for ${limit}; task history and any isolated worktree are preserved`,
					),
				),
			this.idleTimeoutMs,
		);
		timer.unref();
		this.idleTimers.set(id, timer);
	}

	register(definition: SubagentDefinition): void {
		if (definition.kind !== "custom")
			throw new Error("only custom subagent definitions can be registered");
		if (!definition.id.match(/^[a-zA-Z0-9._-]+$/))
			throw new Error("invalid subagent definition id");
		if (definition.readOnly && definition.tools.some(isMutatingTool))
			throw new Error("read-only subagent cannot receive mutating tools");
		validateExecutionProfile(definition);
		this.definitions.set(definition.id, structuredClone(definition));
	}

	/** Reloadable repository definitions may be changed locally between runs. */
	upsert(definition: SubagentDefinition): void {
		if (definition.kind !== "custom")
			throw new Error("only custom subagent definitions can be updated");
		if (!definition.id.match(/^[a-zA-Z0-9._-]+$/))
			throw new Error("invalid subagent definition id");
		if (definition.readOnly && definition.tools.some(isMutatingTool))
			throw new Error("read-only subagent cannot receive mutating tools");
		validateExecutionProfile(definition);
		this.definitions.set(definition.id, structuredClone(definition));
	}

	replaceCustomDefinitions(definitions: SubagentDefinition[]): void {
		for (const [id, definition] of this.definitions) {
			if (definition.kind === "custom") this.definitions.delete(id);
		}
		for (const definition of definitions) this.upsert(definition);
	}

	listDefinitions(): SubagentDefinition[] {
		return [...this.definitions.values()].map((item) => structuredClone(item));
	}

	async start(input: {
		commandId: string;
		parentRunId: string;
		taskId?: string;
		sessionId?: string;
		definitionId: string;
		objective: string;
		title?: string;
		mode: SubagentMode;
		model?: string;
		useDefinitionDefault?: boolean;
		tools?: string[];
		tokenBudget?: number;
		worktreePath?: string;
		checkpointId?: string;
	}): Promise<{ run: SubagentRun; duplicate: boolean }> {
		const definition = this.definitions.get(input.definitionId);
		if (!definition) throw new Error(`unknown subagent: ${input.definitionId}`);
		const tools = input.tools ?? definition.tools;
		if (tools.some((tool) => !definition.tools.includes(tool)))
			throw new Error("requested tool exceeds subagent scope");
		if (definition.readOnly && tools.some(isMutatingTool))
			throw new Error("read-only subagent cannot receive mutating tools");
		validateExecutionProfile(definition);
		const now = new Date().toISOString();
		const run: SubagentRun = {
			id: randomUUID(),
			parentRunId: input.parentRunId,
			taskId: input.taskId,
			sessionId: input.sessionId,
			definitionId: definition.id,
			objective: input.objective,
			...(input.title ? { title: input.title.slice(0, 200) } : {}),
			mode: input.mode,
			status: "queued",
			model:
				input.model ??
				(input.useDefinitionDefault === false
					? undefined
					: definition.defaultModel),
			tools,
			tokenBudget: Math.min(
				input.tokenBudget ?? definition.maxTokens,
				definition.maxTokens,
			),
			tokensUsed: 0,
			worktreePath: input.worktreePath,
			checkpointId: input.checkpointId,
			executionProfile: resolveSubagentExecutionProfile(definition),
			createdAt: now,
			updatedAt: now,
			evidence: [],
		};
		const appended = await this.events.append(run.id, input.commandId, [
			{ type: "subagent.created", payload: run },
		]);
		const created = appended.events[0]?.payload as SubagentRun | undefined;
		if (!created) throw new Error("subagent command produced no run");
		if (!appended.duplicate) {
			const execution = this.execute(created, definition);
			if (input.mode === "foreground") {
				await execution;
			} else {
				// `void execution` here (a bare expression, not a call) does
				// nothing to the promise it names -- it neither awaits it
				// nor attaches a rejection handler, so anything execute()
				// throws before reaching its own try (e.g. the
				// `this.status(...)` call right above it) escaped as an
				// unhandled rejection with no caller left to catch it.
				execution.catch((error) => {
					process.stderr.write(
						`[hitchquill-daemon] background subagent ${created.id} execution failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
					);
				});
			}
		}
		return { run: await this.get(created.id), duplicate: appended.duplicate };
	}

	async get(id: string): Promise<SubagentRun> {
		const replayed = await this.events.replay<SubagentRun | undefined>(
			id,
			(state, event) => reduceRun(state, event),
			undefined,
		);
		if (!replayed.state) throw new Error(`unknown subagent run: ${id}`);
		return replayed.state;
	}

	async list(parentRunId?: string): Promise<SubagentRun[]> {
		const index = await this.events.read<{ id?: string }>(
			"subagent-index",
			0,
			1_000,
		);
		const runs = await Promise.all(
			index.events
				.filter(
					(event) => event.type === "subagent.indexed" && event.payload.id,
				)
				.map((event) => this.get(event.payload.id as string)),
		);
		return runs.filter(
			(run) => !parentRunId || run.parentRunId === parentRunId,
		);
	}

	// A run's "queued"/"running"/"waiting-approval" status only ever moves on
	// when the daemon process that's actually executing it appends a
	// terminal event -- an ungraceful exit (app crash, force-quit, the host
	// killing the process) means that never happens, and the run sits
	// recorded as still in-flight in the durable event log forever, with no
	// live daemon behind it. Reopening a session then reconstructs its
	// task-card from that stale "running" state (see openSession() in
	// chat.ts / listSubagents()), showing what looks like a live, cancel-able
	// task whose "View output"/"Cancel" both silently do nothing, since
	// TaskGraphScheduler's in-memory mapping for it is long gone. Mirror
	// SessionStore.recoverInterrupted(): on daemon startup, resolve every
	// such orphaned run to "interrupted" so the client can distinguish a
	// daemon restart from an actual task failure and recover its durable work
	// of being left staring at a card for something that isn't actually
	// running anymore.
	async recoverInterrupted(): Promise<number> {
		const runs = await this.list();
		const stuck = runs.filter((run) =>
			["queued", "running", "waiting-approval"].includes(run.status),
		);
		for (const run of stuck) {
			this.controllers.get(run.id)?.abort(new Error("daemon restarted"));
			await this.events.append(run.id, randomUUID(), [
				{
					type: "subagent.status",
					payload: {
						status: "interrupted",
						error: "daemon restarted before the run completed",
						updatedAt: new Date().toISOString(),
					},
				},
			]);
		}
		return stuck.length;
	}

	/** Writes any progress notes still waiting for the disk. */
	async flush(): Promise<void> {
		await this.events.flush();
	}

	async cancel(id: string, commandId: string = randomUUID()): Promise<boolean> {
		// Abort the live model/tool stream before replaying a potentially large
		// event log in get(); otherwise Stop can look hung for minutes.
		this.controllers.get(id)?.abort(new Error("subagent cancelled"));
		const run = await this.get(id);
		if (
			["completed", "failed", "cancelled", "interrupted"].includes(run.status)
		)
			return false;
		await this.events.append(id, commandId, [
			{
				type: "subagent.status",
				payload: { status: "cancelled", updatedAt: new Date().toISOString() },
			},
		]);
		return true;
	}

	/** Abort live children before slow event-log replay, including when their
	 * parent run has already failed or disappeared after a reconnect. */
	cancelActiveForSession(sessionId: string, parentRunId?: string): number {
		let cancelled = 0;
		for (const [id, run] of this.activeRuns) {
			if (run.sessionId !== sessionId) continue;
			if (parentRunId && run.parentRunId !== parentRunId) continue;
			this.controllers.get(id)?.abort(new Error("subagent cancelled"));
			void this.cancel(id).catch((error) => {
				process.stderr.write(
					`[hitchquill-daemon] failed to cancel sub-agent ${id}: ${String(error)}\n`,
				);
			});
			cancelled += 1;
		}
		return cancelled;
	}

	async eventPage(id: string, cursor = 0, limit = 100) {
		return this.events.read(id, cursor, limit);
	}

	private async execute(
		run: SubagentRun,
		definition: SubagentDefinition,
	): Promise<void> {
		const controller = new AbortController();
		this.controllers.set(run.id, controller);
		this.activeRuns.set(run.id, run);
		this.touch(run.id);
		const timeout = setTimeout(
			() =>
				controller.abort(
					new Error(
						`sub-agent exceeded its ${Math.round(definition.maxRuntimeMs / 60_000)}-minute runtime limit; its task history and any isolated worktree are preserved`,
					),
				),
			definition.maxRuntimeMs,
		);
		timeout.unref();
		try {
			await this.events.append("subagent-index", `index:${run.id}`, [
				{ type: "subagent.indexed", payload: { id: run.id } },
			]);
			await this.status(run.id, "running");
			if (controller.signal.aborted) throw controller.signal.reason;
			const output = await this.executor({
				run,
				definition,
				signal: controller.signal,
				heartbeat: () => this.touch(run.id),
				report: async (event) => {
					this.touch(run.id);
					await this.events.append(
						run.id,
						randomUUID(),
						[{ type: `subagent.${event.type}`, payload: event }],
						// Progress and thinking notes are by far the most events (tens of
						// thousands on a busy workspace) and losing the last second of
						// them in a crash costs nothing: they do not wait for the log
						// to be rewritten.
						{ lazy: event.type === "progress" || event.type === "thinking" },
					);
				},
			});
			if (controller.signal.aborted) throw controller.signal.reason;
			if (output.tokensUsed > run.tokenBudget)
				throw new Error("subagent token budget exceeded");
			await this.events.append(run.id, randomUUID(), [
				{
					type: "subagent.completed",
					payload: {
						status: "completed",
						result: output.result,
						tokensUsed: output.tokensUsed,
						updatedAt: new Date().toISOString(),
					},
				},
			]);
		} catch (error) {
			// `this.get(run.id)` replays and re-parses this run's whole event
			// log (see `get()`'s own doc) and can itself throw (an
			// "unknown subagent run"/event-gap error) -- since `execute()`
			// is fired via `void execution` at its own call site rather
			// than awaited or `.catch()`-ed, any throw escaping this catch
			// block becomes an unhandled rejection with nothing left to
			// catch it.
			try {
				if ((await this.get(run.id)).status !== "cancelled") {
					await this.events.append(run.id, randomUUID(), [
						{
							type: "subagent.failed",
							payload: {
								status: "failed",
								error: error instanceof Error ? error.message : String(error),
								updatedAt: new Date().toISOString(),
							},
						},
					]);
				}
			} catch (recordError) {
				process.stderr.write(
					`[hitchquill-daemon] failed to record subagent ${run.id} failure: ${recordError instanceof Error ? (recordError.stack ?? recordError.message) : String(recordError)}\n`,
				);
			}
		} finally {
			clearTimeout(timeout);
			clearTimeout(this.idleTimers.get(run.id));
			this.idleTimers.delete(run.id);
			this.lastActivityAt.delete(run.id);
			this.pausedInactivity.delete(run.id);
			this.controllers.delete(run.id);
			this.activeRuns.delete(run.id);
		}
	}

	private async status(id: string, status: SubagentStatus): Promise<void> {
		await this.events.append(id, randomUUID(), [
			{
				type: "subagent.status",
				payload: { status, updatedAt: new Date().toISOString() },
			},
		]);
	}
}

export function resolveSubagentExecutionProfile(
	definition: SubagentDefinition,
): "read-only" | "verifier" | "writable" {
	return (
		definition.executionProfile ??
		(definition.readOnly
			? definition.kind === "verifier" || definition.kind === "test-runner"
				? "verifier"
				: "read-only"
			: "writable")
	);
}

/**
 * Translate child policy to the process sandbox request. Strict and verifier
 * profiles always require a real backend; callers must never retry without it.
 */
export function subagentSandboxExecution(
	definition: SubagentDefinition,
	verifierWritablePaths: string[] = [],
): SandboxExecution | undefined {
	const profile = resolveSubagentExecutionProfile(definition);
	if (profile === "writable") return undefined;
	return profile === "read-only"
		? { profile: "read-only" }
		: { profile: "verifier", writablePaths: [...verifierWritablePaths] };
}

function validateExecutionProfile(definition: SubagentDefinition): void {
	const profile = resolveSubagentExecutionProfile(definition);
	if (definition.readOnly && profile === "writable")
		throw new Error(
			"read-only subagent cannot use the writable execution profile",
		);
	if (!definition.readOnly && profile !== "writable")
		throw new Error(
			"writable subagent cannot claim a read-only execution profile",
		);
}

function reduceRun(
	state: SubagentRun | undefined,
	event: DurableEvent,
): SubagentRun | undefined {
	if (event.type === "subagent.created")
		return structuredClone(event.payload as SubagentRun);
	if (!state) return state;
	const payload = event.payload as Record<string, unknown>;
	if (event.type === "subagent.evidence") {
		return {
			...state,
			evidence: [
				...state.evidence,
				{
					criterion: String(payload.criterion ?? "unspecified"),
					artifact: String(payload.message ?? ""),
				},
			],
			updatedAt: event.recordedAt,
		};
	}
	if (
		event.type === "subagent.status" ||
		event.type === "subagent.completed" ||
		event.type === "subagent.failed"
	) {
		return { ...state, ...payload } as SubagentRun;
	}
	return state;
}

function isMutatingTool(tool: string): boolean {
	// "process" (running a CLI command) is deliberately not treated as
	// inherently mutating here: it's gated by the same command-policy +
	// approval flow as everything else runs through (ToolRuntime), a `git
	// diff`/`glab mr view` isn't a workspace mutation, and the built-in
	// "verifier"/"test-runner" definitions already declare it while being
	// readOnly:true — they were always meant to run commands despite being
	// "read-only" in the write/edit sense. Classifying it as mutating here
	// meant *starting* a read-only subagent that declares "process" (as
	// "explore" now does, and as verifier/test-runner always have) failed
	// immediately with "read-only subagent cannot receive mutating tools",
	// before it ever got a chance to run anything.
	return ["write", "edit", "browser", "network"].includes(tool);
}
