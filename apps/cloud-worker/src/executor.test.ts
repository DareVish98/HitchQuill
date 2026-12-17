import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	type ControlPlane,
	ControlPlaneError,
	type RunEventType,
	type RunRecord,
} from "./control-plane.js";
import {
	ADMIN_DENIED,
	type AgentDriver,
	type AgentRunHandle,
	deliveryNote,
	executeRun,
	MAX_ARTIFACT_URLS,
	NON_INTERACTIVE_DENIAL,
	objectiveHash,
} from "./executor.js";
import type { Workspace, WorkspaceProvider } from "./git.js";

// The control plane rejects payloads with these keys (apps/control-plane/src/app.ts).
const FORBIDDEN =
	/(?:^|[_.-])(prompt|response|message|content|body|toolOutput|attachment)(?:$|[_.-])/i;
function assertMetadataOnly(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) assertMetadataOnly(item);
		return;
	}
	if (!value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		expect(key).not.toMatch(FORBIDDEN);
		assertMetadataOnly(child);
	}
}

const OBJECTIVE = "refactor the parser";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
	return {
		id: "run-1",
		status: "queued",
		repository: "https://gitlab.example/g/p.git",
		baseRef: "main",
		owner: "u",
		objectiveHash: objectiveHash(OBJECTIVE),
		permissionMode: "workspace-write",
		spendBudgetUsd: 0,
		networkPolicy: [],
		leaseToken: "lease-1",
		...overrides,
	};
}

class FakeControl implements ControlPlane {
	events: Array<{ type: RunEventType; payload: Record<string, unknown> }> = [];
	heartbeats = 0;
	status = "running";
	failHeartbeats = false;
	constructor(private record: RunRecord) {}
	async registerWorker() {}
	async heartbeat() {
		this.heartbeats++;
		if (this.failHeartbeats) throw new Error("unreachable");
	}
	async getRun() {
		return { ...this.record, status: this.status };
	}
	async claimRun() {
		return this.record;
	}
	async appendEvent(
		_id: string,
		type: RunEventType,
		payload: Record<string, unknown>,
	) {
		assertMetadataOnly(payload);
		this.events.push({ type, payload });
	}
	types() {
		return this.events.map((event) => event.type);
	}
}

function workspaces(
	pushes: string[] = [],
	failFinalPush = false,
): WorkspaceProvider {
	let calls = 0;
	const workspace: Workspace = {
		path: "/work",
		branch: "hitchquill/run-1",
		async commitAndPush(message) {
			pushes.push(message);
			calls++;
			if (failFinalPush && message.startsWith("hitchquill: changes"))
				throw new Error("remote rejected");
			return { commit: `c${calls}`, committed: true };
		},
	};
	return { prepare: async () => workspace };
}

function driver(
	script: (control: { signal: AbortSignal }) => AsyncGenerator<AgentEvent>,
	log: {
		denied: string[];
		started: Array<Record<string, unknown>>;
		cancelled: number;
	},
): AgentDriver {
	return {
		async start(params) {
			log.started.push(params);
			const abort = new AbortController();
			const handle: AgentRunHandle = {
				sessionId: params.sessionId,
				runId: "agent-run",
				events: script({ signal: abort.signal }),
				async cancel() {
					log.cancelled++;
					abort.abort();
				},
			};
			return handle;
		},
		async deny(_s, _r, requestId) {
			log.denied.push(requestId);
		},
		async close() {},
	};
}

const newLog = () => ({
	denied: [] as string[],
	started: [] as Array<Record<string, unknown>>,
	cancelled: 0,
});

const fast = {
	heartbeatMs: 10,
	cancelPollMs: 10,
	pushMs: 1_000_000,
	progressMs: 1_000_000,
};

async function* happy(): AsyncGenerator<AgentEvent> {
	yield { type: "text", text: "working on it" };
	yield {
		type: "tool_request",
		request: { id: "t1", tool: "readFile", path: "a.ts" },
		reason: "read",
	} as AgentEvent;
	yield { type: "tool_result", requestId: "t1", result: "SECRET FILE CONTENT" };
	yield {
		type: "done",
		usage: { inputTokens: 1, outputTokens: 1 },
	} as AgentEvent;
}

/** A driver whose sub-agents are each waiting for an approval that comes only
 * through the daemon's list of what it is waiting on, never through the main
 * run's own events (as in a real pod). The main run waits for them, as it does
 * for its sub-agents, and finishes once every one has been decided. */
function subAgentDriver(
	waiting: Array<{
		requestId: string;
		command: string;
		args?: string[];
		effect?: string;
	}>,
) {
	const decisions: Array<{
		requestId: string;
		how: "approve" | "deny";
		reason?: string;
	}> = [];
	const listed: string[] = [];
	let listCalls = 0;
	let finish: (() => void) | undefined;
	const allDecided = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const settle = (
		requestId: string,
		how: "approve" | "deny",
		reason?: string,
	) => {
		decisions.push({ requestId, how, ...(reason ? { reason } : {}) });
		if (decisions.length >= waiting.length) finish?.();
	};
	const agent: AgentDriver = {
		async start(params) {
			const handle: AgentRunHandle = {
				sessionId: params.sessionId,
				runId: "agent-run",
				events: (async function* () {
					yield { type: "text", text: "starting sub-agents\n" } as AgentEvent;
					await allDecided;
					yield {
						type: "done",
						usage: { inputTokens: 1, outputTokens: 1 },
					} as AgentEvent;
				})(),
				async cancel() {},
			};
			return handle;
		},
		async deny(_s, _r, requestId, reason) {
			settle(requestId, "deny", reason);
		},
		async approve(_s, _r, requestId) {
			settle(requestId, "approve");
		},
		async pendingApprovals() {
			listCalls++;
			// The daemon keeps listing a request until it is decided.
			return waiting
				.filter(
					(item) => !decisions.some((d) => d.requestId === item.requestId),
				)
				.map((item) => {
					listed.push(item.requestId);
					return {
						sessionId: "child-session",
						runId: `child-${item.requestId}`,
						requestId: item.requestId,
						effect: item.effect ?? "execute",
						reason: "run a command",
						command: item.command,
						args: item.args ?? [],
					};
				});
		},
		async close() {},
	};
	return { agent, decisions, listed, calls: () => listCalls };
}

