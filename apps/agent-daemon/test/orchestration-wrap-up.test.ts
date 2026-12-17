import { describe, expect, it } from "vitest";
import { isOrchestrationWrapUpId } from "../src/server.js";

describe("which orchestrator prompt tells the first chat it finished", () => {
	it("only the wrap-up after every child ended does", () => {
		expect(isOrchestrationWrapUpId("orchestration-0123456789abcdef0123")).toBe(
			true,
		);
	});

	it("not the check-ins, the held-steps notice, the spend notice or a wake-up", () => {
		for (const id of [
			"orchestration-check-0123456789abcdef0123",
			"orchestration-held-0123456789abcdef0123",
			"orchestration-budget-session-1",
			"orchestration-done-p1-orchestration-0123456789abcdef0123",
			"",
			"a-run-id",
		])
			expect(isOrchestrationWrapUpId(id), id).toBe(false);
	});
});
