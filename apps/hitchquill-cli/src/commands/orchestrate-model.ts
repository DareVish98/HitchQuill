/**
 * What `hqai orchestrate` shows and says: the snapshot of one orchestration
 * (built from the daemon's sessions, the same way the app's orchestration tab
 * reads them), how it is drawn in a terminal, the plan file, and the prompts
 * the CLI sends the orchestrator. No I/O here, so all of it is testable.
 */
import {
	EXTRA_WORK_GUIDANCE,
	type Session,
	type StepResult,
	stepFellShort,
	stepOutcome,
} from "@hitchquill/protocol";

export type StepState =
	| "planned"
	| "waiting"
	| "blocked"
	| "queued"
	| "running"
	| "needs-approval"
	| "needs-input"
	| "interrupted"
	| "done"
	| "partial"
	| "failed"
	| "cancelled";

/** States in which a step will not move without somebody acting. */
const FINISHED: ReadonlySet<StepState> = new Set([
	"done",
	"partial",
	"failed",
	"cancelled",
	"blocked",
]);

export type StepView = {
	id: string;
	title: string;
	state: StepState;
	/** The raw status of the last run, when there is one. */
	runStatus?: string;
	model?: string;
	startedAt?: string;
	elapsedMs?: number;
	costUsd?: number;
	/** The steps this one is held back for, with how each is doing. */
	waitingFor: Array<{ id: string; title: string; state: StepState }>;
	/** Why a blocked step will not start, or why a step failed. */
	reason?: string;
	result?: StepResult;
	worktreePath?: string;
	/** The step's last report, shortened. */
	report?: string;
};

export type OrchestratorState =
	| "starting"
	| "running"
	| "waiting-input"
	| "idle"
	| "interrupted"
	| "failed"
	| "cancelled"
	| "finished";

export type OrchestrationSnapshot = {
	id: string;
	title: string;
	orchestrator: {
		state: OrchestratorState;
		runStatus?: string;
		model?: string;
		elapsedMs?: number;
		costUsd?: number;
		report?: string;
	};
	steps: StepView[];
	/** Steps the plan named that the orchestrator has not created yet. */
	planned: string[];
	totalCostUsd?: number;
	budgetUsd?: number;
	checkIns?: number;
	/** Steps (and the orchestrator) a restart interrupted: shown prominently. */
	interrupted: Array<{
		id: string;
		title: string;
		kind: "step" | "orchestrator";
	}>;
	/** Held steps that would be released if the interrupted step were skipped. */
	heldBehind: Record<string, string[]>;
	/** Nothing is moving and nothing needs a person. */
	finished: boolean;
	/** Finished, and every step did its job. */
	ok: boolean;
};

export type SnapshotInput = {
	parent: Session;
	children: Session[];
	/** Sessions with a run no daemon work is driving (from session/activity). */
	activeIds: ReadonlySet<string>;
	costs?: {
		total: number;
		parent: number;
		checkIns: number;
		children: Record<string, number>;
	};
	now: number;
};

const meta = (session: Session): Record<string, unknown> =>
	(session.contextMetadata ?? {}) as Record<string, unknown>;

function lastReport(session: Session): string | undefined {
	return [...session.messages]
		.reverse()
		.find((message) => message.role === "assistant")?.content;
}

