import { describe, expect, it } from "vitest";
import {
	DEFAULT_GRANT_MINUTES,
	grantMinutes,
	MAX_GRANT_MINUTES,
	MIN_GRANT_MINUTES,
} from "../src/grant-time.js";

describe("grantMinutes", () => {
	it("is 30 when nothing is set", () => {
		expect(grantMinutes({})).toBe(30);
		expect(DEFAULT_GRANT_MINUTES).toBe(30);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "" })).toBe(30);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "  " })).toBe(30);
	});

	it("uses the person's setting", () => {
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "90" })).toBe(90);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "45.4" })).toBe(45);
	});

	it("keeps it within the allowed range", () => {
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "1" })).toBe(
			MIN_GRANT_MINUTES,
		);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "-20" })).toBe(
			MIN_GRANT_MINUTES,
		);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "100000" })).toBe(
			MAX_GRANT_MINUTES,
		);
	});

	it("falls back to the default for anything that is not a number", () => {
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "soon" })).toBe(30);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "NaN" })).toBe(30);
		expect(grantMinutes({ HITCHQUILL_APP_GRANT_MINUTES: "Infinity" })).toBe(30);
	});
});
