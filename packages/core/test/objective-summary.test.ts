import { describe, expect, it } from "vitest";
import { cutAtWord, summarizeObjective } from "../src/objective-summary.js";

describe("summarizeObjective", () => {
	it("drops the plan lead-in and the generic heading, and takes the goal sentence", () => {
		const plan =
			"Carry out this plan:\n\n## Goal\nMake the MR a cloud task opens read like one you would write: a short plain title, and a concise description.\n\n## Today\n- stuff";
		expect(summarizeObjective(plan)).toBe(
			"Make the MR a cloud task opens read like one you would write: a short…",
		);
	});

	it("handles a plan on one line, with the heading running into the sentence", () => {
		expect(
			summarizeObjective(
				"Carry out this plan: ## Goal Make the live view calmer. ## Today It flickers.",
			),
		).toBe("Make the live view calmer");
	});

	it("handles labels, markdown and code fences", () => {
		expect(summarizeObjective("**Goal:** fix the `parser` bug")).toBe(
			"fix the parser bug",
		);
		expect(summarizeObjective("```\nnoise\n```\n# Fix the flaky test")).toBe(
			"Fix the flaky test",
		);
		expect(summarizeObjective("add a comment to README.md")).toBe(
			"add a comment to README.md",
		);
	});

	it("is empty when there is nothing to say", () => {
		expect(summarizeObjective("  \n ")).toBe("");
		expect(summarizeObjective("Carry out this plan:\n## Goal")).toBe("");
	});

	it("cuts at a word, or hard when there is no space", () => {
		expect(cutAtWord("one two three four", 12)).toBe("one two…");
		expect(summarizeObjective("x".repeat(200))).toMatch(/^x{71}…$/);
	});
});
