import { describe, expect, it } from "vitest";
import { canResume, endedOutcome, endedText } from "./ended.js";

describe("how a turn that did not finish shows", () => {
	it("shows a turn cut off by quitting, not only failed and stopped ones", () => {
		expect(endedOutcome({ status: "failed" })).toBe("failed");
		expect(endedOutcome({ status: "cancelled" })).toBe("stopped");
		expect(endedOutcome({ status: "interrupted" })).toBe("interrupted");
	});

	it("shows nothing for a turn that finished or still goes", () => {
		for (const status of ["completed", "running", "queued", "toString"])
			expect(endedOutcome({ status })).toBeUndefined();
		expect(endedOutcome(undefined)).toBeUndefined();
	});

	it("offers Resume only when the turn ended here", () => {
		expect(
			canResume({
				status: "interrupted",
				completedAt: "2027-01-02T13:51:25.888Z",
			}),
		).toBe(true);
		expect(canResume({ status: "interrupted" })).toBe(false);
		expect(canResume({ status: "failed" })).toBe(true);
	});

	it("says a cut-off turn in plain words, and a failure in its own", () => {
		expect(
			endedText("interrupted", "daemon shut down before the run completed"),
		).toBe("This reply was cut off before it finished.");
		expect(endedText("failed", "HTTP 500")).toBe("HTTP 500");
		expect(endedText("stopped")).toBe("Response stopped.");
	});
});
