import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanNextPrompt } from "../src/server.js";

describe("the suggested next message", () => {
	it("is one plain line, without quotes or a trailing period", () => {
		expect(
			cleanNextPrompt('  "Retarget !245 to master and check it\'s ready."\n'),
		).toBe("Retarget !245 to master and check it's ready");
	});

	it("is empty when nothing fits", () => {
		expect(cleanNextPrompt("")).toBe("");
		expect(cleanNextPrompt("   ")).toBe("");
	});

	it("is empty for a refusal, a question back, or a rambling answer", () => {
		expect(cleanNextPrompt("I'm sorry, I can't help with that")).toBe("");
		expect(cleanNextPrompt("Which branch do you mean?")).toBe("");
		expect(cleanNextPrompt("x".repeat(121))).toBe("");
	});

	it("keeps a request that happens to end in a question mark", () => {
		expect(cleanNextPrompt("Can you run the tests again?")).toBe(
			"Can you run the tests again?",
		);
	});

	it("is never the assistant's own question, in any phrasing", () => {
		for (const echo of [
			"Should I start on the !3021 base, or do you want to look at the attached plan first?",
			"Do you want me to retarget it?",
			"Would you like me to run the tests",
			"Want me to retarget !245 to master?",
			"Let me know which base to use",
		])
			expect(cleanNextPrompt(echo)).toBe("");
	});

	it("is empty when it repeats the closing message's own sentence", () => {
		const closing =
			"The ticket says to re-check it. Branch from the !3021 head, then run the gate.";
		expect(
			cleanNextPrompt("Branch from the !3021 head, then run the gate", closing),
		).toBe("");
		expect(cleanNextPrompt("Start on the !3021 base", closing)).toBe(
			"Start on the !3021 base",
		);
	});
});

describe("what the live small model produced", () => {
	const screenshotClosing =
		"Things to confirm before starting\n- Base branch. Branch from the !3021 head.\n\nShould I start on the !3021 base, or do you want to look at the attached plan first?";

	it("keeps a short answer built from the question's own words", () => {
		expect(cleanNextPrompt("Start on the !3021 base", screenshotClosing)).toBe(
			"Start on the !3021 base",
		);
		expect(
			cleanNextPrompt(
				"Add tests for the countdown",
				"The banner now shows. I can also add tests for the countdown, update the docs, or open an MR. Let me know.",
			),
		).toBe("Add tests for the countdown");
	});

	it("still drops the question repeated whole", () => {
		expect(
			cleanNextPrompt(
				"Start on the !3021 base, or do you want to look at the attached plan first?",
				screenshotClosing,
			),
		).toBe("");
	});

	it("drops the model explaining itself, or saying NONE", () => {
		expect(
			cleanNextPrompt(
				"The assistant asks which name to use, so I answer with a choice in my own words.\n\nvector-search-v2",
			),
		).toBe("");
		expect(cleanNextPrompt("NONE")).toBe("");
		expect(cleanNextPrompt("none.")).toBe("");
	});
});

describe("the suggestion call", () => {
	const server = readFileSync(
		new URL("../src/server.ts", import.meta.url),
		"utf8",
	);
	const handler = server.slice(
		server.indexOf('case "session/nextPrompt": {'),
		server.indexOf('case "session/folderSuggestion": {'),
	);

	it("uses a small model, and offers nothing when there is none", () => {
		expect(handler).toMatch(
			/const smallModel = await utilityModel\(undefined, this\.provider\);\s*if \(!smallModel\) \{\s*this\.respond\(request\.id, \{ suggestion: "" \}\);\s*break;/,
		);
		expect(handler).toMatch(/controller\.signal,\s*smallModel,/);
	});
});
