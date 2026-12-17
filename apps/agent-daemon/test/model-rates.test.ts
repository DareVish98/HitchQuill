import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { orchestrationOfferFromArgs, toolsForPrompt } from "../src/provider.js";
import { listedModelRate, resetBudgetPrices } from "../src/run-budget.js";

afterEach(() => resetBudgetPrices());

describe("the rate shown next to a listed model", () => {
	it("is the family list rate, marked as an estimate, before the rate card loads", () => {
		resetBudgetPrices();
		expect(listedModelRate("databricks-claude-sonnet-5-5")).toEqual({
			input: 3,
			output: 15,
			basis: "estimate",
		});
		expect(listedModelRate("databricks-claude-haiku-5-5")).toEqual({
			input: 1,
			output: 5,
			basis: "estimate",
		});
	});

	it("is the workspace's rate card when it covers the model", () => {
		resetBudgetPrices([
			{
				modelPattern: "gpt-5-6-sol",
				serviceTier: "standard",
				contextLength: "short",
				inputPerMillion: 2.93,
				cachedInputPerMillion: 0.29,
				cacheWritePerMillion: 0,
				outputPerMillion: 21.5,
				priority: 0,
				source: "billing",
			},
		]);
		expect(listedModelRate("databricks-gpt-5-6-sol")).toEqual({
			input: 2.93,
			output: 21.5,
			basis: "billing",
		});
	});

	it("is nothing for a model neither knows, not a guess", () => {
		resetBudgetPrices();
		expect(listedModelRate("some-unlisted-model")).toBeUndefined();
	});
});

describe("a stage can name its model", () => {
	it("keeps a stage's model through the offer", () => {
		const offer = orchestrationOfferFromArgs({
			stages: [
				{ title: "Bugs", model: "databricks-gpt-5-6-sol" },
				{
					title: "Review",
					model: "databricks-claude-sonnet-5-5",
					after: ["Bugs"],
				},
			],
		});
		expect(offer.orchestration?.stages.map((stage) => stage.model)).toEqual([
			"databricks-gpt-5-6-sol",
			"databricks-claude-sonnet-5-5",
		]);
	});

	it("tells the planner who gets which model, and that the priciest is not the best reviewer", () => {
		const tool = toolsForPrompt(
			{
				sessionId: "s",
				prompt: "x",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "review",
				mode: "Plan",
			} as PromptParams,
			"Plan",
		).find((item) => item.function.name === "propose_plan");
		const text = JSON.stringify(tool?.function.parameters);
		expect(text).toContain("the priciest is not a better reviewer");
		expect(text).toContain("mostly reads, searches, surveys or summarises");
		expect(text).toContain("an id that is not available is ignored");
	});
});
