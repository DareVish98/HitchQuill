import type { SubagentKind } from "@hitchquill/core";

/**
 * Which sub-agents do mechanical work (searching, running a command and
 * reporting what it printed, running tests) and so run on the cheap utility
 * model instead of the parent's. The parent pays for their findings, not for
 * an Opus-priced crawl. Judgement work (verifier, browser, general-purpose,
 * custom agents) stays on the parent's model.
 */
const MECHANICAL_KINDS: ReadonlySet<SubagentKind> = new Set([
	"explore",
	"shell",
	"test-runner",
]);

export type CheapSubagentSetting =
	/** Use the utility model (see utility-model.ts) for mechanical agents. */
	| { type: "auto" }
	/** Keep the parent's model for everything. */
	| { type: "same" }
	/** Always use this endpoint for mechanical agents. */
	| { type: "model"; model: string };

/**
 * `HITCHQUILL_SUBAGENT_CHEAP_MODEL`: an endpoint name, "same"/"off" (keep the
 * parent's model) or empty/"auto" (default). The older
 * `HITCHQUILL_SUBAGENT_EXPLORE_MODEL=same` still turns it off.
 */
export function cheapSubagentSetting(
	env: NodeJS.ProcessEnv = process.env,
): CheapSubagentSetting {
	const value = env.HITCHQUILL_SUBAGENT_CHEAP_MODEL?.trim() ?? "";
	if (/^(same|off|none|false|0)$/i.test(value)) return { type: "same" };
	if (value && !/^auto$/i.test(value)) return { type: "model", model: value };
	if (env.HITCHQUILL_SUBAGENT_EXPLORE_MODEL?.trim() === "same")
		return { type: "same" };
	return { type: "auto" };
}

/** A fork reads the parent's whole conversation on every step. Past this many
 * prompt tokens that costs more than the cheap model needs for a search or a
 * test run, which starts from its brief alone. */
export const FORK_MECHANICAL_MIN_TOKENS = 40_000;

/**
 * Whether a Task that asked for a fork should still fork. A mechanical agent
 * (explore, shell, test-runner) on a big conversation does not: it runs on the
 * cheap model with just its brief, so each step reads a few thousand tokens
 * instead of the whole chat. `HITCHQUILL_SUBAGENT_FORK_MECHANICAL=1` keeps forking.
 */
export function shouldFork(
	requested: boolean | undefined,
	kind: SubagentKind,
	parentPromptTokens: number,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!requested) return false;
	if (env.HITCHQUILL_SUBAGENT_FORK_MECHANICAL === "1") return true;
	if (parentPromptTokens < FORK_MECHANICAL_MIN_TOKENS) return true;
	return !usesCheapSubagentModel(kind, {}, env);
}

/** Whether a sub-agent of this kind should be offered the cheap model. A fork
 * never is: it must stay on the parent's model to read the parent's cache. */
export function usesCheapSubagentModel(
	kind: SubagentKind,
	options: { fork?: boolean } = {},
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (options.fork || !MECHANICAL_KINDS.has(kind)) return false;
	return cheapSubagentSetting(env).type !== "same";
}
