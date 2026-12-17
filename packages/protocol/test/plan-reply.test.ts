import { describe, expect, it } from "vitest";
import { PlanDecisionParams } from "../src/index.js";

describe("messages sent while a plan waits", () => {
	it("accepts complete long messages without changing the approval feedback limit", () => {
		const feedback = `${"x".repeat(12_000)} END`;
		const base = { sessionId: "chat", requestId: "plan", feedback };
		expect(
			PlanDecisionParams.parse({ ...base, decision: "reply" }).feedback,
		).toBe(feedback);
		for (const decision of ["approve", "reject"])
			expect(PlanDecisionParams.safeParse({ ...base, decision }).success).toBe(
				false,
			);
	});

	it("still requires a reply to contain text or an image", () => {
		expect(
			PlanDecisionParams.safeParse({
				sessionId: "chat",
				requestId: "plan",
				decision: "reply",
				feedback: " ",
			}).success,
		).toBe(false);
	});
});
