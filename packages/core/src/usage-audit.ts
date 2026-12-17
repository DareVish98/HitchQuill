import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionRun } from "@hitchquill/protocol";
import { type ModelPrice, priceCall, priceRun } from "./pricing.js";

/**
 * The app's usage record: one file per finished run, in the app's own storage
 * (`<globalStorage>/usage-audit/v1/<sha256>.json`). It outlives the chat, covers
 * every repository, and is what the app's Usage page adds up. The cost rules
 * here are the Usage page's, so `hqai usage` reads the same figure.
 */
export type UsageAuditRecord = {
	version: 1;
	repository?: string;
	sessionId: string;
	runId: string;
	title: string;
	startedAt: string;
	model?: string;
	usage: NonNullable<SessionRun["usage"]>;
	estimatedCostUsd: number | null;
	costBasis?: "per-call" | "aggregate" | "internal-cost" | "mixed";
	priceSnapshot: ModelPrice | null;
	priceSnapshots?: Array<{ model: string; price: ModelPrice }>;
	callEstimates?: Array<{
		model: string;
		inputTokens: number;
		outputTokens: number;
		requestId?: string;
		gatewayRequestId?: string;
		estimatedCostUsd: number | null;
		priceSource: string;
	}>;
};
type AuditRecord = UsageAuditRecord;

function isPublicRateSource(source: string | undefined): boolean {
	return Boolean(
		source?.startsWith("OpenAI public") ||
			source?.startsWith("https://developers.openai.com/"),
	);
}

export function usesPublicRate(record: AuditRecord): boolean {
	if (record.costBasis === "internal-cost") return false;
	return Boolean(
		record.callEstimates?.some((call) =>
			isPublicRateSource(call.priceSource),
		) ||
			record.priceSnapshots?.some(({ price }) =>
				isPublicRateSource(price.source),
			) ||
			isPublicRateSource(record.priceSnapshot?.source),
	);
}

/** Only a fully matched Databricks request-cost record is spend, not a rate estimate. */
export function databricksCost(record: AuditRecord): number | null {
	const calls = record.callEstimates;
	if (
		record.costBasis !== "internal-cost" ||
		!calls?.length ||
		calls.length !== record.usage.calls?.length ||
		calls.length !== record.usage.modelCalls ||
		calls.reduce((sum, call) => sum + call.inputTokens, 0) !==
			record.usage.inputTokens ||
		calls.reduce((sum, call) => sum + call.outputTokens, 0) !==
			record.usage.outputTokens ||
		new Set(calls.map((call) => call.gatewayRequestId ?? call.requestId))
			.size !== calls.length ||
		!calls.every(
			(call) =>
				Boolean(call.gatewayRequestId ?? call.requestId) &&
				call.priceSource.includes("inference_costs_v3") &&
				call.estimatedCostUsd !== null &&
				Number.isFinite(call.estimatedCostUsd),
		)
	)
		return null;
	return calls.reduce((sum, call) => sum + (call.estimatedCostUsd ?? 0), 0);
}

/**
 * What a run cost when its saved estimate is missing (the rate table had no row
 * when it was recorded, or the saved calls could not be priced together): the
 * run priced again from its own tokens, with the rates saved beside it and, for
 * a model with none, the family list rate. It is an estimate and is marked as
 * one, but it is never left out: leaving it out is what made this tab read
 * thousands of dollars less than the chat panel and the admin figures.
 */
export function fallbackRunCost(record: AuditRecord): {
	amount: number;
	listRate: boolean;
} {
	const saved = [
		...(record.priceSnapshots?.map((entry) => entry.price) ?? []),
		...(record.priceSnapshot ? [record.priceSnapshot] : []),
	];
	const model = record.model ?? record.usage.model;
	const calls = record.usage.calls ?? [];
	if (calls.length === 0) {
		const run = priceRun({ ...record.usage, model }, saved, record.startedAt);
		return { amount: run.usd, listRate: run.listCalls > 0 };
	}
	// Call by call: a call with a saved figure (a Databricks-matched cost
	// above all) keeps it, and only the calls without one are priced again.
	let amount = 0;
	let listRate = false;
	calls.forEach((call, index) => {
		const kept = record.callEstimates?.[index]?.estimatedCostUsd;
		if (kept !== null && kept !== undefined && Number.isFinite(kept)) {
			amount += kept;
			return;
		}
		const priced = priceCall(call, model, saved, record.startedAt);
		amount += priced.usd;
		if (priced.basis === "list") listRate = true;
	});
	return { amount, listRate };
}

