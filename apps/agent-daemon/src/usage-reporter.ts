import { createHash } from "node:crypto";
import { type ModelPrice, priceCall } from "@hitchquill/core/pricing";

/**
 * Reports operational usage (counts, models, timings, tool names) to the
 * control plane so admins can see aggregate use. Never prompts, replies, file
 * paths or arguments. Delivery is best effort: a failure never touches a run.
 */
export type UsagePoster = {
	signedIn(): boolean;
	post(path: string, body: unknown): Promise<unknown>;
};

export type ReportedCall = {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	/** Part of cacheWriteTokens written with the 1-hour TTL. */
	cacheWrite1hTokens?: number;
	model?: string;
	callId?: string;
	requestId?: string;
	/** Milliseconds the call took, from request to end of stream. */
	durationMs?: number;
	/** The tier the call ran at (standard, priority, flex...), when the provider said. */
	serviceTier?: string;
};

/** The rate table to price calls with; undefined until it has loaded. */
export type PriceSource = () => readonly ModelPrice[] | undefined;

/**
 * The fields that tell the server how the call was billed: the tier it ran at
 * (only when it is not the standard one) and what this app priced it at, in
 * millionths of a dollar, from the full rate card. The server uses its own
 * rates when it has the right row and keeps this figure beside its own so a
 * difference between the two shows up.
 */
function billing(
	call: ReportedCall,
	model: string | undefined,
	prices: PriceSource | undefined,
	at: string,
): {
	serviceTier?: string;
	reportedCostMicros?: number;
	reportedCostBasis?: "table" | "list";
} {
	const tier = call.serviceTier?.trim().toLowerCase();
	const priced = priceCall(call, model, prices?.(), at);
	return {
		...(tier && tier !== "standard" && tier !== "default"
			? { serviceTier: tier }
			: {}),
		// The server stores this figure as the call's cost, so its usage pages
		// show what the chat and the Library showed. The rate table is the
		// Databricks rate card or the server's own rows (GET /v1/prices); list
		// rates only for a model neither carries.
		reportedCostMicros: Number(priced.micros),
		reportedCostBasis: priced.basis === "table" ? "table" : "list",
	};
}

export type ReportedRun = {
	runId: string;
	/** Set when the calls are a sub-agent's (its own run id): they belong to the
	 * chat of its parent, and the server keeps which sub-agent made them. */
	subagentId?: string;
	sessionId: string;
	providerId: string;
	model?: string;
	autoRouted: boolean;
	taskCategory?: string;
	escalated: boolean;
	failed?: boolean;
	durationMs?: number;
	usage: ReportedCall & { calls?: ReportedCall[] };
};

const MAX_QUEUE = 200;

