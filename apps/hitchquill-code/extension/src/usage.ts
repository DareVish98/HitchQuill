import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	callCostMicros,
	matchModelPrice,
	priceCall,
	ratesOf,
	toMicroRates,
	undatedRate,
	usageModelKey,
} from "@hitchquill/core/pricing";
import {
	bestAvailableCost,
	databricksCost,
	usesPublicRate,
	wholeMicros,
} from "@hitchquill/core/usage-audit";

export { bestAvailableCost, usageModelKey, wholeMicros };

import type { Session, SessionRun } from "@hitchquill/protocol";
import * as vscode from "vscode";
import { DATABRICKS_SIGN_IN_ERROR } from "./databricksSignInError";
import type { DaemonClient } from "./rpc";

type Usage = NonNullable<SessionRun["usage"]>;
const SQL_LOOKUP_TIMEOUT_MS = 80_000;

function withDeadline<T>(
	promise: Promise<T>,
	milliseconds: number,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`lookup timed out after ${milliseconds / 1000}s`)),
			milliseconds,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}
type AuditRecord = {
	version: 1;
	repository?: string;
	sessionId: string;
	runId: string;
	title: string;
	prompt?: string;
	startedAt: string;
	completedAt?: string;
	status: SessionRun["status"];
	model?: string;
	selectedModel?: string;
	modelSource?: "provider" | "prompt" | "chat-selection";
	usage: Usage;
	contextUsage?: SessionRun["contextUsage"];
	usageScope?: string;
	estimatedCostUsd: number | null;
	costBasis?: "per-call" | "aggregate" | "internal-cost" | "mixed";
	priceSnapshot: ModelPrice | null;
	priceSnapshots?: Array<{ model: string; price: ModelPrice }>;
	callEstimates?: Array<{
		model: string;
		serviceTier: string;
		inputTokens: number;
		outputTokens: number;
		cachedInputTokens?: number;
		cacheWriteTokens?: number;
		reasoningTokens?: number;
		callId?: string;
		requestId?: string;
		gatewayRequestId?: string;
		estimatedCostUsd: number | null;
		priceSource: string;
	}>;
	pricingNote: string;
};
type UsageNode = {
	id: string;
	label: string;
	description?: string;
	tooltip?: string;
	icon?: string;
	metrics?: UsageNodeMetrics;
	children?: UsageNode[];
	command?: vscode.Command;
};

type ModelPrice = {
	currency: "USD";
	modelPattern: string;
	serviceTier: string;
	contextLength?: string;
	effectiveDate?: string;
	inputPerMillion: number;
	cachedInputPerMillion: number;
	cacheWritePerMillion: number;
	outputPerMillion: number;
	priority: number;
	source: string;
};

function normalizedTier(tier: string | undefined): string {
	const normalized = tier?.toLowerCase();
	return !normalized || normalized === "default" ? "standard" : normalized;
}
function modelPrice(
	model: string | undefined,
	prices: ModelPrice[],
	serviceTier?: string,
	at?: string,
	inputTokens?: number,
): ModelPrice | null {
	// The matching is shared with the chat panel and the admin figures.
	return matchModelPrice(model, prices, serviceTier, at, inputTokens);
}
/** A run's start as a number. Timestamps arrive in several shapes (with and
 * without milliseconds, "Z" or an offset), so comparing them as text puts runs
 * in the wrong order; an unreadable one sorts last. */
export function startedMs(record: { startedAt: string }): number {
	const time = Date.parse(record.startedAt);
	return Number.isFinite(time) ? time : 0;
}

/** "Oct 22, 14:05": when a request ran, so the order can be checked at a glance. */
function runTime(record: { startedAt: string }): string {
	const date = new Date(record.startedAt);
	return Number.isNaN(date.getTime())
		? "time unknown"
		: date.toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			});
}

export function monthKey(timestamp: string): string {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "unknown";
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function estimateRunCost(
	usage: Usage,
	prices: ModelPrice[] = [],
	at?: string,
): number | null {
	const calls =
		usage.calls ??
		(usage.modelCalls === 1
			? [
					{
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
						cachedInputTokens: usage.cachedInputTokens,
						cacheWriteTokens: usage.cacheWriteTokens,
					},
				]
			: []);
	if (
		calls.length === 0 ||
		(usage.modelCalls !== undefined && calls.length !== usage.modelCalls)
	)
		return null;
	if (
		calls.reduce((sum, call) => sum + call.inputTokens, 0) !==
			usage.inputTokens ||
		calls.reduce((sum, call) => sum + call.outputTokens, 0) !==
			usage.outputTokens
	)
		return null;
	if (
		calls.some(
			(call) =>
				!Number.isSafeInteger(call.inputTokens) ||
				!Number.isSafeInteger(call.outputTokens) ||
				!Number.isSafeInteger(call.cachedInputTokens ?? 0) ||
				!Number.isSafeInteger(call.cacheWriteTokens ?? 0) ||
				call.inputTokens < 0 ||
				call.outputTokens < 0 ||
				(call.cachedInputTokens ?? 0) < 0 ||
				(call.cacheWriteTokens ?? 0) < 0 ||
				(call.cachedInputTokens ?? 0) + (call.cacheWriteTokens ?? 0) >
					call.inputTokens,
		)
	)
		return null;
	if (
		calls.some(
			(call) =>
				!modelPrice(
					call.model ?? usage.model,
					prices,
					call.serviceTier,
					at,
					call.inputTokens,
				),
		)
	)
		return null;
	// The arithmetic is the one the chat panel and the admin figures use
	// (@hitchquill/core/pricing), in whole micro-dollars, so the same call is the
	// same amount everywhere.
	let micros = 0n;
	for (const call of calls) {
		const rates = modelPrice(
			call.model ?? usage.model,
			prices,
			call.serviceTier,
			at,
			call.inputTokens,
		)!;
		micros += callCostMicros(toMicroRates(ratesOf(rates)), call);
	}
	return Number(micros) / 1_000_000;
}

/** A clearly labelled rough figure for older provider reports without per-call detail. */
export function estimateAggregateCost(
	usage: Usage,
	prices: ModelPrice[] = [],
	at?: string,
): number | null {
	const precise = estimateRunCost(usage, prices, at);
	if (precise !== null) return precise;
	if (usage.calls?.length) return null;
	const rates = modelPrice(
		usage.model,
		prices,
		undefined,
		at,
		usage.inputTokens,
	);
	if (usage.calls?.some((call) => call.model && call.model !== usage.model))
		return null;
	if (
		!rates ||
		!Number.isSafeInteger(usage.inputTokens) ||
		!Number.isSafeInteger(usage.outputTokens) ||
		usage.inputTokens < 0 ||
		usage.outputTokens < 0
	)
		return null;
	// Without individual calls, cache reads/writes and per-model attribution
	// cannot be reconstructed. Use the table's standard, uncached rates only.
	return (
		(usage.inputTokens * rates.inputPerMillion +
			usage.outputTokens * rates.outputPerMillion) /
		1_000_000
	);
}

function usd(value: number): string {
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		minimumFractionDigits: value < 0.01 ? 4 : 2,
		maximumFractionDigits: value < 0.01 ? 6 : value < 1 ? 4 : 2,
	}).format(value);
}

function compactTokens(value: number): string {
	return new Intl.NumberFormat("en-US", {
		notation: "compact",
		maximumFractionDigits: 1,
	}).format(value);
}

export function costSummary(records: AuditRecord[]): {
	amount: number;
	priced: number;
	verified: number;
	/** Runs priced at public list rates because no rate-table row covered them. */
	listRate: number;
	pending: number;
} {
	let amount = 0;
	let priced = 0;
	let verified = 0;
	let listRate = 0;
	for (const record of records) {
		const cost = bestAvailableCost(record);
		amount += cost.amount;
		priced++;
		if (cost.verified) verified++;
		if (cost.listRate) listRate++;
	}
	// Every run is priced now; "pending" stays for the callers that show it.
	return {
		amount,
		priced,
		verified,
		listRate,
		pending: records.length - priced,
	};
}

function costDescription(summary: ReturnType<typeof costSummary>): string {
	if (!summary.priced) return "cost unavailable";
	const basis =
		summary.verified === summary.priced ? "Databricks-matched" : "estimated";
	return `${basis === "estimated" ? "~" : ""}${usd(summary.amount)} ${basis}${summary.listRate ? ` · ${summary.listRate} at list rates` : ""}${summary.pending ? ` · ${summary.pending} unpriced` : ""}`;
}

/** Serializable usage row for the Library webview. `actionable` rows carry a
 * host-side command (open audit file, reveal folder) the view can request. */
export type UsageSnapshotNode = {
	id: string;
	label: string;
	description?: string;
	tooltip?: string;
	icon?: string;
	actionable?: boolean;
	/** Cost, cache read/write cost, cache hit rate and tokens for the row. */
	metrics?: UsageNodeMetrics;
	children?: UsageSnapshotNode[];
};

type UsageCostBreakdown = {
	amountUsd: number;
	priced: number;
	verified: number;
	/** Runs priced at public list rates because no rate-table row covered them. */
	listRate: number;
	pending: number;
	costText: string;
	tokens: number;
	runs: number;
};

export type UsageMonthSummary = UsageCostBreakdown & {
	month: string;
	current: boolean;
	partial: boolean;
	inputTokens: number;
	outputTokens: number;
	repositories: Array<
		UsageCostBreakdown & { name: string; path: string; chats: number }
	>;
	models: Array<{
		model: string;
		amountUsd: number;
		tokens: number;
		calls: number;
		unpriced: number;
	}>;
	days: Array<UsageCostBreakdown & { day: string }>;
};

export type UsageSnapshot = {
	state: "loading" | "preview" | "ready" | "error";
	error?: string;
	months: UsageMonthSummary[];
	/** Range-based Usage page (24h / 7d / 30d / 90d). */
	ranges?: Record<UsageRangeId, UsageRangeSummary>;
	/** Models that own chart colour slots 1–3, in order; the rest are "Other". */
	seriesModels?: string[];
	/** What the server counts for this person per range, in US dollars, so the
	 * page can say what it does not show (another computer, a chat removed
	 * before it was tracked). Absent when the server could not be asked. */
	serverTotals?: Partial<Record<UsageRangeId, number>>;
	/** Of the server's figure, what cloud task runs spent. They run on HitchQuill's
	 * servers, so no chat for them exists on this computer. */
	serverCloud?: Partial<
		Record<UsageRangeId, { costUsd: number; runs: number }>
	>;
	issues: UsageSnapshotNode[];
	/** Rates or request costs failed because the Databricks sign-in is
	 * missing or rejected: the page leads with a sign-in button. */
	databricksSignInNeeded?: boolean;
	nodes: UsageSnapshotNode[];
};

function breakdown(records: AuditRecord[]): UsageCostBreakdown {
	const summary = costSummary(records);
	return {
		amountUsd: summary.amount,
		priced: summary.priced,
		verified: summary.verified,
		listRate: summary.listRate,
		pending: summary.pending,
		costText: costDescription(summary),
		tokens: records.reduce(
			(sum, record) =>
				sum + record.usage.inputTokens + record.usage.outputTokens,
			0,
		),
		runs: records.length,
	};
}

