/**
 * The usage limit, checked before each model request.
 *
 * The daemon sends model requests straight to the provider from the person's
 * computer, so the control plane never sees one before it happens. This wraps
 * the provider's `fetch`: just before a hosted completion request goes out it
 * asks the control plane (`/v1/usage/preflight`) whether the person still has
 * room, which also reserves what the call is expected to cost until the run's
 * real usage is reported. At the limit it throws `BudgetExhaustedError` and
 * the request is never sent.
 *
 * It is a guard rail on a person's own provider access, not a security
 * boundary, so it errs towards letting work continue: it only refuses on a
 * clear "limit reached" answer. No sign-in, a slow or unreachable control
 * plane, a server error, a model it cannot price, or any other policy refusal
 * all let the request through. Set `HITCHQUILL_BUDGET_GATE=off` to turn it off.
 */

import { type ModelPrice, priceCall } from "@hitchquill/core/pricing";

type Fetch = typeof globalThis.fetch;

/** Where the person stands, as the control plane reported it with the refusal. */
export type GateBudget = {
	limitMicros?: string;
	usedMicros?: string;
	usedPercent?: number;
	resetsAt?: string;
};

/** Thrown instead of sending a model request when the usage limit is reached. */
export class BudgetExhaustedError extends Error {
	readonly code = "budget_exhausted";
	constructor(
		message: string,
		readonly budget?: GateBudget,
	) {
		super(message);
		this.name = "BudgetExhaustedError";
	}
}

export const BUDGET_EXHAUSTED_MESSAGE =
	"You have reached your usage limit, so this run stopped before its next model request. Request more usage from the banner above the text box, or wait for your limit to reset.";

export type GatePoster = {
	/** False when the person is not signed in to the control plane. */
	signedIn(): boolean;
	/** One preflight request. Resolves to the answer whatever its status. */
	preflight(
		body: Record<string, unknown>,
		timeoutMs: number,
	): Promise<{ status: number; body: unknown }>;
	/** Reports what a request really used, to replace the estimate it reserved. */
	settle(
		body: Record<string, unknown>,
		timeoutMs: number,
	): Promise<{ status: number; body: unknown }>;
};

/** One finished model call, as the run reports it. */
export type SettledCall = {
	callId?: string;
	model?: string;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	cacheWriteTokens?: number;
	cacheWrite1hTokens?: number;
	serviceTier?: string;
};

export type GateOptions = {
	poster: GatePoster;
	/** True while the provider is the hosted one; other providers are never checked. */
	isHosted(): boolean;
	/** The provider id the usage reporter sends, so prices are found the same way. */
	providerId(): string;
	/** How long to wait for the answer before letting the request through. */
	timeoutMs?: number;
	/** The rate table, so a settled call carries the price the app works out. */
	prices?(): readonly ModelPrice[] | undefined;
	log?(message: string): void;
	now?(): number;
	randomId?(): string;
};

const COMPLETION_PATH = /\/(?:chat\/completions|responses|invocations)$/;
const DEFAULT_TIMEOUT_MS = 3_000;
/** Output a call is assumed to produce when it does not say, and the most it is
 * assumed to produce when it asks for more (a typical step is far below this). */
