import { describe, expect, it } from "vitest";
import {
	costFor,
	dayLabel,
	FIRST_RUNS,
	groupByDay,
	hasOlder,
	historyAsk,
	MORE_RUNS,
} from "./history.js";

const NOW = new Date(2026, 5, 30, 12, 0, 0);
const at = (days, hours = 0) =>
	new Date(NOW.getTime() - days * 86_400_000 - hours * 3_600_000).toISOString();

describe("a task page's run history", () => {
	it("names days Today, Yesterday, then by date", () => {
		expect(dayLabel(at(0, 1), NOW)).toBe("Today");
		expect(dayLabel(at(1), NOW)).toBe("Yesterday");
		expect(dayLabel(at(5), NOW)).not.toMatch(/Today|Yesterday/);
		expect(dayLabel("not a date", NOW)).toBe("Earlier");
	});

	it("groups runs by day in their order", () => {
		const runs = [at(0, 1), at(0, 2), at(1), at(3), at(3, 1)].map(
			(startedAt, i) => ({ id: `r${i}`, startedAt }),
		);
		const groups = groupByDay(runs, NOW);
		expect(groups.map(([label, list]) => [label, list.length])).toEqual([
			["Today", 2],
			["Yesterday", 1],
			[dayLabel(at(3), NOW), 2],
		]);
	});

	it("asks for older runs only past the first page or with a filter", () => {
		expect(historyAsk({ id: "t", limit: FIRST_RUNS, status: "all" })).toBe(
			undefined,
		);
		expect(
			historyAsk({ id: "t", limit: FIRST_RUNS + MORE_RUNS, status: "all" }),
		).toEqual({ id: "t", limit: 30, status: "all" });
		expect(historyAsk({ id: "t", limit: 10, status: "failed" })).toEqual({
			id: "t",
			limit: 10,
			status: "failed",
		});
		expect(historyAsk(undefined)).toBe(undefined);
	});

	it("knows when older runs are left", () => {
		expect(hasOlder({ runs: [1, 2], runsTotal: 5 })).toBe(true);
		expect(hasOlder({ runs: [1, 2], runsTotal: 2 })).toBe(false);
		expect(hasOlder({ runs: [1] })).toBe(false);
	});

	it("reads the cost over the span picked", () => {
		const task = { costs: { d7: 1, d30: 2, all: 3 } };
		expect(costFor(task, "d7")).toBe(1);
		expect(costFor(task, "all")).toBe(3);
		expect(costFor({ costMicros30d: 9 }, "d30")).toBe(9);
		expect(costFor({ costMicros30d: 9 }, "d7")).toBe(undefined);
	});
});