function localDay(timestamp: string): string {
	const date = new Date(timestamp);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Month → repository / model / day totals behind the Library Usage page. */
export function summarizeUsageMonths(
	records: AuditRecord[],
	currentMonth: string,
	partial = false,
): UsageMonthSummary[] {
	const byMonth = new Map<string, AuditRecord[]>();
	for (const record of records) {
		const key = monthKey(record.startedAt);
		const group = byMonth.get(key) ?? [];
		group.push(record);
		byMonth.set(key, group);
	}
	if (!byMonth.has(currentMonth)) byMonth.set(currentMonth, []);
	return [...byMonth.entries()]
		.sort(([a], [b]) => b.localeCompare(a))
		.map(([month, items]) => {
			const repositories = new Map<string, AuditRecord[]>();
			const days = new Map<string, AuditRecord[]>();
			const models = new Map<
				string,
				{ amountUsd: number; tokens: number; calls: number; unpriced: number }
			>();
			const addModel = (
				model: string,
				amount: number | null,
				tokens: number,
				calls: number,
			) => {
				const key = usageModelKey(model);
				const entry = models.get(key) ?? {
					amountUsd: 0,
					tokens: 0,
					calls: 0,
					unpriced: 0,
				};
				if (amount === null) entry.unpriced += calls;
				else entry.amountUsd += amount;
				entry.tokens += tokens;
				entry.calls += calls;
				models.set(key, entry);
			};
			for (const record of items) {
				const repository =
					record.repository ?? "Unknown repository (older audit)";
				repositories.set(repository, [
					...(repositories.get(repository) ?? []),
					record,
				]);
				const day = localDay(record.startedAt);
				days.set(day, [...(days.get(day) ?? []), record]);
				if (record.callEstimates?.length) {
					for (const call of record.callEstimates)
						addModel(
							call.model,
							call.estimatedCostUsd,
							call.inputTokens + call.outputTokens,
							1,
						);
				} else {
					addModel(
						record.model ?? record.selectedModel ?? "Model not recorded",
						bestAvailableCost(record).amount,
						record.usage.inputTokens + record.usage.outputTokens,
						record.usage.modelCalls ?? 1,
					);
				}
			}
			return {
				month,
				current: month === currentMonth,
				partial,
				...breakdown(items),
				inputTokens: items.reduce(
					(sum, record) => sum + record.usage.inputTokens,
					0,
				),
				outputTokens: items.reduce(
					(sum, record) => sum + record.usage.outputTokens,
					0,
				),
				repositories: [...repositories.entries()]
					.map(([path, group]) => ({
						name:
							path === "Unknown repository (older audit)"
								? path
								: (path.split(/[\\/]/).filter(Boolean).at(-1) ?? path),
						path,
						chats: new Set(group.map((record) => record.sessionId)).size,
						...breakdown(group),
					}))
					.sort((a, b) => b.amountUsd - a.amountUsd || b.tokens - a.tokens),
				models: [...models.entries()]
					.map(([model, entry]) => ({ model, ...entry }))
					.sort((a, b) => b.amountUsd - a.amountUsd || b.tokens - a.tokens),
				days: [...days.entries()]
					.sort(([a], [b]) => b.localeCompare(a))
					.map(([day, group]) => ({ day, ...breakdown(group) })),
			};
		});
}

/* ---------- cost split, aggregation and cost killers ---------- */

/** Where a call's dollars went. `other` holds cost that cannot be split by
 * token type: aggregate-only reports, or an exact cost with no model rate. */
export type CostSplit = {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	other: number;
};

/** Input is split so the parts add up: uncached + cacheRead + cacheWrite is
 * the provider's input total. Reasoning is already inside output. */
export type TokenSplit = {
	uncached: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	reasoning: number;
};

export type UsageCallFact = {
	index: number;
	model: string;
	tokens: TokenSplit;
	costUsd: number | null;
	verified: boolean;
	/** Priced at list rates: no rate-table row covered this call. */
	listRate?: boolean;
	split: CostSplit;
	savingsUsd: number;
	/** False when the provider did not report cache reads for this call. */
	cacheReported: boolean;
	/** False when the provider did not report cache writes for this call. */
	cacheWriteReported: boolean;
	/** Cache-write tokens billed at the 1-hour lifetime (2× input). */
	longWriteTokens: number;
	/** Estimated extra cost of this call rebuilding the cache after an
	 * unplanned break (changed prompt or expired cache); 0 otherwise. */
	rebuildUsd?: number;
	/** Extra US dollars per cache-write token over reading it from the cache;
	 * only used to price `rebuildUsd`. */
	rebuildPerTokenUsd?: number;
	efficiency: CallEfficiencySignals;
};

/** Daemon-recorded cache/context facts for one call (absent on older runs). */
export type CallEfficiencySignals = {
	/** Which prompt-prefix segment changed before this call, forcing a cache
	 * rebuild: tools, system, messages (history rewritten) or prune. */
	prefixBreak?: string;
	/** The call followed a sleep/status-poll tool round. */
	pollingLoop: boolean;
	prunedResults: number;
	waitPollsAvoided: number;
	waitSavedTokens: number;
	/** Milliseconds to the first streamed token, and to the end of the call. */
	firstTokenMs?: number;
	durationMs?: number;
};

const NO_EFFICIENCY: CallEfficiencySignals = {
	pollingLoop: false,
	prunedResults: 0,
	waitPollsAvoided: 0,
	waitSavedTokens: 0,
};

function callEfficiency(call: {
	prefixBreak?: string;
	pollingLoop?: boolean;
	prunedResults?: number;
	waitPollsAvoided?: number;
	waitSavedTokens?: number;
	firstTokenMs?: number;
	durationMs?: number;
}): CallEfficiencySignals {
	return {
		...(call.prefixBreak ? { prefixBreak: call.prefixBreak } : {}),
		...(call.firstTokenMs !== undefined
			? { firstTokenMs: call.firstTokenMs }
			: {}),
		...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
		pollingLoop: call.pollingLoop === true,
		prunedResults: call.prunedResults ?? 0,
		waitPollsAvoided: call.waitPollsAvoided ?? 0,
		waitSavedTokens: call.waitSavedTokens ?? 0,
	};
}

/** Cache/context signals summed over a group of calls. */
export type EfficiencySummary = {
	/** Calls whose prompt prefix changed (excluding deliberate prunes). */
	prefixBreaks: number;
	/** Distinct segments that broke, most frequent first. */
	breakSegments: string[];
	pollingCalls: number;
	/** Input tokens re-sent by calls in polling loops. */
	pollingTokens: number;
	pruneEvents: number;
	/** Calls that rebuilt the cache because it expired between calls. */
	idleMisses: number;
	/** Estimated extra cost of the unplanned rebuilds (changed prefix or
	 * expired cache) over reading the same tokens from the cache. */
	breakCostUsd: number;
	waitPollsAvoided: number;
	waitSavedTokens: number;
	/** How long calls took to start answering, when they were timed. */
	latency?: {
		calls: number;
		medianFirstTokenMs: number;
		slowestFirstTokenMs: number;
	};
};

/** Calls whose cache was rebuilt without a plan: the prompt changed or the
 * cache expired. Deliberate prunes are not breaks. */
export function isUnplannedBreak(prefixBreak: string | undefined): boolean {
	return Boolean(prefixBreak) && prefixBreak !== "prune";
}

export function summarizeEfficiency(
	calls: Array<Pick<UsageCallFact, "efficiency" | "tokens" | "rebuildUsd">>,
): EfficiencySummary {
	const segments = new Map<string, number>();
	let prefixBreaks = 0;
	let pollingCalls = 0;
	let pollingTokens = 0;
	let pruneEvents = 0;
	let idleMisses = 0;
	let waitPollsAvoided = 0;
	let waitSavedTokens = 0;
	let breakCostUsd = 0;
	const firstTokens: number[] = [];
	for (const call of calls) {
		const signal = call.efficiency ?? NO_EFFICIENCY;
		if (isUnplannedBreak(signal.prefixBreak))
			breakCostUsd += call.rebuildUsd ?? 0;
		if (signal.firstTokenMs !== undefined)
			firstTokens.push(signal.firstTokenMs);
		if (signal.prefixBreak === "prune") pruneEvents++;
		else if (signal.prefixBreak === "idle") idleMisses++;
		else if (signal.prefixBreak) {
			prefixBreaks++;
			segments.set(
				signal.prefixBreak,
				(segments.get(signal.prefixBreak) ?? 0) + 1,
			);
		}
		if (signal.pollingLoop) {
			pollingCalls++;
			pollingTokens +=
				call.tokens.uncached + call.tokens.cacheRead + call.tokens.cacheWrite;
		}
		waitPollsAvoided += signal.waitPollsAvoided;
		waitSavedTokens += signal.waitSavedTokens;
	}
	return {
		prefixBreaks,
		breakSegments: [...segments.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([segment]) => segment),
		pollingCalls,
		pollingTokens,
		pruneEvents,
		idleMisses,
		breakCostUsd,
		waitPollsAvoided,
		waitSavedTokens,
		...(firstTokens.length
			? {
					latency: {
						calls: firstTokens.length,
						medianFirstTokenMs: [...firstTokens].sort((a, b) => a - b)[
							Math.floor(firstTokens.length / 2)
						] as number,
						slowestFirstTokenMs: Math.max(...firstTokens),
					},
				}
			: {}),
	};
}

export type UsageRunFact = {
	sessionId: string;
	runId: string;
	title: string;
	prompt?: string;
	repository?: string;
	startedAt: string;
	model: string;
	/** Run cost when every part is priced; null keeps it out of totals. */
	costUsd: number | null;
	verified: boolean;
	/** Some of it was priced at list rates (no rate-table row covered it). */
	listRate?: boolean;
	aggregateOnly: boolean;
	inconsistent: boolean;
	calls: UsageCallFact[];
	tokens: TokenSplit;
	split: CostSplit;
	savingsUsd: number;
};

/** "month" is the calendar month so far (the 1st to now, on this computer's
 * clock): the same "This month" the usage page on the web offers. */
export type UsageRangeId = "24h" | "7d" | "30d" | "month" | "90d";
export const USAGE_RANGES: UsageRangeId[] = [
	"24h",
	"7d",
	"30d",
	"month",
	"90d",
];

export type UsageCostKiller = {
	kind: "prompt" | "turn" | "call";
	id: string;
	sessionId: string;
	runId: string;
	/** Tree id of the run's "Open audit record" row. */
	auditNodeId: string;
	callIndex?: number;
	title: string;
	prompt?: string;
	repository?: string;
	model: string;
	startedAt: string;
	costUsd: number;
	verified: boolean;
	split: CostSplit;
	tokens: TokenSplit;
	processedTokens: number;
	cacheHitRate: number | null;
	calls: number;
	turns: number;
	reason: string;
	efficiency: EfficiencySummary;
	/** Cache-write tokens billed at the 1-hour lifetime. */
	longWriteTokens: number;
	/** What each call added to the context and cost, for a turn or prompt. */
	growth?: Array<{ added: number; costUsd: number }>;
	/** Cost as a multiple of the median turn (or prompt) in the same period. */
	versusTypical?: number;
	/** What probably drove the cost and what to change, in plain words. */
	advice: string[];
	/** The same advice in everyday words, for the business view. */
	friendlyAdvice: string[];
};

/** One chat's cost and prompt-cache health over a range. */
export type UsageChatRow = {
	sessionId: string;
	title: string;
	repository?: string;
	costUsd: number;
	/** True when some runs in it could not be priced, so the cost is a floor. */
	partial: boolean;
	calls: number;
	cacheHitRate: number | null;
	/** Unplanned cache rebuilds (changed prompt or expired cache). */
	cacheBreaks: number;
	/** Estimated extra cost of those rebuilds. */
	breakCostUsd: number;
	lastAt: string;
};

export type UsageRangeSummary = {
	range: UsageRangeId;
	since: string;
	until: string;
	resolution: "hour" | "day";
	totals: {
		costUsd: number;
		allVerified: boolean;
		pricedRuns: number;
		unpricedRuns: number;
		runs: number;
		prompts: number;
		chats: number;
		calls: number;
		tokens: TokenSplit;
		processedTokens: number;
		cacheSavingsUsd: number;
		cacheHitRate: number | null;
		split: CostSplit;
		efficiency: EfficiencySummary;
	};
	/** Chart series in fixed colour order: the top models, then "Other". */
	series: Array<{
		key: string;
		model: string;
		costUsd: number;
		tokens: number;
		calls: number;
		chats: number;
	}>;
	periods: Array<{ key: string; cost: number[]; tokens: number[] }>;
	models: Array<{
		model: string;
		costUsd: number;
		tokens: number;
		calls: number;
		unpricedCalls: number;
		costShare: number;
		tokenShare: number;
		cacheHitRate: number | null;
		split: CostSplit;
	}>;
	killers: {
		prompts: UsageCostKiller[];
		turns: UsageCostKiller[];
		calls: UsageCostKiller[];
	};
	/** The costliest chats, with their cache hit rate and cache breaks. */
	chats: UsageChatRow[];
	quality: {
		skippedRecords: number;
		inconsistentRuns: number;
		unpricedRuns: number;
		aggregateOnlyRuns: number;
		estimatedRuns: number;
		/** Runs priced at public list rates, a rough figure. */
		listRateRuns: number;
		callsWithoutCacheReport: number;
		callsWithoutCacheWriteReport: number;
	};
};

export type UsageNodeMetrics = {
	costUsd: number | null;
	approximate: boolean;
	cacheReadUsd: number;
	cacheWriteUsd: number;
	cacheHitRate: number | null;
	tokens: number;
};

const OTHER_SERIES = "__other";
const ZERO_SPLIT: CostSplit = {
	input: 0,
	cacheRead: 0,
	cacheWrite: 0,
	output: 0,
	other: 0,
};
const ZERO_TOKENS: TokenSplit = {
	uncached: 0,
	cacheRead: 0,
	cacheWrite: 0,
	output: 0,
	reasoning: 0,
};

function addSplit(a: CostSplit, b: CostSplit): CostSplit {
	return {
		input: a.input + b.input,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		output: a.output + b.output,
		other: a.other + b.other,
	};
}

function addTokens(a: TokenSplit, b: TokenSplit): TokenSplit {
	return {
		uncached: a.uncached + b.uncached,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		output: a.output + b.output,
		reasoning: a.reasoning + b.reasoning,
	};
}

export function processedTokens(tokens: TokenSplit): number {
	return tokens.uncached + tokens.cacheRead + tokens.cacheWrite + tokens.output;
}

/** Share of input read from cache. Cache writes count as misses: that input
 * was processed in full. Null without input. */
export function cacheHitRate(tokens: TokenSplit): number | null {
	const input = tokens.uncached + tokens.cacheRead + tokens.cacheWrite;
	return input > 0 ? tokens.cacheRead / input : null;
}

/** Splits one call's cost into input / cache read / cache write / output at
 * the model's own rates. When the cost came from elsewhere (a matched
 * Databricks request cost), the list-rate split is scaled to that amount, so
 * the parts always add up to the cost shown. Cache savings are what the
 * cache-read tokens would have cost at the full input rate, minus what they
 * cost at the cache-read rate. */
/** Anthropic bills 1-hour cache writes at 2× input and 5-minute writes at
 * 1.25×; rate tables carry the 5-minute rate. Returns the blended per-million
 * write rate for a call whose writes are partly 1-hour. */
export function longCacheWriteRate(
	cacheWritePerMillion: number,
	call: { cacheWriteTokens?: number; cacheWrite1hTokens?: number },
): number {
	const total = call.cacheWriteTokens ?? 0;
	const long = Math.min(total, Math.max(0, call.cacheWrite1hTokens ?? 0));
	if (!(total > 0) || !(long > 0)) return cacheWritePerMillion;
	return cacheWritePerMillion * (1 + 0.6 * (long / total));
}

export function splitCallCost(
	tokens: TokenSplit,
	rates: Pick<
		ModelPrice,
		| "inputPerMillion"
		| "cachedInputPerMillion"
		| "cacheWritePerMillion"
		| "outputPerMillion"
	> | null,
	costUsd: number | null,
): { split: CostSplit; savingsUsd: number } {
	if (costUsd === null || !Number.isFinite(costUsd))
		return { split: { ...ZERO_SPLIT }, savingsUsd: 0 };
	if (!rates)
		return { split: { ...ZERO_SPLIT, other: costUsd }, savingsUsd: 0 };
	const list = {
		input: (tokens.uncached * rates.inputPerMillion) / 1_000_000,
		cacheRead: (tokens.cacheRead * rates.cachedInputPerMillion) / 1_000_000,
		cacheWrite: (tokens.cacheWrite * rates.cacheWritePerMillion) / 1_000_000,
		output: (tokens.output * rates.outputPerMillion) / 1_000_000,
	};
	const listTotal = list.input + list.cacheRead + list.cacheWrite + list.output;
	if (listTotal <= 0)
		return { split: { ...ZERO_SPLIT, other: costUsd }, savingsUsd: 0 };
	const scale = costUsd / listTotal;
	return {
		split: {
			input: list.input * scale,
			cacheRead: list.cacheRead * scale,
			cacheWrite: list.cacheWrite * scale,
			output: list.output * scale,
			other: 0,
		},
		savingsUsd: Math.max(
			0,
			((tokens.cacheRead *
				(rates.inputPerMillion - rates.cachedInputPerMillion)) /
				1_000_000) *
				scale,
		),
	};
}

function tokenSplit(call: {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	reasoningTokens?: number;
}): TokenSplit {
	const cacheRead = Math.max(0, call.cachedInputTokens ?? 0);
	const cacheWrite = Math.max(0, call.cacheWriteTokens ?? 0);
	return {
		uncached: Math.max(0, call.inputTokens - cacheRead - cacheWrite),
		cacheRead,
		cacheWrite,
		output: Math.max(0, call.outputTokens),
		reasoning: Math.max(0, call.reasoningTokens ?? 0),
	};
}

function callRates(
	record: AuditRecord,
	model: string,
	serviceTier: string | undefined,
	inputTokens: number,
	prices: ModelPrice[],
): ModelPrice | null {
	return (
		modelPrice(model, prices, serviceTier, record.startedAt, inputTokens) ??
		record.priceSnapshots?.find((snapshot) => snapshot.model === model)
			?.price ??
		(record.priceSnapshot && (model === record.model || !record.model)
			? record.priceSnapshot
			: null)
	);
}

/** Extra US dollars per cache-write token over reading it back, at the
 * prices this call was billed with (scaled the same way as its split). */
function rebuildPerTokenUsd(
	tokens: TokenSplit,
	split: CostSplit,
	rates: ModelPrice | null,
	call: { cacheWriteTokens?: number; cacheWrite1hTokens?: number },
): number {
	if (!rates || !(tokens.cacheWrite > 0) || !(split.cacheWrite > 0)) return 0;
	const writePerMillion = longCacheWriteRate(rates.cacheWritePerMillion, call);
	if (!(writePerMillion > 0)) return 0;
	const unit = split.cacheWrite / tokens.cacheWrite;
	return Math.max(
		0,
		unit * (1 - rates.cachedInputPerMillion / writePerMillion),
	);
}

/** Prices each unplanned rebuild: the cache-write tokens beyond what a normal
 * call of the same run writes for its new turn, at the write-over-read
 * premium. */
function priceRebuilds(calls: UsageCallFact[]): void {
	const normal = calls
		.filter(
			(call) => !call.efficiency.prefixBreak && call.tokens.cacheWrite > 0,
		)
		.map((call) => call.tokens.cacheWrite)
		.sort((a, b) => a - b);
	const typical = normal.length
		? (normal[Math.floor(normal.length / 2)] as number)
		: 0;
	for (const call of calls) {
		if (!isUnplannedBreak(call.efficiency.prefixBreak)) continue;
		const rebuilt = Math.max(0, call.tokens.cacheWrite - typical);
		call.rebuildUsd = rebuilt * (call.rebuildPerTokenUsd ?? 0);
	}
}

/** One audit record as priced calls with a per-type split. */
export function usageRunFact(
	record: AuditRecord,
	prices: ModelPrice[] = [],
): UsageRunFact {
	const model = record.model ?? record.selectedModel ?? "Model not recorded";
	const usageCalls = record.usage.calls ?? [];
	const estimates = record.callEstimates ?? [];
	const inconsistent =
		usageCalls.length > 0 &&
		(usageCalls.reduce((sum, call) => sum + call.inputTokens, 0) !==
			record.usage.inputTokens ||
			usageCalls.reduce((sum, call) => sum + call.outputTokens, 0) !==
				record.usage.outputTokens);
	const runCost = bestAvailableCost(record);
	let calls: UsageCallFact[];
	let aggregateOnly = false;
	if (usageCalls.length) {
		calls = usageCalls.map((call, index) => {
			const estimate = estimates[index];
			const callModel = estimate?.model ?? call.model ?? model;
			const merged = {
				...call,
				cachedInputTokens:
					call.cachedInputTokens ?? estimate?.cachedInputTokens,
				cacheWriteTokens: call.cacheWriteTokens ?? estimate?.cacheWriteTokens,
				reasoningTokens: call.reasoningTokens ?? estimate?.reasoningTokens,
			};
			const tokens = tokenSplit(merged);
			const saved =
				estimate?.estimatedCostUsd !== undefined &&
				estimate.estimatedCostUsd !== null &&
				Number.isFinite(estimate.estimatedCostUsd)
					? estimate.estimatedCostUsd
					: undefined;
			// No saved figure (the rate table had no row when this was recorded):
			// price the call again from its own tokens rather than leave it out.
			const repriced =
				saved === undefined
					? priceCall(
							merged,
							callModel,
							[
								...(record.priceSnapshots?.map((entry) => entry.price) ?? []),
								...(record.priceSnapshot ? [record.priceSnapshot] : []),
							],
							record.startedAt,
						)
					: undefined;
			const costUsd = saved ?? repriced?.usd ?? 0;
			const rates = callRates(
				record,
				callModel,
				call.serviceTier ?? estimate?.serviceTier,
				call.inputTokens,
				prices,
			);
			const { split, savingsUsd } = splitCallCost(
				tokens,
				rates && {
					...rates,
					cacheWritePerMillion: longCacheWriteRate(
						rates.cacheWritePerMillion,
						merged,
					),
				},
				costUsd,
			);
			return {
				index,
				model: callModel,
				tokens,
				costUsd,
				verified: Boolean(estimate?.priceSource.includes("inference_costs_v3")),
				listRate: repriced?.basis === "list",
				split,
				savingsUsd,
				cacheReported: merged.cachedInputTokens !== undefined,
				cacheWriteReported: merged.cacheWriteTokens !== undefined,
				longWriteTokens: Math.min(
					tokens.cacheWrite,
					Math.max(0, merged.cacheWrite1hTokens ?? 0),
				),
				efficiency: callEfficiency(call),
				rebuildPerTokenUsd: rebuildPerTokenUsd(tokens, split, rates, merged),
			};
		});
		priceRebuilds(calls);
	} else {
		// Older or aggregate-only reports: one pseudo-call for the whole run.
		aggregateOnly = (record.usage.modelCalls ?? 1) !== 1;
		const tokens = tokenSplit(record.usage);
		const costUsd = runCost.amount;
		const { split, savingsUsd } =
			record.costBasis === "aggregate" || aggregateOnly
				? {
						split: { ...ZERO_SPLIT, other: costUsd ?? 0 },
						savingsUsd: 0,
					}
				: splitCallCost(
						tokens,
						callRates(
							record,
							model,
							undefined,
							record.usage.inputTokens,
							prices,
						),
						costUsd,
					);
		calls = [
			{
				index: 0,
				model,
				tokens,
				costUsd,
				verified: runCost.verified,
				listRate: runCost.listRate,
				split: costUsd === null ? { ...ZERO_SPLIT } : split,
				savingsUsd,
				cacheReported: record.usage.cachedInputTokens !== undefined,
				cacheWriteReported: record.usage.cacheWriteTokens !== undefined,
				// A run-level report does not say how its writes split by lifetime.
				longWriteTokens: 0,
				efficiency: { ...NO_EFFICIENCY },
			},
		];
	}
	// Every run that used tokens has a cost: a call with no saved figure was
	// priced again above. How much to trust it is `verified` and `listRate`.
	const priced = calls.every((call) => call.costUsd !== null);
	// The run's cost is the same figure the month and chat totals add up, not
	// the sum of its calls (which can differ by a rounding of a millionth).
	const costUsd = priced ? runCost.amount : null;
	return {
		sessionId: record.sessionId,
		runId: record.runId,
		title: record.title || "Untitled chat",
		prompt: record.prompt,
		repository: record.repository,
		startedAt: record.startedAt,
		model,
		costUsd,
		verified: priced && runCost.verified,
		listRate: calls.some((call) => call.listRate) || runCost.listRate,
		aggregateOnly,
		inconsistent,
		calls,
		tokens: calls.reduce((sum, call) => addTokens(sum, call.tokens), {
			...ZERO_TOKENS,
		}),
		split: priced
			? calls.reduce((sum, call) => addSplit(sum, call.split), {
					...ZERO_SPLIT,
				})
			: { ...ZERO_SPLIT },
		savingsUsd: priced
			? calls.reduce((sum, call) => sum + call.savingsUsd, 0)
			: 0,
	};
}

/** Tree columns for any group of runs, or one call. */
export function usageNodeMetrics(
	facts: Array<Pick<UsageRunFact, "costUsd" | "verified" | "split" | "tokens">>,
): UsageNodeMetrics {
	const priced = facts.filter((fact) => fact.costUsd !== null);
	const tokens = facts.reduce((sum, fact) => addTokens(sum, fact.tokens), {
		...ZERO_TOKENS,
	});
	const split = priced.reduce((sum, fact) => addSplit(sum, fact.split), {
		...ZERO_SPLIT,
	});
	return {
		costUsd: priced.length
			? priced.reduce((sum, fact) => sum + (fact.costUsd ?? 0), 0)
			: null,
		approximate:
			priced.length < facts.length || priced.some((fact) => !fact.verified),
		cacheReadUsd: split.cacheRead,
		cacheWriteUsd: split.cacheWrite,
		cacheHitRate: cacheHitRate(tokens),
		tokens: processedTokens(tokens),
	};
}

/** Groups turns into prompts. A turn without its own prompt message (a
 * resumed or retried run) belongs to the prompt before it in that chat. */
export function groupPrompts(runs: UsageRunFact[]): UsageRunFact[][] {
	const bySession = new Map<string, UsageRunFact[]>();
	for (const run of runs)
		bySession.set(run.sessionId, [
			...(bySession.get(run.sessionId) ?? []),
			run,
		]);
	const groups: UsageRunFact[][] = [];
	for (const sessionRuns of bySession.values()) {
		sessionRuns.sort((a, b) => startedMs(a) - startedMs(b));
		let current: UsageRunFact[] | undefined;
		for (const run of sessionRuns) {
			if (run.prompt !== undefined || !current) {
				current = [run];
				groups.push(current);
			} else current.push(run);
		}
	}
	return groups;
}

const compactCount = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumSignificantDigits: 3,
});
const percent = (value: number) => `${Math.round(value * 100)}%`;

