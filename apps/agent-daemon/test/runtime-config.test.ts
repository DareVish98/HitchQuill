import { RuntimeConfig } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { defaultChatBudgetUsd } from "../src/chat-cost.js";
import { grantMinutes } from "../src/grant-time.js";
import { runBudgetStopMultiple, runBudgetUsd } from "../src/run-budget.js";
import { applyRuntimeConfig } from "../src/runtime-config.js";
import { cheapSubagentSetting } from "../src/subagent-cheap-model.js";

describe("config/runtime", () => {
	it("changes what the daemon reads per turn, only for what is sent", () => {
		const env: NodeJS.ProcessEnv = {
			HITCHQUILL_RUN_BUDGET_USD: "10",
			HITCHQUILL_CHAT_BUDGET_USD: "0",
			HITCHQUILL_UTILITY_MODEL: "auto",
		};
		const keys = applyRuntimeConfig(
			{ runBudgetUsd: 25, chatBudgetUsd: 5, subagentExploreModel: "same" },
			env,
		);
		expect(keys.sort()).toEqual([
			"HITCHQUILL_CHAT_BUDGET_USD",
			"HITCHQUILL_RUN_BUDGET_USD",
			"HITCHQUILL_SUBAGENT_EXPLORE_MODEL",
		]);
		expect(runBudgetUsd(env)).toBe(25);
		expect(defaultChatBudgetUsd(env)).toBe(5);
		expect(cheapSubagentSetting(env)).toEqual({ type: "same" });
		// Not sent, not touched.
		expect(env.HITCHQUILL_UTILITY_MODEL).toBe("auto");
		applyRuntimeConfig({ runBudgetStopMultiple: 3, utilityModel: "" }, env);
		expect(runBudgetStopMultiple(env)).toBe(3);
		expect(env.HITCHQUILL_UTILITY_MODEL).toBe("");
	});

	it("changes how long an allowed app or tab stays allowed, in place", () => {
		const env: NodeJS.ProcessEnv = { HITCHQUILL_APP_GRANT_MINUTES: "30" };
		expect(grantMinutes(env)).toBe(30);
		expect(applyRuntimeConfig({ appGrantMinutes: 120 }, env)).toEqual([
			"HITCHQUILL_APP_GRANT_MINUTES",
		]);
		expect(grantMinutes(env)).toBe(120);
		expect(RuntimeConfig.safeParse({ appGrantMinutes: 4 }).success).toBe(false);
		expect(RuntimeConfig.safeParse({ appGrantMinutes: 481 }).success).toBe(
			false,
		);
		expect(RuntimeConfig.safeParse({ appGrantMinutes: 30.5 }).success).toBe(
			false,
		);
	});

	it("only accepts known, bounded settings", () => {
		expect(RuntimeConfig.safeParse({ runBudgetUsd: -1 }).success).toBe(false);
		expect(RuntimeConfig.safeParse({ somethingElse: 1 }).success).toBe(false);
		expect(
			RuntimeConfig.safeParse({ subagentExploreModel: "bogus" }).success,
		).toBe(false);
		expect(RuntimeConfig.safeParse({}).success).toBe(true);
	});
});
