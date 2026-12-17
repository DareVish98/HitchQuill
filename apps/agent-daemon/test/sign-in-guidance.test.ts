import { describe, expect, it } from "vitest";
import { systemPrompt } from "../src/provider.js";

// A command that fails for want of a sign-in is the agent's to fix, not the
// user's. Told only "you asked for a lookup", the model stopped and handed the
// login back (3 of 4 real runs); with this instruction it signed in itself
// (6 of 6), told the user what to approve, retried, and answered.
describe("sign-in guidance", () => {
	for (const mode of [undefined, "Plan", "Agent", "Ask"]) {
		it(`is in the system prompt for mode ${mode ?? "default"}`, () => {
			const prompt = systemPrompt(mode);
			expect(prompt).toContain("run the sign-in yourself");
			// It names the kinds of command, not just one tool.
			expect(prompt).toContain("databricks auth login");
			expect(prompt).toContain("kubectl");
			expect(prompt).toContain("aws sso login");
		});
	}

	it("keeps passwords and approvals out of the agent's hands", () => {
		const prompt = systemPrompt(undefined);
		expect(prompt).toContain("you never see or type a password or token");
		expect(prompt).toContain(
			"The permission mode still decides whether the command needs their approval",
		);
	});

	it("tells the agent to wait on a login that waits for the browser", () => {
		expect(systemPrompt(undefined)).toContain("use waitFor");
	});
});