/** Classifies a tool request into the feature the admin page counts. */
export function featureOfTool(request: {
	tool: string;
	serverId?: string;
	path?: string;
}): { kind: "tool" | "mcp" | "skill"; id: string } {
	if (request.tool === "mcpTool" && request.serverId)
		return { kind: "mcp", id: request.serverId };
	const skill =
		request.tool === "readFile" && request.path
			? /(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(request.path)
			: null;
	if (skill?.[1]) return { kind: "skill", id: skill[1] };
	return { kind: "tool", id: request.tool };
}

export class UsageReporter {
	private pending = 0;

	constructor(
		private readonly poster: UsagePoster,
		private readonly now: () => Date = () => new Date(),
		private readonly prices?: PriceSource,
	) {}

	run(report: ReportedRun): void {
		this.callsFrom(report, 0);
	}

	/** Reports the calls from `from` on, and returns how many there are now.
	 * A cloud task reports each call as it happens (its server enforces the
	 * task's budget from them). The keys are the ones `run` uses, so the
	 * report at the end of the run repeats them and the server keeps one. */
	callsFrom(report: ReportedRun, from: number): number {
		const calls = report.usage.calls?.length
			? report.usage.calls
			: [report.usage];
		for (const [index, call] of calls.entries()) {
			if (index < from) continue;
			this.send({
				idempotencyKey: callKey(report.runId, call, index),
				runId: report.runId,
				chatId: opaque(report.sessionId),
				...(report.subagentId ? { subagentId: report.subagentId } : {}),
				modelId: call.model ?? report.model ?? "unknown",
				providerId: report.providerId,
				source: "agent",
				actualInputTokens: call.inputTokens,
				actualOutputTokens: call.outputTokens,
				cacheReadTokens: call.cachedInputTokens ?? 0,
				cacheWriteTokens: call.cacheWriteTokens ?? 0,
				cacheWrite1hTokens: call.cacheWrite1hTokens ?? 0,
				...billing(
					call,
					call.model ?? report.model,
					this.prices,
					this.now().toISOString(),
				),
				...latencyOf(call, calls.length, report.durationMs),
				autoRouted: report.autoRouted,
				...(report.taskCategory ? { taskCategory: report.taskCategory } : {}),
				escalated: report.escalated,
				failed: report.failed ?? false,
			});
		}
		return calls.length;
	}

	tool(input: {
		runId: string;
		requestId: string;
		model?: string;
		providerId: string;
		request: { tool: string; serverId?: string; path?: string };
	}): void {
		const feature = featureOfTool(input.request);
		this.send({
			idempotencyKey: `tool:${input.runId}:${input.requestId}`,
			runId: input.runId,
			toolId: feature.id.slice(0, 120),
			featureKind: feature.kind,
			modelId: input.model ?? "unknown",
			providerId: input.providerId,
			source: "agent",
		});
	}

	canSend(): boolean {
		return this.poster.signedIn();
	}

	private send(event: Record<string, unknown>): void {
		if (!this.poster.signedIn() || this.pending >= MAX_QUEUE) return;
		this.pending++;
		void this.poster
			.post("/v1/usage/events", {
				occurredAt: this.now().toISOString(),
				...event,
			})
			.catch(() => undefined)
			.finally(() => {
				this.pending--;
			});
	}
}

/** The event key of one model call; live reports and reconciliation share it. */
export function callKey(
	runId: string,
	call: { callId?: string; requestId?: string },
	index: number,
): string {
	return `call:${runId}:${call.callId ?? call.requestId ?? index}`;
}

/** The model calls of a saved run, as events the server accepts. */
export function eventsOfRun(
	report: ReportedRun & { occurredAt: string },
	prices?: PriceSource,
): Array<{
	key: string;
	occurredAt: string;
	inputTokens: number;
	outputTokens: number;
	cacheWrite1hTokens: number;
	reportedCostMicros?: number;
	latencyMs?: number;
	body: Record<string, unknown>;
}> {
	const calls = report.usage.calls?.length
		? report.usage.calls
		: [report.usage];
	return calls.map((call, index) => ({
		key: callKey(report.runId, call, index),
		occurredAt: report.occurredAt,
		inputTokens: call.inputTokens,
		outputTokens: call.outputTokens,
		cacheWrite1hTokens: call.cacheWrite1hTokens ?? 0,
		...(() => {
			const { reportedCostMicros } = billing(
				call,
				call.model ?? report.model,
				prices,
				report.occurredAt,
			);
			return reportedCostMicros === undefined ? {} : { reportedCostMicros };
		})(),
		...(latencyOf(call, calls.length, report.durationMs).latencyMs !== undefined
			? {
					latencyMs: latencyOf(call, calls.length, report.durationMs).latencyMs,
				}
			: {}),
		body: {
			occurredAt: report.occurredAt,
			idempotencyKey: callKey(report.runId, call, index),
			runId: report.runId,
			chatId: opaque(report.sessionId),
			...(report.subagentId ? { subagentId: report.subagentId } : {}),
			modelId: call.model ?? report.model ?? "unknown",
			providerId: report.providerId,
			source: "reconciliation",
			actualInputTokens: call.inputTokens,
			actualOutputTokens: call.outputTokens,
			cacheReadTokens: call.cachedInputTokens ?? 0,
			cacheWriteTokens: call.cacheWriteTokens ?? 0,
			cacheWrite1hTokens: call.cacheWrite1hTokens ?? 0,
			...billing(call, call.model ?? report.model, prices, report.occurredAt),
			autoRouted: report.autoRouted,
			escalated: report.escalated,
			failed: report.failed ?? false,
			...latencyOf(call, calls.length, report.durationMs),
		},
	}));
}

/** Every model call a saved run paid for, as events: the chat's own calls, the
 * calls its sub-agents made, and its helper calls. Each kind has its own run id,
 * so their keys never meet, and a run whose only saved figure is the combined
 * total (which already holds the children) does not send it as the chat's own
 * as well. */
export function eventsOfSavedRun(
	run: {
		id: string;
		model?: string;
		status?: string;
		startedAt: string;
		completedAt?: string;
		usage?: ReportedRun["usage"];
		primaryUsage?: ReportedRun["usage"];
		subagentUsages?: ReadonlyArray<{
			subagentRunId: string;
			usage: ReportedRun["usage"];
		}>;
		auxiliaryUsages?: ReadonlyArray<{
			purpose: string;
			usage: ReportedRun["usage"];
		}>;
	},
	sessionId: string,
	providerId: string,
	prices?: PriceSource,
): ReturnType<typeof eventsOfRun> {
	const occurredAt = run.completedAt ?? run.startedAt;
	const spent = (usage: ReportedRun["usage"] | undefined) =>
		Boolean(usage) &&
		(usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) > 0;
	const events: ReturnType<typeof eventsOfRun> = [];
	for (const child of run.subagentUsages ?? []) {
		if (!spent(child.usage)) continue;
		events.push(
			...eventsOfRun(
				{
					runId: child.subagentRunId,
					subagentId: child.subagentRunId,
					sessionId,
					providerId,
					model: child.usage.model,
					autoRouted: false,
					escalated: false,
					occurredAt,
					usage: child.usage,
				},
				prices,
			),
		);
	}
	for (const [position, helper] of (run.auxiliaryUsages ?? []).entries()) {
		if (!spent(helper.usage)) continue;
		events.push(
			...eventsOfRun(
				{
					runId: `${run.id}:${helper.purpose}:${position}`,
					sessionId,
					providerId,
					model: helper.usage.model,
					autoRouted: false,
					escalated: false,
					occurredAt,
					usage: helper.usage,
				},
				prices,
			),
		);
	}
	const hasChildren =
		(run.subagentUsages?.length ?? 0) > 0 ||
		(run.auxiliaryUsages?.length ?? 0) > 0;
	const own = run.primaryUsage ?? (hasChildren ? undefined : run.usage);
	if (own && spent(own))
		events.push(
			...eventsOfRun(
				{
					runId: run.id,
					sessionId,
					providerId,
					model: run.model ?? own.model,
					autoRouted: false,
					escalated: false,
					failed: run.status === "failed",
					occurredAt,
					usage: own,
				},
				prices,
			),
		);
	return events;
}

/** A call's own time when it was measured; a run of one call has the run's. */
function latencyOf(
	call: ReportedCall,
	calls: number,
	runDurationMs: number | undefined,
): { latencyMs?: number } {
	const ms = call.durationMs ?? (calls === 1 ? runDurationMs : undefined);
	return ms === undefined ? {} : { latencyMs: Math.round(ms) };
}

/** Chat ids stay opaque to admins: a stable hash, never the id itself. */
function opaque(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}