const DEFAULT_OUTPUT_TOKENS = 2_048;
const MAX_ASSUMED_OUTPUT_TOKENS = 4_096;
/** What an attached image is assumed to cost in input tokens. */
const IMAGE_TOKENS = 1_500;
const MAX_CACHED_RATIO = 0.95;
const FAIL_OPEN_LOG_EVERY_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(text: string | undefined): unknown {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function headerValue(
	headers: RequestInit["headers"] | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const wanted = name.toLowerCase();
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	if (Array.isArray(headers))
		return headers.find(([key]) => key?.toLowerCase() === wanted)?.[1];
	for (const [key, value] of Object.entries(headers))
		if (key.toLowerCase() === wanted) return String(value);
	return undefined;
}

/** The prompt's size in tokens, roughly: characters over 3.5, with attached
 * images (base64 in the body) counted as a fixed cost instead of as text. */
export function estimateInputTokens(bodyText: string): number {
	let images = 0;
	const text = bodyText.replace(
		/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi,
		() => {
			images++;
			return "";
		},
	);
	return Math.ceil(text.length / 3.5) + images * IMAGE_TOKENS;
}

export function estimateOutputTokens(body: Record<string, unknown>): number {
	for (const key of [
		"max_tokens",
		"max_completion_tokens",
		"max_output_tokens",
	]) {
		const value = body[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0)
			return Math.min(Math.floor(value), MAX_ASSUMED_OUTPUT_TOKENS);
	}
	return DEFAULT_OUTPUT_TOKENS;
}

type CompletionCall = {
	runId: string;
	callId?: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
};

/**
 * What a request is, if it is a hosted model completion belonging to a run.
 * Anything else (token refreshes, model lists, price queries, a title made
 * outside a run) is undefined and goes through untouched.
 */
export function describeCompletion(
	input: Parameters<Fetch>[0],
	init?: RequestInit,
): CompletionCall | undefined {
	const method = (
		init?.method ?? (input instanceof Request ? input.method : "GET")
	).toUpperCase();
	if (method !== "POST" || typeof init?.body !== "string") return undefined;
	let url: URL;
	try {
		url = new URL(
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url,
		);
	} catch {
		return undefined;
	}
	if (!COMPLETION_PATH.test(url.pathname)) return undefined;
	const body = parseJson(init.body);
	if (!isRecord(body)) return undefined;
	// The provider tags each call with its run and call ids: in a header for the
	// AI gateway, in the body for serving endpoints.
	const tagged = parseJson(
		headerValue(init.headers, "Databricks-Ai-Gateway-Request-Tags"),
	);
	const attribution = isRecord(tagged)
		? tagged
		: isRecord(body.usage_context)
			? body.usage_context
			: undefined;
	const runId = attribution?.hitchquill_run_id;
	if (typeof runId !== "string" || !runId) return undefined;
	const endpoint = /\/serving-endpoints\/([^/]+)\/invocations$/.exec(
		url.pathname,
	)?.[1];
	const model =
		typeof body.model === "string" && body.model
			? body.model
			: endpoint
				? decodeURIComponent(endpoint)
				: undefined;
	if (!model) return undefined;
	const callId =
		typeof attribution?.hitchquill_call_id === "string"
			? attribution.hitchquill_call_id
			: typeof body.client_request_id === "string"
				? body.client_request_id
				: undefined;
	return {
		runId,
		callId,
		model,
		inputTokens: estimateInputTokens(init.body),
		outputTokens: estimateOutputTokens(body),
	};
}

export class BudgetGate {
	/** Per run: how much of the prompt has been read from the cache so far. */
	private readonly cachedRatio = new Map<string, number>();
	/** Per run: the calls that reserved something, and the model each asked for. */
	private readonly reserved = new Map<string, Map<string, string>>();
	/** Per run: the calls already reported as settled. */
	private readonly settled = new Map<string, Set<string>>();
	private lastFailOpenLog = 0;

	constructor(private readonly options: GateOptions) {}

	/** The provider's fetch, with the check in front of completion requests. */
	wrap(inner: Fetch): Fetch {
		return async (input, init) => {
			const call = describeCompletion(input, init);
			if (call && !init?.signal?.aborted) await this.check(call);
			return inner(input, init);
		};
	}

	/**
	 * Learns how much of a run's prompt the provider reads from its cache, from
	 * the usage the run has reported so far, so the next estimate prices cached
	 * tokens at the cache rate instead of overstating them.
	 */
	noteUsage(
		runId: string,
		usage: { inputTokens: number; cachedInputTokens?: number },
	): void {
		if (!(usage.inputTokens > 0) || usage.cachedInputTokens === undefined)
			return;
		this.cachedRatio.set(
			runId,
			Math.min(
				MAX_CACHED_RATIO,
				Math.max(0, usage.cachedInputTokens / usage.inputTokens),
			),
		);
	}

	/**
	 * Reports what each finished call really used, replacing the estimate that
	 * was reserved for it, so a run's reservations add up to what it has spent
	 * so far rather than to a guess. `usage` is the run's usage so far (its list
	 * of calls only grows), so each call is reported once, and one that could
	 * not be reported is tried again with the next. Never waits and never
	 * throws: a run does not slow down for it.
	 */
	/** What the app prices a call at, so the server settles the reservation at
	 * the same figure its usage report will carry. */
	private appPrice(
		call: SettledCall,
		model: string,
	): { reportedCostMicros?: number; reportedCostBasis?: "table" } {
		const priced = priceCall(
			call,
			model,
			this.options.prices?.(),
			new Date((this.options.now ?? Date.now)()).toISOString(),
		);
		// Only a figure from the Databricks rate card is sent (see the usage
		// reporter); with the card not loaded the server's own rows decide.
		return priced.basis === "table"
			? {
					reportedCostMicros: Number(priced.micros),
					reportedCostBasis: "table",
				}
			: {};
	}

	settle(runId: string, usage: { calls?: SettledCall[] }): void {
		const { poster } = this.options;
		const reserved = this.reserved.get(runId);
		if (!reserved || !this.options.isHosted() || !poster.signedIn()) return;
		let done = this.settled.get(runId);
		if (!done) {
			done = new Set();
			this.settled.set(runId, done);
		}
		for (const call of usage.calls ?? []) {
			const callId = call.callId;
			if (!callId || done.has(callId)) continue;
			const requested = reserved.get(callId);
			// Not one this gate reserved for (failed open, unpriced, another run).
			if (requested === undefined) continue;
			done.add(callId);
			void poster
				.settle(
					{
						idempotencyKey: `gate:${runId}:${callId}`,
						providerId: this.options.providerId(),
						modelId: call.model ?? requested,
						inputTokens: call.inputTokens,
						outputTokens: call.outputTokens,
						cachedInputTokens: call.cachedInputTokens ?? 0,
						cacheWriteTokens: call.cacheWriteTokens ?? 0,
						// Only sent when there is a 1-hour part, so a server that has not
						// learned the field yet (its settle schema is strict) still accepts it.
						...(call.cacheWrite1hTokens
							? { cacheWrite1hTokens: call.cacheWrite1hTokens }
							: {}),
						// Likewise the tier, when it is not the standard one.
						...(call.serviceTier &&
						!["standard", "default"].includes(call.serviceTier.toLowerCase())
							? { serviceTier: call.serviceTier.toLowerCase() }
							: {}),
						...this.appPrice(call, call.model ?? requested),
					},
					this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				)
				.then((answer) => {
					// A server fault is worth another go with the next call's report;
					// anything else (settled, or nothing left to settle) is final.
					if (answer.status >= 500) done?.delete(callId);
				})
				.catch((error: unknown) => {
					done?.delete(callId);
					this.failedOpen(error);
				});
		}
	}

	/** The run is over. */
	forget(runId: string): void {
		this.cachedRatio.delete(runId);
		this.reserved.delete(runId);
		this.settled.delete(runId);
	}

	private async check(call: CompletionCall): Promise<void> {
		const { poster } = this.options;
		if (!this.options.isHosted() || !poster.signedIn()) return;
		const ratio = this.cachedRatio.get(call.runId) ?? 0;
		const body = {
			idempotencyKey: `gate:${call.runId}:${call.callId ?? (this.options.randomId ?? crypto.randomUUID.bind(crypto))()}`,
			runId: call.runId,
			providerId: this.options.providerId(),
			modelId: call.model,
			localModel: false,
			estimatedInputTokens: call.inputTokens,
			estimatedOutputTokens: call.outputTokens,
			estimatedCachedInputTokens: Math.floor(call.inputTokens * ratio),
			reservationSeconds: 600,
		};
		let answer: { status: number; body: unknown };
		try {
			answer = await poster.preflight(
				body,
				this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			);
		} catch (error) {
			// Not signed in any more, offline, or too slow: do not stop the work.
			this.failedOpen(error);
			return;
		}
		if (answer.status === 429 && isRecord(answer.body)) {
			const reason = answer.body.reason;
			if (reason === "hard_cap" || answer.body.error === "budget_exhausted")
				throw new BudgetExhaustedError(
					BUDGET_EXHAUSTED_MESSAGE,
					isRecord(answer.body.budget)
						? (answer.body.budget as GateBudget)
						: undefined,
				);
		}
		// Every other answer lets the request go: allowed, a server error, a
		// token without the scope, a model that is not approved. Those are
		// settings and faults for someone else to see, not a reason to stop work.
		if (answer.status >= 500) this.failedOpen(`HTTP ${answer.status}`);
		// A reservation was made (and priced): remember it, to settle it later.
		else if (
			answer.status === 200 &&
			isRecord(answer.body) &&
			answer.body.allowed !== false &&
			answer.body.unpriced !== true &&
			call.callId
		) {
			let calls = this.reserved.get(call.runId);
			if (!calls) {
				calls = new Map();
				this.reserved.set(call.runId, calls);
			}
			calls.set(call.callId, call.model);
		}
	}

	private failedOpen(reason: unknown): void {
		const now = (this.options.now ?? Date.now)();
		if (now - this.lastFailOpenLog < FAIL_OPEN_LOG_EVERY_MS) return;
		this.lastFailOpenLog = now;
		this.options.log?.(
			`usage limit check skipped (${reason instanceof Error ? reason.message : String(reason)}); the request goes ahead`,
		);
	}
}