describe("a sub-agent waiting for approval does not hold the task for ever", () => {
	const run1 = (
		extra: Record<string, unknown>,
		d: ReturnType<typeof subAgentDriver>,
		runRecord = run(),
	) =>
		executeRun({
			control: new FakeControl(runRecord),
			workspaces: workspaces(),
			createDriver: () => d.agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			childApprovalMs: 5,
			...fast,
			...extra,
		});

	it("approves a sub-agent's command when the deployment allows commands", async () => {
		const d = subAgentDriver([
			{ requestId: "r1", command: "grep", args: ["-rn", "x", "."] },
			{ requestId: "r2", command: "git", args: ["status"], effect: "git" },
			{ requestId: "r3", command: "corepack", args: ["pnpm", "install"] },
		]);
		const outcome = await run1({ allowCommands: true }, d);
		expect(outcome.status).toBe("completed");
		expect(d.decisions.map((x) => [x.requestId, x.how]).sort()).toEqual([
			["r1", "approve"],
			["r2", "approve"],
			["r3", "approve"],
		]);
	});

	it("decides each request once, however often the daemon lists it", async () => {
		const d = subAgentDriver([{ requestId: "r1", command: "grep" }]);
		await run1({ allowCommands: true }, d);
		expect(d.decisions).toHaveLength(1);
		expect(d.calls()).toBeGreaterThanOrEqual(1);
	});

	it("refuses a sub-agent's command when the administrator turned commands off", async () => {
		const d = subAgentDriver([
			{ requestId: "r1", command: "git", effect: "git" },
		]);
		const outcome = await run1(
			{ allowCommands: true, commandsDenied: true },
			d,
		);
		expect(outcome.status).toBe("completed");
		expect(d.decisions).toEqual([
			{ requestId: "r1", how: "deny", reason: ADMIN_DENIED },
		]);
	});

	it("applies the administrator's list to a sub-agent's commands too", async () => {
		const d = subAgentDriver([
			{ requestId: "ok", command: "git", args: ["log"], effect: "git" },
			{ requestId: "no", command: "curl", args: ["https://example.test"] },
		]);
		await run1({ commandList: ["git"] }, d);
		const by = Object.fromEntries(d.decisions.map((x) => [x.requestId, x]));
		expect(by.ok?.how).toBe("approve");
		expect(by.no?.how).toBe("deny");
		expect(by.no?.reason).toMatch(/not one of the commands/);
	});

	it("refuses at once, rather than wait, when commands are not allowed and nobody can answer", async () => {
		const d = subAgentDriver([{ requestId: "r1", command: "pwd" }]);
		const outcome = await run1({}, d);
		expect(outcome.status).toBe("completed");
		expect(d.decisions).toEqual([
			{ requestId: "r1", how: "deny", reason: NON_INTERACTIVE_DENIAL },
		]);
	});

	it("puts a sub-agent's request to the person, one at a time, when their app can answer", async () => {
		const d = subAgentDriver([
			{ requestId: "q1", command: "pnpm", args: ["build"] },
			{ requestId: "q2", command: "pnpm", args: ["test"] },
		]);
		class Answering extends FakeControl {
			async appendEvent(
				id: string,
				type: RunEventType,
				payload: Record<string, unknown>,
			) {
				await super.appendEvent(id, type, payload);
				// The person says yes to whatever is pending, as the app would.
				if (type === "progress" || payload.decision !== "pending") return;
				const requestId = String(payload.approvalRequestId);
				(this as unknown as { answers: string[] }).answers.push(requestId);
				(this as unknown as { current: Record<string, unknown> }).current = {
					requestId,
					decision: "approve",
				};
			}
			answers: string[] = [];
			current: Record<string, unknown> | undefined;
			async getRun() {
				return {
					...(await super.getRun()),
					...(this.current ? { approvalAnswer: this.current } : {}),
				};
			}
		}
		const control = new Answering(run({ liveApprovals: true }));
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => d.agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			childApprovalMs: 5,
			approvalPollMs: 5,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(d.decisions.map((x) => x.how)).toEqual(["approve", "approve"]);
		// Pending requests were posted one after the other, never two at once.
		const pending = control.events.filter(
			(e) => e.payload.decision === "pending",
		);
		expect(pending.map((e) => e.payload.approvalRequestId)).toEqual(
			control.answers,
		);
		expect(pending).toHaveLength(2);
	});

	it("tells the control plane how many sub-agents are waiting, so the task does not look hung", async () => {
		const control = new FakeControl(run());
		const agent: AgentDriver = {
			async start(params) {
				return {
					sessionId: params.sessionId,
					runId: "agent-run",
					events: (async function* () {
						yield {
							type: "task",
							event: { type: "started", taskId: "t1", title: "Check P2-04" },
						} as unknown as AgentEvent;
						yield {
							type: "task",
							event: { type: "started", taskId: "t2", title: "Check P2-05" },
						} as unknown as AgentEvent;
						// Long enough for the look at what the daemon waits on, and the
						// progress report that follows it.
						await new Promise((resolve) => setTimeout(resolve, 120));
						yield {
							type: "done",
							usage: { inputTokens: 1, outputTokens: 1 },
						} as AgentEvent;
					})(),
					async cancel() {},
				};
			},
			async deny() {},
			// The daemon keeps listing both, as it does while they wait.
			async pendingApprovals() {
				return ["a", "b"].map((id) => ({
					sessionId: "child",
					runId: `child-${id}`,
					requestId: id,
					effect: "execute",
					command: "grep",
					args: [],
				}));
			},
			async close() {},
		};
		await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			childApprovalMs: 5,
			...fast,
			progressMs: 15,
		});
		const reports = control.events
			.filter((event) => event.type === "progress")
			.map((event) => event.payload);
		expect(
			reports.some(
				(r) =>
					r.subAgentsStarted === 2 &&
					r.subAgentsRunning === 2 &&
					r.subAgentsWaiting === 2,
			),
		).toBe(true);
	});

	it("leaves the main run's own requests to its stream", async () => {
		const decided: string[] = [];
		const agent: AgentDriver = {
			async start(params) {
				return {
					sessionId: params.sessionId,
					runId: "agent-run",
					events: (async function* () {
						yield {
							type: "approval_request",
							requestId: "main-1",
							reason: "run it",
							effect: "execute",
							command: "make",
							args: [],
							permissionMode: "bypass",
						} as unknown as AgentEvent;
						yield {
							type: "done",
							usage: { inputTokens: 1, outputTokens: 1 },
						} as AgentEvent;
					})(),
					async cancel() {},
				};
			},
			async deny(_s, _r, requestId) {
				decided.push(`deny:${requestId}`);
			},
			async approve(_s, _r, requestId) {
				decided.push(`approve:${requestId}`);
			},
			// The daemon lists the main run's own request as well.
			async pendingApprovals() {
				return [
					{
						sessionId: "s",
						runId: "agent-run",
						requestId: "main-1",
						effect: "execute",
						command: "make",
						args: [],
					},
				];
			},
			async close() {},
		};
		await executeRun({
			control: new FakeControl(run()),
			workspaces: workspaces(),
			createDriver: () => agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			allowCommands: true,
			childApprovalMs: 5,
			...fast,
		});
		// Decided once, by the stream path (not approved: only a sub-agent's
		// commands are approved for the deployment; the main run is denied
		// because nobody can answer).
		expect(decided).toEqual(["deny:main-1"]);
	});

	it("answers a question the agent asks with the recommended option, instead of waiting for ever", async () => {
		const answered: Array<{
			requestId: string;
			answer?: string;
			answers?: Record<string, string>;
		}> = [];
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const agent: AgentDriver = {
			async start(params) {
				return {
					sessionId: params.sessionId,
					runId: "agent-run",
					events: (async function* () {
						yield {
							type: "clarification_request",
							requestId: "ask-1",
							question: "Which database?",
							options: ["Postgres", "SQLite"],
							recommendedOption: "Postgres",
							questions: [
								{
									id: "db",
									question: "Which database?",
									options: [{ label: "Postgres" }, { label: "SQLite" }],
									recommended: "Postgres",
								},
								{
									id: "cache",
									question: "Cache?",
									options: [{ label: "None" }, { label: "Redis" }],
								},
							],
						} as unknown as AgentEvent;
						await gate;
						yield {
							type: "done",
							usage: { inputTokens: 1, outputTokens: 1 },
						} as AgentEvent;
					})(),
					async cancel() {},
				};
			},
			async deny() {},
			async answerClarification(_s, _r, requestId, answer) {
				answered.push({ requestId, ...answer });
				release?.();
			},
			async close() {},
		};
		const outcome = await executeRun({
			control: new FakeControl(run()),
			workspaces: workspaces(),
			createDriver: () => agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(answered).toHaveLength(1);
		expect(answered[0]?.answers).toEqual({ db: "Postgres", cache: "None" });
		expect(answered[0]?.answer).toMatch(
			/^Postgres \(Nobody can answer questions in a cloud task/,
		);
	});

	it("approves a plan the agent proposes, instead of waiting for ever", async () => {
		const approved: string[] = [];
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const agent: AgentDriver = {
			async start(params) {
				return {
					sessionId: params.sessionId,
					runId: "agent-run",
					events: (async function* () {
						yield {
							type: "plan_proposal",
							sessionId: params.sessionId,
							runId: "agent-run",
							requestId: "plan-1",
							plan: "# Do it",
						} as unknown as AgentEvent;
						await gate;
						yield {
							type: "done",
							usage: { inputTokens: 1, outputTokens: 1 },
						} as AgentEvent;
					})(),
					async cancel() {},
				};
			},
			async deny() {},
			async approvePlan(_sessionId, requestId) {
				approved.push(requestId);
				release?.();
			},
			async close() {},
		};
		const outcome = await executeRun({
			control: new FakeControl(run()),
			workspaces: workspaces(),
			createDriver: () => agent,
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(approved).toEqual(["plan-1"]);
	});
});

class LoggingControl extends FakeControl {
	logs: Array<{ stream: string; text: string }> = [];
	async appendLog(
		_id: string,
		text: string,
		stream: "activity" | "pod" = "activity",
	) {
		this.logs.push({ stream, text });
		return { stored: true };
	}
}

describe("what a task keeps for later", () => {
	it("sends what the agent did as the activity log, and the pod's own output as the pod log, apart", async () => {
		const control = new LoggingControl(run());
		let attached: ((text: string) => void) | undefined;
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			podOutput: {
				attach(sink) {
					attached = sink;
					sink("[worker] claimed run run-1\n");
				},
			},
			...fast,
		});
		attached?.("[worker] late line\n");
		expect(outcome.status).toBe("completed");
		const activity = control.logs
			.filter((l) => l.stream === "activity")
			.map((l) => l.text)
			.join("");
		const pod = control.logs
			.filter((l) => l.stream === "pod")
			.map((l) => l.text)
			.join("");
		expect(activity).toContain("working on it");
		expect(activity).toContain("▶ readFile a.ts");
		expect(pod).toBe("[worker] claimed run run-1\n");
		// The two never mix.
		expect(pod).not.toContain("working on it");
		expect(activity).not.toContain("[worker]");
	});

	it("hides the pod's own tokens in both", async () => {
		const control = new LoggingControl(run());
		await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () =>
				driver(async function* () {
					yield { type: "text", text: "token is glpat-abcdef123456\n" };
				}, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			secretValues: ["glpat-abcdef123456"],
			podOutput: {
				attach(sink) {
					sink("[worker] using glpat-abcdef123456\n");
				},
			},
			...fast,
		});
		expect(JSON.stringify(control.logs)).not.toContain("glpat-abcdef123456");
	});

	it("does not stop a task when the control plane cannot take its logs", async () => {
		class Failing extends LoggingControl {
			async appendLog(): Promise<{ stored: boolean }> {
				throw new Error("down");
			}
		}
		const control = new Failing(run());
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			podOutput: { attach: (sink) => sink("[worker] hi\n") },
			...fast,
		});
		expect(outcome.status).toBe("completed");
	});
});

