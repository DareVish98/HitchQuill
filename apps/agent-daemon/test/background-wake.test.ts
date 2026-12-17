import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer, approvalRequestEvent } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

async function setup(runInBackground: boolean) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-background-wake-"));
	const store = new SessionStore(join(root, "sessions.json"));
	await store.create({ id: "chat" });
	const enqueue = vi.spyOn(store, "enqueueSteering");
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		store,
		{ workspaceRoot: root },
	);
	Reflect.set(server, "taskScheduler", {
		flush: async () => undefined,
		dispose: () => undefined,
		list: () => [
			{
				taskId: "task",
				description: "Fix the Beacon branch",
				status: "completed",
				runInBackground,
				result: "Committed the fix",
			},
		],
	});
	// Never start a real run from the wake-up: only what was queued matters.
	Reflect.set(server, "startNextSteering", async () => undefined);
	const report = Reflect.get(server, "maybeReportFollowUpBatch") as (
		sessionId: string,
		runId: string,
	) => Promise<void>;
	return { root, store, enqueue, server, report };
}

function liveRun(server: AgentServer, runId: string): void {
	(Reflect.get(server, "active") as Map<string, unknown>).set(runId, {
		sessionId: "chat",
		backgrounded: false,
		controller: new AbortController(),
	});
}

function take(server: AgentServer, runId: string): string[] {
	return (
		Reflect.get(server, "takeBackgroundReports") as (id: string) => string[]
	).call(server, runId);
}

async function handBack(server: AgentServer, runId: string): Promise<void> {
	await (
		Reflect.get(server, "handBackBackgroundReports") as (
			id: string,
		) => Promise<void>
	).call(server, runId);
}

describe("a chat whose background sub-agents finished", () => {
	it("is woken once with their result when it is idle, so it carries on", async () => {
		const { root, enqueue, server, report } = await setup(true);
		try {
			await report.call(server, "chat", "parent-run");
			expect(enqueue).toHaveBeenCalledTimes(1);
			const prompt = enqueue.mock.calls[0]?.[0].prompt ?? "";
			expect(prompt).toContain(
				"background sub-agent work you started has finished",
			);
			expect(prompt).toContain("Carry on with what you said you would do next");
			expect(prompt).toContain("Committed the fix");
			// The prompt is for the model; the chat does not show it as a message.
			expect(enqueue.mock.calls[0]?.[0].hidden).toBe(true);
			// Reporting the same finished batch again does not wake it twice.
			await report.call(server, "chat", "parent-run");
			expect(enqueue).toHaveBeenCalledTimes(1);
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("hands the result to a running turn at its next tool round instead of waking it", async () => {
		const { root, enqueue, server, report } = await setup(true);
		try {
			liveRun(server, "live-run");
			await report.call(server, "chat", "parent-run");
			expect(enqueue).not.toHaveBeenCalled();
			const notes = take(server, "live-run");
			expect(notes).toHaveLength(1);
			expect(notes[0]).toContain(
				"Background sub-agent work you started has finished",
			);
			expect(notes[0]).toContain("Committed the fix");
			// Read once: the turn ending later has nothing left to hand back.
			(Reflect.get(server, "active") as Map<string, unknown>).delete(
				"live-run",
			);
			await handBack(server, "live-run");
			expect(enqueue).not.toHaveBeenCalled();
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("wakes the chat when the turn ends before its next tool round", async () => {
		// The bug: the result landed while the turn was still live (it was
		// waiting on the worker, then wrote its answer), so the wake-up was
		// skipped and nothing ever read it.
		const { root, enqueue, server, report } = await setup(true);
		try {
			liveRun(server, "live-run");
			await report.call(server, "chat", "parent-run");
			(Reflect.get(server, "active") as Map<string, unknown>).delete(
				"live-run",
			);
			await handBack(server, "live-run");
			expect(enqueue).toHaveBeenCalledTimes(1);
			expect(enqueue.mock.calls[0]?.[0].prompt).toContain("Committed the fix");
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not wake an idle chat for a result it already read with TaskOutput or wait_for", async () => {
		const { root, enqueue, server, report } = await setup(true);
		try {
			(Reflect.get(server, "collectedTaskIds") as Set<string>).add("task");
			await report.call(server, "chat", "parent-run");
			expect(enqueue).not.toHaveBeenCalled();
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("drops the note when the running turn read the result before its next round", async () => {
		const { root, server, report } = await setup(true);
		try {
			liveRun(server, "live-run");
			await report.call(server, "chat", "parent-run");
			(Reflect.get(server, "collectedTaskIds") as Set<string>).add("task");
			expect(take(server, "live-run")).toEqual([]);
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps a headless run's worker report for its own model, and never wakes it", async () => {
		const { root, enqueue, server, report } = await setup(true);
		try {
			liveRun(server, "live-run");
			await report.call(server, "chat", "parent-run");
			// Its model reads it when it ends its turn (awaitBackgroundResults),
			// instead of the run ending on "I'll act when they return".
			const notes = take(server, "live-run");
			expect(notes).toHaveLength(1);
			expect(notes[0]).toContain("Committed the fix");
			expect(enqueue).not.toHaveBeenCalled();
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("is not woken for sub-agents it waited on in the foreground", async () => {
		const { root, enqueue, server, report } = await setup(false);
		try {
			(Reflect.get(server, "followUpTaskIds") as Set<string>).add("task");
			await report.call(server, "chat", "parent-run");
			expect(enqueue).not.toHaveBeenCalled();
		} finally {
			await server.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("an approval asked before a chat page opened", () => {
	it("is rebuilt as the same approval request the page would have seen live", () => {
		const event = approvalRequestEvent("req-1", {
			sessionId: "chat",
			runId: "run",
			effect: "execute",
			reason: "Run kubectl get pods",
			permissionMode: "review",
			permissionSource: "override",
			createdAt: "2026-11-24T14:00:00.000Z",
			request: { tool: "run", command: "kubectl", args: ["get", "pods"] },
			resolve: () => undefined,
		} as never);
		expect(event).toMatchObject({
			type: "approval_request",
			requestId: "req-1",
			effect: "execute",
			command: "kubectl",
			args: ["get", "pods"],
			choices: ["this-time", "always", "sandbox", "deny"],
		});
		// One that is not a command has no command choices.
		const net = approvalRequestEvent("req-2", {
			sessionId: "chat",
			runId: "run",
			effect: "network",
			reason: "Open a page",
			permissionMode: "review",
			permissionSource: "override",
			createdAt: "2026-11-24T14:00:00.000Z",
			resolve: () => undefined,
		} as never);
		expect(net).not.toHaveProperty("choices");
	});
});
