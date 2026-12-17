import { describe, expect, it } from "vitest";
import {
	cheapSubagentSetting,
	shouldFork,
	usesCheapSubagentModel,
} from "../src/subagent-cheap-model.js";

describe("which sub-agents run on the cheap model", () => {
	it("is the mechanical kinds only", () => {
		for (const kind of ["explore", "shell", "test-runner"] as const)
			expect(usesCheapSubagentModel(kind, {}, {})).toBe(true);
		for (const kind of [
			"verifier",
			"browser",
			"generalPurpose",
			"custom",
		] as const)
			expect(usesCheapSubagentModel(kind, {}, {})).toBe(false);
	});

	it("never moves a fork off the parent's model, which holds the cache", () => {
		expect(usesCheapSubagentModel("explore", { fork: true }, {})).toBe(false);
	});

	it("can be turned off, or pinned to an endpoint", () => {
		expect(
			usesCheapSubagentModel(
				"explore",
				{},
				{ HITCHQUILL_SUBAGENT_CHEAP_MODEL: "same" },
			),
		).toBe(false);
		expect(
			usesCheapSubagentModel(
				"shell",
				{},
				{ HITCHQUILL_SUBAGENT_CHEAP_MODEL: "off" },
			),
		).toBe(false);
		expect(
			cheapSubagentSetting({ HITCHQUILL_SUBAGENT_CHEAP_MODEL: "my-haiku" }),
		).toEqual({ type: "model", model: "my-haiku" });
		expect(
			cheapSubagentSetting({ HITCHQUILL_SUBAGENT_CHEAP_MODEL: "auto" }),
		).toEqual({
			type: "auto",
		});
	});

	it("still honours the older explore setting", () => {
		expect(
			cheapSubagentSetting({ HITCHQUILL_SUBAGENT_EXPLORE_MODEL: "same" }),
		).toEqual({ type: "same" });
	});
});

describe("forking a mechanical agent", () => {
	it("is dropped on a big conversation, where the cheap model needs only its brief", () => {
		expect(shouldFork(true, "explore", 120_000, {})).toBe(false);
		expect(shouldFork(true, "test-runner", 120_000, {})).toBe(false);
	});

	it("stays on for small conversations, judgement agents, and when asked", () => {
		expect(shouldFork(true, "explore", 10_000, {})).toBe(true);
		expect(shouldFork(true, "general-purpose", 120_000, {})).toBe(true);
		expect(
			shouldFork(true, "explore", 120_000, {
				HITCHQUILL_SUBAGENT_FORK_MECHANICAL: "1",
			}),
		).toBe(true);
		expect(
			shouldFork(true, "explore", 120_000, {
				HITCHQUILL_SUBAGENT_CHEAP_MODEL: "same",
			}),
		).toBe(true);
		expect(shouldFork(undefined, "explore", 120_000, {})).toBe(false);
	});
});