/** One plain-language sentence on why something cost what it did, led by its
 * largest cost type. */
export function costKillerReason(entry: {
	kind: "prompt" | "turn" | "call";
	costUsd: number;
	split: CostSplit;
	tokens: TokenSplit;
	calls: number;
	turns: number;
	cacheReported?: boolean;
	efficiency?: EfficiencySummary;
}): string {
	const noun = { prompt: "prompt", turn: "turn", call: "call" }[entry.kind];
	const cost = entry.costUsd;
	if (!(cost > 0)) return "No priced cost.";
	const efficiency = entry.efficiency;
	if (efficiency && efficiency.pollingCalls >= 3 && entry.calls > 1) {
		const perPoll = efficiency.pollingTokens / efficiency.pollingCalls;
		return `Polling loop: ${compactCount.format(efficiency.pollingCalls)} of ${compactCount.format(entry.calls)} calls followed a sleep/status check, each re-sending a ~${compactCount.format(perPoll)}-token context. wait_for polls inside HitchQuill without model calls`;
	}
	const prefixNote =
		efficiency && efficiency.prefixBreaks > 0
			? `. The cached prefix broke ${efficiency.prefixBreaks === 1 ? "once" : `${compactCount.format(efficiency.prefixBreaks)} times`} (${efficiency.breakSegments.map((segment) => PREFIX_SEGMENT_WORDS[segment] ?? segment).join(", ")} changed), forcing cache rebuilds`
			: "";
	return `${baseKillerReason(entry, noun, cost)}${prefixNote}`;
}

const PREFIX_SEGMENT_WORDS: Record<string, string> = {
	tools: "tool list",
	system: "system prompt",
	messages: "earlier messages",
};

function baseKillerReason(
	entry: {
		kind: "prompt" | "turn" | "call";
		split: CostSplit;
		tokens: TokenSplit;
		calls: number;
		turns: number;
		cacheReported?: boolean;
	},
	noun: string,
	cost: number,
): string {
	const parts: Array<[keyof CostSplit, number]> = [
		["cacheRead", entry.split.cacheRead],
		["input", entry.split.input],
		["cacheWrite", entry.split.cacheWrite],
		["output", entry.split.output],
		["other", entry.split.other],
	];
	const [largest, amount] = parts.reduce((best, part) =>
		part[1] > best[1] ? part : best,
	);
	const share = amount / cost;
	const hit = cacheHitRate(entry.tokens);
	const input =
		entry.tokens.uncached + entry.tokens.cacheRead + entry.tokens.cacheWrite;
	const perCall = entry.calls > 0 ? input / entry.calls : input;
	const across =
		entry.kind === "prompt" && entry.turns > 1
			? ` across ${entry.turns} turns`
			: "";
	const calls = `${compactCount.format(entry.calls)} call${entry.calls === 1 ? "" : "s"}`;
	switch (largest) {
		case "cacheRead":
			return entry.calls > 1
				? `Cache read is ${percent(share)} of this ${noun}'s cost: ${calls}${across} re-read a ~${compactCount.format(perCall)}-token context`
				: `Cache read is ${percent(share)} of this call's cost: it re-read ${compactCount.format(entry.tokens.cacheRead)} cached tokens`;
		case "input":
			if (entry.cacheReported === false)
				return `Input is ${percent(share)} of this ${noun}'s cost: ${compactCount.format(entry.tokens.uncached)} tokens, and the provider did not report cache use`;
			if (hit !== null && hit < 0.3 && entry.calls > 1)
				return `Low cache hit rate (${percent(hit)}): the prompt cache expired or the context changed between ${calls}${across}`;
			if (hit !== null && hit < 0.3)
				return `Low cache hit rate (${percent(hit)}): this call sent ${compactCount.format(entry.tokens.uncached)} new tokens`;
			return `Uncached input is ${percent(share)} of this ${noun}'s cost: ${compactCount.format(entry.tokens.uncached)} new tokens over ${calls}${across}`;
		case "cacheWrite":
			return `Cache writes are ${percent(share)} of this ${noun}'s cost: ${compactCount.format(entry.tokens.cacheWrite)} tokens were written to the prompt cache${entry.calls > 1 ? ` over ${calls}` : ""}`;
		case "output":
			return `Output is ${percent(share)} of this ${noun}'s cost: the model wrote ${compactCount.format(entry.tokens.output)} tokens${entry.tokens.reasoning ? ` (${compactCount.format(entry.tokens.reasoning)} reasoning)` : ""}`;
		default:
			return "The provider reported only aggregate usage, so this cost cannot be split by type";
	}
}