describe("executeRun", () => {
	it("claims, runs, pushes and completes with metadata-only events", async () => {
		const control = new FakeControl(run());
		const log = newLog();
		const pushes: string[] = [];
		const outcome = await executeRun({
			control,
			workspaces: workspaces(pushes),
			createDriver: () => driver(happy, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toEqual({
			status: "completed",
			commit: "c1",
			branch: "hitchquill/run-1",
		});
		expect(control.types()).toEqual(["started", "progress", "completed"]);
		expect(control.events[1]?.payload).toMatchObject({
			toolCalls: 1,
			toolResults: 1,
		});
		expect(JSON.stringify(control.events)).not.toContain("SECRET FILE CONTENT");
		expect(log.started[0]).toMatchObject({
			// After the note on how the work comes back.
			prompt: expect.stringMatching(/\n\nrefactor the parser$/),
			mode: "agent",
			permissionMode: "acceptEdits",
		});
	});

	it("adds what the pod gives the task access to after the objective, without touching the hash it checks", async () => {
		const log = newLog();
		const outcome = await executeRun({
			control: new FakeControl(run()),
			workspaces: workspaces(),
			createDriver: () => driver(happy, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			promptSuffix:
				"\n\nYou are signed in to Databricks with the profile prod.",
			...fast,
		});
		// The run still starts: the objective given is the one that was recorded.
		expect(outcome.status).toBe("completed");
		expect(log.started[0]?.prompt).toMatch(
			new RegExp(
				`\n\n${OBJECTIVE}\n\nYou are signed in to Databricks with the profile prod\\.$`,
			),
		);
	});

	it("approves edits for a workspace-write task, and commands only when allowed", async () => {
		const modeFor = async (allowCommands?: boolean) => {
			const log = newLog();
			await executeRun({
				control: new FakeControl(run()),
				workspaces: workspaces(),
				createDriver: () => driver(happy, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...(allowCommands === undefined ? {} : { allowCommands }),
				...fast,
			});
			return log.started[0]?.permissionMode;
		};
		expect(await modeFor()).toBe("acceptEdits");
		expect(await modeFor(false)).toBe("acceptEdits");
		expect(await modeFor(true)).toBe("bypass");
	});

	it("never lets allowCommands widen a read-only task", async () => {
		const log = newLog();
		await executeRun({
			control: new FakeControl(run({ permissionMode: "read-only" })),
			workspaces: workspaces(),
			createDriver: () => driver(happy, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			allowCommands: true,
			...fast,
		});
		expect(log.started[0]).toMatchObject({
			mode: "ask",
			permissionMode: "review",
		});
	});

	it("runs a read-only contract in ask mode with review permissions", async () => {
		const control = new FakeControl(run({ permissionMode: "read-only" }));
		const log = newLog();
		await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(happy, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(log.started[0]).toMatchObject({
			mode: "ask",
			permissionMode: "review",
		});
	});

	it("refuses an objective that does not match the recorded hash", async () => {
		const control = new FakeControl(run());
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: "something else",
			...fast,
		});
		expect(outcome.status).toBe("failed");
		expect(control.events).toEqual([]);
	});

	it("denies approvals, reports them, and keeps going", async () => {
		const control = new FakeControl(run());
		const log = newLog();
		async function* script(): AsyncGenerator<AgentEvent> {
			yield {
				type: "approval_request",
				requestId: "a1",
				reason: "rm -rf build",
				effect: "execute",
				command: "rm",
				args: ["-rf", "build"],
			} as AgentEvent;
			yield {
				type: "done",
				usage: { inputTokens: 1, outputTokens: 1 },
			} as AgentEvent;
		}
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(log.denied).toEqual(["a1"]);
		const approval = control.events.find(
			(e) => e.type === "approval-requested",
		);
		expect(approval?.payload).toEqual({
			approvalRequestId: "a1",
			effect: "execute",
			decision: "denied",
		});
	});

	describe("live approvals", () => {
		const request = {
			type: "approval_request",
			requestId: "a1",
			reason: "run pnpm install",
			effect: "execute",
			command: "pnpm",
			args: ["install", "--token=abc123secret"],
			grantOptions: [{ label: "pnpm install", commandPattern: "pnpm install" }],
		} as AgentEvent;
		const finish = {
			type: "done",
			usage: { inputTokens: 1, outputTokens: 1 },
		} as AgentEvent;
		/** A control plane whose run carries the person's answer after a while. */
		class Answering extends FakeControl {
			constructor(
				record: RunRecord,
				private answer?: Record<string, unknown>,
			) {
				super(record);
			}
			async getRun() {
				const base = await super.getRun();
				return this.answer &&
					this.events.some((e) => e.type === "approval-requested")
					? { ...base, approvalAnswer: this.answer }
					: base;
			}
		}
		const approving = (log: ReturnType<typeof newLog>, grants: unknown[]) => ({
			...driver(async function* () {
				yield request;
				yield finish;
			}, log),
			async approve(
				_s: string,
				_r: string,
				requestId: string,
				grant?: { commandPattern: string },
			) {
				grants.push({ requestId, grant });
			},
		});
		const options = (
			control: FakeControl,
			log: ReturnType<typeof newLog>,
			grants: unknown[],
			more: object = {},
		) => ({
			control,
			workspaces: workspaces(),
			createDriver: () => approving(log, grants),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			approvalPollMs: 5,
			...fast,
			...more,
		});

		it("asks the person, with what it wants hidden of secrets, and goes ahead when they approve", async () => {
			const control = new Answering(run({ liveApprovals: true }), {
				requestId: "a1",
				decision: "approve",
			});
			const log = newLog();
			const grants: unknown[] = [];
			const outcome = await executeRun(options(control, log, grants));
			expect(outcome.status).toBe("completed");
			expect(log.denied).toEqual([]);
			expect(grants).toEqual([{ requestId: "a1", grant: undefined }]);
			expect(
				control.events.find((e) => e.type === "approval-requested")?.payload,
			).toEqual({
				approvalRequestId: "a1",
				effect: "execute",
				decision: "pending",
				approvalSummary: "pnpm install --token=***",
				approvalAlways: "pnpm install",
			});
		});

		it("allows the same kind of thing for the rest of the task when they say always", async () => {
			const control = new Answering(run({ liveApprovals: true }), {
				requestId: "a1",
				decision: "approve",
				always: true,
			});
			const grants: unknown[] = [];
			await executeRun(options(control, newLog(), grants));
			expect(grants).toEqual([
				{ requestId: "a1", grant: { commandPattern: "pnpm install" } },
			]);
		});

		it("tells the agent the person declined, and counts it", async () => {
			const control = new Answering(run({ liveApprovals: true }), {
				requestId: "a1",
				decision: "deny",
			});
			const log = newLog();
			const grants: unknown[] = [];
			await executeRun(options(control, log, grants));
			expect(log.denied).toEqual(["a1"]);
			expect(grants).toEqual([]);
		});

		it("refuses after the wait when nobody answers, and keeps going", async () => {
			const control = new Answering(run({ liveApprovals: true }));
			const log = newLog();
			const outcome = await executeRun(
				options(control, log, [], { approvalWaitSeconds: 0.05 }),
			);
			expect(outcome.status).toBe("completed");
			expect(log.denied).toEqual(["a1"]);
		});

		it("refuses at once, as before, for a task its app cannot answer for", async () => {
			const control = new Answering(run(), {
				requestId: "a1",
				decision: "approve",
			});
			const log = newLog();
			const grants: unknown[] = [];
			await executeRun(options(control, log, grants));
			expect(log.denied).toEqual(["a1"]);
			expect(grants).toEqual([]);
			expect(
				control.events.find((e) => e.type === "approval-requested")?.payload,
			).toEqual({
				approvalRequestId: "a1",
				effect: "execute",
				decision: "denied",
			});
		});
	});

	describe("the administrator's decision about commands", () => {
		const ask = (command: string, args: string[], effect = "execute") =>
			({
				type: "approval_request",
				requestId: "a1",
				reason: "r",
				effect,
				command,
				args,
			}) as AgentEvent;
		const done = {
			type: "done",
			usage: { inputTokens: 1, outputTokens: 1 },
		} as AgentEvent;
		const run1 = async (
			event: AgentEvent,
			more: Record<string, unknown>,
			record = run(),
		) => {
			const control = new FakeControl(record);
			const log = newLog();
			const reasons: string[] = [];
			const grants: string[] = [];
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => ({
					...driver(async function* () {
						yield event;
						yield done;
					}, log),
					async deny(
						_s: string,
						_r: string,
						requestId: string,
						reason: string,
					) {
						log.denied.push(requestId);
						reasons.push(reason);
					},
					async approve(_s: string, _r: string, requestId: string) {
						grants.push(requestId);
					},
				}),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				approvalPollMs: 5,
				...fast,
				...more,
			});
			return { outcome, log, reasons, grants, control };
		};

		it("refuses every command when the administrator switched them off, without asking the person", async () => {
			const result = await run1(
				ask("pnpm", ["test"]),
				{ commandsDenied: true },
				run({ liveApprovals: true }),
			);
			expect(result.outcome.status).toBe("completed");
			expect(result.log.denied).toEqual(["a1"]);
			expect(result.reasons[0]).toMatch(/administrator has switched off/);
			expect(
				result.control.events.find((e) => e.type === "approval-requested")
					?.payload,
			).toEqual({
				approvalRequestId: "a1",
				effect: "execute",
				decision: "denied",
			});
		});

		it("runs what is on the administrator's list, and refuses the rest with the list in the reason", async () => {
			const on = await run1(ask("git", ["status"], "git"), {
				commandList: ["git", "pnpm"],
			});
			expect(on.grants).toEqual(["a1"]);
			expect(on.log.denied).toEqual([]);
			const off = await run1(
				ask("bash", ["-c", "pnpm test && curl -s x"]),
				{ commandList: ["bash", "pnpm"] },
				run({ liveApprovals: true }),
			);
			expect(off.grants).toEqual([]);
			expect(off.log.denied).toEqual(["a1"]);
			expect(off.reasons[0]).toMatch(
				/"curl" is not one of the commands your administrator has made available.*bash, pnpm/,
			);
			// Never put to the person: the list is the answer.
			expect(
				off.control.events.some((e) => e.payload.decision === "pending"),
			).toBe(false);
		});

		it("lets a fetch through under a list, but not anything else it cannot judge", async () => {
			const fetched = await run1(ask("", [], "network"), {
				commandList: ["git"],
			});
			expect(fetched.grants).toEqual(["a1"]);
			const secret = await run1(
				ask("", [], "secret"),
				{ commandList: ["git"] },
				run(),
			);
			expect(secret.log.denied).toEqual(["a1"]);
		});

		it("an empty list allows nothing", async () => {
			const result = await run1(ask("ls", []), { commandList: [] });
			expect(result.log.denied).toEqual(["a1"]);
		});
	});

	it("reports an agent error as failed and still saves the work", async () => {
		const control = new FakeControl(run());
		const pushes: string[] = [];
		async function* script(): AsyncGenerator<AgentEvent> {
			yield { type: "error", message: "provider exploded", cancelled: false };
		}
		const outcome = await executeRun({
			control,
			workspaces: workspaces(pushes),
			createDriver: () => driver(script, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toEqual({ status: "failed", error: "provider exploded" });
		expect(pushes.some((p) => p.startsWith("hitchquill: changes"))).toBe(true);
		expect(control.types().at(-1)).toBe("failed");
	});

	it("reports a provider 429 as it is, however many tokens the run used", async () => {
		const control = new FakeControl(run({ modelTokensUsed: 5_000_000 }));
		async function* script(): AsyncGenerator<AgentEvent> {
			yield {
				type: "error",
				message: "Model provider returned HTTP 429 after 5 retries.",
				cancelled: false,
			};
		}
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome).toMatchObject({ status: "failed" });
		expect((outcome as { error: string }).error).toContain("HTTP 429");
	});

	it("fails the run when the final push fails", async () => {
		const control = new FakeControl(run());
		const outcome = await executeRun({
			control,
			workspaces: workspaces([], true),
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("failed");
		expect(control.types().at(-1)).toBe("failed");
		expect(String(control.events.at(-1)?.payload.error)).toContain("push");
	});

	it("cancels the agent when the run is cancelled in the control plane", async () => {
		const control = new FakeControl(run());
		const log = newLog();
		async function* script({
			signal,
		}: {
			signal: AbortSignal;
		}): AsyncGenerator<AgentEvent> {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			yield { type: "error", message: "cancelled", cancelled: true };
		}
		const promise = executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		setTimeout(() => {
			control.status = "cancelled";
		}, 30);
		const outcome = await promise;
		expect(outcome.status).toBe("cancelled");
		expect(log.cancelled).toBe(1);
	});

	it("stops when the server says the budget or limit is reached, and fails with why", async () => {
		const control = new FakeControl(run());
		const log = newLog();
		async function* script({
			signal,
		}: {
			signal: AbortSignal;
		}): AsyncGenerator<AgentEvent> {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			yield { type: "error", message: "cancelled", cancelled: true };
		}
		const promise = executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		setTimeout(() => {
			Object.assign(control as unknown as { record: RunRecord }, {
				record: {
					...run(),
					stopReason: "you have reached your usage limit (daily)",
				},
			});
		}, 30);
		const outcome = await promise;
		expect(outcome).toMatchObject({
			status: "failed",
			error: "you have reached your usage limit (daily)",
		});
		expect(log.cancelled).toBe(1);
		// Its work is still saved to its branch, and the person is told why.
		const failed = control.events.find((event) => event.type === "failed");
		expect(failed?.payload).toMatchObject({
			error: "you have reached your usage limit (daily)",
			branch: "hitchquill/run-1",
		});
	});

	it("stops the agent itself at the task's time limit, saves the work, and fails with why", async () => {
		const control = new FakeControl(run());
		const log = newLog();
		async function* script({
			signal,
		}: {
			signal: AbortSignal;
		}): AsyncGenerator<AgentEvent> {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			yield { type: "error", message: "cancelled", cancelled: true };
		}
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			maxRunSeconds: 0.05,
			...fast,
		});
		expect(outcome).toMatchObject({
			status: "failed",
			error: "the task reached its time limit",
		});
		expect(log.cancelled).toBe(1);
		const failed = control.events.find((event) => event.type === "failed");
		expect(failed?.payload).toMatchObject({ branch: "hitchquill/run-1" });
	});

	describe("an agent that stops answering", () => {
		const waits = (ms: number, signal: AbortSignal) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				signal.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});

		it("is stopped when it says nothing for the idle limit, its work saved, and fails with why", async () => {
			const control = new FakeControl(run());
			const log = newLog();
			// The model request that was accepted and never answered: no event, no end.
			async function* script({
				signal,
			}: {
				signal: AbortSignal;
			}): AsyncGenerator<AgentEvent> {
				await waits(60_000, signal);
				yield { type: "error", message: "cancelled", cancelled: true };
			}
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(script, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				idleSeconds: 1,
				idleCheckMs: 50,
				...fast,
			});
			expect(outcome).toMatchObject({ status: "failed" });
			expect((outcome as { error?: string }).error).toMatch(
				/made no progress for .* seconds .*stopped answering/,
			);
			expect(log.cancelled).toBe(1);
			const failed = control.events.find((event) => event.type === "failed");
			expect(failed?.payload).toMatchObject({ branch: "hitchquill/run-1" });
		});

		it("is left alone while it keeps producing events", async () => {
			const control = new FakeControl(run());
			const log = newLog();
			async function* script({
				signal,
			}: {
				signal: AbortSignal;
			}): AsyncGenerator<AgentEvent> {
				for (let step = 0; step < 6; step++) {
					await waits(150, signal);
					yield { type: "text", text: `step ${step}` };
				}
			}
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(script, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				idleSeconds: 1,
				idleCheckMs: 50,
				...fast,
			});
			expect(outcome).toMatchObject({ status: "completed" });
			expect(log.cancelled).toBe(0);
		});

		it("gives a running step longer: a long build is not a stalled model", async () => {
			const control = new FakeControl(run());
			const log = newLog();
			async function* script({
				signal,
			}: {
				signal: AbortSignal;
			}): AsyncGenerator<AgentEvent> {
				yield {
					type: "tool_request",
					request: { id: "t1", tool: "readFile", path: "a.ts" },
					reason: "read",
				};
				// Longer than the idle limit (1 s), shorter than four times it.
				await waits(1_600, signal);
				yield { type: "tool_result", requestId: "t1", result: "done" };
			}
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(script, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				idleSeconds: 1,
				idleCheckMs: 50,
				...fast,
			});
			expect(outcome).toMatchObject({ status: "completed" });
			expect(log.cancelled).toBe(0);
		});

		it("can be switched off", async () => {
			const control = new FakeControl(run());
			const log = newLog();
			async function* script({
				signal,
			}: {
				signal: AbortSignal;
			}): AsyncGenerator<AgentEvent> {
				await waits(250, signal);
				yield { type: "text", text: "finally" };
			}
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(script, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				idleSeconds: 0,
				...fast,
			});
			expect(outcome).toMatchObject({ status: "completed" });
		});
	});

	describe("changing the model while it runs", () => {
		/** The first turn waits to be cut short; the second one finishes. */
		function twoTurns() {
			let turns = 0;
			return async function* script({
				signal,
			}: {
				signal: AbortSignal;
			}): AsyncGenerator<AgentEvent> {
				turns++;
				if (turns === 1) {
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve()),
					);
					yield { type: "error", message: "cancelled", cancelled: true };
					return;
				}
				yield { type: "text", text: "carrying on" };
			};
		}

		it("stops the turn, then carries on in the same session with the new model", async () => {
			const control = new FakeControl(run({ modelId: "model-a" } as never));
			const log = newLog();
			const promise = executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(twoTurns(), log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			setTimeout(() => {
				Object.assign(control as unknown as { record: RunRecord }, {
					record: { ...run(), modelId: "model-b" },
				});
			}, 30);
			const outcome = await promise;
			expect(outcome.status).toBe("completed");
			expect(log.started).toHaveLength(2);
			expect(log.started[0]).toMatchObject({
				model: "model-a",
				prompt: expect.stringMatching(/\n\nrefactor the parser$/),
			});
			expect(log.started[1]).toMatchObject({ model: "model-b" });
			expect(log.started[1]?.sessionId).toBe(log.started[0]?.sessionId);
			expect(String(log.started[1]?.prompt)).toMatch(
				/changed to model-b\. Carry on from where you stopped/,
			);
			expect(String(log.started[1]?.prompt)).toContain(OBJECTIVE);
			expect(log.cancelled).toBe(1);
		});

		it("leaves a turn that finished on its own alone, and ignores a change to the model it already has", async () => {
			const control = new FakeControl(run({ modelId: "model-a" } as never));
			const log = newLog();
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(happy, log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(outcome.status).toBe("completed");
			expect(log.started).toHaveLength(1);
		});

		it("asks for the run's thinking effort on every turn, after a model change too", async () => {
			const control = new FakeControl(
				run({ modelId: "model-a", effort: "high" } as never),
			);
			const log = newLog();
			const promise = executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(twoTurns(), log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			setTimeout(() => {
				Object.assign(control as unknown as { record: RunRecord }, {
					record: { ...run(), modelId: "model-b", effort: "high" },
				});
			}, 30);
			expect((await promise).status).toBe("completed");
			expect(log.started).toHaveLength(2);
			for (const started of log.started)
				expect(started).toMatchObject({ reasoningEffort: "high" });
		});

		it("sends no thinking effort when the run has none, or one the daemon does not know", async () => {
			for (const extra of [{}, { effort: "turbo" }]) {
				const control = new FakeControl(run(extra as never));
				const log = newLog();
				const outcome = await executeRun({
					control,
					workspaces: workspaces(),
					createDriver: () => driver(happy, log),
					workerId: "w1",
					runId: "run-1",
					objective: OBJECTIVE,
					...fast,
				});
				expect(outcome.status).toBe("completed");
				expect(log.started[0]).not.toHaveProperty("reasoningEffort");
			}
		});
	});

	describe("a task that changed nothing", () => {
		const SNAPSHOT = "e4502d9055c7a70f900e61e5c989e18740b51563";
		const finish = async (endsOn: string, started = SNAPSHOT) => {
			const control = new FakeControl(
				run({
					baseRef: started,
					taskBranch: "feature-x-cloud-fix",
					mergeTarget: "feature-x",
				} as never),
			);
			const opened: Array<Record<string, unknown>> = [];
			const outcome = await executeRun({
				control,
				workspaces: {
					prepare: async (input) => ({
						path: "/work",
						branch: input.branch,
						async commitAndPush() {
							return { committed: endsOn !== started, commit: endsOn };
						},
					}),
				},
				createDriver: () => driver(happy, newLog()),
				openMergeRequest: async (input) => {
					opened.push(input);
					return { url: "https://gitlab.example/g/p/-/merge_requests/9" };
				},
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			const completed = control.events.find(
				(event) => event.type === "completed",
			);
			return { outcome, opened, completed };
		};

		it("says so and opens no merge request, which would only hold what the person already had", async () => {
			const { outcome, opened, completed } = await finish(SNAPSHOT);
			expect(outcome).toMatchObject({ status: "completed" });
			expect(completed?.payload).toMatchObject({
				changed: false,
				commit: SNAPSHOT,
			});
			expect(completed?.payload).not.toHaveProperty("mergeRequestUrl");
			expect(opened).toEqual([]);
		});

		it("says it changed something, and opens the merge request, when it ended on a new commit", async () => {
			const { opened, completed } = await finish("f".repeat(40));
			expect(completed?.payload).toMatchObject({ changed: true });
			expect(completed?.payload).toHaveProperty("mergeRequestUrl");
			expect(opened).toHaveLength(1);
		});

		it("falls back to whether this run committed when it started from a name, not a commit", async () => {
			// run() starts from "main": a name. The default workspace commits.
			const control = new FakeControl(run());
			await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(happy, newLog()),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			const completed = control.events.find(
				(event) => event.type === "completed",
			);
			expect(completed?.payload).toMatchObject({ changed: true });
		});
	});

	describe("the task's branch and its merge request", () => {
		it("works on the branch the app chose, and opens a merge request into the chat's branch when it finishes", async () => {
			const control = new FakeControl(
				run({
					taskBranch: "feature-x-cloud-fix-tests",
					mergeTarget: "feature-x",
					startBranch: "feature-x-cloud-fix-tests-start",
					modelId: "model-a",
				} as never),
			);
			const log = newLog();
			const prepared: Array<{ branch: string }> = [];
			const opened: Array<Record<string, unknown>> = [];
			const outcome = await executeRun({
				control,
				workspaces: {
					prepare: async (input) => {
						prepared.push({ branch: input.branch });
						return {
							path: "/work",
							branch: input.branch,
							async commitAndPush() {
								return { committed: true, commit: "abc123" };
							},
						};
					},
				},
				createDriver: () => driver(happy, log),
				openMergeRequest: async (input) => {
					opened.push(input);
					return { url: "https://gitlab.example/g/p/-/merge_requests/9" };
				},
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(prepared[0]?.branch).toBe("feature-x-cloud-fix-tests");
			expect(outcome).toMatchObject({
				status: "completed",
				branch: "feature-x-cloud-fix-tests",
			});
			expect(opened).toEqual([
				expect.objectContaining({
					sourceBranch: "feature-x-cloud-fix-tests",
					targetBranch: "feature-x",
					startBranch: "feature-x-cloud-fix-tests-start",
					model: "model-a",
					objective: OBJECTIVE,
				}),
			]);
			const completed = control.events.find((e) => e.type === "completed");
			expect(completed?.payload).toMatchObject({
				branch: "feature-x-cloud-fix-tests",
				mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
			});
		});

		it("hands the merge request the agent's closing message and the files it changed", async () => {
			const control = new FakeControl(
				run({ mergeTarget: "feature-x" } as never),
			);
			const opened: Array<Record<string, unknown>> = [];
			async function* reports(): AsyncGenerator<AgentEvent> {
				yield { type: "text", text: "before a step" };
				yield {
					type: "tool_request",
					request: { id: "t1", tool: "readFile", path: "a.ts" },
					reason: "read",
				} as AgentEvent;
				yield { type: "tool_result", requestId: "t1", result: "x" };
				yield { type: "text", text: "Fixed it. " };
				yield { type: "text", text: "Verification: tests pass." };
				yield {
					type: "done",
					usage: { inputTokens: 1, outputTokens: 1 },
				} as AgentEvent;
			}
			await executeRun({
				control,
				workspaces: {
					prepare: async (input) => ({
						path: "/work",
						branch: input.branch,
						async commitAndPush() {
							return {
								committed: true,
								commit: "abc123",
								files: ["a.ts", "b.ts"],
							};
						},
					}),
				},
				createDriver: () => driver(reports, newLog()),
				openMergeRequest: async (input) => {
					opened.push(input);
					return { url: "https://gitlab.example/g/p/-/merge_requests/9" };
				},
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(opened[0]).toMatchObject({
				closingText: "Fixed it. Verification: tests pass.",
				files: ["a.ts", "b.ts"],
			});
		});

		it("still completes, and says why, when the merge request could not be opened", async () => {
			const control = new FakeControl(
				run({ mergeTarget: "feature-x" } as never),
			);
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(happy, newLog()),
				openMergeRequest: async () => ({ error: "GitLab answered 403" }),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(outcome.status).toBe("completed");
			const completed = control.events.find((e) => e.type === "completed");
			expect(completed?.payload).toMatchObject({
				mergeRequestError: "GitLab answered 403",
			});
			expect(completed?.payload).not.toHaveProperty("mergeRequestUrl");
		});

		it("keeps the default name and opens nothing when the app gave no target", async () => {
			const control = new FakeControl(run());
			let called = 0;
			const outcome = await executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(happy, newLog()),
				openMergeRequest: async () => {
					called++;
					return { url: "https://x/y" };
				},
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(called).toBe(0);
			expect(outcome).toMatchObject({
				status: "completed",
				branch: "hitchquill/run-1",
			});
		});
	});

	describe("naming the branch", () => {
		function setup(options: { rename: (name: string) => Promise<boolean> }) {
			const control = new FakeControl(run());
			const log = newLog();
			let branch = "hitchquill/run-1";
			const provider: WorkspaceProvider = {
				prepare: async () => ({
					path: "/work",
					get branch() {
						return branch;
					},
					async commitAndPush() {
						return { commit: "c1", committed: false };
					},
					rename: async (name) => {
						const renamed = await options.rename(name);
						if (renamed) branch = name;
						return renamed;
					},
				}),
			};
			return { control, log, provider };
		}
		const go = (
			s: ReturnType<typeof setup>,
			nameBranch: (d: AgentDriver) => Promise<string | undefined>,
		) =>
			executeRun({
				control: s.control,
				workspaces: s.provider,
				createDriver: () => driver(happy, s.log),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				nameBranch,
				...fast,
			});

		it("uses a usable name, tells the control plane, and pushes under it", async () => {
			const s = setup({ rename: async () => true });
			const outcome = await go(s, async () => "jdoe-PROJ-1234-Fix");
			expect(outcome).toMatchObject({
				status: "completed",
				branch: "jdoe-PROJ-1234-Fix",
			});
			// Nothing shows the name until something is pushed under it.
			const early = s.control.events.find(
				(event) =>
					event.type !== "completed" &&
					event.payload.branch === "jdoe-PROJ-1234-Fix",
			);
			expect(early).toBeUndefined();
			expect(s.control.events.at(-1)?.payload.branch).toBe(
				"jdoe-PROJ-1234-Fix",
			);
		});

		it("keeps the default when the name is taken, or nothing was proposed", async () => {
			for (const wanted of [undefined, "taken"]) {
				const s = setup({ rename: async () => false });
				const outcome = await go(s, async () => wanted);
				expect(outcome).toMatchObject({
					status: "completed",
					branch: "hitchquill/run-1",
				});
			}
		});

		it("never lets naming fail the task", async () => {
			const s = setup({
				rename: async () => {
					throw new Error("git refused");
				},
			});
			const outcome = await go(s, async () => "jdoe-x-1-y");
			expect(outcome).toMatchObject({
				status: "completed",
				branch: "hitchquill/run-1",
			});
			const exploding = setup({ rename: async () => true });
			expect(
				await go(exploding, async () => {
					throw new Error("daemon exploded");
				}),
			).toMatchObject({ status: "completed", branch: "hitchquill/run-1" });
		});

		it("a task that is allowed to write but changes nothing (a scheduled review) never shows a branch", async () => {
			const control = new FakeControl(run());
			const provider: WorkspaceProvider = {
				prepare: async () => ({
					path: "/work",
					branch: "hitchquill/run-1",
					commitAndPush: async () => ({
						commit: "c1",
						committed: false,
						unpushed: true,
					}),
				}),
			};
			await executeRun({
				control,
				workspaces: provider,
				createDriver: () => driver(happy, newLog()),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			// Not at the start, not while it runs, not at the end.
			for (const event of control.events)
				expect(event.payload.branch || "").toBe("");
		});

		it("shows the branch from the first push, not before", async () => {
			const control = new FakeControl(run());
			const provider: WorkspaceProvider = {
				prepare: async () => ({
					path: "/work",
					branch: "hitchquill/run-1",
					commitAndPush: async () => ({ commit: "c1", committed: true }),
				}),
			};
			await executeRun({
				control,
				workspaces: provider,
				createDriver: () => driver(happy, newLog()),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			});
			expect(
				control.events.find((e) => e.type === "started")?.payload.branch,
			).toBeUndefined();
			expect(control.events.at(-1)?.payload.branch).toBe("hitchquill/run-1");
		});

		it("a read-only task names and shows no branch, and one that pushed nothing clears it", async () => {
			const control = new FakeControl(run({ permissionMode: "read-only" }));
			let asked = 0;
			const provider: WorkspaceProvider = {
				prepare: async () => ({
					path: "/work",
					branch: "hitchquill/run-1",
					rename: async () => true,
					commitAndPush: async () => ({
						commit: "c1",
						committed: false,
						unpushed: true,
					}),
				}),
			};
			await executeRun({
				control,
				workspaces: provider,
				createDriver: () => driver(happy, newLog()),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				nameBranch: async () => {
					asked++;
					return "jdoe-review";
				},
				...fast,
			});
			expect(asked).toBe(0);
			const started = control.events.find((e) => e.type === "started");
			expect(started?.payload.branch).toBeUndefined();
			expect(control.events.at(-1)?.payload.branch).toBe("");
		});
	});

	it("gives up when heartbeats keep failing and posts nothing more", async () => {
		const control = new FakeControl(run());
		control.failHeartbeats = true;
		const log = newLog();
		async function* script({
			signal,
		}: {
			signal: AbortSignal;
		}): AsyncGenerator<AgentEvent> {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			yield { type: "error", message: "cancelled", cancelled: true };
		}
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(script, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			maxHeartbeatFailures: 2,
			...fast,
		});
		expect(outcome.status).toBe("lease-lost");
		expect(control.types()).toEqual(["started"]);
	});

	it("saves its work and reports interrupted when the pod is told to stop", async () => {
		const control = new FakeControl(run());
		const pushes: string[] = [];
		const stop = new AbortController();
		async function* script({
			signal,
		}: {
			signal: AbortSignal;
		}): AsyncGenerator<AgentEvent> {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve()),
			);
			yield { type: "error", message: "cancelled", cancelled: true };
		}
		const promise = executeRun({
			control,
			workspaces: workspaces(pushes),
			createDriver: () => driver(script, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			signal: stop.signal,
			...fast,
		});
		setTimeout(() => stop.abort(), 30);
		const outcome = await promise;
		expect(outcome).toEqual({ status: "interrupted", commit: "c1" });
		expect(control.types().at(-1)).toBe("interrupted");
		expect(pushes.some((p) => p.startsWith("hitchquill: changes"))).toBe(true);
	});

	it("surfaces a failed claim to the caller", async () => {
		const control = new FakeControl(run());
		control.claimRun = async () => {
			throw new ControlPlaneError(409, "run is not claimable");
		};
		await expect(
			executeRun({
				control,
				workspaces: workspaces(),
				createDriver: () => driver(happy, newLog()),
				workerId: "w1",
				runId: "run-1",
				objective: OBJECTIVE,
				...fast,
			}),
		).rejects.toMatchObject({ status: 409 });
	});
});

describe("the agent decides how its work comes back", () => {
	it("tells a repository task a branch is for changes, and where everything else goes", () => {
		const note = deliveryNote({
			repository: true,
			branch: "hitchquill/run-1",
			outputsPath: "/work/hitchquill-outputs",
			canPublish: true,
		});
		expect(note).toContain("hitchquill/run-1");
		expect(note).toContain("/work/hitchquill-outputs");
		expect(note).toContain("publish_artifact");
		expect(note).toContain("change nothing");
		// Without a results folder or an artifact server, it promises neither.
		const bare = deliveryNote({
			repository: true,
			branch: "hitchquill/run-1",
			canPublish: false,
		});
		expect(bare).not.toContain("hitchquill-outputs");
		expect(bare).not.toContain("publish_artifact");
	});

	it("tells a task without a repository only how to publish and report", () => {
		const note = deliveryNote({ repository: false, canPublish: true });
		expect(note).toContain("publish_artifact");
		expect(note).not.toContain("branch");
		expect(deliveryNote({ repository: false, canPublish: false })).toContain(
			"closing report",
		);
	});

	it("puts the note before the objective and leaves the objective as it was", async () => {
		const log = newLog();
		await executeRun({
			control: new FakeControl(run()),
			workspaces: workspaces(),
			createDriver: () => driver(happy, log),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			canPublish: true,
			...fast,
		});
		const prompt = String(log.started[0]?.prompt);
		expect(prompt.endsWith(OBJECTIVE)).toBe(true);
		expect(prompt).toContain("publish_artifact");
	});

	it("saves a repository task's results folder and says how much it held", async () => {
		const control = new FakeControl(run());
		const saves: number[] = [];
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			bundles: {
				prepare: async () => {
					throw new Error("not a bundle run");
				},
				outputsFor: async ({ repositoryPath }) => ({
					path: `${repositoryPath}/hitchquill-outputs`,
					async saveOutputs() {
						saves.push(1);
						return { files: 2, bytes: 30, uploaded: true };
					},
				}),
			},
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(saves.length).toBeGreaterThan(0);
		expect(control.events.at(-1)).toMatchObject({
			type: "completed",
			payload: {
				branch: "hitchquill/run-1",
				outputFiles: 2,
				outputBytes: 30,
			},
		});
	});

	it("still runs, and pushes, when the results folder cannot be made or saved", async () => {
		const control = new FakeControl(run());
		const outcome = await executeRun({
			control,
			workspaces: workspaces(),
			bundles: {
				prepare: async () => {
					throw new Error("not a bundle run");
				},
				outputsFor: async () => ({
					path: "/work/hitchquill-outputs",
					async saveOutputs() {
						throw new Error("upload refused");
					},
				}),
			},
			createDriver: () => driver(happy, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		expect(outcome.status).toBe("completed");
		expect(control.events.at(-1)?.payload).not.toHaveProperty("outputFiles");
	});

	it("passes on the links to what the agent published, the whole list each time", async () => {
		const control = new FakeControl(run());
		const published = (n: number) =>
			({
				type: "artifact",
				action: "published",
				sessionId: "s",
				path: `report-${n}.html`,
				title: "Report",
				url: `https://hitchquill.example.test/artifact/a${n}`,
				artifactId: `a${n}`,
				version: 1,
				visibility: "private",
				publishedAt: new Date().toISOString(),
			}) as AgentEvent;
		async function* publishing(): AsyncGenerator<AgentEvent> {
			yield published(1);
			yield published(1); // An update to the same one adds nothing.
			yield { ...published(2), url: "javascript:alert(1)" } as AgentEvent;
			for (let n = 2; n <= MAX_ARTIFACT_URLS + 3; n++) yield published(n);
			yield {
				type: "done",
				usage: { inputTokens: 1, outputTokens: 1 },
			} as AgentEvent;
		}
		await executeRun({
			control,
			workspaces: workspaces(),
			createDriver: () => driver(publishing, newLog()),
			workerId: "w1",
			runId: "run-1",
			objective: OBJECTIVE,
			...fast,
		});
		const lists = control.events
			.filter(
				(event) => event.type === "progress" && event.payload.artifactUrls,
			)
			.map((event) => event.payload.artifactUrls as string[]);
		expect(lists[0]).toEqual(["https://hitchquill.example.test/artifact/a1"]);
		expect(lists[1]).toHaveLength(2);
		expect(lists.at(-1)).toHaveLength(MAX_ARTIFACT_URLS);
		expect(lists).toHaveLength(MAX_ARTIFACT_URLS);
		const completed = control.events.at(-1);
		expect(completed?.type).toBe("completed");
		expect(completed?.payload.artifactUrls).toEqual(lists.at(-1));
	});
});
