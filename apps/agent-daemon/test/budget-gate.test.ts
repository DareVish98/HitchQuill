import type { ModelPrice } from "@hitchquill/core/pricing";
import { describe, expect, it } from "vitest";
import {
	BUDGET_EXHAUSTED_MESSAGE,
	BudgetExhaustedError,
	BudgetGate,
	describeCompletion,
	estimateInputTokens,
	estimateOutputTokens,
	type GatePoster,
} from "../src/budget-gate.js";
import { OpenAICompatibleProvider } from "../src/provider.js";

type Answer = { status: number; body: unknown };
const allowed: Answer = {
	status: 200,
	body: { allowed: true, reservation: { id: "r1" }, warnings: [] },
};
const atLimit: Answer = {
	status: 429,
	body: {
		allowed: false,
		reason: "hard_cap",
		error: "budget_exhausted",
		budget: {
			scopeType: "user",
			limitMicros: "400000000",
			usedMicros: "400000000",
			usedPercent: 100,
			resetsAt: "2026-12-01T00:00:00.000Z",
		},
	},
};

const WORKSPACE = "https://workspace.example.com";
const ENDPOINT = `${WORKSPACE}/serving-endpoints/databricks-claude-opus-5-5/invocations`;

/** A serving-endpoints request the way the provider makes one for a run. */
function servingRequest(
	over: {
		runId?: string;
		callId?: string;
		body?: Record<string, unknown>;
	} = {},
) {
	const runId = "runId" in over ? over.runId : "run-1";
	return {
		url: ENDPOINT,
		init: {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				messages: [{ role: "user", content: "x".repeat(3_500) }],
				max_tokens: 1_000,
				client_request_id: over.callId ?? "call-1",
				...(runId
					? {
							usage_context: {
								application: "hitchquill",
								hitchquill_run_id: runId,
								hitchquill_call_id: over.callId ?? "call-1",
							},
						}
					: {}),
				...over.body,
			}),
		} satisfies RequestInit,
	};
}

function gateWith(
	answer: Answer | (() => Promise<Answer>),
	over: {
		signedIn?: boolean;
		hosted?: boolean;
		logs?: string[];
		now?: () => number;
		/** The rate table the app prices calls with. */
		prices?: () => ModelPrice[];
		/** What the control plane answers a settlement with (default: settled). */
		settleAnswer?: Answer | (() => Promise<Answer>);
	} = {},
) {
	const asked: Array<{ body: Record<string, unknown>; timeoutMs: number }> = [];
	const settlements: Array<Record<string, unknown>> = [];
	const poster: GatePoster = {
		signedIn: () => over.signedIn ?? true,
		preflight: async (body, timeoutMs) => {
			asked.push({ body, timeoutMs });
			return typeof answer === "function" ? answer() : answer;
		},
		settle: async (body) => {
			settlements.push(body);
			const reply = over.settleAnswer ?? {
				status: 200,
				body: { settled: true, reservedMicros: "165000" },
			};
			return typeof reply === "function" ? reply() : reply;
		},
	};
	const gate = new BudgetGate({
		poster,
		isHosted: () => over.hosted ?? true,
		providerId: () => "databricks",
		log: (message) => over.logs?.push(message),
		now: over.now,
		prices: over.prices,
		randomId: () => "random-id",
	});
	const sent: string[] = [];
	const fetch = gate.wrap(async (input) => {
		sent.push(String(input));
		return new Response("{}", { status: 200 });
	});
	return { gate, asked, settlements, sent, fetch };
}