function dominantModel(calls: UsageCallFact[]): string {
	const byModel = new Map<string, number>();
	for (const call of calls)
		byModel.set(
			call.model,
			(byModel.get(call.model) ?? 0) +
				(call.costUsd ?? 0) +
				processedTokens(call.tokens) * 1e-12,
		);
	return (
		[...byModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ??
		"Model not recorded"
	);
}

const GROWTH_POINTS = 60;

/** New tokens each call added to the context (what had to be written to the
 * cache), thinned to at most `GROWTH_POINTS` bars keeping the tallest. */
export function callGrowth(
	calls: UsageCallFact[],
): Array<{ added: number; costUsd: number }> {
	const points = calls.map((call) => ({
		added: call.tokens.cacheWrite + call.tokens.uncached,
		costUsd: call.costUsd ?? 0,
	}));
	if (points.length <= GROWTH_POINTS) return points;
	const size = Math.ceil(points.length / GROWTH_POINTS);
	const thinned: typeof points = [];
	for (let start = 0; start < points.length; start += size) {
		const bucket = points.slice(start, start + size);
		thinned.push(
			bucket.reduce((best, point) => (point.added > best.added ? point : best)),
		);
	}
	return thinned;
}

/** Calls after the first that wrote at least half of their own prompt (and
 * 20K tokens) to the cache: the cached chat was written again, which is a
 * rebuild, not new content. */
export function cacheRebuilds(calls: UsageCallFact[]): {
	calls: number;
	tokens: number;
} {
	let count = 0;
	let tokens = 0;
	for (const call of calls.slice(1)) {
		const { cacheWrite, cacheRead, uncached } = call.tokens;
		if (
			cacheWrite >= 20_000 &&
			cacheWrite * 2 >= cacheWrite + cacheRead + uncached
		) {
			count++;
			tokens += cacheWrite;
		}
	}
	return { calls: count, tokens };
}

export function medianOf(values: number[]): number | undefined {
	if (!values.length) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2
		? sorted[middle]
		: ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** A few plain sentences on what drove a cost and what would lower it. Each
 * one is only said when the numbers behind it show it. */
export function costAdvice(entry: {
	kind: "prompt" | "turn" | "call";
	costUsd: number;
	split: CostSplit;
	tokens: TokenSplit;
	calls: number;
	longWriteTokens: number;
	growth?: Array<{ added: number; costUsd: number }>;
	efficiency?: EfficiencySummary;
	/** Calls after the first that wrote most of their own prompt again. */
	rebuilds?: { calls: number; tokens: number };
}): string[] {
	const advice: string[] = [];
	const noun = entry.kind === "call" ? "call" : entry.kind;
	const cost = entry.costUsd;
	if (!(cost > 0)) return advice;
	const writeShare = entry.split.cacheWrite / cost;
	const growth = entry.growth;
	const rebuilds = entry.rebuilds;
	if (writeShare >= 0.4 && rebuilds && rebuilds.calls > 0)
		// A rebuild writes the chat that was already cached, not new content:
		// calling it "added" sent people looking for a big file that was not there.
		advice.push(
			`${compactCount.format(rebuilds.calls)} ${rebuilds.calls === 1 ? "call" : "calls"} wrote nearly the whole chat to the cache again (${compactCount.format(rebuilds.tokens)} tokens): a rebuild of what was already cached, not new content. HitchQuill now keeps the cached prefix across context prunes and restarts; a rebuild after a long pause or a model change is still expected.`,
		);
	else if (writeShare >= 0.4 && growth && growth.length >= 3) {
		const average =
			growth.reduce((sum, point) => sum + point.added, 0) / growth.length;
		let biggest = 0;
		for (let index = 1; index < growth.length; index++)
			if ((growth[index]?.added ?? 0) > (growth[biggest]?.added ?? 0))
				biggest = index;
		const jump = growth[biggest]?.added ?? 0;
		advice.push(
			jump >= average * 2.5 && jump >= 20_000
				? `Cache writes pay for each new token once. Call ${biggest + 1} added ${compactCount.format(jump)} tokens (the rest averaged ${compactCount.format((average * growth.length - jump) / Math.max(1, growth.length - 1))}). A large file or command output is the usual cause; asking for a narrower read or search avoids it.`
				: `Cache writes pay for each new token once, and this ${noun} added about ${compactCount.format(average)} tokens per call. Reading or printing less per step lowers it.`,
		);
	}
	const writes = entry.tokens.cacheWrite;
	if (writes > 0 && entry.longWriteTokens / writes >= 0.5)
		advice.push(
			`${percent(entry.longWriteTokens / writes)} of the cache writes used the 1-hour lifetime, billed at 2× input instead of 1.25×. HitchQuill picks it for a large chat you often step away from, because after a pause of 5 to 60 minutes the whole chat would otherwise be written again at 1.25× its size; for a chat you work in one sitting, the 5-minute lifetime is cheaper, and HitchQuill uses it once the chat has shown quick turns.`,
		);
	const prunes = entry.efficiency?.pruneEvents ?? 0;
	if (prunes >= 3)
		advice.push(
			`${compactCount.format(prunes)} context prunes each rewrote the context from the pruned result onward, so the cache was rebuilt ${compactCount.format(prunes)} times. HitchQuill now prunes only when it pays back, or when the cache has already expired.`,
		);
	if (entry.calls >= 25 && entry.kind !== "call")
		advice.push(
			`A long ${noun}: ${compactCount.format(entry.calls)} calls each re-read the whole context (${compactCount.format(processedTokens(entry.tokens))} tokens in all). A task that needs fewer steps, or reads less, re-reads less.`,
		);
	return advice.slice(0, 3);
}

/** What drove a cost and what would lower it, for someone who has never heard
 * of tokens or caches: only things a person can change, in plain words. */
export function friendlyCostAdvice(entry: {
	kind: "prompt" | "turn" | "call";
	costUsd: number;
	split: CostSplit;
	tokens: TokenSplit;
	calls: number;
	growth?: Array<{ added: number; costUsd: number }>;
	efficiency?: EfficiencySummary;
}): string[] {
	const advice: string[] = [];
	if (!(entry.costUsd > 0)) return advice;
	const growth = entry.growth;
	if (growth && growth.length >= 3) {
		const average =
			growth.reduce((sum, point) => sum + point.added, 0) / growth.length;
		const biggest = Math.max(...growth.map((point) => point.added));
		if (biggest >= average * 2.5 && biggest >= 20_000)
			advice.push(
				"One step pulled in something very large, such as a big file, a long web page or a lot of command output. Asking for just the part you need (a page range, a few rows, one section) costs much less.",
			);
	}
	if (entry.calls >= 25 && entry.kind !== "call")
		advice.push(
			`This request took ${entry.calls} steps, and every step re-reads everything said so far in the chat, so long tasks add up quickly. For a big job, split it into smaller requests, or start a new chat for each task.`,
		);
	else if (entry.calls >= 8 && entry.kind !== "call")
		advice.push(
			"Longer chats cost more for every message, because HitchQuill re-reads the whole conversation each time. Starting a new chat for a new topic is cheaper than continuing a long one.",
		);
	if ((entry.efficiency?.idleMisses ?? 0) >= 2)
		advice.push(
			"Coming back to a chat after a break costs more, because HitchQuill has to read it all again. Finishing a task in one sitting is cheaper.",
		);
	if ((entry.efficiency?.pollingCalls ?? 0) >= 5)
		advice.push(
			"HitchQuill kept checking on something that was still running. For long jobs, ask it to wait for the result in a single step instead.",
		);
	return advice.slice(0, 3);
}

function killer(
	kind: UsageCostKiller["kind"],
	runs: UsageRunFact[],
	calls: UsageCallFact[],
	costUsd: number,
	split: CostSplit,
	callIndex?: number,
	groupPrompt?: string,
	typical?: number,
): UsageCostKiller {
	const [first] = runs as [UsageRunFact, ...UsageRunFact[]];
	const tokens = calls.reduce((sum, call) => addTokens(sum, call.tokens), {
		...ZERO_TOKENS,
	});
	const longWriteTokens = calls.reduce(
		(sum, call) => sum + call.longWriteTokens,
		0,
	);
	const growth =
		kind !== "call" && calls.length >= 3 ? callGrowth(calls) : undefined;
	const rebuilds = kind !== "call" ? cacheRebuilds(calls) : undefined;
	const entry = {
		kind,
		costUsd,
		split,
		tokens,
		calls: calls.length,
		turns: runs.length,
		cacheReported: calls.some((call) => call.cacheReported),
		efficiency: summarizeEfficiency(calls),
	};
	const own = runs.find((run) => run.prompt !== undefined)?.prompt;
	// A resumed turn has no prompt of its own; name it after the one it resumed.
	const prompt =
		own ?? (groupPrompt === undefined ? undefined : `Resumed: ${groupPrompt}`);
	return {
		kind,
		id: `${kind}:${first.sessionId}:${first.runId}${callIndex === undefined ? "" : `:${callIndex}`}`,
		sessionId: first.sessionId,
		runId: first.runId,
		auditNodeId: `audit:${first.runId}`,
		...(callIndex === undefined ? {} : { callIndex }),
		title: first.title,
		...(prompt === undefined
			? {}
			: { prompt: prompt.replace(/\s+/g, " ").trim().slice(0, 240) }),
		...(first.repository ? { repository: first.repository } : {}),
		model: dominantModel(calls),
		startedAt: first.startedAt,
		costUsd,
		verified:
			kind === "call"
				? Boolean(calls[0]?.verified)
				: runs.every((run) => run.verified),
		split,
		tokens,
		processedTokens: processedTokens(tokens),
		cacheHitRate: cacheHitRate(tokens),
		calls: calls.length,
		turns: runs.length,
		reason: costKillerReason(entry),
		efficiency: entry.efficiency,
		longWriteTokens,
		...(growth ? { growth } : {}),
		...(typical && typical > 0 && costUsd >= typical * 1.5
			? { versusTypical: costUsd / typical }
			: {}),
		advice: costAdvice({
			...entry,
			longWriteTokens,
			growth,
			...(rebuilds?.calls ? { rebuilds } : {}),
		}),
		friendlyAdvice: friendlyCostAdvice({ ...entry, growth }),
	};
}

/** Chats ranked by cost, each with its cache hit rate and the unplanned
 * cache rebuilds that cost extra. */
export function rankChats(runs: UsageRunFact[], limit = 10): UsageChatRow[] {
	const bySession = new Map<string, UsageRunFact[]>();
	for (const run of runs)
		bySession.set(run.sessionId, [
			...(bySession.get(run.sessionId) ?? []),
			run,
		]);
	return [...bySession.entries()]
		.map(([sessionId, group]) => {
			const calls = group.flatMap((run) => run.calls);
			const tokens = group.reduce((sum, run) => addTokens(sum, run.tokens), {
				...ZERO_TOKENS,
			});
			const efficiency = summarizeEfficiency(calls);
			const latest = group.reduce((a, b) =>
				a.startedAt > b.startedAt ? a : b,
			);
			return {
				sessionId,
				title: latest.title,
				...(latest.repository ? { repository: latest.repository } : {}),
				costUsd: group.reduce((sum, run) => sum + (run.costUsd ?? 0), 0),
				partial: group.some((run) => run.costUsd === null),
				calls: calls.length,
				cacheHitRate: cacheHitRate(tokens),
				cacheBreaks: efficiency.prefixBreaks + efficiency.idleMisses,
				breakCostUsd: efficiency.breakCostUsd,
				lastAt: latest.startedAt,
			};
		})
		.sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls)
		.slice(0, limit);
}

/** The most expensive prompts, turns and calls in a set of runs. */
export function rankCostKillers(
	runs: UsageRunFact[],
	limit = 10,
): UsageRangeSummary["killers"] {
	const priced = runs.filter((run) => run.costUsd !== null);
	const promptOf = new Map<string, string>();
	for (const group of groupPrompts(runs)) {
		const prompt = group[0]?.prompt;
		if (prompt !== undefined)
			for (const run of group) promptOf.set(run.runId, prompt);
	}
	const top = <T extends { costUsd: number }>(items: T[]) =>
		items
			.filter((item) => item.costUsd > 0)
			.sort((a, b) => b.costUsd - a.costUsd)
			.slice(0, limit);
	// "Typical" needs enough turns or prompts to mean something.
	const typicalOf = (costs: number[]) =>
		costs.length >= 5 ? medianOf(costs.filter((cost) => cost > 0)) : undefined;
	const promptGroups = groupPrompts(priced);
	const typicalPrompt = typicalOf(
		promptGroups.map((group) =>
			group.reduce((sum, run) => sum + (run.costUsd ?? 0), 0),
		),
	);
	const typicalTurn = typicalOf(priced.map((run) => run.costUsd ?? 0));
	return {
		prompts: top(
			promptGroups.map((group) =>
				killer(
					"prompt",
					group,
					group.flatMap((run) => run.calls),
					group.reduce((sum, run) => sum + (run.costUsd ?? 0), 0),
					group.reduce((sum, run) => addSplit(sum, run.split), {
						...ZERO_SPLIT,
					}),
					undefined,
					undefined,
					typicalPrompt,
				),
			),
		),
		turns: top(
			priced.map((run) =>
				killer(
					"turn",
					[run],
					run.calls,
					run.costUsd ?? 0,
					run.split,
					undefined,
					promptOf.get(run.runId),
					typicalTurn,
				),
			),
		),
		calls: top(
			priced.flatMap((run) =>
				run.calls.map((call) =>
					killer(
						"call",
						[run],
						[call],
						call.costUsd ?? 0,
						call.split,
						run.calls.length > 1 ? call.index : undefined,
						promptOf.get(run.runId),
					),
				),
			),
		),
	};
}

function localDayKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Period keys for a range: 24 hourly ISO starts, or N local days. */
export function rangePeriods(
	range: UsageRangeId,
	now: Date,
): { since: Date; resolution: "hour" | "day"; keys: string[] } {
	if (range === "24h") {
		const hour = new Date(now);
		hour.setMinutes(0, 0, 0);
		const keys: string[] = [];
		for (let offset = 23; offset >= 0; offset--)
			keys.push(new Date(hour.getTime() - offset * 3_600_000).toISOString());
		return {
			since: new Date(hour.getTime() - 23 * 3_600_000),
			resolution: "hour",
			keys,
		};
	}
	// The month so far is as many days as the date says: the 1st is one day.
	const days =
		range === "month"
			? now.getDate()
			: { "7d": 7, "30d": 30, "90d": 90 }[range];
	const keys: string[] = [];
	const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	for (let offset = days - 1; offset >= 0; offset--)
		keys.push(
			localDayKey(
				new Date(day.getFullYear(), day.getMonth(), day.getDate() - offset),
			),
		);
	const since = new Date(
		day.getFullYear(),
		day.getMonth(),
		day.getDate() - (days - 1),
	);
	return { since, resolution: "day", keys };
}

function periodKey(timestamp: string, resolution: "hour" | "day"): string {
	const date = new Date(timestamp);
	if (resolution === "day") return localDayKey(date);
	date.setMinutes(0, 0, 0);
	return date.toISOString();
}

/** The Usage page for one time range: totals, chart series, cost by type,
 * model breakdown, cost killers and data quality. */
export function summarizeUsageRange(
	facts: UsageRunFact[],
	range: UsageRangeId,
	now: Date,
	seriesModels: string[] = [],
	skippedRecords = 0,
): UsageRangeSummary {
	const { since, resolution, keys } = rangePeriods(range, now);
	const inRange = facts.filter((fact) => {
		const time = Date.parse(fact.startedAt);
		return time >= since.getTime() && time <= now.getTime();
	});
	const priced = inRange.filter((fact) => fact.costUsd !== null);
	const tokens = inRange.reduce((sum, fact) => addTokens(sum, fact.tokens), {
		...ZERO_TOKENS,
	});
	const split = priced.reduce((sum, fact) => addSplit(sum, fact.split), {
		...ZERO_SPLIT,
	});
	const costUsd = priced.reduce((sum, fact) => sum + (fact.costUsd ?? 0), 0);
	const models = new Map<
		string,
		{
			costUsd: number;
			tokens: TokenSplit;
			calls: number;
			unpricedCalls: number;
			split: CostSplit;
			chats: Set<string>;
		}
	>();
	const seriesKey = (model: string) =>
		seriesModels.includes(model) ? model : OTHER_SERIES;
	const seriesKeys = [...seriesModels, OTHER_SERIES];
	const periodIndex = new Map(keys.map((key, index) => [key, index]));
	const periods = keys.map((key) => ({
		key,
		cost: seriesKeys.map(() => 0),
		tokens: seriesKeys.map(() => 0),
	}));
	for (const fact of inRange) {
		const period =
			periods[periodIndex.get(periodKey(fact.startedAt, resolution)) ?? -1];
		for (const call of fact.calls) {
			const modelKey = usageModelKey(call.model);
			const entry = models.get(modelKey) ?? {
				costUsd: 0,
				tokens: { ...ZERO_TOKENS },
				calls: 0,
				unpricedCalls: 0,
				split: { ...ZERO_SPLIT },
				chats: new Set<string>(),
			};
			const counted = fact.costUsd !== null ? (call.costUsd ?? 0) : 0;
			entry.costUsd += counted;
			entry.tokens = addTokens(entry.tokens, call.tokens);
			entry.calls++;
			if (fact.costUsd === null) entry.unpricedCalls++;
			else entry.split = addSplit(entry.split, call.split);
			entry.chats.add(fact.sessionId);
			models.set(modelKey, entry);
			if (period) {
				const index = seriesKeys.indexOf(seriesKey(modelKey));
				period.cost[index] = (period.cost[index] ?? 0) + counted;
				period.tokens[index] =
					(period.tokens[index] ?? 0) + processedTokens(call.tokens);
			}
		}
	}
	const processed = processedTokens(tokens);
	const series = seriesKeys
		.map((key) => {
			const members = [...models.entries()].filter(
				([model]) => seriesKey(model) === key,
			);
			return {
				key,
				model: key === OTHER_SERIES ? "Other models" : key,
				costUsd: members.reduce((sum, [, entry]) => sum + entry.costUsd, 0),
				tokens: members.reduce(
					(sum, [, entry]) => sum + processedTokens(entry.tokens),
					0,
				),
				calls: members.reduce((sum, [, entry]) => sum + entry.calls, 0),
				chats: new Set(members.flatMap(([, entry]) => [...entry.chats])).size,
			};
		})
		// "Other" only appears when something falls into it; a top model keeps
		// its slot (and colour) even in a range where it is idle.
		.filter((entry) => entry.key !== OTHER_SERIES || entry.calls > 0);
	if (series.length < seriesKeys.length)
		for (const period of periods) {
			period.cost.pop();
			period.tokens.pop();
		}
	const allCalls = inRange.flatMap((fact) => fact.calls);
	return {
		range,
		since: since.toISOString(),
		until: now.toISOString(),
		resolution,
		totals: {
			costUsd,
			allVerified: priced.length > 0 && priced.every((fact) => fact.verified),
			pricedRuns: priced.length,
			unpricedRuns: inRange.length - priced.length,
			runs: inRange.length,
			prompts: groupPrompts(inRange).length,
			chats: new Set(inRange.map((fact) => fact.sessionId)).size,
			calls: allCalls.length,
			tokens,
			processedTokens: processed,
			cacheSavingsUsd: priced.reduce((sum, fact) => sum + fact.savingsUsd, 0),
			cacheHitRate: cacheHitRate(tokens),
			split,
			efficiency: summarizeEfficiency(allCalls),
		},
		series,
		periods,
		models: [...models.entries()]
			.map(([model, entry]) => ({
				model,
				costUsd: entry.costUsd,
				tokens: processedTokens(entry.tokens),
				calls: entry.calls,
				unpricedCalls: entry.unpricedCalls,
				costShare: costUsd > 0 ? entry.costUsd / costUsd : 0,
				tokenShare:
					processed > 0 ? processedTokens(entry.tokens) / processed : 0,
				cacheHitRate: cacheHitRate(entry.tokens),
				split: entry.split,
			}))
			.sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens),
		killers: rankCostKillers(inRange),
		chats: rankChats(inRange),
		quality: {
			skippedRecords,
			inconsistentRuns: inRange.filter((fact) => fact.inconsistent).length,
			unpricedRuns: inRange.length - priced.length,
			aggregateOnlyRuns: inRange.filter((fact) => fact.aggregateOnly).length,
			estimatedRuns: priced.filter((fact) => !fact.verified).length,
			listRateRuns: priced.filter((fact) => fact.listRate).length,
			callsWithoutCacheReport: allCalls.filter((call) => !call.cacheReported)
				.length,
			callsWithoutCacheWriteReport: allCalls.filter(
				(call) => !call.cacheWriteReported,
			).length,
		},
	};
}

