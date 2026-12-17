import { describe, expect, it } from "vitest";
import {
	canonicalModelId,
	filterEnabledModels,
	isModelDisabled,
	modelDisabledBy,
	modelDisabledMessage,
	modelGroupOf,
	modelGroupsOf,
	normalizeModelControls,
} from "../src/model-controls.js";

describe("one model, however it is spelled", () => {
	it("gives every alias of a model the same name", () => {
		// The real spellings seen in chats and the Databricks list.
		expect(canonicalModelId("databricks-claude-opus-5-5")).toBe(
			"claude-opus-5-5",
		);
		expect(canonicalModelId("team_claude-opus-5-5")).toBe("claude-opus-5-5");
		expect(canonicalModelId("global.anthropic.claude-opus-5-5")).toBe(
			"claude-opus-5-5",
		);
		const gpt = [
			"gpt-5.6-sol",
			"team_gpt-5_6-sol",
			"databricks-gpt-5-6-sol",
		].map(canonicalModelId);
		expect(new Set(gpt)).toEqual(new Set(["gpt-5-6-sol"]));
	});

	it("reads the Unity AI Gateway's system.ai names as the same model", () => {
		expect(canonicalModelId("system.ai.gpt-6-2-astra")).toBe("gpt-6-2-astra");
		expect(canonicalModelId("databricks-gpt-6-2-astra")).toBe("gpt-6-2-astra");
		expect(modelGroupOf("system.ai.claude-fable-5-2")).toBe("anthropic");
		// What an admin switches off by name or family also stops the gateway name.
		const off = {
			disabledGroups: ["openai"],
			disabledModels: ["claude-fable-*"],
		};
		expect(isModelDisabled(off, "system.ai.gpt-6-2-astra")).toBe(true);
		expect(isModelDisabled(off, "system.ai.claude-fable-5-2")).toBe(true);
		expect(isModelDisabled(off, "system.ai.gemini-4-neon")).toBe(false);
	});
});

describe("model families", () => {
	const cases: Array<[string, string]> = [
		["databricks-claude-haiku-5-5", "anthropic"],
		["global.anthropic.claude-haiku-5-5", "anthropic"],
		["databricks-gpt-6-1-sol", "openai"],
		["team_gpt-5_6-luna", "openai"],
		["o3-mini", "openai"],
		["databricks-gemini-3-pro", "google"],
		["grok-4", "xai"],
		["databricks-meta-llama-3-3-70b-instruct", "meta"],
		["mixtral-8x7b", "mistral"],
		["deepseek-r1", "deepseek"],
		["qwen3-coder", "qwen"],
		// Open weights that look like a commercial name.
		["databricks-gpt-oss-120b", "open-other"],
		["gemma-3-27b", "open-other"],
		["databricks-dbrx-instruct", "open-other"],
		["some-brand-new-model", "other"],
	];
	for (const [id, family] of cases)
		it(`${id} is ${family}`, () => expect(modelGroupOf(id)).toBe(family));

	it("open-weights families are also under the open-source umbrella", () => {
		expect(modelGroupsOf("llama-4-maverick")).toEqual(["meta", "open-source"]);
		expect(modelGroupsOf("claude-opus-5-5")).toEqual(["anthropic"]);
		expect(modelGroupsOf("something-else")).toEqual(["other"]);
	});
});

describe("what an admin switched off", () => {
	it("nothing is off by default, including models added later", () => {
		expect(isModelDisabled(undefined, "databricks-claude-opus-5-5")).toBe(
			false,
		);
		expect(
			isModelDisabled(
				{ disabledGroups: [], disabledModels: [] },
				"brand-new-model",
			),
		).toBe(false);
	});

	it("one model, under every name it goes by", () => {
		const controls = {
			disabledGroups: [],
			disabledModels: ["gpt-5.6-sol"],
		};
		for (const id of [
			"gpt-5.6-sol",
			"team_gpt-5_6-sol",
			"databricks-gpt-5-6-sol",
		])
			expect(modelDisabledBy(controls, id)).toEqual({
				by: "model",
				match: "gpt-5.6-sol",
			});
		// Its neighbours are untouched.
		expect(isModelDisabled(controls, "databricks-gpt-5-6-luna")).toBe(false);
		expect(isModelDisabled(controls, "databricks-claude-opus-5-5")).toBe(false);
	});

	it("a whole family", () => {
		const controls = { disabledGroups: ["openai"], disabledModels: [] };
		expect(isModelDisabled(controls, "databricks-gpt-6-1-sol")).toBe(true);
		expect(isModelDisabled(controls, "team_gpt-5_6-sol")).toBe(true);
		expect(isModelDisabled(controls, "databricks-claude-opus-5-5")).toBe(false);
		// gpt-oss is open weights, not OpenAI's commercial family.
		expect(isModelDisabled(controls, "databricks-gpt-oss-120b")).toBe(false);
	});

	it("all open-source models, and only those", () => {
		const controls = { disabledGroups: ["open-source"], disabledModels: [] };
		for (const id of [
			"databricks-meta-llama-3-3-70b-instruct",
			"mixtral-8x7b",
			"deepseek-r1",
			"qwen3-coder",
			"databricks-gpt-oss-120b",
			"gemma-3-27b",
		])
			expect(isModelDisabled(controls, id)).toBe(true);
		for (const id of [
			"databricks-claude-opus-5-5",
			"databricks-gpt-6-1-sol",
			"grok-4",
			"gemini-3-pro",
			"some-brand-new-model",
		])
			expect(isModelDisabled(controls, id)).toBe(false);
	});

	it("a pattern with *", () => {
		const controls = {
			disabledGroups: [],
			disabledModels: ["claude-opus-*", "*-mini"],
		};
		expect(isModelDisabled(controls, "databricks-claude-opus-5-5")).toBe(true);
		expect(isModelDisabled(controls, "global.anthropic.claude-opus-4")).toBe(
			true,
		);
		expect(isModelDisabled(controls, "o3-mini")).toBe(true);
		expect(isModelDisabled(controls, "databricks-claude-sonnet-5-5")).toBe(
			false,
		);
	});

	it("removes switched-off models from a list and keeps the rest in order", () => {
		const models = [
			{ id: "databricks-claude-opus-5-5" },
			{ id: "databricks-gpt-6-1-sol" },
			{ id: "grok-4" },
			{ id: "databricks-claude-haiku-5-5" },
		];
		expect(
			filterEnabledModels(
				{ disabledGroups: ["openai", "xai"], disabledModels: [] },
				models,
			).map((model) => model.id),
		).toEqual(["databricks-claude-opus-5-5", "databricks-claude-haiku-5-5"]);
		expect(filterEnabledModels(undefined, models)).toBe(models);
	});

	it("tells the person which model, and why", () => {
		expect(modelDisabledMessage("grok-4", { by: "group", match: "xai" })).toBe(
			"grok-4 has been turned off by your administrator (xAI models). Choose another model.",
		);
		expect(
			modelDisabledMessage("grok-4", { by: "model", match: "grok-4" }),
		).toBe(
			"grok-4 has been turned off by your administrator. Choose another model.",
		);
	});
});

describe("an admin's input", () => {
	it("is trimmed, de-duplicated and limited to known groups", () => {
		expect(
			normalizeModelControls({
				disabledGroups: [" xai ", "xai", "made-up-group", "open-source"],
				disabledModels: ["  gpt-5.6-sol ", "gpt-5.6-sol", ""],
			}),
		).toEqual({
			disabledGroups: ["xai", "open-source"],
			disabledModels: ["gpt-5.6-sol"],
		});
	});
});
