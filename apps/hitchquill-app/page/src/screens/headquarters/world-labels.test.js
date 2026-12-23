import { describe, expect, it } from "vitest";
import { fitText } from "./world-labels.js";

describe("world map labels", () => {
	const width = (text) => text.length * 8;

	it("keeps a name that fits", () => {
		expect(fitText("shop", 160, width)).toBe("shop");
	});

	it("cuts a long name with an ellipsis to fit", () => {
		const cut = fitText("a-very-long-repository-name-indeed", 160, width);
		expect(cut.endsWith("…")).toBe(true);
		expect(width(cut)).toBeLessThanOrEqual(160);
	});
});