/** Every range at once. Series colours follow the model, not its rank in
 * the selected range: the top three models over 90 days keep their slots. */
export function summarizeUsageRanges(
	records: AuditRecord[],
	now: Date,
	prices: ModelPrice[] = [],
	skippedRecords = 0,
): {
	seriesModels: string[];
	ranges: Record<UsageRangeId, UsageRangeSummary>;
} {
	const horizon = rangePeriods("90d", now).since.getTime();
	const facts = records
		.filter((record) => Date.parse(record.startedAt) >= horizon - 3_600_000)
		.map((record) => usageRunFact(record, prices));
	const wide = summarizeUsageRange(facts, "90d", now);
	const seriesModels = wide.models
		.filter((model) => model.costUsd > 0 || model.tokens > 0)
		.slice(0, 3)
		.map((model) => model.model);
	return {
		seriesModels,
		ranges: Object.fromEntries(
			USAGE_RANGES.map((range) => [
				range,
				summarizeUsageRange(facts, range, now, seriesModels, skippedRecords),
			]),
		) as Record<UsageRangeId, UsageRangeSummary>,
	};
}

function snapshotNode(node: UsageNode): UsageSnapshotNode {
	return {
		id: node.id,
		label: node.label,
		description: node.description,
		tooltip: node.tooltip,
		icon: node.icon,
		actionable: node.command ? true : undefined,
		...(node.metrics ? { metrics: node.metrics } : {}),
		children: node.children?.map(snapshotNode),
	};
}

function auditFile(root: string, sessionId: string, runId: string): string {
	return join(
		root,
		`${createHash("sha256").update(`${sessionId}\0${runId}`).digest("hex")}.json`,
	);
}

function auditRecord(
	session: Session,
	run: SessionRun,
	prices: ModelPrice[],
	repository?: string,
): AuditRecord {
	const usage = run.usage as Usage;
	const calls = usage.calls ?? [];
	const promptMessage = session.messages?.find(
		(message) => message.role === "user" && message.runId === run.id,
	);
	const promptModel =
		typeof promptMessage?.metadata?.model === "string"
			? promptMessage.metadata.model
			: undefined;
	const callModels = [
		...new Set(
			calls
				.map((call) => call.model)
				.filter((model): model is string => Boolean(model)),
		),
	];
	const providerModel =
		usage.model ?? (callModels.length === 1 ? callModels[0] : undefined);
	const model = providerModel ?? promptModel ?? session.activeModel;
	const modelSource = providerModel
		? "provider"
		: promptModel
			? "prompt"
			: model
				? "chat-selection"
				: undefined;
	const ratedUsage = model ? { ...usage, model } : usage;
	const rates =
		calls.length > 1
			? null
			: modelPrice(
					model,
					prices,
					calls[0]?.serviceTier,
					run.startedAt,
					calls[0]?.inputTokens,
				);
	const preciseCost = estimateRunCost(ratedUsage, prices, run.startedAt);
	const estimatedCostUsd =
		preciseCost ?? estimateAggregateCost(ratedUsage, prices, run.startedAt);
	const costBasis =
		estimatedCostUsd === null
			? undefined
			: preciseCost === null
				? "aggregate"
				: "per-call";
	const pricedCalls = calls.length ? calls : [{ model }];
	// A Resume / "Retry with what was done" message continues the prompt it
	// resumed; it is not a prompt of its own.
	const prompt = promptMessage?.metadata?.resumeOf
		? undefined
		: promptMessage?.content;
	const callEstimates = calls.map((call) => {
		const callModel = call.model ?? model ?? "unknown";
		const rate = modelPrice(
			callModel,
			prices,
			call.serviceTier,
			run.startedAt,
			call.inputTokens,
		);
		const cost = rate
			? estimateRunCost(
					{
						inputTokens: call.inputTokens,
						outputTokens: call.outputTokens,
						modelCalls: 1,
						model: callModel,
						calls: [call],
					},
					prices,
					run.startedAt,
				)
			: null;
		return {
			model: callModel,
			serviceTier: normalizedTier(call.serviceTier),
			inputTokens: call.inputTokens,
			outputTokens: call.outputTokens,
			cachedInputTokens: call.cachedInputTokens,
			cacheWriteTokens: call.cacheWriteTokens,
			reasoningTokens: call.reasoningTokens,
			callId: call.callId,
			requestId: call.requestId,
			estimatedCostUsd: cost,
			priceSource: rate?.source ?? "No matching rate",
		};
	});
	return {
		version: 1,
		repository,
		sessionId: session.id,
		runId: run.id,
		title: session.title,
		...(prompt === undefined ? {} : { prompt }),
		startedAt: run.startedAt,
		completedAt: run.completedAt,
		status: run.status,
		model,
		selectedModel: promptModel,
		modelSource,
		usage,
		contextUsage: run.contextUsage,
		usageScope:
			"Main run, provider-reported subagent calls, and recorded title/rolling-summary calls. Standalone compaction and editor inline-completion calls are not yet included.",
		estimatedCostUsd,
		costBasis,
		callEstimates,
		priceSnapshot: estimatedCostUsd === null || !rates ? null : { ...rates },
		...(estimatedCostUsd === null
			? {}
			: {
					priceSnapshots: pricedCalls.flatMap((call) => {
						const callModel = call.model ?? model;
						const price = modelPrice(
							callModel,
							prices,
							"serviceTier" in call ? call.serviceTier : undefined,
							run.startedAt,
							"inputTokens" in call ? call.inputTokens : usage.inputTokens,
						);
						return price && callModel
							? [{ model: callModel, price: { ...price } }]
							: [];
					}),
				}),
		pricingNote:
			estimatedCostUsd === null
				? !model && (calls.length === 0 || !calls.every((call) => call.model))
					? "The provider did not report the model for every call; cost cannot be attributed reliably."
					: !calls.length && (usage.modelCalls ?? 0) > 1
						? "The provider reported aggregate tokens but not per-call usage; cache and long-context rates cannot be calculated reliably."
						: "No verified model rate or complete per-call usage; tokens remain in the audit."
				: `Uses Databricks model rate table. ${costBasis === "aggregate" ? "Aggregate tokens lack per-call cache and tier attribution. " : "Per-call provider-reported usage is used. "}Missing provider cache/tier details, discounts, credits, or other charges can change the billed amount. This is an estimate, not a bill.`,
	};
}

function callMetrics(call: UsageCallFact | undefined): {
	metrics?: UsageNodeMetrics;
} {
	return call ? { metrics: usageNodeMetrics([call]) } : {};
}

/** A turn's label: its prompt, or the earlier prompt it resumed. */
function runLabel(record: AuditRecord, earlier: AuditRecord[]): string {
	const prompt =
		record.prompt ?? earlier.find((item) => item.prompt !== undefined)?.prompt;
	const text = (prompt || "Prompt unavailable").replace(/\s+/g, " ");
	return `${record.prompt === undefined && prompt ? "Resumed: " : ""}${text}`.slice(
		0,
		64,
	);
}

export class UsageTree implements vscode.TreeDataProvider<UsageNode> {
	private readonly changed = new vscode.EventEmitter<UsageNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private nodes: UsageNode[] = [];
	private months: UsageMonthSummary[] = [];
	private ranges?: Record<UsageRangeId, UsageRangeSummary>;
	private seriesModels: string[] = [];
	private serverTotals: Partial<Record<UsageRangeId, number>> = {};
	private serverCloud: Partial<
		Record<UsageRangeId, { costUsd: number; runs: number }>
	> = {};
	private serverTotalsAt = 0;
	private issues: UsageNode[] = [];
	private state: UsageSnapshot["state"] = "loading";
	private lastError: string | undefined;
	private publishedSnapshot = "";
	private refreshSequence = 0;
	private refreshInFlight?: Promise<void>;
	private readonly auditRoot: string;
	private pricingCache?: { prices: ModelPrice[]; fetchedAt: number };
	private readonly taggedCallCache = new Map<
		string,
		{
			calls: Awaited<ReturnType<DaemonClient["getTaggedCalls"]>>["calls"];
			fetchedAt: number;
		}
	>();
	private readonly requestCostCache = new Map<
		string,
		{
			cost:
				| Awaited<ReturnType<DaemonClient["getRequestCosts"]>>["costs"][number]
				| null;
			fetchedAt: number;
		}
	>();

	constructor(
		private readonly daemon: DaemonClient,
		globalStoragePath: string,
		private readonly resolveDaemons?: (
			force: boolean,
		) => Promise<DaemonClient[]>,
	) {
		this.auditRoot = join(globalStoragePath, "usage-audit", "v1");
	}

	/** What the server counts for this person in each range, asked at most once
	 * a minute and never allowed to hold the page up. */
	private async refreshServerTotals(
		daemon: DaemonClient | undefined,
	): Promise<void> {
		if (
			!daemon?.getServerUsage ||
			// No server (artifacts.ts serverConfigured): nothing to ask.
			!vscode.workspace
				.getConfiguration("hitchquill.artifacts")
				.get<string>("serverUrl", "")
				.trim() ||
			Date.now() - this.serverTotalsAt < 60_000
		)
			return;
		this.serverTotalsAt = Date.now();
		const days: Record<UsageRangeId, number | undefined> = {
			"24h": 1,
			"7d": 7,
			"30d": 30,
			month: undefined,
			"90d": 90,
		};
		const next: Partial<Record<UsageRangeId, number>> = {};
		const cloud: Partial<
			Record<UsageRangeId, { costUsd: number; runs: number }>
		> = {};
		await Promise.all(
			USAGE_RANGES.map(async (range) => {
				try {
					const result = await withDeadline(
						daemon.getServerUsage(
							days[range] === undefined ? {} : { days: days[range] },
						),
						12_000,
					);
					if (result.available && typeof result.costUsd === "number") {
						next[range] = result.costUsd;
						if (typeof result.cloudCostUsd === "number")
							cloud[range] = {
								costUsd: result.cloudCostUsd,
								runs: result.cloudRuns ?? 0,
							};
					}
				} catch {
					// Signed out, offline or an older daemon: the line is simply absent.
				}
			}),
		);
		this.serverTotals = next;
		this.serverCloud = cloud;
	}

	refresh(forcePrices = false): Promise<void> {
		if (this.refreshInFlight)
			return forcePrices
				? this.refreshInFlight.then(() => this.refresh(true))
				: this.refreshInFlight;
		this.refreshInFlight = this.refreshImpl(forcePrices).finally(() => {
			this.refreshInFlight = undefined;
		});
		return this.refreshInFlight;
	}