function ms(value: string | undefined): number | undefined {
	const parsed = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** How long a chat has been working: first run start to the last run's end (or now). */
function elapsedOf(session: Session, now: number): number | undefined {
	const first = ms(session.runs[0]?.startedAt);
	if (first === undefined) return undefined;
	const last = session.runs.at(-1);
	const live =
		last &&
		["queued", "running", "waiting_approval", "waiting_input"].includes(
			last.status,
		);
	const end = live
		? now
		: (ms(last?.completedAt) ?? ms(last?.updatedAt) ?? now);
	return Math.max(0, end - first);
}

export function stepState(
	child: Session,
	activeIds: ReadonlySet<string>,
): { state: StepState; reason?: string } {
	const m = meta(child);
	const held = Boolean(m.orchestrationHeld) && m.orchestrationStarted !== true;
	if (held) {
		return typeof m.orchestrationBlocked === "string"
			? { state: "blocked", reason: m.orchestrationBlocked }
			: { state: "waiting" };
	}
	const run = child.runs.at(-1);
	switch (run?.status) {
		case undefined:
		case "queued":
			return { state: "queued" };
		case "running":
			return { state: "running" };
		case "waiting_approval":
			return { state: "needs-approval" };
		case "waiting_input":
			return { state: "needs-input" };
		case "completed": {
			const result = stepOutcome(child.messages);
			return stepFellShort(result) ? { state: "partial" } : { state: "done" };
		}
		case "cancelled":
			return { state: "cancelled" };
		case "failed":
			return { state: "failed", reason: run.error };
		case "interrupted": {
			// Mirrors the daemon's childIsFinished: a steered or driven step is
			// still moving; one nothing is driving will not move by itself.
			const driven =
				(child.steeringQueue?.length ?? 0) > 0 || activeIds.has(child.id);
			return driven ? { state: "running" } : { state: "interrupted" };
		}
		default:
			return { state: "queued" };
	}
}

export function buildSnapshot(input: SnapshotInput): OrchestrationSnapshot {
	const { parent, children, activeIds, costs, now } = input;
	const byId = new Map(children.map((child) => [child.id, child]));
	const states = new Map(
		children.map((child) => [child.id, stepState(child, activeIds)]),
	);
	const steps: StepView[] = children.map((child) => {
		const { state, reason } = states.get(child.id) ?? {
			state: "queued" as const,
		};
		const after = meta(child).orchestrationAfter;
		const afterIds = Array.isArray(after)
			? after.filter((id): id is string => typeof id === "string")
			: [];
		const report = lastReport(child);
		const run = child.runs.at(-1);
		return {
			id: child.id,
			title: child.title,
			state,
			runStatus: run?.status,
			model: child.activeModel,
			startedAt: child.runs[0]?.startedAt,
			elapsedMs: elapsedOf(child, now),
			costUsd: costs?.children[child.id],
			waitingFor:
				state === "waiting" || state === "blocked"
					? afterIds.map((id) => ({
							id,
							title: byId.get(id)?.title ?? "a step",
							state: states.get(id)?.state ?? ("queued" as const),
						}))
					: [],
			...(reason ? { reason } : {}),
			...(stepOutcome(child.messages)
				? { result: stepOutcome(child.messages) }
				: {}),
			worktreePath:
				typeof meta(child).workspaceRoot === "string"
					? (meta(child).workspaceRoot as string)
					: undefined,
			report: report?.slice(0, 2_000),
		};
	});

	const planned = Array.isArray(meta(parent).orchestrationPlannedSteps)
		? (meta(parent).orchestrationPlannedSteps as Array<{ title?: unknown }>)
				.map((step) => (typeof step.title === "string" ? step.title : ""))
				.filter(
					(title) => title && !children.some((child) => child.title === title),
				)
		: [];

	const parentRun = parent.runs.at(-1);
	const parentInterrupted =
		parentRun?.status === "interrupted" &&
		(parent.steeringQueue?.length ?? 0) === 0 &&
		!activeIds.has(parent.id);
	const parentLive =
		parentRun !== undefined &&
		["queued", "running", "waiting_approval", "waiting_input"].includes(
			parentRun.status,
		);
	const unfinished = steps.some(
		(step) => !FINISHED.has(step.state) && step.state !== "interrupted",
	);
	const interruptedSteps = steps.filter((step) => step.state === "interrupted");
	const interrupted: OrchestrationSnapshot["interrupted"] = [
		...(parentInterrupted
			? [
					{
						id: parent.id,
						title: "Orchestrator",
						kind: "orchestrator" as const,
					},
				]
			: []),
		...interruptedSteps.map((step) => ({
			id: step.id,
			title: step.title,
			kind: "step" as const,
		})),
	];
	const heldBehind: Record<string, string[]> = {};
	for (const step of interruptedSteps)
		heldBehind[step.id] = steps
			.filter(
				(other) =>
					(other.state === "waiting" || other.state === "blocked") &&
					other.waitingFor.some((dep) => dep.id === step.id),
			)
			.map((other) => other.id);

	let state: OrchestratorState;
	if (parentInterrupted) state = "interrupted";
	else if (!parentRun) state = "starting";
	else if (
		parentRun.status === "waiting_input" ||
		parentRun.status === "waiting_approval"
	)
		state = "waiting-input";
	else if (parentLive) state = "running";
	else if (parentRun.status === "failed") state = "failed";
	else if (parentRun.status === "cancelled") state = "cancelled";
	else state = unfinished || interrupted.length ? "idle" : "finished";

	const finished =
		!parentLive &&
		!parentInterrupted &&
		!unfinished &&
		interruptedSteps.length === 0 &&
		parentRun !== undefined;
	const ok =
		finished &&
		state !== "failed" &&
		state !== "cancelled" &&
		steps.every((step) => step.state === "done");

	return {
		id: parent.id,
		title: parent.title,
		orchestrator: {
			state,
			runStatus: parentRun?.status,
			model: parent.activeModel,
			elapsedMs: elapsedOf(parent, now),
			costUsd: costs?.parent,
			report: lastReport(parent)?.slice(0, 2_000),
		},
		steps,
		planned,
		totalCostUsd: costs?.total,
		budgetUsd: Number(meta(parent).orchestrationBudgetUsd) || undefined,
		checkIns: costs?.checkIns,
		interrupted,
		heldBehind,
		finished,
		ok,
	};
}

/** The part of a snapshot that changes what a person sees (not the clocks). */
export function snapshotFingerprint(snapshot: OrchestrationSnapshot): string {
	return JSON.stringify({
		o: snapshot.orchestrator.state,
		s: snapshot.steps.map((step) => [
			step.id,
			step.state,
			step.waitingFor.map((dep) => `${dep.id}:${dep.state}`),
			step.result?.kind,
		]),
		p: snapshot.planned,
		f: snapshot.finished,
	});
}

// --- drawing -----------------------------------------------------------

export function formatDuration(value: number | undefined): string {
	if (value === undefined) return "-";
	const seconds = Math.floor(value / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60)
		return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function formatCost(value: number | undefined): string {
	if (value === undefined) return "-";
	return `$${value < 10 ? value.toFixed(2) : value.toFixed(1)}`;
}

const STATE_LABEL: Record<StepState, string> = {
	planned: "planned",
	waiting: "waiting",
	blocked: "blocked",
	queued: "queued",
	running: "running",
	"needs-approval": "needs approval",
	"needs-input": "needs input",
	interrupted: "INTERRUPTED",
	done: "done",
	partial: "partial",
	failed: "failed",
	cancelled: "cancelled",
};

export function stateLabel(state: StepState): string {
	return STATE_LABEL[state];
}

const ORCHESTRATOR_LABEL: Record<OrchestratorState, string> = {
	starting: "starting",
	running: "running",
	"waiting-input": "waiting for you",
	idle: "idle (between check-ins)",
	interrupted: "INTERRUPTED",
	failed: "failed",
	cancelled: "cancelled",
	finished: "finished",
};

const COLORS = {
	red: "31",
	green: "32",
	yellow: "33",
	cyan: "36",
	dim: "2",
	bold: "1",
	inverse: "7",
} as const;

function paint(
	color: boolean,
	name: keyof typeof COLORS,
	text: string,
): string {
	return color ? `\x1b[${COLORS[name]}m${text}\x1b[0m` : text;
}

function stateColor(state: StepState): keyof typeof COLORS | undefined {
	switch (state) {
		case "done":
			return "green";
		case "failed":
		case "blocked":
		case "interrupted":
		case "cancelled":
			return "red";
		case "partial":
		case "needs-approval":
		case "needs-input":
			return "yellow";
		case "running":
			return "cyan";
		default:
			return "dim";
	}
}

function fit(text: string, width: number): string {
	if (width <= 0) return "";
	const flat = text.replace(/\s+/g, " ");
	return flat.length <= width
		? flat.padEnd(width)
		: `${flat.slice(0, Math.max(0, width - 1))}…`;
}

export type RenderOptions = {
	color: boolean;
	columns: number;
	/** Row selected in the interactive view: 0 is the orchestrator. */
	selected?: number;
	/** Draw the key help line. */
	keys?: boolean;
};

/** One line per step for the "waiting for" / note column. */
export function stepNote(step: StepView): string {
	if (step.state === "waiting" || step.state === "blocked") {
		const deps = step.waitingFor
			.map((dep) => `${dep.title} (${stateLabel(dep.state)})`)
			.join(", ");
		if (step.state === "blocked")
			return `not started: ${step.reason ?? "a step it waited for did not finish"}${deps ? ` · was waiting for ${deps}` : ""}`;
		return `waiting for ${deps || "earlier steps"}`;
	}
	if (step.state === "interrupted")
		return "a restart stopped it; nothing is driving it";
	if (step.state === "partial" || (step.state === "done" && step.result))
		return step.result?.detail
			? `${step.result.kind}: ${step.result.detail}`
			: (step.result?.kind ?? "");
	if (step.state === "failed") return step.reason ?? "";
	return "";
}

export function renderSnapshot(
	snapshot: OrchestrationSnapshot,
	options: RenderOptions,
): string[] {
	const { color, columns } = options;
	const lines: string[] = [];
	const orch = snapshot.orchestrator;
	const limit = snapshot.budgetUsd
		? ` / limit ${formatCost(snapshot.budgetUsd)}`
		: "";
	lines.push(
		paint(color, "bold", `Orchestration: ${snapshot.title}`) +
			paint(color, "dim", `  ${snapshot.id}`),
	);
	lines.push(
		`Orchestrator: ${paint(
			color,
			orch.state === "interrupted" || orch.state === "failed" ? "red" : "cyan",
			ORCHESTRATOR_LABEL[orch.state],
		)} · ${formatDuration(orch.elapsedMs)} · ${formatCost(orch.costUsd)}` +
			`   Total ${formatCost(snapshot.totalCostUsd)}${limit}` +
			(snapshot.checkIns !== undefined
				? ` · ${snapshot.checkIns} check-ins`
				: ""),
	);
	if (snapshot.interrupted.length > 0) {
		lines.push("");
		const bar = paint(color, "red", "!".repeat(Math.min(columns, 72)));
		lines.push(bar);
		for (const item of snapshot.interrupted) {
			lines.push(
				paint(
					color,
					"bold",
					`  ${item.kind === "orchestrator" ? "The orchestrator" : `Step "${item.title}"`} was interrupted (the daemon restarted) and will not continue by itself.`,
				),
			);
			const held = snapshot.heldBehind[item.id]?.length ?? 0;
			lines.push(
				`    r  resume it     s  skip${item.kind === "step" ? " and release held steps" : ""}${held ? ` (${held} held)` : ""}     x  cancel run`,
			);
		}
		lines.push(bar);
	}
	lines.push("");
	const width = Math.max(columns, 60);
	const fixed = 2 + 3 + 24 + 16 + 9 + 8 + 4;
	const noteWidth = Math.max(10, width - fixed);
	lines.push(
		paint(
			color,
			"dim",
			`  ${"#".padEnd(3)}${fit("Step", 24)} ${fit("State", 15)} ${"Elapsed".padStart(8)} ${"Cost".padStart(7)}  Waiting for / note`,
		),
	);
	const rows: Array<{ label: string; step?: StepView }> = [
		{ label: "Orchestrator" },
		...snapshot.steps.map((step) => ({ label: step.title, step })),
	];
	rows.forEach((row, index) => {
		const marker = options.selected === index ? ">" : " ";
		const step = row.step;
		const state = step ? step.state : orchestratorStepState(orch.state);
		const label = fit(stateLabel(state), 15);
		const coloured = stateColor(state)
			? paint(color, stateColor(state) as keyof typeof COLORS, label)
			: label;
		const elapsed = formatDuration(step ? step.elapsedMs : orch.elapsedMs);
		const cost = formatCost(step ? step.costUsd : orch.costUsd);
		const text = `${marker} ${String(index).padEnd(3)}${fit(row.label, 24)} ${coloured} ${elapsed.padStart(8)} ${cost.padStart(7)}  ${fit(step ? stepNote(step) : "", noteWidth).trimEnd()}`;
		lines.push(options.selected === index ? paint(color, "bold", text) : text);
	});
	for (const title of snapshot.planned)
		lines.push(
			paint(
				color,
				"dim",
				`    ${"·".padEnd(3)}${fit(title, 24)} ${fit("planned", 15)}  not created yet`,
			),
		);
	if (options.keys) {
		lines.push("");
		lines.push(
			paint(
				color,
				"dim",
				"↑/↓ select  enter open  m message  c cancel step  r resume  s skip+release  x cancel run  d detach",
			),
		);
	}
	return lines;
}

function orchestratorStepState(state: OrchestratorState): StepState {
	switch (state) {
		case "starting":
			return "queued";
		case "running":
			return "running";
		case "waiting-input":
			return "needs-input";
		case "interrupted":
			return "interrupted";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		default:
			return "done";
	}
}

/** The open-step screen: everything the step reported, wrapped to the terminal. */
export function renderStepDetail(
	step: StepView | undefined,
	snapshot: OrchestrationSnapshot,
	options: { color: boolean; columns: number },
): string[] {
	const wrap = (text: string): string[] =>
		text.split(/\r?\n/).flatMap((line) => {
			const out: string[] = [];
			let rest = line;
			while (rest.length > options.columns - 2) {
				out.push(rest.slice(0, options.columns - 2));
				rest = rest.slice(options.columns - 2);
			}
			out.push(rest);
			return out;
		});
	const title = step ? step.title : "Orchestrator";
	const state = step
		? stateLabel(step.state)
		: ORCHESTRATOR_LABEL[snapshot.orchestrator.state];
	const lines = [
		paint(options.color, "bold", `${title}`) +
			paint(options.color, "dim", `  ${step?.id ?? snapshot.id}`),
		`State: ${state}${(step?.model ?? snapshot.orchestrator.model) ? ` · ${step?.model ?? snapshot.orchestrator.model}` : ""} · ${formatDuration(step ? step.elapsedMs : snapshot.orchestrator.elapsedMs)} · ${formatCost(step ? step.costUsd : snapshot.orchestrator.costUsd)}`,
	];
	if (step?.worktreePath) lines.push(`Worktree: ${step.worktreePath}`);
	if (step && stepNote(step)) lines.push(`Note: ${stepNote(step)}`);
	lines.push(
		"",
		...wrap(
			(step ? step.report : snapshot.orchestrator.report) ?? "(no report yet)",
		),
	);
	lines.push("", paint(options.color, "dim", "press any key to go back"));
	return lines;
}

// --- plan file and prompts ---------------------------------------------

export type PlanStage = {
	title: string;
	goal?: string;
	model?: string;
	after?: string[];
};
export type ParsedPlan = {
	objective: string;
	title: string;
	stages: PlanStage[];
};

const clean = (value: unknown, max: number): string | undefined =>
	typeof value === "string" && value.trim()
		? value.trim().slice(0, max)
		: undefined;

export function titleFromObjective(objective: string): string {
	const body = objective.trim().replace(/^carry out this plan:\s*/i, "");
	const line =
		body.split(/\r?\n/).find((item) => item.replace(/^#+\s*/, "").trim()) ??
		body;
	return (
		line
			.replace(/^#+\s*/, "")
			.trim()
			.slice(0, 70) || "Orchestration"
	);
}

/**
 * A plan file is markdown (the whole text is the objective the orchestrator
 * splits) or JSON `{ "objective"?, "title"?, "stages": [{title, goal?, after?,
 * model?}] }` (the stages are created as written, up to eight).
 */
export function parsePlanFile(text: string, path = ""): ParsedPlan {
	const trimmed = text.trim();
	if (!trimmed) throw new Error("the plan file is empty");
	if (path.endsWith(".json") || trimmed.startsWith("{")) {
		let raw: unknown;
		try {
			raw = JSON.parse(trimmed);
		} catch (error) {
			throw new Error(`the plan file is not valid JSON: ${String(error)}`);
		}
		const stagesRaw = (raw as { stages?: unknown })?.stages;
		if (!Array.isArray(stagesRaw) || stagesRaw.length === 0)
			throw new Error('the plan JSON needs a non-empty "stages" array');
		if (stagesRaw.length > 8)
			throw new Error("a plan can have at most eight stages");
		const stages: PlanStage[] = stagesRaw.map((item, index) => {
			const title = clean((item as { title?: unknown })?.title, 120);
			if (!title) throw new Error(`stage ${index + 1} has no title`);
			const after = Array.isArray((item as { after?: unknown }).after)
				? ((item as { after: unknown[] }).after
						.map((entry) => clean(entry, 120))
						.filter(Boolean) as string[])
				: undefined;
			const stage: PlanStage = { title };
			const goal = clean((item as { goal?: unknown }).goal, 600);
			const model = clean((item as { model?: unknown }).model, 200);
			if (goal) stage.goal = goal;
			if (model) stage.model = model;
			if (after?.length) stage.after = after;
			return stage;
		});
		const titles = new Set(stages.map((stage) => stage.title));
		for (const stage of stages)
			for (const dep of stage.after ?? [])
				if (!titles.has(dep))
					throw new Error(
						`stage "${stage.title}" waits for unknown stage "${dep}"`,
					);
		const objective =
			clean((raw as { objective?: unknown }).objective, 20_000) ??
			`Carry out this plan: ${stages.map((stage) => stage.title).join(", then ")}`;
		return {
			objective,
			title:
				clean((raw as { title?: unknown }).title, 70) ??
				titleFromObjective(objective),
			stages,
		};
	}
	const objective = `Carry out this plan:\n\n${trimmed.slice(0, 20_000)}`;
	return { objective, title: titleFromObjective(trimmed), stages: [] };
}

const SPLIT_GUIDANCE =
	"Break the goal into a small number of bounded child chats, in stages when later work depends on earlier work (for example build, then test, then review the result). Create the whole plan up front: independent children now, and a child that must follow others with the after option (their chat ids), so it waits and starts by itself when they have all finished. Put what it needs to know in its prompt as well. Keep each step bounded: about a hundred tool calls of work. Every step ends its report with a `Result:` line (done, partial or blocked). A step that reports blocked or partial has not done its job: read what it says it needs, then message it, create the missing earlier step, or tell the person. " +
	EXTRA_WORK_GUIDANCE;

export function buildOrchestratorPrompt(options: {
	objective: string;
	stages: PlanStage[];
	budgetUsd?: number;
}): string {
	const stages = options.stages.length
		? ` The plan already splits into stages: ${options.stages
				.map(
					(stage, index) =>
						`${index + 1}. ${stage.title}${stage.after?.length ? ` (after ${stage.after.join(", ")})` : ""}${stage.goal ? `: ${stage.goal}` : ""}`,
				)
				.join(
					"; ",
				)}. Follow that split unless you find a better one. Create every stage now: a stage that waits for others is created with the after option listing their chat ids (create the earlier stages first, to have their ids), and it starts by itself once they have finished.`
		: "";
	const budget = options.budgetUsd
		? ` The user set a spend limit of $${options.budgetUsd} for the whole orchestration (you and every child together). When it is reached the orchestration is stopped: every run ends and each step's work is saved as a commit on its own branch.`
		: "";
	return `You are the orchestrator for this work. Goal: ${options.objective.trim()}\n\n${SPLIT_GUIDANCE}${stages} Use ChatTask to create each child with a precise objective, expected output, and validation. Each child gets its own isolated folder (a git worktree when the workspace is a repository; no repository is needed).${budget} Use ChatTask status to monitor them and ChatTask message to unblock or redirect them. The user follows this from a terminal and may write to you or tell you about a step: if a message changes what a child should be doing, relay it with ChatTask message; if it adds new work no child owns, create a child for it. A step that deploys, publishes, sends or deletes something outside the workspace: ask the user before creating it, then create it with the after option. If you are told a step has not started because something it waited for failed, decide: fix or re-create what failed and ChatTask start the held step, ChatTask start it anyway if it can still do its job, or ChatTask cancel it, and tell the user what you decided. You are re-woken about every 30 seconds while children run: steer a child only when it is off-track, stuck, or missing a constraint, otherwise reply "No change". Wait for required children to finish, inspect their concise results, then integrate and verify their changes. Do not claim completion while required children are still running.`;
}

/** The orchestrator relays a person's note to one step, as the app does. */
export function messageStepPrompt(
	step: { id: string; title: string },
	note: string,
): string {
	return `The user says about child chat "${step.title}" (chat_id ${step.id}): ${note.trim()}\n\nRelay it to that child with ChatTask message, adjusted if it conflicts with what the child is doing.`;
}

export function messageOrchestratorPrompt(note: string): string {
	return note.trim();
}

/** The person skips an interrupted step: what waited for it should start anyway. */
export function skipStepPrompt(
	step: { id: string; title: string },
	held: Array<{ id: string; title: string }>,
): string {
	return `The user chose to skip step "${step.title}" (chat_id ${step.id}): a daemon restart interrupted it and it will not be resumed. Do not wait for it any more.${
		held.length
			? ` These held steps were waiting for it: ${held.map((item) => `"${item.title}" (chat_id ${item.id})`).join(", ")}. Release them now with ChatTask start, so they run without it (tell each what it will not have been given by the skipped step), unless one of them cannot do its job without it: then ChatTask cancel that one and say why.`
			: " Nothing was held behind it."
	} Tell the user what you released or cancelled.`;
}

export function cancelHeldStepPrompt(step: {
	id: string;
	title: string;
}): string {
	return `The user cancelled step "${step.title}" (chat_id ${step.id}), which has not started. ChatTask cancel it now, then tell the user what that means for the steps that waited for it.`;
}

export function cancelRunPrompt(): string {
	return "The user cancelled this orchestration. Do not create or start any more steps. ChatTask cancel every step that is still held back, do not wait for anything that is running (it has been stopped), and reply with a short account of what was done and what was not.";
}
