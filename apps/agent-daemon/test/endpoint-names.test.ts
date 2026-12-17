import { describe, expect, it } from "vitest";
import { renamedEndpoint } from "../src/endpoint-names.js";

const listed = [
	"databricks-claude-opus-5-5",
	"databricks-claude-sonnet-5",
	"databricks-claude-sonnet-5-5",
	"databricks-gpt-5-6-sol",
	"databricks-gpt-6-1-sol",
];

describe("renamed endpoints", () => {
	it("maps a team_ name to the listed databricks- one", () => {
		expect(renamedEndpoint("team_claude-opus-5-5", listed)).toBe(
			"databricks-claude-opus-5-5",
		);
		expect(renamedEndpoint("team_gpt-5_6-sol", listed)).toBe(
			"databricks-gpt-5-6-sol",
		);
		expect(renamedEndpoint("team_gpt-6_1-sol", listed)).toBe(
			"databricks-gpt-6-1-sol",
		);
	});

	it("keeps sonnet 5 and sonnet 5.5 apart", () => {
		expect(renamedEndpoint("team_claude-sonnet-5", listed)).toBe(
			"databricks-claude-sonnet-5",
		);
		expect(renamedEndpoint("team_claude-sonnet-5-5", listed)).toBe(
			"databricks-claude-sonnet-5-5",
		);
	});

	it("maps the other way and leaves listed or unknown names alone", () => {
		expect(
			renamedEndpoint("databricks-gpt-5-6-sol", ["team_gpt-5_6-sol"]),
		).toBe("team_gpt-5_6-sol");
		expect(renamedEndpoint("databricks-claude-opus-5-5", listed)).toBe(
			undefined,
		);
		expect(renamedEndpoint("team_unknown-model", listed)).toBe(undefined);
	});

	it("does not guess between two matches", () => {
		expect(
			renamedEndpoint("team_gpt-5_6-sol", [
				"databricks-gpt-5-6-sol",
				"hitchquill_gpt-5_6-sol",
			]),
		).toBe(undefined);
	});
});
