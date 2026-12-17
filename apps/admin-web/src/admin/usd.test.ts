import { describe, expect, it } from "vitest";
import { usd } from "./api";

describe("dollars on the admin pages", () => {
	it("does not show a call that costs a fraction of a cent as free", () => {
		// A GLM-5.3-flash call that is mostly read from the cache:
		// 75K x $0.03/M + 668 x $0.50/M is about a quarter of a cent.
		expect(usd(2_584)).toMatch(/0\.0026$/);
		expect(usd(1)).toMatch(/0\.0000$/);
	});

	it("shows cents under $10, and whole dollars from $10", () => {
		expect(usd(10_000)).toMatch(/0\.01$/);
		expect(usd(1_525_300)).toMatch(/1\.53$/);
		expect(usd(25_000_000)).toMatch(/25$/);
	});

	it("shows an exact zero as zero", () => {
		expect(usd(0)).toMatch(/0\.00$/);
	});
});
