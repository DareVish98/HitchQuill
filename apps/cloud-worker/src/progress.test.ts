import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { ProgressTracker } from "./progress.js";

const task = (event: Record<string, unknown>) =>
	({ type: "task", event }) as unknown as AgentEvent;

describe("the progress tracker's sub-agent counts", () => {
	it("says nothing about sub-agents until one starts", () => {
		const tracker = new ProgressTracker(0, () => 5_000);
		tracker.observe({ type: "text", text: "hi" } as AgentEvent);
		expect(tracker.take()).not.toHaveProperty("subAgentsStarted");
	});

	it("counts started, still going and waiting for approval", () => {
		const tracker = new ProgressTracker(0, () => 5_000);
		for (const id of ["a", "b", "c"])
			tracker.observe(task({ type: "started", taskId: id, title: id }));
		tracker.observe(task({ type: "completed", taskId: "a" }));
		tracker.observe(task({ type: "failed", taskId: "b", error: "x" }));
		tracker.observe(
			task({ type: "progress", taskId: "c", message: "working" }),
		);
		tracker.setSubAgentsWaiting(1);
		expect(tracker.take()).toMatchObject({
			subAgentsStarted: 3,
			subAgentsRunning: 1,
			subAgentsWaiting: 1,
		});
	});

	it("reports again when only the number waiting changes", () => {
		const tracker = new ProgressTracker(0, () => 1_000);
		tracker.observe(task({ type: "started", taskId: "a", title: "a" }));
		expect(tracker.take()).toBeDefined();
		expect(tracker.take()).toBeUndefined();
		tracker.setSubAgentsWaiting(1);
		expect(tracker.take()).toMatchObject({ subAgentsWaiting: 1 });
		tracker.setSubAgentsWaiting(1);
		expect(tracker.take()).toBeUndefined();
	});
});
