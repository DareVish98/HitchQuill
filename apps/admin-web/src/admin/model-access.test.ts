import { describe, expect, it } from "vitest";
import {
	addEntry,
	type CatalogRow,
	changeSummary,
	checkEntry,
	customEntries,
	entryCovers,
	familyState,
	isDirty,
	type ModelControlsDoc,
	offCount,
	removeEntry,
	savePayload,
	setGroupOff,
	setModelOff,
	turnsOffEverything,
	whyOff,
} from "./model-access";

const groups = [
	{ key: "anthropic", label: "Anthropic", description: "", openSource: false },
	{ key: "openai", label: "OpenAI", description: "", openSource: false },
	{ key: "meta", label: "Meta", description: "", openSource: true },
	{
		key: "open-other",
		label: "Other open-source",
		description: "",
		openSource: true,
	},
];
const catalog: CatalogRow[] = [
	{ model: "claude-opus-5-5", group: "anthropic", calls: 10 },
	{ model: "gpt-5-6-sol", group: "openai", calls: 5 },
	{ model: "meta-llama-3-3-70b-instruct", group: "meta", calls: 2 },
	{ model: "gpt-oss-120b", group: "open-other", calls: 1 },
];
const doc: ModelControlsDoc = {
	disabledGroups: [],
	disabledModels: [],
	version: 4,
	groups,
	catalog,
};
const row = (index: number): CatalogRow => {
	const found = catalog[index];
	if (!found) throw new Error("no such row");
	return found;
};
const family = (index: number) => {
	const found = groups[index];
	if (!found) throw new Error("no such family");
	return found;
};
const none = { groups: [], models: [] };

describe("model access draft", () => {
	it("is clean until something changes, whatever the order", () => {
		expect(isDirty(none, doc)).toBe(false);
		expect(isDirty(setGroupOff(none, "openai", true), doc)).toBe(true);
		const saved = { ...doc, disabledGroups: ["a", "b"] };
		expect(isDirty({ groups: ["b", "a"], models: [] }, saved)).toBe(false);
	});

	it("explains why each model is off", () => {
		const draft = {
			groups: ["openai", "open-source"],
			models: ["claude-opus-*"],
		};
		expect(whyOff(row(0), draft, groups)).toEqual({
			kind: "pattern",
			pattern: "claude-opus-*",
		});
		expect(whyOff(row(1), draft, groups)).toEqual({
			kind: "group",
			label: "OpenAI",
		});
		expect(whyOff(row(2), draft, groups)).toEqual({ kind: "umbrella" });
		expect(whyOff(row(0), none, groups)).toBeUndefined();
		expect(offCount(draft, doc)).toBe(4);
	});

	it("matches names across spellings and patterns", () => {
		expect(entryCovers("databricks-claude-opus-5-5", "claude-opus-5-5")).toBe(
			true,
		);
		expect(entryCovers("gpt-5.6-sol", "gpt-5-6-sol")).toBe(true);
		expect(entryCovers("claude-*", "claude-haiku-5-5")).toBe(true);
		expect(entryCovers("claude-opus-*", "claude-sonnet-5-5")).toBe(false);
	});

	it("shows a family as off because of the umbrella", () => {
		const draft = setGroupOff(none, "open-source", true);
		expect(familyState(family(2), draft)).toBe("off-by-umbrella");
		expect(familyState(family(0), draft)).toBe("on");
		expect(familyState(family(2), setGroupOff(draft, "meta", true))).toBe(
			"off",
		);
	});

	it("turns a single model off and on without touching patterns", () => {
		const off = setModelOff({ groups: [], models: ["grok-*"] }, "grok-4", true);
		expect(off.models).toEqual(["grok-*", "grok-4"]);
		expect(setModelOff(off, "databricks-grok-4", false).models).toEqual([
			"grok-*",
		]);
	});

	it("checks a typed name", () => {
		expect(checkEntry("  grok-4 ", none)).toEqual({ entry: "grok-4" });
		expect(checkEntry("", none)).toHaveProperty("error");
		expect(checkEntry("*", none)).toHaveProperty("error");
		expect(checkEntry("a b", none)).toHaveProperty("error");
		expect(checkEntry("x".repeat(201), none)).toHaveProperty("error");
		expect(
			checkEntry("GROK-4", { groups: [], models: ["grok-4"] }),
		).toHaveProperty("error");
	});

	it("lists only entries no used model accounts for", () => {
		const draft = { groups: [], models: ["gpt-5-6-sol", "grok-9", "qwen-*"] };
		expect(customEntries(draft, catalog)).toEqual(["grok-9", "qwen-*"]);
		expect(removeEntry(addEntry(none, "x"), "x")).toEqual(none);
	});

	it("catches a slip that turns off everything", () => {
		expect(turnsOffEverything(none, doc)).toBe(false);
		expect(turnsOffEverything({ groups: [], models: ["*-*"] }, doc)).toBe(true);
		expect(
			turnsOffEverything(
				{ groups: ["anthropic", "openai", "open-source"], models: [] },
				doc,
			),
		).toBe(true);
		expect(turnsOffEverything(none, { ...doc, catalog: [] })).toBe(false);
	});

	it("says what saving does, and sends the version it started from", () => {
		const saved = { ...doc, disabledGroups: ["xai"], disabledModels: ["a"] };
		const draft = { groups: ["openai"], models: ["a", "b"] };
		expect(changeSummary(draft, saved)).toEqual([
			"Turn off OpenAI models",
			"Turn on xai models",
			"Turn off b",
		]);
		expect(savePayload(draft, saved)).toEqual({
			disabledGroups: ["openai"],
			disabledModels: ["a", "b"],
			expectedVersion: 4,
		});
	});
});
