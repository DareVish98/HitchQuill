import { describe, expect, it } from "vitest";
import { parseReviewArgs, reviewPrompt } from "./review.js";

describe("/review arguments", () => {
	it("defaults to a quick review of uncommitted changes", () => {
		expect(parseReviewArgs([])).toEqual({
			mode: "quick",
			scope: "uncommitted",
		});
	});

	it("reads mode, scope, base and an objective", () => {
		expect(
			parseReviewArgs(["security", "--base", "main", "check", "auth"]),
		).toEqual({
			mode: "security",
			scope: "branch",
			base: "main",
			objective: "check auth",
		});
	});

	it("asks for a read-only review", () => {
		const prompt = reviewPrompt({
			mode: "deep",
			scope: "branch",
			base: "main",
		});
		expect(prompt).toContain(
			"deep agent review of the branch diff against main",
		);
		expect(prompt).toContain("Do not mutate files");
	});
});
