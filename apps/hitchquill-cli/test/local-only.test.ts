import { describe, expect, it } from "vitest";
import { localOnlyFlag } from "../src/index.js";

describe("the CLI's daemon with no server", () => {
	it("runs local-only unless a server is known", () => {
		expect(localOnlyFlag({}, "")).toEqual({ HITCHQUILL_LOCAL_ONLY: "1" });
		expect(
			localOnlyFlag({ HITCHQUILL_API_URL: "https://t.example.com" }, ""),
		).toEqual({});
		expect(
			localOnlyFlag(
				{ HITCHQUILL_ARTIFACT_SERVER_URL: "https://t.example.com" },
				"",
			),
		).toEqual({});
		expect(localOnlyFlag({}, "https://built-in.example.com")).toEqual({});
		expect(localOnlyFlag({ HITCHQUILL_LOCAL_ONLY: "" }, "")).toEqual({});
	});
});
