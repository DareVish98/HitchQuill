import type { RuntimeConfig } from "@hitchquill/protocol";

/**
 * Applies a `config/runtime` update to the settings the daemon reads when it
 * needs them. The daemon was started with these as `HITCHQUILL_*` values and reads
 * them per turn or per call (see run-budget.ts, chat-cost.ts, utility-model.ts
 * and subagent-cheap-model.ts), so setting them here takes effect on the next
 * use and never touches a run that is already going.
 */
export function applyRuntimeConfig(
	config: RuntimeConfig,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const applied: string[] = [];
	const set = (key: string, value: string | number | undefined) => {
		if (value === undefined) return;
		env[key] = String(value);
		applied.push(key);
	};
	set("HITCHQUILL_UTILITY_MODEL", config.utilityModel);
	set("HITCHQUILL_RUN_BUDGET_USD", config.runBudgetUsd);
	set("HITCHQUILL_CHAT_BUDGET_USD", config.chatBudgetUsd);
	set("HITCHQUILL_TASK_FOLDER_DAYS", config.taskFolderDays);
	set("HITCHQUILL_RUN_BUDGET_STOP_MULTIPLE", config.runBudgetStopMultiple);
	set("HITCHQUILL_SUBAGENT_EXPLORE_MODEL", config.subagentExploreModel);
	set("HITCHQUILL_EDITION", config.edition);
	set("HITCHQUILL_APP_GRANT_MINUTES", config.appGrantMinutes);
	if (config.trustedHosts !== undefined) {
		env.HITCHQUILL_TRUSTED_HOSTS = config.trustedHosts;
		applied.push("HITCHQUILL_TRUSTED_HOSTS");
	}
	return applied;
}