	private async refreshImpl(forcePrices: boolean): Promise<void> {
		const sequence = ++this.refreshSequence;
		if (!this.nodes.length) {
			this.nodes = [
				{
					id: "loading",
					label: "Loading saved HitchQuill usage…",
					icon: "loading~spin",
				},
			];
			this.publishIfChanged();
		}
		try {
			await mkdir(this.auditRoot, { recursive: true, mode: 0o700 });
			if (this.nodes[0]?.id === "loading") {
				this.nodes = await this.savedAuditPreview();
				this.publishIfChanged();
			}
			const daemons = this.resolveDaemons
				? await withDeadline(this.resolveDaemons(forcePrices), 8_000)
				: [this.daemon];
			const queryDaemon = daemons[0];
			let pricingError: string | undefined;
			let prices = this.pricingCache?.prices ?? [];
			if (
				forcePrices ||
				!this.pricingCache ||
				Date.now() - this.pricingCache.fetchedAt > 30 * 60_000
			) {
				try {
					const warehouseId = vscode.workspace
						.getConfiguration("hitchquill.provider")
						.get<string>("databricksSqlWarehouseId", "")
						.trim();
					if (!warehouseId)
						throw new Error(
							"Set hitchquill.provider.databricksSqlWarehouseId to load Databricks model rates",
						);
					if (!queryDaemon)
						throw new Error("No HitchQuill repository daemon is available");
					const result = await withDeadline(
						queryDaemon.getModelPrices(warehouseId),
						SQL_LOOKUP_TIMEOUT_MS,
					);
					prices = result.prices.map((row) => ({
						...row,
						currency: "USD" as const,
						source: row.source || result.source,
					}));
					if (!prices.length)
						throw new Error("Databricks model rate tables returned no rates");
					this.pricingCache = { prices, fetchedAt: Date.now() };
				} catch (error) {
					pricingError = error instanceof Error ? error.message : String(error);
				}
			}
			// One record per request survives the automatic monthly UI rollover.
			// Global extension storage is shared by this user's HitchQuill repo windows.
			const sessions: Array<{ session: Session; repository?: string }> = [];
			let syncError: string | undefined;
			const pageSize = 100;
			for (const source of daemons) {
				try {
					if (source.listSessionSummaries && source.getSession) {
						// A full-session page fails as a unit when even one history file
						// exceeds the daemon's safe-read limit. Fetch each chat separately
						// so its neighbours still contribute to this month's usage.
						for (let offset = 0; ; offset += pageSize) {
							const page = await withDeadline(
								source.listSessionSummaries({ limit: pageSize, offset }),
								12_000,
							);
							for (let index = 0; index < page.length; index += 8) {
								await Promise.all(
									page.slice(index, index + 8).map(async ({ id }) => {
										try {
											const session = await withDeadline(
												source.getSession(id),
												12_000,
											);
											if (session)
												sessions.push({
													session,
													repository: source.workspaceRoot,
												});
										} catch (error) {
											const reason =
												error instanceof Error ? error.message : String(error);
											syncError = [
												syncError,
												`${source.workspaceRoot ?? "unknown repo"}: Chat ${id}: ${reason}`,
											]
												.filter(Boolean)
												.join("; ");
										}
									}),
								);
							}
							if (page.length < pageSize) break;
						}
					} else {
						// Compatibility with older daemon clients during an app update.
						for (let offset = 0; ; offset += pageSize) {
							const page = await withDeadline(
								source.listSessions({ limit: pageSize, offset }),
								12_000,
							);
							sessions.push(
								...page.map((session) => ({
									session,
									repository: source.workspaceRoot,
								})),
							);
							if (page.length < pageSize) break;
						}
					}
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					syncError = [
						syncError,
						`${source.workspaceRoot ?? "unknown repo"}: ${reason}`,
					]
						.filter(Boolean)
						.join("; ");
				}
			}
			// Chats that were deleted still spent what they spent: the daemon kept
			// each one's usage when it removed the chat, and it counts here.
			const present = new Set(sessions.map(({ session }) => session.id));
			for (const source of daemons) {
				try {
					const { entries } = await withDeadline(
						source.getUsageLedger(),
						8_000,
					);
					for (const entry of entries) {
						if (present.has(entry.session.id)) continue;
						present.add(entry.session.id);
						sessions.push({
							session: {
								...entry.session,
								messages: [],
								runs: entry.runs,
							} as unknown as Session,
							repository: source.workspaceRoot,
						});
					}
				} catch {
					// An older daemon has no ledger; its audit records still count.
				}
			}
			for (const { session, repository } of sessions)
				for (const run of session.runs) {
					if (
						!run.usage ||
						!["completed", "cancelled", "failed", "interrupted"].includes(
							run.status,
						)
					)
						continue;
					const path = auditFile(this.auditRoot, session.id, run.id);
					const snapshot = auditRecord(session, run, prices, repository);
					try {
						await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`, {
							flag: "wx",
							mode: 0o600,
						});
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
						const previous = JSON.parse(
							await readFile(path, "utf8"),
						) as AuditRecord;
						// Background subagents may finish after the parent run. Reconcile
						// their later provider usage without losing this request's audit.
						const usageChanged =
							JSON.stringify(previous.usage) !== JSON.stringify(snapshot.usage);
						const promptAdded =
							previous.prompt === undefined && snapshot.prompt !== undefined;
						const repositoryAdded =
							!previous.repository && Boolean(snapshot.repository);
						const selectedModelAdded =
							!previous.selectedModel && Boolean(snapshot.selectedModel);
						const hasExactCosts = previous.callEstimates?.some((call) =>
							call.priceSource.includes("inference_costs_v3"),
						);
						// Rates failed to load (an expired sign-in, say): the snapshot
						// has no price, and must not replace the price already saved.
						// Right after a reload this pass ran before the guard below and
						// erased every saved price again.
						const keepPricing =
							hasExactCosts ||
							(Boolean(pricingError) && previous.estimatedCostUsd !== null);
						const pricingChanged =
							keepPricing && !usageChanged
								? false
								: previous.estimatedCostUsd !== snapshot.estimatedCostUsd ||
									previous.model !== snapshot.model ||
									previous.modelSource !== snapshot.modelSource ||
									previous.costBasis !== snapshot.costBasis ||
									previous.pricingNote !== snapshot.pricingNote;
						const scopeChanged =
							previous.usageScope === undefined ||
							(Boolean(run.auxiliaryUsages?.length) &&
								previous.usageScope !== snapshot.usageScope);
						if (
							usageChanged ||
							promptAdded ||
							repositoryAdded ||
							selectedModelAdded ||
							pricingChanged ||
							scopeChanged
						) {
							const updated = usageChanged
								? { ...snapshot, prompt: snapshot.prompt ?? previous.prompt }
								: {
										...previous,
										prompt: snapshot.prompt ?? previous.prompt,
										repository: snapshot.repository ?? previous.repository,
										selectedModel:
											snapshot.selectedModel ?? previous.selectedModel,
										model: keepPricing ? previous.model : snapshot.model,
										modelSource: keepPricing
											? previous.modelSource
											: snapshot.modelSource,
										estimatedCostUsd: keepPricing
											? previous.estimatedCostUsd
											: snapshot.estimatedCostUsd,
										costBasis: keepPricing
											? previous.costBasis
											: snapshot.costBasis,
										priceSnapshot: keepPricing
											? previous.priceSnapshot
											: snapshot.priceSnapshot,
										priceSnapshots: keepPricing
											? previous.priceSnapshots
											: snapshot.priceSnapshots,
										pricingNote: keepPricing
											? previous.pricingNote
											: snapshot.pricingNote,
										usageScope:
											(run.auxiliaryUsages?.length
												? snapshot.usageScope
												: previous.usageScope) ??
											"Main-run usage only for older records; historical subagent calls cannot be reconstructed.",
									};
							const temp = `${path}.${randomUUID()}.tmp`;
							await writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, {
								flag: "wx",
								mode: 0o600,
							});
							await rename(temp, path);
						}
					}
				}
			const records: Array<{ record: AuditRecord; path: string }> = [];
			let skippedRecords = 0;
			for (const name of await readdir(this.auditRoot)) {
				if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
				const path = join(this.auditRoot, name);
				try {
					const record = JSON.parse(
						await readFile(path, "utf8"),
					) as AuditRecord;
					if (record.version === 1 && record.runId && record.usage) {
						// A saved exact cost must survive a temporary warehouse failure
						// or a subsequent rate-table refresh.
						if (
							!usesPublicRate(record) &&
							record.callEstimates?.some((call) =>
								call.priceSource.includes("inference_costs_v3"),
							)
						) {
							records.push({ record, path });
							continue;
						}
						// A warehouse timeout must not replace a verified Databricks
						// rate snapshot; legacy public estimates must be cleared.
						// Rates did not load: keep every price already saved, even a
						// public-list fallback. Repricing without rates would erase it
						// (this wiped 409 priced runs when a sign-in expired).
						if (pricingError && record.estimatedCostUsd !== null) {
							records.push({ record, path });
							continue;
						}
						// Keep an already-audited Databricks rate snapshot stable when
						// current rates change or the warehouse is temporarily offline.
						if (
							!usesPublicRate(record) &&
							record.priceSnapshot !== null &&
							undatedRate(record.priceSnapshot)
						) {
							records.push({ record, path });
							continue;
						}
						const ratedUsage = {
							...record.usage,
							model: record.model ?? record.usage.model,
						};
						const precise = estimateRunCost(
							ratedUsage,
							prices,
							record.startedAt,
						);
						const estimatedCostUsd =
							precise ??
							estimateAggregateCost(ratedUsage, prices, record.startedAt);
						const costBasis =
							estimatedCostUsd === null
								? undefined
								: precise === null
									? ("aggregate" as const)
									: ("per-call" as const);
						const rate = modelPrice(
							ratedUsage.model,
							prices,
							undefined,
							record.startedAt,
							ratedUsage.inputTokens,
						);
						const calls = record.usage.calls ?? [];
						const callEstimates = calls.map((call, index) => {
							const old = record.callEstimates?.[index];
							if (old?.priceSource.includes("inference_costs_v3")) return old;
							const callModel = call.model ?? ratedUsage.model ?? "unknown";
							const callRate = modelPrice(
								callModel,
								prices,
								call.serviceTier,
								record.startedAt,
								call.inputTokens,
							);
							return {
								model: callModel,
								serviceTier: normalizedTier(call.serviceTier),
								inputTokens: call.inputTokens,
								outputTokens: call.outputTokens,
								cachedInputTokens: call.cachedInputTokens,
								cacheWriteTokens: call.cacheWriteTokens,
								reasoningTokens: call.reasoningTokens,
								callId: call.callId,
								requestId: call.requestId,
								gatewayRequestId: old?.gatewayRequestId,
								estimatedCostUsd: callRate
									? estimateRunCost(
											{
												...ratedUsage,
												inputTokens: call.inputTokens,
												outputTokens: call.outputTokens,
												modelCalls: 1,
												calls: [call],
											},
											prices,
											record.startedAt,
										)
									: null,
								priceSource: callRate?.source ?? "No matching Databricks rate",
							};
						});
						const exactCalls = callEstimates.filter((call) =>
							call.priceSource.includes("inference_costs_v3"),
						).length;
						const complete =
							callEstimates.length > 0 &&
							callEstimates.every((call) => call.estimatedCostUsd !== null);
						const repricedCost = exactCalls
							? complete
								? callEstimates.reduce(
										(sum, call) => sum + (call.estimatedCostUsd ?? 0),
										0,
									)
								: null
							: estimatedCostUsd;
						const updated: AuditRecord = {
							...record,
							estimatedCostUsd: repricedCost,
							costBasis: exactCalls
								? exactCalls === callEstimates.length && complete
									? "internal-cost"
									: "mixed"
								: costBasis,
							callEstimates,
							priceSnapshot: estimatedCostUsd === null ? null : rate,
							priceSnapshots:
								estimatedCostUsd === null
									? undefined
									: [
											...new Set(
												(record.usage.calls?.length
													? record.usage.calls
													: [{ model: ratedUsage.model }]
												)
													.map((call) => call.model ?? ratedUsage.model)
													.filter((model): model is string => Boolean(model)),
											),
										].flatMap((model) => {
											const price = modelPrice(
												model,
												prices,
												undefined,
												record.startedAt,
												ratedUsage.inputTokens,
											);
											return price ? [{ model, price }] : [];
										}),
							pricingNote: exactCalls
								? complete
									? "Exact Databricks request costs preserved; remaining calls use dated Databricks model-rate estimates. Not a billed charge."
									: "Exact Databricks request costs preserved; some calls lack a verified Databricks rate and the run total remains unpriced."
								: repricedCost === null
									? pricingError
										? `Databricks rates unavailable: ${pricingError}. No verified rate or complete usage breakdown.`
										: "No matching model/tier rate or complete usage breakdown; tokens remain in the audit."
									: costBasis === "aggregate"
										? "Databricks model rate used. Aggregate estimate; cache and per-call tiers are unknown. Not a billed charge."
										: "Databricks model rate used. Per-call estimate; unreported usage buckets, discounts and credits may be missing. Not a billed charge.",
						};
						if (
							record.estimatedCostUsd !== updated.estimatedCostUsd ||
							record.pricingNote !== updated.pricingNote ||
							record.priceSnapshot?.source !== updated.priceSnapshot?.source ||
							JSON.stringify(record.callEstimates) !==
								JSON.stringify(updated.callEstimates) ||
							JSON.stringify(record.priceSnapshots) !==
								JSON.stringify(updated.priceSnapshots)
						) {
							const temp = `${path}.${randomUUID()}.tmp`;
							await writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, {
								flag: "wx",
								mode: 0o600,
							});
							await rename(temp, path);
						}
						records.push({ record: updated, path });
					} else skippedRecords++;
				} catch {
					// Preserve a damaged audit file for manual recovery.
					skippedRecords++;
				}
			}
			let lookupError: string | undefined;
			const recentRecords = records.filter(
				({ record }) =>
					Date.parse(record.startedAt) >= Date.now() - 35 * 24 * 60 * 60_000,
			);
			// Resolve Databricks gateway IDs through HitchQuill's exact call tag even
			// when a provider-style req_ ID was reported. The two IDs need not be
			// equal, and only the gateway ID can be joined reliably to Databricks
			// cost rows. An ambiguous call tag is deliberately ignored.
			const taggedCallIds = [
				...new Set(
					recentRecords.flatMap(({ record }) =>
						(record.usage.calls ?? []).flatMap((call, index) =>
							call.callId &&
							!record.callEstimates?.[index]?.gatewayRequestId &&
							!record.callEstimates?.[index]?.priceSource.includes(
								"inference_costs_v3",
							)
								? [call.callId]
								: [],
						),
					),
				),
			];
			if (taggedCallIds.length) {
				try {
					const warehouseId = vscode.workspace
						.getConfiguration("hitchquill.provider")
						.get<string>("databricksSqlWarehouseId", "")
						.trim();
					if (warehouseId) {
						const tagged = new Map<
							string,
							Awaited<ReturnType<DaemonClient["getTaggedCalls"]>>["calls"]
						>();
						const pending = taggedCallIds.filter(
							(id) =>
								!this.taggedCallCache.has(id) ||
								Date.now() - this.taggedCallCache.get(id)!.fetchedAt >
									2 * 60_000,
						);
						if (!queryDaemon)
							throw new Error("No HitchQuill repository daemon is available");
						let failedBatches = 0;
						let firstFailure: string | undefined;
						for (let offset = 0; offset < pending.length; offset += 1000) {
							const batches = [
								pending.slice(offset, offset + 500),
								pending.slice(offset + 500, offset + 1000),
							].filter((batch) => batch.length);
							const outcomes = await Promise.allSettled(
								batches.map((batch) =>
									withDeadline(
										queryDaemon.getTaggedCalls(warehouseId, batch),
										SQL_LOOKUP_TIMEOUT_MS,
									),
								),
							);
							for (const [index, outcome] of outcomes.entries()) {
								if (outcome.status === "rejected") {
									failedBatches++;
									firstFailure ??= String(outcome.reason);
									continue;
								}
								for (const id of batches[index] ?? [])
									this.taggedCallCache.set(id, {
										calls: outcome.value.calls.filter(
											(call) => call.callId === id,
										),
										fetchedAt: Date.now(),
									});
							}
						}
						if (failedBatches)
							lookupError = `${failedBatches} tagged-usage query batches failed (${firstFailure}); matched calls were retained`;
						for (const id of taggedCallIds)
							tagged.set(id, this.taggedCallCache.get(id)?.calls ?? []);
						for (const item of recentRecords) {
							let changed = false;
							const estimates = [...(item.record.callEstimates ?? [])];
							const calls = item.record.usage.calls?.map((call, index) => {
								const matches = call.callId
									? (tagged.get(call.callId) ?? [])
									: [];
								if (new Set(matches.map((match) => match.requestId)).size !== 1)
									return call;
								const match = matches[0];
								if (estimates[index]) {
									const enrichedEstimate = {
										...estimates[index],
										gatewayRequestId: match.requestId,
									};
									if (
										JSON.stringify(enrichedEstimate) !==
										JSON.stringify(estimates[index])
									)
										changed = true;
									estimates[index] = enrichedEstimate;
								}
								const enriched = {
									...call,
									requestId: call.requestId ?? match.requestId,
									model: call.model ?? (match.model || undefined),
									serviceTier:
										call.serviceTier ?? (match.serviceTier || undefined),
									cachedInputTokens:
										call.cachedInputTokens ?? match.cachedInputTokens,
									cacheWriteTokens:
										call.cacheWriteTokens ?? match.cacheWriteTokens,
									reasoningTokens:
										call.reasoningTokens ?? match.reasoningTokens,
								};
								if (JSON.stringify(enriched) !== JSON.stringify(call))
									changed = true;
								return enriched;
							});
							if (!changed || !calls) continue;
							item.record = {
								...item.record,
								usage: { ...item.record.usage, calls },
								callEstimates: estimates,
							};
							const temp = `${item.path}.${randomUUID()}.tmp`;
							await writeFile(
								temp,
								`${JSON.stringify(item.record, null, 2)}\n`,
								{ flag: "wx", mode: 0o600 },
							);
							await rename(temp, item.path);
						}
					}
				} catch (error) {
					lookupError = `Tagged usage lookup unavailable: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			// Reconcile exact IDs captured either from a tagged gateway row or a
			// provider response. Never sum shared-endpoint traffic into this audit.
			// The internal table can lag the run.
			const requestIds = [
				...new Set(
					recentRecords.flatMap(({ record }) =>
						(record.usage.calls ?? []).flatMap((call, index) =>
							(record.callEstimates?.[index]?.gatewayRequestId ??
								call.requestId) &&
							!record.callEstimates?.[index]?.priceSource.includes(
								"inference_costs_v3",
							)
								? [
										record.callEstimates?.[index]?.gatewayRequestId ??
											call.requestId ??
											"",
									]
								: [],
						),
					),
				),
			];
			if (requestIds.length) {
				try {
					const warehouseId = vscode.workspace
						.getConfiguration("hitchquill.provider")
						.get<string>("databricksSqlWarehouseId", "")
						.trim();
					if (warehouseId) {
						const costs = new Map<
							string,
							Awaited<
								ReturnType<DaemonClient["getRequestCosts"]>
							>["costs"][number]
						>();
						const pending = requestIds.filter(
							(id) =>
								!this.requestCostCache.has(id) ||
								Date.now() - this.requestCostCache.get(id)!.fetchedAt >
									2 * 60_000,
						);
						if (!queryDaemon)
							throw new Error("No HitchQuill repository daemon is available");
						const batches: string[][] = [];
						for (let offset = 0; offset < pending.length; offset += 500)
							batches.push(pending.slice(offset, offset + 500));
						let failedBatches = 0;
						let firstFailure: string | undefined;
						for (let offset = 0; offset < batches.length; offset += 2) {
							const pair = batches.slice(offset, offset + 2);
							const outcomes = await Promise.allSettled(
								pair.map((batch) =>
									withDeadline(
										queryDaemon.getRequestCosts(warehouseId, batch),
										SQL_LOOKUP_TIMEOUT_MS,
									),
								),
							);
							for (const [index, outcome] of outcomes.entries()) {
								if (outcome.status === "rejected") {
									failedBatches++;
									firstFailure ??= String(outcome.reason);
									continue;
								}
								for (const id of pair[index] ?? [])
									this.requestCostCache.set(id, {
										cost:
											outcome.value.costs.find(
												(cost) => cost.requestId === id,
											) ?? null,
										fetchedAt: Date.now(),
									});
							}
						}
						if (failedBatches)
							lookupError = `${failedBatches} of ${batches.length} exact-cost query batches failed (${firstFailure}); matched costs were retained`;
						for (const id of requestIds) {
							const cost = this.requestCostCache.get(id)?.cost;
							if (cost) costs.set(id, cost);
						}
						for (const item of recentRecords) {
							const calls = item.record.usage.calls ?? [];
							if (
								!calls.some((call, index) =>
									costs.has(
										item.record.callEstimates?.[index]?.gatewayRequestId ??
											call.requestId ??
											"",
									),
								)
							)
								continue;
							const estimates = calls.map((call, index) => {
								const existing = item.record.callEstimates?.[index];
								const exactRequestId =
									existing?.gatewayRequestId ?? call.requestId;
								const internal = exactRequestId
									? costs.get(exactRequestId)
									: undefined;
								const rate = modelPrice(
									call.model ?? item.record.model,
									prices,
									call.serviceTier,
									item.record.startedAt,
									call.inputTokens,
								);
								const preserved = existing?.priceSource.includes(
									"inference_costs_v3",
								)
									? existing
									: undefined;
								return {
									model: call.model ?? item.record.model ?? "unknown",
									serviceTier: normalizedTier(call.serviceTier),
									inputTokens: call.inputTokens,
									outputTokens: call.outputTokens,
									cachedInputTokens:
										call.cachedInputTokens ?? internal?.cachedInputTokens,
									cacheWriteTokens:
										call.cacheWriteTokens ?? internal?.cacheWriteTokens,
									reasoningTokens: call.reasoningTokens,
									callId: call.callId,
									requestId: call.requestId,
									gatewayRequestId: existing?.gatewayRequestId,
									estimatedCostUsd:
										internal?.costUsd ??
										preserved?.estimatedCostUsd ??
										(rate
											? estimateRunCost(
													{
														...item.record.usage,
														inputTokens: call.inputTokens,
														outputTokens: call.outputTokens,
														modelCalls: 1,
														calls: [call],
													},
													prices,
													item.record.startedAt,
												)
											: null),
									priceSource: internal
										? "Databricks inference_costs_v3 (internal calculated cost)"
										: (preserved?.priceSource ??
											rate?.source ??
											"No matching rate"),
								};
							});
							const complete = estimates.every(
								(estimate) => estimate.estimatedCostUsd !== null,
							);
							const exactCalls = estimates.filter((estimate) =>
								estimate.priceSource.includes("inference_costs_v3"),
							).length;
							const updated: AuditRecord = {
								...item.record,
								callEstimates: estimates,
								estimatedCostUsd: complete
									? estimates.reduce(
											(sum, estimate) => sum + (estimate.estimatedCostUsd ?? 0),
											0,
										)
									: null,
								costBasis:
									complete && exactCalls === estimates.length
										? "internal-cost"
										: exactCalls > 0
											? "mixed"
											: item.record.costBasis,
								pricingNote:
									"Exact HitchQuill request IDs matched against Databricks inference_costs_v3 where available. Other calls use Databricks model-rate estimates when available; unmatched calls remain unpriced. Internal calculated costs are not an invoice; discounts and credits may differ.",
							};
							if (JSON.stringify(updated) !== JSON.stringify(item.record)) {
								const temp = `${item.path}.${randomUUID()}.tmp`;
								await writeFile(temp, `${JSON.stringify(updated, null, 2)}\n`, {
									flag: "wx",
									mode: 0o600,
								});
								await rename(temp, item.path);
								item.record = updated;
							}
						}
					}
				} catch (error) {
					lookupError = `Exact-request cost lookup unavailable: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			if (sequence !== this.refreshSequence) return;
			const currentMonth = monthKey(new Date().toISOString());
			const facts = new Map(
				records.map(({ record }) => [record, usageRunFact(record, prices)]),
			);
			const metricsFor = (group: Array<{ record: AuditRecord }>) =>
				usageNodeMetrics(
					group.map(({ record }) => facts.get(record) ?? usageRunFact(record)),
				);
			const byMonth = new Map<string, typeof records>();
			for (const item of records) {
				const key = monthKey(item.record.startedAt);
				const group = byMonth.get(key) ?? [];
				group.push(item);
				byMonth.set(key, group);
			}
			if (!byMonth.has(currentMonth)) byMonth.set(currentMonth, []);
			const pendingCostRuns = (byMonth.get(currentMonth) ?? []).filter(
				({ record }) => databricksCost(record) === null,
			).length;
			this.nodes = [
				...(lookupError
					? [
							{
								id: "cost-lookup-error",
								label: "Request-cost lookup unavailable",
								description: "Exact matching will retry on refresh",
								tooltip: `${lookupError}. Unmatched calls remain pending rather than being included in displayed USD.`,
								icon: "warning",
							},
						]
					: []),
				...(pricingError
					? [
							{
								id: "pricing-error",
								label: "Databricks rate lookup unavailable",
								description: "Some estimates may be missing",
								tooltip: pricingError,
								icon: "warning",
							},
						]
					: []),
				...(pendingCostRuns
					? [
							{
								id: "pending-costs",
								label: "Costs not yet verified",
								description: `${pendingCostRuns} current-month runs lack matched Databricks costs`,
								tooltip:
									"Unmatched calls use marked Databricks model-rate estimates when available. These estimates are not verified Databricks spend; refresh after request-cost tables catch up.",
								icon: "warning",
							},
						]
					: []),
				...(syncError
					? [
							{
								id: "sync-error",
								label: "Some chat usage is missing",
								description: "See tooltip for affected chats",
								tooltip: `Some chats could not be counted; displayed totals are incomplete. Saved audit records remain available. ${syncError}`,
								icon: "warning",
							},
						]
					: []),
				{
					id: "about",
					label: "How pricing works",
					description: "Matched Databricks costs or rate estimates",
					icon: "info",
					tooltip:
						"USD uses matched Databricks request costs where available, then dated Databricks model rates. Some older audit records may retain a marked public-list fallback until repriced. Estimates are not invoiced Databricks spend. Unpriced calls are flagged; discounts and credits can change the final bill. Audit records retain each call's rate source.",
				},
				...Array.from(byMonth.entries())
					.sort(([a], [b]) => b.localeCompare(a))
					.map(([month, items]) => {
						items.sort(
							(a, b) =>
								startedMs(b.record) - startedMs(a.record) ||
								b.record.runId.localeCompare(a.record.runId),
						);
						const monthCost = costSummary(items.map(({ record }) => record));
						const input = items.reduce(
							(sum, { record }) => sum + record.usage.inputTokens,
							0,
						);
						const output = items.reduce(
							(sum, { record }) => sum + record.usage.outputTokens,
							0,
						);
						const byRepository = new Map<string, typeof items>();
						for (const item of items) {
							const repository =
								item.record.repository ?? "Unknown repository (older audit)";
							const group = byRepository.get(repository) ?? [];
							group.push(item);
							byRepository.set(repository, group);
						}
						return {
							id: `month:${month}`,
							label: month === currentMonth ? `This month · ${month}` : month,
							description: `${syncError ? "partial · " : ""}${costDescription(monthCost)} · ${compactTokens(input + output)} processed tokens`,
							tooltip: `${input.toLocaleString()} input · ${output.toLocaleString()} output tokens processed across model calls, including repeated history and cache reads. This is not the context-window size. ${monthCost.verified} of ${items.length} runs match internal Databricks request costs; ${monthCost.priced - monthCost.verified} have estimates. ${monthCost.pending} runs remain unpriced. ${monthCost.listRate ? `${monthCost.listRate} runs are priced at public list rates because no Databricks rate covered them. ` : ""}${items.some(({ record }) => usesPublicRate(record)) ? "Some older estimates use a marked public-list fallback. " : ""}${syncError ? "Live chat sync is incomplete. " : ""}This month runs from the 1st to the last day in this computer's time zone (${Intl.DateTimeFormat().resolvedOptions().timeZone}); the workspace's usage page counts days in UTC, so runs near midnight at a month's edge can land in different months. Estimates are not Databricks billed spend; internal costs are not a final invoice and may differ after discounts or credits.`,
							icon: "calendar",
							metrics: metricsFor(items),
							children: Array.from(byRepository.entries()).map(
								([repository, repoItems]) => {
									const byChat = new Map<string, typeof items>();
									for (const item of repoItems) {
										const chat = byChat.get(item.record.sessionId) ?? [];
										chat.push(item);
										byChat.set(item.record.sessionId, chat);
									}
									const repoCost = costSummary(
										repoItems.map(({ record }) => record),
									);
									const repoTokens = repoItems.reduce(
										(sum, item) =>
											sum +
											item.record.usage.inputTokens +
											item.record.usage.outputTokens,
										0,
									);
									return {
										id: `repository:${month}:${repository}`,
										label:
											repository === "Unknown repository (older audit)"
												? repository
												: (repository.split(/[\\/]/).filter(Boolean).at(-1) ??
													repository),
										description: `${costDescription(repoCost)} | ${compactTokens(repoTokens)} tokens`,
										tooltip: repository,
										icon: "repo",
										metrics: metricsFor(repoItems),
										children: Array.from(byChat.entries())
											.sort(
												([, a], [, b]) =>
													startedMs(b[0]?.record ?? { startedAt: "" }) -
													startedMs(a[0]?.record ?? { startedAt: "" }),
											)
											.map(([sessionId, requests]) => {
												const chatCost = costSummary(
													requests.map(({ record }) => record),
												);
												// The chat panel shows the whole chat; this list shows the
												// month. Say so when the chat has runs outside this month.
												const chatAllTime = costSummary(
													records
														.filter(
															({ record }) => record.sessionId === sessionId,
														)
														.map(({ record }) => record),
												);
												const otherMonths =
													Math.round(chatAllTime.amount * 1e6) >
													Math.round(chatCost.amount * 1e6)
														? ` This chat has cost ${usd(chatAllTime.amount)} across all months, which is what its chat panel shows; only this month's share is counted here.`
														: "";
												const chatTokens = requests.reduce(
													(sum, { record }) =>
														sum +
														record.usage.inputTokens +
														record.usage.outputTokens,
													0,
												);
												const chatTitle =
													requests.find(({ record }) => record.title)?.record
														.title || "Untitled chat";
												return {
													id: `chat:${month}:${sessionId}`,
													label: chatTitle.replace(/\s+/g, " ").slice(0, 70),
													description: `${costDescription(chatCost)} | ${compactTokens(chatTokens)} tokens`,
													tooltip: `${requests.length} prompts this month · ${chatTokens.toLocaleString()} tokens. ${chatCost.verified} runs use matched Databricks request costs; ${chatCost.priced - chatCost.verified} use rate estimates; ${chatCost.pending} are unpriced.${chatCost.listRate ? ` ${chatCost.listRate} use public list rates because no Databricks rate covered them.` : ""}${requests.some(({ record }) => usesPublicRate(record)) ? " Some calls use public-list fallback rates, not Databricks contract prices." : ""}${otherMonths} Internal cost is not a final invoice.`,
													icon: "comment-discussion",
													metrics: metricsFor(requests),
													children: requests.map(({ record, path }, index) => ({
														id: `run:${record.sessionId}:${record.runId}`,
														label: runLabel(
															record,
															requests
																.slice(index + 1)
																.map((item) => item.record),
														),
														metrics: metricsFor([{ record }]),
														description: `${runTime(record)} · ${costDescription(costSummary([record]))} | ${compactTokens(record.usage.inputTokens + record.usage.outputTokens)} tokens`,
														tooltip: `${record.prompt || "Prompt unavailable"}\n${new Date(record.startedAt).toLocaleString()}\nSelected: ${record.selectedModel ?? "not recorded"} · Calls: ${record.model ?? "model not recorded"}\n${record.usage.inputTokens.toLocaleString()} input · ${record.usage.outputTokens.toLocaleString()} output · ${record.usage.modelCalls ?? "?"} calls\n${record.usageScope ?? "Main-run usage only for older records."}\n${record.pricingNote}\n${path}`,
														icon: "symbol-method",
														children: [
															{
																id: `tokens:${record.runId}`,
																label: "Token breakdown",
																description: `${record.usage.inputTokens.toLocaleString()} in · ${record.usage.outputTokens.toLocaleString()} out`,
																icon: "symbol-number",
															},
															...(record.contextUsage
																? [
																		{
																			id: `context:${record.runId}`,
																			label: "Starting context estimate",
																			description: `${record.contextUsage.estimatedInputTokens.toLocaleString()} tokens`,
																			tooltip: `${record.contextUsage.historyUserTokens ?? 0} user · ${record.contextUsage.historyAssistantTokens ?? 0} assistant · ${record.contextUsage.historyToolTokens ?? 0} tool · ${record.contextUsage.attachmentTokens} attachments. Estimated before model calls; excludes system instructions and later tool rounds.`,
																			icon: "list-tree",
																		} satisfies UsageNode,
																	]
																: []),
															...(record.usage.cachedInputTokens !== undefined
																? [
																		{
																			id: `cache:${record.runId}`,
																			label: "Prompt cache",
																			description: `${record.usage.inputTokens ? Math.round((record.usage.cachedInputTokens / record.usage.inputTokens) * 100) : 0}% read from cache`,
																			tooltip: `${record.usage.cachedInputTokens.toLocaleString()} cache-read · ${(record.usage.cacheWriteTokens ?? 0).toLocaleString()} cache-write · ${record.usage.inputTokens.toLocaleString()} total input tokens. Provider-reported values; a low rate can also reflect new context or an expired cache.`,
																			icon: "database",
																		} satisfies UsageNode,
																	]
																: []),
															{
																id: `model:${record.runId}`,
																label: "Model calls",
																description: `${record.usage.modelCalls ?? "?"} · ${record.model ?? "unknown call model"}${record.selectedModel && record.selectedModel !== record.model ? ` (selected ${record.selectedModel})` : ""}${record.callEstimates?.length ? (record.callEstimates.some((call) => call.priceSource.startsWith("OpenAI public")) ? " · public-list fallback" : "") : record.priceSnapshot?.source.startsWith("OpenAI public") ? " · public-list fallback" : ""}`,
																tooltip: `${record.model ?? "Unknown model"}\n${record.priceSnapshots?.map(({ model, price }) => `${model}: ${price.source}`).join("\n") || record.priceSnapshot?.source || "No rate snapshot"}\n${record.pricingNote}`,
																icon: "server-process",
															},
															{
																id: `price:${record.runId}`,
																label: "Cost basis",
																description:
																	databricksCost(record) !== null
																		? "All calls matched to Databricks"
																		: record.costBasis === "aggregate"
																			? "Rough aggregate estimate"
																			: record.estimatedCostUsd === null
																				? "Unpriced"
																				: "Unverified per-call estimate",
																tooltip: record.pricingNote,
																icon: "info",
															},
															...(record.callEstimates ?? []).map(
																(call, index) => ({
																	id: `call:${record.runId}:${index}`,
																	...callMetrics(
																		facts.get(record)?.calls[index],
																	),
																	label: `Call ${index + 1} · ${call.model}`,
																	description: `${call.estimatedCostUsd === null ? "cost unavailable" : `${call.priceSource.includes("inference_costs_v3") ? "" : "~"}${usd(call.estimatedCostUsd)} ${call.priceSource.includes("inference_costs_v3") ? "Databricks-matched" : "estimated"}`} | ${compactTokens(call.inputTokens + call.outputTokens)} tokens`,
																	tooltip: `${call.priceSource}\nTier: ${call.serviceTier}\n${call.inputTokens.toLocaleString()} input · ${call.outputTokens.toLocaleString()} output · ${call.cachedInputTokens ?? "unreported"} cache-read · ${call.cacheWriteTokens ?? "unreported"} cache-write · ${call.reasoningTokens ?? "unreported"} reasoning\n${call.requestId ? `Request ID: ${call.requestId}` : "Provider request ID not reported"}`,
																	icon: "symbol-number",
																}),
															),
															{
																id: `audit:${record.runId}`,
																label: "Open audit record",
																description: new Date(
																	record.startedAt,
																).toLocaleString(),
																icon: "json",
																command: {
																	command: "vscode.open",
																	title: "Open request usage audit",
																	arguments: [vscode.Uri.file(path)],
																},
															},
														],
													})),
												} satisfies UsageNode;
											}),
									} satisfies UsageNode;
								},
							),
						} satisfies UsageNode;
					}),
				{
					id: "audit-location",
					label: "Audit files",
					tooltip:
						"One JSON file per recorded HitchQuill request, updated if later subagent usage arrives. Files remain after each monthly UI rollover.",
					icon: "folder",
					command: {
						command: "revealFileInOS",
						title: "Show HitchQuill usage audit files",
						arguments: [vscode.Uri.file(this.auditRoot)],
					},
				},
			];
			this.nodes.push(...(await this.deferredBatchNodes()));
			const monthNodes = this.nodes.filter((node) =>
				node.id.startsWith("month:"),
			);
			const issueNodes = this.nodes.filter((node) =>
				[
					"cost-lookup-error",
					"pricing-error",
					"pending-costs",
					"sync-error",
				].includes(node.id),
			);
			const detailNodes = this.nodes.filter(
				(node) => !node.id.startsWith("month:") && !issueNodes.includes(node),
			);
			this.nodes = [
				...monthNodes,
				{
					id: "pricing-details",
					label: "Pricing & data quality",
					description: issueNodes.length
						? `${issueNodes.length} item${issueNodes.length === 1 ? "" : "s"} to review`
						: "Databricks sources",
					tooltip:
						"Expand for cost sources, unmatched requests, chat-sync issues, and audit files. These rows explain the totals; they do not change usage or pricing.",
					icon: issueNodes.length ? "warning" : "info",
					children: [
						...detailNodes.filter((node) => node.id === "about"),
						...issueNodes,
						...detailNodes.filter((node) => node.id !== "about"),
					],
				},
			];
			this.months = summarizeUsageMonths(
				records.map(({ record }) => record),
				currentMonth,
				Boolean(syncError),
			);
			({ ranges: this.ranges, seriesModels: this.seriesModels } =
				summarizeUsageRanges(
					records.map(({ record }) => record),
					new Date(),
					prices,
					skippedRecords,
				));
			await this.refreshServerTotals(queryDaemon);
			this.issues = issueNodes;
			this.state = "ready";
			this.lastError = undefined;
			if (records.length === 0)
				this.nodes.push({
					id: "empty",
					label: "No provider-reported HitchQuill usage recorded yet",
					icon: "info",
				});
		} catch (error) {
			if (sequence !== this.refreshSequence) return;
			const reason = error instanceof Error ? error.message : String(error);
			this.state = "error";
			this.lastError = reason;
			this.nodes = [
				{
					id: "error",
					label: "HitchQuill usage unavailable",
					description: reason.slice(0, 100),
					tooltip: reason,
					icon: "warning",
				},
			];
		}
		this.publishIfChanged();
	}

