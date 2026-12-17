import { describe, expect, it } from "vitest";
import {
	EXTRA_WORK_GUIDANCE,
	parseStepResult,
	stepFellShort,
	stepOutcome,
} from "../src/step-result.js";

describe("how a step says it ended", () => {
	it("reads the last Result line, however it is dressed", () => {
		expect(parseStepResult("Did it.\nResult: done")).toEqual({
			kind: "done",
			detail: "",
		});
		expect(
			parseStepResult("…\n**Result:** partial: renderers v2/v3 not wired"),
		).toEqual({ kind: "partial", detail: "renderers v2/v3 not wired" });
		expect(
			parseStepResult(
				"text\n- Result: Blocked - needs the Stage 3 branch name",
			),
		).toEqual({ kind: "blocked", detail: "needs the Stage 3 branch name" });
		expect(parseStepResult("`Result: blocked: no worktree path`")).toEqual({
			kind: "blocked",
			detail: "no worktree path",
		});
	});

	it("uses the last one, and nothing when there is none", () => {
		expect(
			parseStepResult("Result: blocked: x\nmore work\nResult: done"),
		).toEqual({ kind: "done", detail: "" });
		expect(parseStepResult("All finished, nothing to add.")).toBeUndefined();
		expect(parseStepResult("The result: it works")).toBeUndefined();
		expect(parseStepResult("")).toBeUndefined();
		expect(parseStepResult(undefined)).toBeUndefined();
	});

	it("says which results fell short", () => {
		expect(stepFellShort({ kind: "blocked", detail: "" })).toBe(true);
		expect(stepFellShort({ kind: "partial", detail: "" })).toBe(true);
		expect(stepFellShort({ kind: "done", detail: "" })).toBe(false);
		expect(stepFellShort(undefined)).toBe(false);
	});
});

describe("a step's outcome over all its reports", () => {
	const said = (...texts: string[]) =>
		texts.map((content) => ({ role: "assistant", content }));
	it("is the newest report when there is one", () => {
		expect(
			stepOutcome(said("a\nResult: partial: x", "b\nResult: done")),
		).toEqual({
			kind: "done",
			detail: "",
		});
		expect(stepOutcome(said("a\nResult: partial: x"))).toEqual({
			kind: "partial",
			detail: "x",
		});
		expect(stepOutcome(said("no result line"))).toBeUndefined();
	});
	it("keeps a step done when only a later request fell short", () => {
		expect(
			stepOutcome(
				said(
					"Built it.\nResult: done",
					"No alerts here.\nResult: partial: needs another repo",
				),
			),
		).toEqual({
			kind: "done",
			detail: "",
			followUp: { kind: "partial", detail: "needs another repo" },
		});
	});
	it("still reports a step that never did its job", () => {
		expect(
			stepOutcome(
				said("a\nResult: blocked: no branch", "b\nResult: partial: c"),
			),
		).toEqual({ kind: "partial", detail: "c" });
	});
	it("counts a partial step as done once the person accepts it, keeping what it said", () => {
		const reported = said("a\nResult: partial: v2 not wired");
		expect(stepOutcome(reported)).toEqual({
			kind: "partial",
			detail: "v2 not wired",
		});
		expect(stepOutcome(reported, true)).toEqual({
			kind: "done",
			detail: "",
			accepted: { kind: "partial", detail: "v2 not wired" },
		});
		// Nothing to accept for a step that said done.
		expect(stepOutcome(said("a\nResult: done"), true)).toEqual({
			kind: "done",
			detail: "",
		});
	});
	it("tells the orchestrator to make late work a step of its own, naming the repository", () => {
		expect(EXTRA_WORK_GUIDANCE).toContain("step of its own");
		expect(EXTRA_WORK_GUIDANCE).toContain("different repository");
		expect(EXTRA_WORK_GUIDANCE).toContain("`after`");
	});
});
