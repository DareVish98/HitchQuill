import { describe, expect, it } from "vitest";
import { type DevelopersDoc, developerChanges } from "./developer-emails";

const doc: DevelopersDoc = { emails: ["lee@example.com"], version: 2 };

describe("developer list changes", () => {
	it("says who becomes a developer and who goes back to their groups", () => {
		expect(developerChanges(["pat@example.com"], doc)).toEqual([
			"Make pat@example.com a developer",
			"Put lee@example.com back on their groups' edition",
		]);
	});
	it("says nothing when nothing changed", () => {
		expect(developerChanges(["lee@example.com"], doc)).toEqual([]);
	});
});