	private async deferredBatchNodes(): Promise<UsageNode[]> {
		const roots = vscode.workspace.workspaceFolders ?? [];
		const batches: UsageNode[] = [];
		for (const folder of roots) {
			const root = join(folder.uri.fsPath, ".hitchquill", "batches");
			let names: string[];
			try {
				names = await readdir(root);
			} catch {
				continue;
			}
			for (const name of names.filter((value) =>
				/^batch_[a-zA-Z0-9_-]+\.json$/.test(value),
			)) {
				const path = join(root, name);
				try {
					const item = JSON.parse(await readFile(path, "utf8")) as {
						id: string;
						status?: string;
						requestCounts?: {
							total?: number;
							completed?: number;
							failed?: number;
						};
						usage?: { inputTokens?: number; outputTokens?: number };
					};
					batches.push({
						id: `batch:${folder.uri.fsPath}:${item.id}`,
						label: item.id,
						description: `${item.status ?? "unknown"} · ${item.requestCounts?.completed ?? 0}/${item.requestCounts?.total ?? "?"} requests`,
						tooltip: `${item.usage?.inputTokens ?? "unreported"} input · ${item.usage?.outputTokens ?? "unreported"} output tokens. Batch pricing and billed cost are reported by the provider.`,
						icon: "clock",
						command: {
							command: "vscode.open",
							title: "Open batch audit",
							arguments: [vscode.Uri.file(path)],
						},
					});
				} catch {
					// Ignore a partial or unrelated local file.
				}
			}
		}
		return batches.length
			? [
					{
						id: "deferred-batches",
						label: "Deferred batches",
						icon: "archive",
						children: batches,
					},
				]
			: [];
	}

