import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunIdentity } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { RunStore } from "../src/run-store.js";

const identityFor = (thread: string, run: string): RunIdentity => ({
	projectId: "project",
	threadId: thread,
	runId: run,
	kind: "primary",
	legacySessionId: thread,
});

async function store() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-run-retention-"));
	const path = join(root, "runs.sqlite");
	return { path, store: new RunStore(path) };
}

function fill(
	runs: RunStore,
	thread: string,
	run: string,
	texts: number,
	prefix = "t",
) {
	const identity = identityFor(thread, run);
	runs.append(`${run}:start`, [{ kind: "run.started", identity }]);
	for (let index = 0; index < texts; index++)
		runs.append(`${run}:text:${index}`, [
			{
				kind: "run.output",
				identity,
				payload: { agentEvent: { type: "text", text: `${prefix}${index}` } },
			},
		]);
}

describe("RunStore agent event reads", () => {
	it("pages agent events by their own cursor and reports what retention dropped", async () => {
		const { store: runs } = await store();
		fill(runs, "chat", "run", 25);
		const first = runs.readAgentEvents("run", 0, 10, 1_000);
		expect(first.events.map((entry) => entry.sequence)).toEqual([
			0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
		]);
		expect(first.events[0]?.event).toEqual({ type: "text", text: "t0" });
		expect(first.nextCursor).toBe(10);
		expect(first.truncatedBefore).toBe(0);
		const rest = runs.readAgentEvents("run", first.nextCursor, 100, 1_000);
		expect(rest.events).toHaveLength(15);
		expect(rest.nextCursor).toBe(25);
		// Keep only the newest 5: older events are reported as truncated.
		const recent = runs.readAgentEvents("run", 0, 100, 5);
		expect(recent.truncatedBefore).toBe(20);
		expect(recent.events.map((entry) => entry.sequence)).toEqual([
			20, 21, 22, 23, 24,
		]);
		expect(recent.events.at(-1)?.event).toEqual({ type: "text", text: "t24" });
		runs.close();
	});

	it("gives the same answer for a run far longer than its retention", async () => {
		const { store: runs } = await store();
		fill(runs, "chat", "long", 130);
		const page = runs.readAgentEvents("long", 0, 1_000, 10);
		expect(page.truncatedBefore).toBe(120);
		expect(page.events.map((entry) => entry.sequence)).toEqual([
			120, 121, 122, 123, 124, 125, 126, 127, 128, 129,
		]);
		runs.close();
	});
});

describe("RunStore deletion", () => {
	it("removes a deleted chat's runs and nothing else", async () => {
		const { store: runs } = await store();
		fill(runs, "gone", "run-a", 5);
		fill(runs, "gone", "run-b", 3);
		fill(runs, "kept", "run-c", 4);
		expect(runs.deleteThreads([])).toBe(0);
		const removed = runs.deleteThreads(["gone"]);
		expect(removed).toBe(5 + 1 + 3 + 1);
		expect(runs.get("run-a")).toBeUndefined();
		expect(runs.get("run-b")).toBeUndefined();
		expect(runs.readAgentEvents("run-a").events).toEqual([]);
		// The other chat is untouched, and its chain still verifies.
		expect(runs.readAgentEvents("run-c").events).toHaveLength(4);
		expect(runs.verify("run-c").valid).toBe(true);
		expect(runs.list({}).runs?.map((run) => run.runId) ?? []).not.toContain(
			"run-a",
		);
		runs.close();
	});

	it("gives the space back once a lot of the file is empty", async () => {
		const { path, store: runs } = await store();
		for (let chat = 0; chat < 30; chat++)
			fill(runs, `chat-${chat}`, `run-${chat}`, 150, "x".repeat(400));
		runs.deleteThreads(
			Array.from({ length: 29 }, (_unused, chat) => `chat-${chat}`),
		);
		const before = (await stat(path)).size;
		// Too little waste for the real thresholds: nothing happens.
		expect(runs.compactIfWasteful()).toBe(false);
		expect(runs.compactIfWasteful({ minWasteBytes: 1, minRatio: 0.2 })).toBe(
			true,
		);
		const after = (await stat(path)).size;
		expect(after).toBeLessThan(before / 2);
		expect(runs.readAgentEvents("run-29").events).toHaveLength(150);
		expect(runs.verify("run-29").valid).toBe(true);
		runs.close();
	});
});
