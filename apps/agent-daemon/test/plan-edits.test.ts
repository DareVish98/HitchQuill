import { describe, expect, it } from "vitest";
import {
	applyPlanEdits,
	PLAN_LENGTH_LIMIT,
	planIsTooLong,
} from "../src/plan-quality.js";

describe("editing a plan in place", () => {
	const plan =
		"## Approach\n1. Add the flag\n2. Wire the flag\n\n## Verification\n- run tests";

	it("replaces one place and keeps the rest", () => {
		const result = applyPlanEdits(plan, [
			{
				oldText: "2. Wire the flag",
				newText: "2. Wire the flag\n3. Document it",
			},
		]);
		expect(result).toEqual({
			ok: true,
			plan: "## Approach\n1. Add the flag\n2. Wire the flag\n3. Document it\n\n## Verification\n- run tests",
		});
	});

	it("applies edits in order, each to the result of the one before", () => {
		const result = applyPlanEdits(plan, [
			{ oldText: "Add the flag", newText: "Add the setting" },
			{ oldText: "Add the setting", newText: "Add the option" },
		]);
		expect(result.ok && result.plan).toContain("1. Add the option");
	});

	it("refuses text that is missing, empty or ambiguous, and says which edit", () => {
		const missing = applyPlanEdits(plan, [{ oldText: "nope", newText: "x" }]);
		expect(!missing.ok && missing.error).toContain("Edit 1");
		expect(!missing.ok && missing.error).toContain("not found");
		const twice = applyPlanEdits(plan, [{ oldText: "the flag", newText: "x" }]);
		expect(!twice.ok && twice.error).toContain("more than one place");
		const empty = applyPlanEdits(plan, [{ oldText: "", newText: "x" }]);
		expect(empty.ok).toBe(false);
	});

	it("changes nothing when any edit fails", () => {
		const result = applyPlanEdits(plan, [
			{ oldText: "Add the flag", newText: "Add it" },
			{ oldText: "nope", newText: "x" },
		]);
		expect(result.ok).toBe(false);
	});
});

describe("plan length", () => {
	it("flags a plan over one screen", () => {
		expect(planIsTooLong("x".repeat(PLAN_LENGTH_LIMIT))).toBe(false);
		expect(planIsTooLong("x".repeat(PLAN_LENGTH_LIMIT + 1))).toBe(true);
	});
});
