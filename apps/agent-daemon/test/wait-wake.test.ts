import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRequest } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// A message sent while a run sits in a long wait (a sub-agent's whole job) is
// only read between steps, so it used to wait out the whole wait. A message
// for the next step now ends the wait early.

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-wait-wake-"));
	roots.push(root);
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		} as never,
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(server, "recovered") as Promise<unknown>);
	await (Reflect.get(server, "sessions") as SessionStore).beginRun(
		"s",
		"r",
		"Wait for the review",
	);
	const wait = (controller = new AbortController()) =>
		(
			Reflect.get(server, "executeWaitForTool") as (
				p: unknown,
				r: unknown,
				c: AbortController,
			) => Promise<string>
		).call(
			server,
			{ sessionId: "s", runId: "r", permissionMode: "unrestricted" },
			ToolRequest.parse({
				id: "w1",
				tool: "waitFor",
				condition: "file",
				path: join(root, "never-appears.txt"),
				intervalSeconds: 5,
				timeoutSeconds: 600,
			}),
			controller,
		);
	return {
		server,
		wait,
		wakers: Reflect.get(server, "waitWakers") as Map<
			string,
			Set<(reason?: "message" | "stop") => void>
		>,
	};
}

describe("a message ends a wait early", () => {
	it("returns at once, says why, and leaves the thing waited on running", async () => {
		const { server, wait, wakers } = await setup();
		try {
			const started = Date.now();
			const done = wait();
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(wakers.has("r")).toBe(true);
			for (const wake of wakers.get("r") ?? []) wake();
			const text = await done;
			expect(Date.now() - started).toBeLessThan(3_000);
			expect(text).toMatch(
				/Stopped waiting early: the person sent a new message/,
			);
			expect(text).toMatch(/call wait_for again to keep waiting/);
			// Nothing is left registered for the next wait.
			expect(wakers.has("r")).toBe(false);
		} finally {
			await server.shutdown();
		}
	});

	it("Stop waiting ends only the wait and tells the run not to wait again", async () => {
		const { server, wait, wakers } = await setup();
		try {
			const done = wait();
			await new Promise((resolve) => setTimeout(resolve, 50));
			for (const wake of wakers.get("r") ?? []) wake("stop");
			const text = await done;
			expect(text).toMatch(/the person pressed Stop waiting/);
			expect(text).toMatch(/carry on with the rest of the task/);
			expect(wakers.has("r")).toBe(false);
		} finally {
			await server.shutdown();
		}
	});

	it("still stops when the run itself is cancelled", async () => {
		const { server, wait } = await setup();
		try {
			const controller = new AbortController();
			const done = wait(controller);
			await new Promise((resolve) => setTimeout(resolve, 50));
			controller.abort(new Error("run cancelled"));
			await expect(done).rejects.toThrow();
		} finally {
			await server.shutdown();
		}
	});
});

describe("a message sent while the run only waits", () => {
	const seed = (server: AgentServer, running: boolean) => {
		const internals = server as unknown as {
			active: Map<string, { sessionId: string; controller: AbortController }>;
			subagents: object;
			addWaker(runId: string, wake: () => void): () => void;
			wakeWaitingRuns(
				sessionId: string,
				message?: string,
			): Promise<{ forwarded: string[]; woke: boolean }>;
			takeSubagentMessages(id: string): Array<{ content: string }>;
			followUpNotes: Map<string, string[]>;
		};
		internals.active.set("r", {
			sessionId: "s",
			controller: new AbortController(),
		});
		internals.subagents = Object.assign(Object.create(internals.subagents), {
			list: async () =>
				running
					? [
							{
								id: "c1",
								status: "running",
								objective: "Review MR 3685 for bugs",
							},
							{ id: "c2", status: "completed", objective: "Old job" },
						]
					: [],
		});
		return internals;
	};

	it("goes to the sub-agent that is still running, wakes the run, and tells the run so", async () => {
		const { server } = await setup();
		try {
			const internals = seed(server, true);
			let woken = 0;
			internals.addWaker("r", () => woken++);
			const result = await internals.wakeWaitingRuns(
				"s",
				"Look at the hal comments too",
			);
			expect(result).toEqual({
				forwarded: ["Review MR 3685 for bugs"],
				woke: true,
			});
			expect(woken).toBe(1);
			const forwarded = internals.takeSubagentMessages("c1");
			expect(forwarded).toHaveLength(1);
			expect(forwarded[0]?.content).toContain("Look at the hal comments too");
			expect(forwarded[0]?.content).toMatch(/If it concerns your task/);
			// A finished sub-agent gets nothing, and a message is read once.
			expect(internals.takeSubagentMessages("c2")).toEqual([]);
			expect(internals.takeSubagentMessages("c1")).toEqual([]);
			expect(internals.followUpNotes.get("r")?.[0]).toMatch(
				/also passed to the sub-agent still running \(Review MR 3685 for bugs\)/,
			);
		} finally {
			await server.shutdown();
		}
	});

	it("is not passed on when the run is working, not waiting", async () => {
		const { server } = await setup();
		try {
			const internals = seed(server, true);
			expect(
				await internals.wakeWaitingRuns("s", "Also rename the file"),
			).toEqual({ forwarded: [], woke: false });
			expect(internals.takeSubagentMessages("c1")).toEqual([]);
			expect(internals.followUpNotes.get("r")).toBeUndefined();
		} finally {
			await server.shutdown();
		}
	});
});

describe("where it is wired", () => {
	it("steering at next step and a routed steer wake the run with the message", async () => {
		const source = await readFile(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(
			/queued\.created && params\.delivery === "next_step"\)\s*await this\.wakeWaitingRuns\(params\.sessionId, params\.prompt\)/,
		);
		expect(source).toMatch(
			/queued\.created && decision\.route === "steer"\s*\?\s*await this\.wakeWaitingRuns\(sessionId, params\.prompt\)/,
		);
	});

	it("a message during a wait is routed knowing about the wait; a ping steers", async () => {
		const source = await readFile(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		// The router is told what the run waits on, so "also do X" can still
		// become a sub-agent beside the wait.
		expect(source).toMatch(/a background check it started with wait_for/);
		// A quick ping never becomes a side answer while the run waits.
		expect(source).toMatch(
			/waitingOn &&\s*decision\.route === "side_question" &&\s*decision\.quick/,
		);
	});

	it("a sub-agent reads messages at its next step, and a foreground wait on one can be ended", async () => {
		const source = await readFile(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(
			/drainSteering: async \(\) => this\.takeSubagentMessages\(run\.id\)/,
		);
		expect(source).toMatch(/this\.addWaker\(input\.parentRunId/);
	});

	it("a wait ended early and resumed does not ask to approve the same status command again", async () => {
		const source = await readFile(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(source).toMatch(
			/!this\.approvedWaits\.get\(params\.runId\)\?\.has\(pollKey\)/,
		);
		expect(source).toMatch(/approved\.add\(pollKey\)/);
	});
});
