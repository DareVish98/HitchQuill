import { describe, expect, it } from "vitest";
import { classifyFollowUp } from "../src/followup-classifier.js";

describe("classifyFollowUp", () => {
	it("steers a correction on the current task", () => {
		expect(classifyFollowUp("actually use tabs not spaces").mode).toBe("steer");
		expect(classifyFollowUp("wait, I meant the other file").mode).toBe("steer");
	});

	it("parallelizes an unrelated follow-up, isolated by default", () => {
		const result = classifyFollowUp("also refactor the logger module");
		expect(result.mode).toBe("parallel");
		expect(result.isolate).toBe(true);
	});

	it("shares the working tree for read-only follow-ups", () => {
		const result = classifyFollowUp(
			"check if there's a memory leak in the cache module",
		);
		expect(result.mode).toBe("parallel");
		expect(result.isolate).toBe(false);
	});
});