/** A dollar figure rounded up to a whole millionth, the unit prices are worked
 * out in. A run's cost goes through this once, so the month, the repository,
 * the chat, the prompt and the run all add up the same number, and agree with
 * the chat panel and the server. */
export function wholeMicros(usd: number): number {
	// The nano-dollar rounding absorbs floating-point noise (0.3690465 is
	// 369046.49999... millionths) before rounding up.
	return Math.ceil(Math.round(usd * 1e9) / 1e3) / 1e6;
}

export function bestAvailableCost(record: AuditRecord): {
	amount: number;
	verified: boolean;
	/** Priced at list rates because no rate-table row covered it. */
	listRate: boolean;
} {
	const exact = databricksCost(record);
	if (exact !== null)
		return { amount: wholeMicros(exact), verified: true, listRate: false };
	// A saved run total is trusted only when no call of the run is missing its
	// own figure; a total that leaves one out is priced again call by call.
	const complete = !record.callEstimates?.some(
		(call) =>
			call.estimatedCostUsd === null ||
			!Number.isFinite(call.estimatedCostUsd ?? Number.NaN),
	);
	if (
		complete &&
		record.estimatedCostUsd !== null &&
		Number.isFinite(record.estimatedCostUsd)
	)
		return {
			amount: wholeMicros(record.estimatedCostUsd),
			verified: false,
			listRate: usesPublicRate(record),
		};
	const fallback = fallbackRunCost(record);
	return {
		amount: wholeMicros(fallback.amount),
		verified: false,
		listRate: fallback.listRate,
	};
}

/** Where the app keeps its usage record on this computer: the app (HitchQuill Code)
 * first, then VS Code with the HitchQuill extension. HITCHQUILL_USAGE_AUDIT_DIR names
 * one folder instead. */
export function usageAuditDirs(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = env.HOME ?? env.USERPROFILE ?? homedir(),
): string[] {
	if (env.HITCHQUILL_USAGE_AUDIT_DIR) return [env.HITCHQUILL_USAGE_AUDIT_DIR];
	const data =
		platform === "darwin"
			? join(home, "Library", "Application Support")
			: platform === "win32"
				? (env.APPDATA ?? join(home, "AppData", "Roaming"))
				: (env.XDG_CONFIG_HOME ?? join(home, ".config"));
	return ["HitchQuill Code", "Code", "Code - Insiders"].map((app) =>
		join(
			data,
			app,
			"User",
			"globalStorage",
			"hitchquill-dev.hitchquill",
			"usage-audit",
			"v1",
		),
	);
}

/** Every readable record in these folders, one per run. A folder that is not
 * there is skipped; a file that does not parse is counted, not thrown. */
export async function readUsageAudit(dirs: readonly string[]): Promise<{
	records: UsageAuditRecord[];
	unreadable: number;
	found: string[];
}> {
	const byRun = new Map<string, UsageAuditRecord>();
	const found: string[] = [];
	let unreadable = 0;
	for (const dir of dirs) {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			continue;
		}
		found.push(dir);
		await Promise.all(
			names
				.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
				.map(async (name) => {
					try {
						const record = JSON.parse(
							await readFile(join(dir, name), "utf8"),
						) as UsageAuditRecord;
						if (record.version !== 1 || !record.runId || !record.usage)
							throw new Error("not a usage record");
						byRun.set(`${record.sessionId}:${record.runId}`, record);
					} catch {
						unreadable++;
					}
				}),
		);
	}
	return { records: [...byRun.values()], unreadable, found };
}