	private publishIfChanged(): void {
		const snapshot = JSON.stringify([
			this.state,
			this.nodes,
			this.months,
			this.ranges,
		]);
		if (snapshot === this.publishedSnapshot) return;
		this.publishedSnapshot = snapshot;
		this.changed.fire(undefined);
	}

	/** Show the durable local audit immediately; SQL reconciliation may take longer. */
	private async savedAuditPreview(): Promise<UsageNode[]> {
		const records = await Promise.all(
			(await readdir(this.auditRoot))
				.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
				.map(async (name) => {
					try {
						const record = JSON.parse(
							await readFile(join(this.auditRoot, name), "utf8"),
						) as AuditRecord;
						return record.version === 1 ? record : undefined;
					} catch {
						return undefined;
					}
				}),
		);
		const valid = records.filter((record): record is AuditRecord =>
			Boolean(record),
		);
		({ ranges: this.ranges, seriesModels: this.seriesModels } =
			summarizeUsageRanges(
				valid,
				new Date(),
				[],
				records.length - valid.length,
			));
		const month = monthKey(new Date().toISOString());
		const current = valid.filter(
			(record) => monthKey(record.startedAt) === month,
		);
		this.months = summarizeUsageMonths(valid, month, true);
		this.state = "preview";
		const groups = new Map<string, Map<string, AuditRecord[]>>();
		for (const record of current) {
			const repository =
				record.repository ?? "Unknown repository (older audit)";
			const chats = groups.get(repository) ?? new Map<string, AuditRecord[]>();
			const requests = chats.get(record.sessionId) ?? [];
			requests.push(record);
			chats.set(record.sessionId, requests);
			groups.set(repository, chats);
		}
		return [
			{
				id: `month:${month}`,
				label: `This month · ${month}`,
				description: `${current.length} saved requests · refreshing costs…`,
				icon: "calendar",
				children: [...groups.entries()].map(([repository, chats]) => ({
					id: `repository:${month}:${repository}`,
					label:
						repository === "Unknown repository (older audit)"
							? repository
							: (repository.split(/[\\/]/).filter(Boolean).at(-1) ??
								repository),
					tooltip: repository,
					icon: "repo",
					children: [...chats.entries()].map(([sessionId, requests]) => ({
						id: `chat:${month}:${sessionId}`,
						label: requests[0]?.title || "Untitled chat",
						description: `${requests.length} requests · ${compactTokens(requests.reduce((sum, record) => sum + record.usage.inputTokens + record.usage.outputTokens, 0))} tokens`,
						icon: "comment-discussion",
						children: requests.map((record) => ({
							id: `run:${record.sessionId}:${record.runId}`,
							label: (record.prompt || "Prompt unavailable")
								.replace(/\s+/g, " ")
								.slice(0, 64),
							description: `${record.estimatedCostUsd === null ? "cost unavailable" : `~${usd(record.estimatedCostUsd)}`} | ${compactTokens(record.usage.inputTokens + record.usage.outputTokens)} tokens`,
							tooltip: record.pricingNote,
							icon: "symbol-method",
						})),
					})),
				})),
			},
			{
				id: "pricing-details",
				label: "Pricing & data quality",
				description: "Refreshing Databricks costs…",
				icon: "loading~spin",
			},
		];
	}

	getTreeItem(node: UsageNode): vscode.TreeItem {
		const item = new vscode.TreeItem(
			node.label,
			node.children?.length
				? vscode.TreeItemCollapsibleState.Collapsed
				: vscode.TreeItemCollapsibleState.None,
		);
		item.id = node.id;
		item.description = node.description;
		item.tooltip = node.tooltip;
		item.iconPath = node.icon ? new vscode.ThemeIcon(node.icon) : undefined;
		item.command = node.command;
		return item;
	}

	getChildren(node?: UsageNode): UsageNode[] {
		return node?.children ?? this.nodes;
	}

	/** Serializable state for the Library Usage tab: headline month totals,
	 * the pricing/data-quality items, and the full drill-down tree. */
	snapshot(): UsageSnapshot {
		return {
			state: this.state,
			error: this.lastError,
			months: this.months,
			...(this.ranges
				? { ranges: this.ranges, seriesModels: this.seriesModels }
				: {}),
			...(Object.keys(this.serverTotals).length > 0
				? { serverTotals: this.serverTotals }
				: {}),
			...(Object.keys(this.serverCloud).length > 0
				? { serverCloud: this.serverCloud }
				: {}),
			issues: this.issues.map(snapshotNode),
			databricksSignInNeeded: this.issues.some(
				(issue) =>
					(issue.id === "pricing-error" || issue.id === "cost-lookup-error") &&
					(DATABRICKS_SIGN_IN_ERROR.test(issue.tooltip ?? "") ||
						/HTTP 40[13]\b/.test(issue.tooltip ?? "")),
			),
			nodes: this.nodes.map(snapshotNode),
		};
	}

	/** Runs the command a usage row offered in the tree (open audit, reveal files). */
	async runNodeCommand(id: string): Promise<boolean> {
		const visit = (nodes: UsageNode[]): UsageNode | undefined => {
			for (const node of nodes) {
				if (node.id === id) return node;
				const nested = node.children && visit(node.children);
				if (nested) return nested;
			}
			return undefined;
		};
		const command = visit(this.nodes)?.command;
		if (!command) return false;
		await vscode.commands.executeCommand(
			command.command,
			...(command.arguments ?? []),
		);
		return true;
	}
}
