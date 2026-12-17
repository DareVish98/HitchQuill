import { describe, expect, it } from "vitest";
import { taskWorktreeName } from "../src/task-worktree-name.js";

describe("taskWorktreeName", () => {
	it("names the worktree from the task description", () => {
		expect(
			taskWorktreeName(
				"Fix linker contract tests",
				"call_1LjANk3VBCbkUbIQUl0GrjEN",
			),
		).toMatch(/^task-fix-linker-contract-tests-[0-9a-f]{4}$/);
	});

	it("keeps at most five words and drops punctuation", () => {
		expect(
			taskWorktreeName(
				"Review: the spec diff, then post comments & close it out",
				"call_x",
			),
		).toMatch(/^task-review-the-spec-diff-then-[0-9a-f]{4}$/);
	});

	it("tells apart two tasks with the same description", () => {
		const a = taskWorktreeName("Check usage totals", "call_a");
		const b = taskWorktreeName("Check usage totals", "call_b");
		expect(a).not.toBe(b);
		expect(taskWorktreeName("Check usage totals", "call_a")).toBe(a);
	});

	it("falls back to a short id when there is no description", () => {
		expect(taskWorktreeName(undefined, "call_a")).toMatch(/^task-[0-9a-f]{4}$/);
		expect(taskWorktreeName("  ...  ", "call_a")).toMatch(/^task-[0-9a-f]{4}$/);
	});
});