describe("which requests are checked", () => {
	it("recognises a serving-endpoints completion that belongs to a run", () => {
		const { url, init } = servingRequest();
		expect(describeCompletion(url, init)).toMatchObject({
			runId: "run-1",
			callId: "call-1",
			model: "databricks-claude-opus-5-5",
			outputTokens: 1_000,
		});
	});

	it("reads the run and call from the gateway's header and the model from the body", () => {
		const call = describeCompletion(
			`${WORKSPACE}/ai-gateway/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					"Databricks-Ai-Gateway-Request-Tags": JSON.stringify({
						application: "hitchquill",
						hitchquill_run_id: "run-9",
						hitchquill_call_id: "call-9",
					}),
				},
				body: JSON.stringify({ model: "databricks-gpt-5-6", messages: [] }),
			},
		);
		expect(call).toMatchObject({
			runId: "run-9",
			callId: "call-9",
			model: "databricks-gpt-5-6",
		});
		// Header names are not case sensitive.
		expect(
			describeCompletion(`${WORKSPACE}/x/chat/completions`, {
				method: "POST",
				headers: new Headers({
					"databricks-ai-gateway-request-tags": JSON.stringify({
						hitchquill_run_id: "run-10",
					}),
				}),
				body: JSON.stringify({ model: "m" }),
			})?.runId,
		).toBe("run-10");
	});

	it("leaves everything else alone", () => {
		const { url, init } = servingRequest();
		// Not a completion path, not a POST, no run, no usable body.
		expect(
			describeCompletion(`${WORKSPACE}/oidc/v1/token`, init),
		).toBeUndefined();
		expect(
			describeCompletion(`${WORKSPACE}/api/2.0/serving-endpoints`, init),
		).toBeUndefined();
		expect(
			describeCompletion(`${WORKSPACE}/api/2.0/sql/statements`, init),
		).toBeUndefined();
		expect(describeCompletion(url, { ...init, method: "GET" })).toBeUndefined();
		expect(
			describeCompletion(url, { ...init, body: undefined }),
		).toBeUndefined();
		expect(
			describeCompletion(url, { ...init, body: "not json" }),
		).toBeUndefined();
		expect(describeCompletion(url, { ...init, body: "[]" })).toBeUndefined();
		// A call made outside any run (no attribution) is not checked.
		const noRun = servingRequest({ runId: undefined });
		expect(describeCompletion(noRun.url, noRun.init)).toBeUndefined();
		expect(describeCompletion("not a url", init)).toBeUndefined();
	});

	it("takes the model from the endpoint name when the body has none", () => {
		const { url, init } = servingRequest();
		expect(describeCompletion(url, init)?.model).toBe(
			"databricks-claude-opus-5-5",
		);
		const encoded = describeCompletion(
			`${WORKSPACE}/serving-endpoints/team%20x/invocations`,
			init,
		);
		expect(encoded?.model).toBe("team x");
	});
});

describe("how much a call is assumed to cost", () => {
	it("sizes the prompt from its text and counts images as a fixed cost", () => {
		expect(estimateInputTokens("x".repeat(350))).toBe(100);
		const image = `data:image/png;base64,${"A".repeat(2_000_000)}`;
		// Two million base64 characters would be about 570k tokens as text.
		expect(estimateInputTokens(`{"url":"${image}"}`)).toBeLessThan(2_000);
		expect(
			estimateInputTokens(`{"a":"${image}","b":"${image}"}`),
		).toBeGreaterThan(3_000);
	});

	it("assumes a modest answer and never more than a few thousand tokens", () => {
		expect(estimateOutputTokens({})).toBe(2_048);
		expect(estimateOutputTokens({ max_tokens: 500 })).toBe(500);
		expect(estimateOutputTokens({ max_completion_tokens: 32_000 })).toBe(4_096);
		expect(estimateOutputTokens({ max_output_tokens: 1_200 })).toBe(1_200);
		for (const bad of [0, -5, Number.NaN, "100", null])
			expect(estimateOutputTokens({ max_tokens: bad })).toBe(2_048);
	});
});

describe("the check before a request", () => {
	it("asks the control plane first, with what the call is expected to need", async () => {
		const { fetch, asked, sent } = gateWith(allowed);
		const { url, init } = servingRequest();
		const response = await fetch(url, init);
		expect(response.status).toBe(200);
		expect(sent).toEqual([url]);
		expect(asked).toHaveLength(1);
		expect(asked[0]?.body).toMatchObject({
			idempotencyKey: "gate:run-1:call-1",
			runId: "run-1",
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			localModel: false,
			estimatedOutputTokens: 1_000,
			estimatedCachedInputTokens: 0,
		});
		// 3,500 characters of content plus the JSON around it.
		expect(asked[0]?.body.estimatedInputTokens).toBeGreaterThan(1_000);
		// Never waits long for the answer.
		expect(asked[0]?.timeoutMs).toBeLessThanOrEqual(5_000);
	});

	it("refuses at the limit: throws, and the request is never sent", async () => {
		const { fetch, sent } = gateWith(atLimit);
		const { url, init } = servingRequest();
		const failure = await fetch(url, init).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(BudgetExhaustedError);
		expect(failure).toMatchObject({
			code: "budget_exhausted",
			message: BUDGET_EXHAUSTED_MESSAGE,
			budget: { usedPercent: 100, limitMicros: "400000000" },
		});
		expect(sent).toEqual([]);
	});

	it("tells a person what to do next, without jargon", () => {
		expect(BUDGET_EXHAUSTED_MESSAGE).toMatch(/usage limit/);
		expect(BUDGET_EXHAUSTED_MESSAGE).toMatch(/Request more usage/);
		expect(BUDGET_EXHAUSTED_MESSAGE).not.toMatch(
			/preflight|429|hard_cap|micros/i,
		);
	});

	it("reuses the call's key so a retried request does not reserve twice", async () => {
		const { fetch, asked } = gateWith(allowed);
		const { url, init } = servingRequest({ callId: "call-7" });
		await fetch(url, init);
		await fetch(url, init);
		expect(asked.map((entry) => entry.body.idempotencyKey)).toEqual([
			"gate:run-1:call-7",
			"gate:run-1:call-7",
		]);
		// With no call id the key is still unique to the request.
		const bare = servingRequest({ callId: "x" });
		const parsed = JSON.parse(String(bare.init.body));
		parsed.usage_context.hitchquill_call_id = undefined;
		parsed.client_request_id = undefined;
		await fetch(bare.url, { ...bare.init, body: JSON.stringify(parsed) });
		expect(asked[2]?.body.idempotencyKey).toBe("gate:run-1:random-id");
	});

	it("lets work continue whenever the answer is not a clear 'limit reached'", async () => {
		for (const answer of [
			{ status: 500, body: { error: "internal error" } },
			{ status: 503, body: { error: "price snapshot unavailable" } },
			{
				status: 403,
				body: { error: "business edition uses automatic model routing only" },
			},
			{ status: 401, body: {} },
			{ status: 404, body: { error: "not found" } },
			{ status: 429, body: { allowed: false, reason: "rate_limit" } },
			{ status: 429, body: { allowed: false, reason: "per_run_cap" } },
			{ status: 429, body: { allowed: false, reason: "model_not_approved" } },
			{ status: 429, body: { allowed: false, reason: "concurrency_limit" } },
			{ status: 429, body: "slow down" },
			{ status: 429, body: undefined },
			{ status: 200, body: { allowed: true, unpriced: true } },
			{ status: 200, body: undefined },
		] as Answer[]) {
			const { fetch, sent } = gateWith(answer);
			const { url, init } = servingRequest();
			await expect(
				fetch(url, init),
				JSON.stringify(answer),
			).resolves.toBeInstanceOf(Response);
			expect(sent).toEqual([url]);
		}
	});

	it("lets work continue when the control plane cannot be reached, and says so once a minute", async () => {
		let clock = 1_000_000;
		const logs: string[] = [];
		const { fetch, sent } = gateWith(
			async () => {
				throw new Error("network down");
			},
			{ logs, now: () => clock },
		);
		const { url, init } = servingRequest();
		await fetch(url, init);
		await fetch(url, init);
		clock += 30_000;
		await fetch(url, init);
		expect(sent).toHaveLength(3);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatch(/network down/);
		clock += 61_000;
		await fetch(url, init);
		expect(logs).toHaveLength(2);
	});

	it("does not ask when it cannot know who is asking, or for other providers", async () => {
		const signedOut = gateWith(atLimit, { signedIn: false });
		const { url, init } = servingRequest();
		await signedOut.fetch(url, init);
		expect(signedOut.asked).toEqual([]);
		const local = gateWith(atLimit, { hosted: false });
		await local.fetch(url, init);
		expect(local.asked).toEqual([]);
		expect(local.sent).toEqual([url]);
	});

	it("does not ask for requests that are not completions, or that were already cancelled", async () => {
		const { fetch, asked, sent } = gateWith(atLimit);
		await fetch(`${WORKSPACE}/oidc/v1/token`, { method: "POST", body: "a=b" });
		await fetch(`${WORKSPACE}/api/2.0/serving-endpoints`);
		const noRun = servingRequest({ runId: undefined });
		await fetch(noRun.url, noRun.init);
		expect(asked).toEqual([]);
		expect(sent).toHaveLength(3);
		const { url, init } = servingRequest();
		const controller = new AbortController();
		controller.abort();
		await fetch(url, { ...init, signal: controller.signal });
		expect(asked).toEqual([]);
	});
});

describe("settling what each call really used", () => {
	/** The run's usage so far, as the daemon reports it after each call. */
	const finished = (
		callId: string,
		over: Partial<{
			model: string;
			inputTokens: number;
			outputTokens: number;
			cachedInputTokens: number;
			cacheWriteTokens: number;
		}> = {},
	) => ({
		callId,
		model: "claude-opus-5-5-20260101",
		inputTokens: 100_000,
		outputTokens: 1_000,
		cachedInputTokens: 80_000,
		cacheWriteTokens: 0,
		...over,
	});
	/** A gate that has reserved for the given calls of run-1. */
	async function reservedFor(
		callIds: string[],
		over: Parameters<typeof gateWith>[1] = {},
	) {
		const made = gateWith(allowed, over);
		for (const callId of callIds) {
			const { url, init } = servingRequest({ callId });
			await made.fetch(url, init);
		}
		return made;
	}
	const flush = () => new Promise((resolve) => setImmediate(resolve));

	it("reports what a call used, under the key it reserved with", async () => {
		const { gate, settlements } = await reservedFor(["call-1"]);
		gate.settle("run-1", { calls: [finished("call-1")] });
		expect(settlements).toEqual([
			{
				idempotencyKey: "gate:run-1:call-1",
				providerId: "databricks",
				modelId: "claude-opus-5-5-20260101",
				inputTokens: 100_000,
				outputTokens: 1_000,
				cachedInputTokens: 80_000,
				cacheWriteTokens: 0,
				reportedCostMicros: expect.any(Number),
				reportedCostBasis: "list",
			},
		]);
	});

	it("settles at the price the app works out from the rate table, and at list rates without one", async () => {
		const table = [
			{
				modelPattern: "claude-opus-5",
				serviceTier: "standard",
				inputPerMillion: 5,
				cachedInputPerMillion: 0.5,
				cacheWritePerMillion: 6.25,
				outputPerMillion: 25,
				priority: 1,
				source: "test",
			},
		];
		const { gate, settlements } = await reservedFor(["call-1"], {
			prices: () => table,
		});
		gate.settle("run-1", { calls: [finished("call-1")] });
		// 20k x $5 + 80k x $0.50 + 1k x $25 per million = $0.165.
		expect(settlements[0]).toMatchObject({
			reportedCostMicros: 165_000,
			reportedCostBasis: "table",
		});
		// No rate table loaded: the list-rate figure, marked as such, so the
		// server settles at what the chat shows.
		const bare = await reservedFor(["call-1"]);
		bare.gate.settle("run-1", { calls: [finished("call-1")] });
		expect(bare.settlements[0]).toMatchObject({
			reportedCostMicros: expect.any(Number),
			reportedCostBasis: "list",
		});
	});

	it("reports each call once, however often the run reports its usage so far", async () => {
		const { gate, settlements } = await reservedFor([
			"call-1",
			"call-2",
			"call-3",
		]);
		gate.settle("run-1", { calls: [finished("call-1")] });
		gate.settle("run-1", { calls: [finished("call-1"), finished("call-2")] });
		gate.settle("run-1", { calls: [finished("call-1"), finished("call-2")] });
		gate.settle("run-1", {
			calls: [finished("call-1"), finished("call-2"), finished("call-3")],
		});
		expect(settlements.map((entry) => entry.idempotencyKey)).toEqual([
			"gate:run-1:call-1",
			"gate:run-1:call-2",
			"gate:run-1:call-3",
		]);
	});

	it("falls back to the model it asked for, and treats missing cache numbers as none", async () => {
		const { gate, settlements } = await reservedFor(["call-1"]);
		gate.settle("run-1", {
			calls: [{ callId: "call-1", inputTokens: 50, outputTokens: 5 }],
		});
		expect(settlements[0]).toMatchObject({
			modelId: "databricks-claude-opus-5-5",
			cachedInputTokens: 0,
			cacheWriteTokens: 0,
		});
	});

	it("only reports calls it reserved for", async () => {
		const unpriced = gateWith({
			status: 200,
			body: { allowed: true, unpriced: true },
		});
		const request = servingRequest({ callId: "call-1" });
		await unpriced.fetch(request.url, request.init);
		unpriced.gate.settle("run-1", { calls: [finished("call-1")] });
		expect(unpriced.settlements).toEqual([]);

		const failedOpen = gateWith(async () => {
			throw new Error("network down");
		});
		await failedOpen.fetch(request.url, request.init);
		failedOpen.gate.settle("run-1", { calls: [finished("call-1")] });
		expect(failedOpen.settlements).toEqual([]);

		const { gate, settlements } = await reservedFor(["call-1"]);
		// A call it never saw, one with no id, and another run's.
		gate.settle("run-1", {
			calls: [finished("call-9"), { inputTokens: 1, outputTokens: 1 }],
		});
		gate.settle("run-2", { calls: [finished("call-1")] });
		expect(settlements).toEqual([]);
	});

	it("never reports for a request that was refused", async () => {
		const { gate, fetch, settlements } = gateWith(atLimit);
		const { url, init } = servingRequest({ callId: "call-1" });
		await expect(fetch(url, init)).rejects.toBeInstanceOf(BudgetExhaustedError);
		gate.settle("run-1", { calls: [finished("call-1")] });
		expect(settlements).toEqual([]);
	});

	it("tries again with the next report when the control plane could not take it", async () => {
		for (const settleAnswer of [
			{ status: 503, body: { error: "unavailable" } },
			async () => {
				throw new Error("network down");
			},
		] as Array<Answer | (() => Promise<Answer>)>) {
			const { gate, settlements } = await reservedFor(["call-1"], {
				settleAnswer,
			});
			gate.settle("run-1", { calls: [finished("call-1")] });
			await flush();
			gate.settle("run-1", { calls: [finished("call-1")] });
			expect(settlements).toHaveLength(2);
		}
	});

	it("does not try again when there was nothing left to settle, or the answer is final", async () => {
		for (const settleAnswer of [
			{ status: 200, body: { settled: false } },
			{ status: 200, body: { settled: true, reservedMicros: "1" } },
			{ status: 403, body: { error: "forbidden" } },
			{ status: 400, body: { error: "bad" } },
		] as Answer[]) {
			const { gate, settlements } = await reservedFor(["call-1"], {
				settleAnswer,
			});
			gate.settle("run-1", { calls: [finished("call-1")] });
			await flush();
			gate.settle("run-1", { calls: [finished("call-1")] });
			expect(settlements, JSON.stringify(settleAnswer)).toHaveLength(1);
		}
	});

	it("never throws or waits, whatever the control plane does", async () => {
		const logs: string[] = [];
		const { gate } = await reservedFor(["call-1"], {
			logs,
			settleAnswer: async () => {
				throw new Error("boom");
			},
		});
		expect(() =>
			gate.settle("run-1", { calls: [finished("call-1")] }),
		).not.toThrow();
		await flush();
		expect(logs.join(" ")).toMatch(/boom/);
	});

	it("reports nothing when not signed in or not on a hosted provider, and does so once it is", async () => {
		let signedIn = false;
		const calls: Array<Record<string, unknown>> = [];
		// A gate whose sign-in comes and goes.
		const flaky = new BudgetGate({
			poster: {
				signedIn: () => signedIn,
				preflight: async () => allowed,
				settle: async (body) => {
					calls.push(body);
					return { status: 200, body: {} };
				},
			},
			isHosted: () => true,
			providerId: () => "databricks",
		});
		const { url, init } = servingRequest({ callId: "call-1" });
		signedIn = true;
		await flaky.wrap(async () => new Response("{}"))(url, init);
		signedIn = false;
		flaky.settle("run-1", { calls: [finished("call-1")] });
		expect(calls).toEqual([]);
		signedIn = true;
		flaky.settle("run-1", { calls: [finished("call-1")] });
		expect(calls).toHaveLength(1);
		const local = await reservedFor(["call-1"], { hosted: false });
		local.gate.settle("run-1", { calls: [finished("call-1")] });
		expect(local.settlements).toEqual([]);
	});

	it("forgets a run when it ends", async () => {
		const { gate, settlements } = await reservedFor(["call-1"]);
		gate.forget("run-1");
		gate.settle("run-1", { calls: [finished("call-1")] });
		expect(settlements).toEqual([]);
	});
});

describe("prompt caching", () => {
	it("prices the cached part of the prompt once a run has shown how much is cached", async () => {
		const { gate, fetch, asked } = gateWith(allowed);
		const { url, init } = servingRequest();
		await fetch(url, init);
		expect(asked[0]?.body.estimatedCachedInputTokens).toBe(0);
		gate.noteUsage("run-1", { inputTokens: 1_000, cachedInputTokens: 800 });
		await fetch(url, init);
		const body = asked[1]?.body as {
			estimatedInputTokens: number;
			estimatedCachedInputTokens: number;
		};
		expect(body.estimatedCachedInputTokens).toBe(
			Math.floor(body.estimatedInputTokens * 0.8),
		);
		// Another run is unaffected, and the run is forgotten when it ends.
		const other = servingRequest({ runId: "run-2" });
		await fetch(other.url, other.init);
		expect(asked[2]?.body.estimatedCachedInputTokens).toBe(0);
		gate.forget("run-1");
		await fetch(url, init);
		expect(asked[3]?.body.estimatedCachedInputTokens).toBe(0);
	});

	it("never assumes the whole prompt is cached, and ignores usage that says nothing", async () => {
		const { gate, fetch, asked } = gateWith(allowed);
		const { url, init } = servingRequest();
		gate.noteUsage("run-1", { inputTokens: 1_000, cachedInputTokens: 1_000 });
		await fetch(url, init);
		const body = asked[0]?.body as {
			estimatedInputTokens: number;
			estimatedCachedInputTokens: number;
		};
		expect(body.estimatedCachedInputTokens).toBe(
			Math.floor(body.estimatedInputTokens * 0.95),
		);
		gate.forget("run-1");
		gate.noteUsage("run-1", { inputTokens: 0, cachedInputTokens: 0 });
		gate.noteUsage("run-1", { inputTokens: 500 });
		await fetch(url, init);
		expect(asked[1]?.body.estimatedCachedInputTokens).toBe(0);
	});
});

describe("through the real provider", () => {
	const profile = {
		kind: "databricks",
		id: "dbx",
		workspaceUrl: WORKSPACE,
		apiMode: "serving-endpoints",
		auth: { type: "databricks-pat", token: "t" },
		defaultModel: "databricks-claude-opus-5-5",
	} as never;
	const stream = () =>
		new Response(
			[
				`data: ${JSON.stringify({ choices: [{ delta: { content: "Done." } }] })}`,
				`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`,
				"data: [DONE]",
				"",
			].join("\n\n"),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);

	async function run(answer: Answer) {
		const asked: Array<Record<string, unknown>> = [];
		const reached: string[] = [];
		const gate = new BudgetGate({
			poster: {
				signedIn: () => true,
				preflight: async (body) => {
					asked.push(body);
					return answer;
				},
				settle: async () => ({ status: 200, body: { settled: true } }),
			},
			isHosted: () => true,
			providerId: () => "databricks",
		});
		const provider = new OpenAICompatibleProvider(
			profile,
			gate.wrap(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { stream?: boolean };
				// The provider's capability probes are not part of the run.
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
					);
				reached.push(String(_url));
				return stream();
			}),
		);
		const events: Array<{ type: string }> = [];
		const turn = provider.complete(
			{
				sessionId: "chat-1",
				runId: "run-1",
				prompt: "hello",
				context: [],
			} as never,
			new AbortController().signal,
		);
		let failure: unknown;
		try {
			for (;;) {
				const step = await turn.next();
				if (step.done) break;
				events.push(step.value as { type: string });
			}
		} catch (error) {
			failure = error;
		}
		return { asked, reached, events, failure };
	}

	it("asks once for the model request, with the run and call it belongs to", async () => {
		const result = await run(allowed);
		expect(result.failure).toBeUndefined();
		expect(result.events.some((event) => event.type === "done")).toBe(true);
		expect(result.reached).toHaveLength(1);
		expect(result.asked).toHaveLength(1);
		expect(result.asked[0]).toMatchObject({
			runId: "run-1",
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
		});
		expect(String(result.asked[0]?.idempotencyKey)).toMatch(/^gate:run-1:/);
	});

	it("stops the run at the limit: the same error comes out, nothing is sent, nothing is retried", async () => {
		const result = await run(atLimit);
		expect(result.failure).toBeInstanceOf(BudgetExhaustedError);
		expect(result.reached).toEqual([]);
		// One ask. A provider that retried would have asked again.
		expect(result.asked).toHaveLength(1);
		expect(result.events.some((event) => event.type === "done")).toBe(false);
	});
});
