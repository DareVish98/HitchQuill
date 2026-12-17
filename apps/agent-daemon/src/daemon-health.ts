/**
 * What the app shows when a chat seems stuck: whether the daemon is alive and
 * healthy, which chats are running or waiting, and the last runs that did not
 * finish. Pure, so the numbers and wording can be tested without a daemon.
 */
export type RunProblem = {
	sessionId: string;
	runId: string;
	status: "failed" | "interrupted";
	error: string;
	at: string;
};

export type HealthChat = {
	sessionId: string;
	runId: string;
	state: "running" | "waiting_approval";
	model?: string;
	background: boolean;
	pendingApprovals: number;
	queued: number;
};

export type DaemonHealth = {
	pid: number;
	startedAt: string;
	uptimeMs: number;
	memory: { rssMb: number; heapUsedMb: number; heapLimitMb: number };
	/** "ok", or why the daemon is at risk of running out of memory. */
	pressure: "ok" | "high" | "critical";
	warnings: string[];
	chats: HealthChat[];
	problems: RunProblem[];
};

const MB = 1024 * 1024;
const PROBLEM_LIMIT = 20;

export function pressureOf(
	heapUsed: number,
	heapLimit: number,
): DaemonHealth["pressure"] {
	if (heapLimit <= 0) return "ok";
	const ratio = heapUsed / heapLimit;
	return ratio >= 0.9 ? "critical" : ratio >= 0.75 ? "high" : "ok";
}

/** What a person is told when the computer is short of memory: how it shows
 * and what to do, since HitchQuill's own processes are small and the cause is
 * usually work the chats started (a test suite with a worker per core). */
export function computerMemoryWarning(computer: {
	level: "low" | "critical" | "ok";
	detail: string;
}): string {
	const how = computer.detail ? ` (${computer.detail})` : "";
	return computer.level === "critical"
		? `This computer is almost out of memory${how}, so everything on it is slow. Look for a test run or build that a chat started, with many workers, and stop it; HitchQuill itself uses little.`
		: `This computer is short of memory${how}. If it feels slow, look for a test run or build that a chat started, or fewer steps at once.`;
}

/** Appends a problem, newest last, keeping one entry per run and a bounded list. */
export function addProblem(
	list: RunProblem[],
	problem: RunProblem,
): RunProblem[] {
	const next = list.filter((item) => item.runId !== problem.runId);
	next.push(problem);
	return next.slice(-PROBLEM_LIMIT);
}

export function buildDaemonHealth(input: {
	pid: number;
	startedAt: number;
	now: number;
	memory: { rss: number; heapUsed: number };
	heapLimit: number;
	active: Array<{
		runId: string;
		sessionId: string;
		model?: string;
		backgrounded?: boolean;
	}>;
	approvals: Array<{ runId: string }>;
	queued: ReadonlyMap<string, number>;
	problems: RunProblem[];
	/** How short of memory the computer is (not the daemon). */
	computer?: { level: "ok" | "low" | "critical"; detail: string };
}): DaemonHealth {
	const pressure = pressureOf(input.memory.heapUsed, input.heapLimit);
	const warnings: string[] = [];
	if (input.computer && input.computer.level !== "ok")
		warnings.push(computerMemoryWarning(input.computer));
	if (pressure !== "ok")
		warnings.push(
			pressure === "critical"
				? "Memory is almost full. Restarting the daemon now avoids losing a running chat; finished work is already saved."
				: "Memory use is high. If chats slow down, restart the daemon; nothing saved is lost.",
		);
	const waiting = new Map<string, number>();
	for (const approval of input.approvals)
		waiting.set(approval.runId, (waiting.get(approval.runId) ?? 0) + 1);
	const chats: HealthChat[] = input.active.map((run) => ({
		sessionId: run.sessionId,
		runId: run.runId,
		state: waiting.has(run.runId) ? "waiting_approval" : "running",
		...(run.model ? { model: run.model } : {}),
		background: Boolean(run.backgrounded),
		pendingApprovals: waiting.get(run.runId) ?? 0,
		queued: input.queued.get(run.sessionId) ?? 0,
	}));
	return {
		pid: input.pid,
		startedAt: new Date(input.startedAt).toISOString(),
		uptimeMs: Math.max(0, input.now - input.startedAt),
		memory: {
			rssMb: Math.round(input.memory.rss / MB),
			heapUsedMb: Math.round(input.memory.heapUsed / MB),
			heapLimitMb: Math.round(input.heapLimit / MB),
		},
		pressure,
		warnings,
		chats,
		problems: [...input.problems].reverse(),
	};
}
