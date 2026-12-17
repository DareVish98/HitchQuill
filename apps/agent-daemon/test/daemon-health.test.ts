import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	addProblem,
	buildDaemonHealth,
	pressureOf,
	type RunProblem,
} from "../src/daemon-health.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

const MB = 1024 * 1024;
const base = {
	pid: 7,
	startedAt: 1_000,
	now: 61_000,
	memory: { rss: 300 * MB, heapUsed: 100 * MB },
	heapLimit: 1_000 * MB,
	active: [],
	approvals: [],
	queued: new Map<string, number>(),
	problems: [] as RunProblem[],
};

describe("daemon health", () => {
	it("reports memory pressure at 75% and 90% of the heap limit", () => {
		expect(pressureOf(100, 1000)).toBe("ok");
		expect(pressureOf(750, 1000)).toBe("high");
		expect(pressureOf(900, 1000)).toBe("critical");
		expect(pressureOf(5, 0)).toBe("ok");
		const critical = buildDaemonHealth({
			...base,
			memory: { rss: 1, heapUsed: 950 * MB },
		});
		expect(critical.pressure).toBe("critical");
		expect(critical.warnings[0]).toMatch(/restart/i);
		expect(buildDaemonHealth(base).warnings).toEqual([]);
	});

	it("lists running chats, which wait for approval, and their queues", () => {
		const health = buildDaemonHealth({
			...base,
			active: [
				{ runId: "r1", sessionId: "s1", model: "m", backgrounded: false },
				{ runId: "r2", sessionId: "s2", backgrounded: true },
			],
			approvals: [{ runId: "r2" }, { runId: "r2" }],
			queued: new Map([["s1", 3]]),
		});
		expect(health.uptimeMs).toBe(60_000);
		expect(health.memory).toEqual({
			rssMb: 300,
			heapUsedMb: 100,
			heapLimitMb: 1000,
		});
		expect(health.chats).toEqual([
			{
				sessionId: "s1",
				runId: "r1",
				state: "running",
				model: "m",
				background: false,
				pendingApprovals: 0,
				queued: 3,
			},
			{
				sessionId: "s2",
				runId: "r2",
				state: "waiting_approval",
				background: true,
				pendingApprovals: 2,
				queued: 0,
			},
		]);
	});

	it("keeps the latest problems, one per run, newest first", () => {
		let list: RunProblem[] = [];
		for (let index = 0; index < 25; index++)
			list = addProblem(list, {
				sessionId: "s",
				runId: `r${index}`,
				status: "failed",
				error: "x",
				at: "t",
			});
		list = addProblem(list, {
			sessionId: "s",
			runId: "r24",
			status: "interrupted",
			error: "y",
			at: "t",
		});
		expect(list).toHaveLength(20);
		expect(list.filter((item) => item.runId === "r24")).toHaveLength(1);
		const health = buildDaemonHealth({ ...base, problems: list });
		expect(health.problems[0]).toMatchObject({
			runId: "r24",
			status: "interrupted",
		});
	});

	it("is served over RPC and counts a stuck run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-health-"));
		const messages: Array<{ id?: number; result?: unknown }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as never),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		(server as unknown as { active: Map<string, unknown> }).active.set(
			"run-x",
			{
				sessionId: "s9",
				controller: new AbortController(),
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "daemon/health",
			params: {},
		});
		const result = messages.find((message) => message.id === 1)
			?.result as ReturnType<typeof buildDaemonHealth>;
		expect(result.pid).toBe(process.pid);
		expect(result.chats).toMatchObject([
			{ sessionId: "s9", runId: "run-x", state: "running" },
		]);
		expect(result.memory.heapLimitMb).toBeGreaterThan(0);
	});
});
