/**
 * What one chat has cost, and how well its prompt cache has worked, from the
 * runs the daemon already records. Backs the chat's spend limit (warn at 80%,
 * ask before going past 100%) and the cost shown in the chat and the Library.
 */
import type { ChatCost, SessionRun } from "@hitchquill/protocol";
import {
	cacheRebuildPremiumUsd,
	estimateRunCost,
	type ModelPrice,
} from "./run-budget.js";

type RunUsage = NonNullable<SessionRun["usage"]>;

/** Fraction of the limit at which the chat is warned. */
export const CHAT_BUDGET_WARN_AT = 0.8;

/** The default chat limit (`hitchquill.cost.chatBudgetUsd`); 0 means none. */
export function defaultChatBudgetUsd(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const value = Number(env.HITCHQUILL_CHAT_BUDGET_USD);
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** This chat's limit: its own setting when it has one (0 turns it off),
 * otherwise the default. 0 means no limit. */
export function effectiveChatBudgetUsd(
	chatSetting: number | undefined,
	fallback = defaultChatBudgetUsd(),
): number {
	if (chatSetting !== undefined && Number.isFinite(chatSetting))
		return chatSetting > 0 ? chatSetting : 0;
	return fallback;
}

const UNPLANNED_BREAKS = new Set([
	"tools",
	"system",
	"messages",
	"idle",
	"miss",
]);

function median(values: number[]): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] as number;
}

/** Spend and cache health over a chat's runs (the current run's partial usage
 * included by the caller). */
export function chatCostSummary(
	usages: Array<RunUsage | undefined>,
	budgetUsd?: number,
	prices?: ModelPrice[],
): ChatCost {
	let spent = 0;
	let approximate = false;
	let input = 0;
	let cached = 0;
	let cacheReported = false;
	let calls = 0;
	let breaks = 0;
	let breakCost = 0;
	for (const usage of usages) {
		if (!usage) continue;
		const priced = estimateRunCost(usage, prices);
		// A provider that reports a nonsense number (NaN) must not make the
		// total NaN: every comparison with NaN is false, which would let a chat
		// walk past its limit. Count it as nothing, and say it is an estimate.
		spent += Number.isFinite(priced.cost) ? priced.cost : 0;
		approximate ||= !priced.databricks || !Number.isFinite(priced.cost);
		const list = usage.calls?.length ? usage.calls : [usage];
		calls += usage.calls?.length ?? usage.modelCalls ?? 1;
		// A rebuild writes more than a normal call's new tail does; only the
		// excess over this run's typical write is blamed on the break.
		const normalWrite = median(
			list
				.filter(
					(call) =>
						!("prefixBreak" in call && call.prefixBreak) &&
						(call.cacheWriteTokens ?? 0) > 0,
				)
				.map((call) => call.cacheWriteTokens ?? 0),
		);
		for (const call of list) {
			input += Number.isFinite(call.inputTokens) ? call.inputTokens : 0;
			if (
				call.cachedInputTokens !== undefined &&
				Number.isFinite(call.cachedInputTokens)
			) {
				cacheReported = true;
				cached += call.cachedInputTokens;
			}
			const kind = "prefixBreak" in call ? call.prefixBreak : undefined;
			if (!kind || !UNPLANNED_BREAKS.has(kind)) continue;
			breaks++;
			const rebuilt = Math.max(0, (call.cacheWriteTokens ?? 0) - normalWrite);
			breakCost +=
				rebuilt *
				cacheRebuildPremiumUsd(
					{ ...call, model: call.model ?? usage.model },
					usage.model,
					prices,
				);
		}
	}
	return {
		// To the millionth of a dollar, the unit every price is worked out in,
		// so the same runs add up to the same figure in the Library.
		spentUsd: Math.round(spent * 1_000_000) / 1_000_000,
		...(budgetUsd && budgetUsd > 0 ? { budgetUsd } : {}),
		calls,
		...(cacheReported && input > 0
			? { cacheHitRate: Math.min(1, cached / input) }
			: {}),
		cacheBreaks: breaks,
		breakCostUsd: Math.round(breakCost * 10_000) / 10_000,
		approximate,
	};
}

/** Where a chat stands against its limit. `limit` is the limit plus whatever
 * the user already agreed to go past. */
export type ChatBudgetState = "ok" | "warn" | "over";

export function chatBudgetState(
	spentUsd: number,
	limitUsd: number,
): ChatBudgetState {
	if (!(limitUsd > 0)) return "ok";
	// An unreadable total cannot be shown to be under the limit.
	if (Number.isNaN(spentUsd)) return "warn";
	if (spentUsd >= limitUsd) return "over";
	return spentUsd >= limitUsd * CHAT_BUDGET_WARN_AT ? "warn" : "ok";
}

/** Context size at which a chat is first suggested to be started fresh. */
export const LONG_CHAT_HINT_TOKENS = 150_000;
/** Spend at which a chat is first suggested to be started fresh. */
export const LONG_CHAT_HINT_USD = 10;

