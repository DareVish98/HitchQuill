import { describe, expect, it } from "vitest";
import {
	autoShares,
	autoSortInput,
	parseAutoSort,
} from "../../../packages/core/src/auto-model-routing.js";

const categories = [
	{ id: "planning", name: "Planning", description: "Plans" },
	{ id: "sheets", name: "Spreadsheets", description: "Excel and CSV work" },
];

describe("sorting a request into a category", () => {
	it("sends the categories and a cut request as data", () => {
		const input = JSON.parse(autoSortInput("x".repeat(5_000), categories));
		expect(input.categories.map((c: { id: string }) => c.id)).toEqual([
			"planning",
			"sheets",
		]);
		expect(input.request).toHaveLength(2_000);
	});

	it("takes the category the model named, and a second only if it is ours", () => {
		expect(
			parseAutoSort('{"category":"sheets","second":"planning"}', categories),
		).toEqual({ id: "sheets", second: "planning" });
		expect(
			parseAutoSort('Sure: {"category":"sheets","second":"nope"}', categories),
		).toEqual({ id: "sheets" });
		// the same one twice is no second
		expect(
			parseAutoSort('{"category":"sheets","second":"sheets"}', categories),
		).toEqual({ id: "sheets" });
	});

	it("takes nothing it cannot trust", () => {
		for (const text of [
			"",
			"no json here",
			'{"category":null,"second":null}',
			'{"category":"invented"}',
			'{"category":5}',
			"{broken",
		])
			expect(parseAutoSort(text, categories), text).toBeUndefined();
	});

	it("turns weights into whole percents that add to 100", () => {
		expect(
			autoShares([
				{ family: "a", weight: 1 },
				{ family: "b", weight: 1 },
				{ family: "c", weight: 1 },
			]).map((item) => item.share),
		).toEqual([34, 33, 33]);
		expect(
			autoShares([
				{ family: "a", weight: 70 },
				{ family: "b", weight: 30 },
			]),
		).toEqual([
			{ family: "a", share: 70 },
			{ family: "b", share: 30 },
		]);
		expect(autoShares([])).toEqual([]);
	});
});
