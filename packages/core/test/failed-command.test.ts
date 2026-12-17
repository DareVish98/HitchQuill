import { describe, expect, it } from "vitest";
import { failedCommandMessage } from "../src/index.js";

describe("failed command message", () => {
	it("keeps the exit code and stderr first, as before", () => {
		expect(failedCommandMessage("npm", 2, "", "boom")).toBe(
			"npm exited with 2: boom",
		);
	});

	it("includes stdout, where test runners and compilers report", () => {
		expect(failedCommandMessage("npm", 1, "not ok 1 - subtotal\n", "")).toBe(
			"npm exited with 1: not ok 1 - subtotal",
		);
		expect(
			failedCommandMessage("tsc", 2, "src/a.ts(1,1): error TS2304\n", "warn\n"),
		).toBe("tsc exited with 2: warn\nsrc/a.ts(1,1): error TS2304");
	});
});