/** A trigger's threshold from the environment: unset or unreadable uses the
 * default; 0 turns that trigger off. */
function hintThreshold(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 1 at the threshold, then one more each time the value doubles; 0 below it. */
function doublingLevel(value: number, threshold: number): number {
	if (!(threshold > 0)) return 0;
	let level = 0;
	for (let next = threshold; value >= next; next *= 2) level++;
	return level;
}

/** A one-line suggestion to start a new chat once this one has grown long or
 * costly (every step resends the whole history). `level` rises each time the
 * spend or the context doubles past its first threshold, so a caller can show
 * the hint once per level instead of on every run. */
export function longChatHint(
	{ spentUsd, contextTokens }: { spentUsd: number; contextTokens: number },
	env: NodeJS.ProcessEnv = process.env,
): { level: number; message: string } | undefined {
	if (
		!Number.isFinite(spentUsd) ||
		!Number.isFinite(contextTokens) ||
		spentUsd < 0 ||
		contextTokens < 0
	)
		return undefined;
	const level = Math.max(
		doublingLevel(
			spentUsd,
			hintThreshold(env.HITCHQUILL_LONG_CHAT_HINT_USD, LONG_CHAT_HINT_USD),
		),
		doublingLevel(
			contextTokens,
			hintThreshold(
				env.HITCHQUILL_LONG_CHAT_HINT_TOKENS,
				LONG_CHAT_HINT_TOKENS,
			),
		),
	);
	if (level < 1) return undefined;
	return {
		level,
		message: `This chat has used about $${spentUsd.toFixed(2)} and carries about ${Math.round(contextTokens / 1000)}k tokens of history, which is resent on every step. Starting a new chat for unrelated work keeps costs down.`,
	};
}

/**
 * The usages that make up a chat's cost while one of its runs is still going:
 * every other run as saved, and for the running one its own usage so far plus
 * what its sub-agents and helper calls have already spent. Those are saved on
 * the run after every call, but the running run's saved total is replaced by its
 * own live usage (which has no sub-agents in it), so leaving them out made a
 * chat that had two sub-agents deep in their work look as if it had spent
 * almost nothing until the run ended.
 */
type PricedRun = {
	id: string;
	model?: string;
	usage?: RunUsage;
	primaryUsage?: RunUsage;
	subagentUsages?: ReadonlyArray<{ usage: RunUsage }>;
	auxiliaryUsages?: ReadonlyArray<{ usage: RunUsage }>;
};

/**
 * A finished run's usage as the parts it was made of: its own calls, each
 * sub-agent's and each helper call's, the same split the usage report sends
 * the server. Priced part by part, a run costs the same here, in the Library
 * and on the server; priced as the merged total it would lose each part's own
 * model and cache figures.
 */
export function runUsageParts(run: PricedRun): RunUsage[] {
	// An older run kept only the merged total: that is the figure there is.
	if (!run.primaryUsage) return run.usage ? [run.usage] : [];
	const children = [
		...(run.subagentUsages ?? []).map((child) => child.usage),
		...(run.auxiliaryUsages ?? []).map((item) => item.usage),
	];
	const own = run.primaryUsage;
	return [
		own.model || !run.model ? own : { ...own, model: run.model },
		...children,
	];
}

export function chatCostUsages(
	runs: ReadonlyArray<PricedRun>,
	runningRunId: string | undefined,
	partial?: RunUsage,
): Array<RunUsage | undefined> {
	const prior = runs
		.filter((run) => run.id !== runningRunId)
		.flatMap((run) => runUsageParts(run));
	const running = runs.find((run) => run.id === runningRunId);
	return [
		...prior,
		partial,
		...(running?.subagentUsages ?? []).map((child) => child.usage),
		...(running?.auxiliaryUsages ?? []).map((item) => item.usage),
	];
}

/** What one sub-agent has spent, from the usage saved for it. */
export function subagentSpend(
	usage: RunUsage,
	prices?: ModelPrice[],
): { usd: number; calls: number; approximate: boolean } {
	const priced = estimateRunCost(usage, prices);
	return {
		usd: Number.isFinite(priced.cost) ? priced.cost : 0,
		calls: usage.calls?.length ?? usage.modelCalls ?? 1,
		approximate: !priced.databricks || !Number.isFinite(priced.cost),
	};
}

/** The part of a chat's spend that its sub-agents made, over every run. It is
 * already inside the chat's total; this says how much of it. */
export function chatSubagentSpend(
	runs: ReadonlyArray<{ subagentUsages?: ReadonlyArray<{ usage: RunUsage }> }>,
	prices?: ModelPrice[],
): { usd: number; calls: number } {
	let usd = 0;
	let calls = 0;
	for (const run of runs)
		for (const child of run.subagentUsages ?? []) {
			const spent = subagentSpend(child.usage, prices);
			usd += spent.usd;
			calls += spent.calls;
		}
	return { usd, calls };
}
