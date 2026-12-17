import { describe, expect, it } from "vitest";
import { isUnpriced, taskStopReason } from "./remote-task-limits.js";

const base = {
	spentMicros: 0,
	spendBudgetUsd: 0,
	unpriced: false,
};

describe("when a task must stop for its own budgets", () => {
	it("runs on while it is under its budget", () => {
		expect(
			taskStopReason({ ...base, spentMicros: 4_000_000, spendBudgetUsd: 20 }),
		).toBeUndefined();
	});

	it("has no dollar limit unless one was set", () => {
		expect(
			taskStopReason({ ...base, spentMicros: 900_000_000, unpriced: true }),
		).toBeUndefined();
	});

	it("stops at the dollar budget and says what was spent", () => {
		expect(
			taskStopReason({
				...base,
				spentMicros: 20_010_000,
				spendBudgetUsd: 20,
			}),
		).toBe("the task reached its $20.00 budget (spent $20.01)");
		// Exactly the budget is the budget.
		expect(
			taskStopReason({ ...base, spentMicros: 20_000_000, spendBudgetUsd: 20 }),
		).toMatch(/reached its \$20\.00 budget/);
	});

	it("has no token limit, however many tokens the task used", () => {
		expect(
			taskStopReason({ ...base, spentMicros: 3_220_000, spendBudgetUsd: 15 }),
		).toBeUndefined();
	});

	it("stops, rather than carry on blind, when the cost of a call is not known", () => {
		expect(
			taskStopReason({
				...base,
				spendBudgetUsd: 20,
				unpriced: true,
				modelId: "some-model",
			}),
		).toBe(
			"the task has a $20.00 budget, but the cost of some-model is not known, so it cannot be kept to it",
		);
	});
});

describe("which reports could not be priced", () => {
	it("is a hosted model call with tokens and no cost", () => {
		expect(isUnpriced({ tokens: 500 })).toBe(true);
		expect(isUnpriced({ tokens: 500, costMicros: 0 })).toBe(true);
		expect(isUnpriced({ tokens: 500, costMicros: 1_200 })).toBe(false);
	});
	it("is never a local model, or a report with nothing in it", () => {
		expect(isUnpriced({ tokens: 500, localModel: true })).toBe(false);
		expect(isUnpriced({ tokens: 0 })).toBe(false);
	});
});
