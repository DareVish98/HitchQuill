import type { SessionRun } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { pricedRunUsage } from "./library-usage.js";
import { rangePeriods } from "./library-usage-core.js";

const run = (extra: Partial<SessionRun>): SessionRun =>
	({
		id: "r1",
		status: "completed",
		startedAt: "2026-12-20T10:00:00.000Z",
		evidence: [],
		...extra,
	}) as SessionRun;

describe("a run's usage for the Library", () => {
	it("lists every part's calls, each with its own model, as the chat and server price them", () => {
		const usage = pricedRunUsage(
			run({
				model: "claude-opus-5-5",
				usage: { inputTokens: 1_200, outputTokens: 30 },
				primaryUsage: {
					inputTokens: 1_000,
					outputTokens: 20,
					calls: [
						{ inputTokens: 1_000, outputTokens: 20, cachedInputTokens: 800 },
					],
				},
				auxiliaryUsages: [
					{
						purpose: "title",
						// A helper call that kept no call list counts as one call.
						usage: {
							inputTokens: 200,
							outputTokens: 10,
							model: "claude-haiku-4-5",
						},
					},
				],
			}),
		);
		expect(usage?.calls).toEqual([
			{
				inputTokens: 1_000,
				outputTokens: 20,
				cachedInputTokens: 800,
				model: "claude-opus-5-5",
			},
			{ inputTokens: 200, outputTokens: 10, model: "claude-haiku-4-5" },
		]);
	});

	it("keeps a run without parts, or an older one with only its total, as it is", () => {
		const usage = { inputTokens: 5, outputTokens: 1 };
		expect(pricedRunUsage(run({ usage }))).toBe(usage);
		expect(
			pricedRunUsage(
				run({
					usage,
					subagentUsages: [
						{ subagentRunId: "s", usage: { inputTokens: 2, outputTokens: 1 } },
					] as SessionRun["subagentUsages"],
				}),
			),
		).toBe(usage);
	});
});

describe("the Library's windows", () => {
	const now = new Date(2026, 11, 25, 15, 30);

	it("counts N × 24 hours back, as the server, the Usage page and Admin do", () => {
		expect(rangePeriods("7d", now).since.getTime()).toBe(
			now.getTime() - 7 * 86_400_000,
		);
		expect(rangePeriods("24h", now).since.getTime()).toBe(
			now.getTime() - 86_400_000,
		);
		// The chart's days run from the first one the window touches to today.
		const { keys } = rangePeriods("7d", now);
		expect(keys).toHaveLength(8);
		expect(keys.at(-1)).toBe("2026-12-25");
	});

	it("starts this month at local midnight on the 1st", () => {
		const { since, keys } = rangePeriods("month", now);
		expect(since).toEqual(new Date(2026, 11, 1));
		expect(keys).toHaveLength(25);
	});
});
