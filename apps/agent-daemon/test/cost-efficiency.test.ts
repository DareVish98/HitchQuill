import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createPruneState,
	isReadOnlyCommand,
	ProcessManager,
	pruneToolResults,
} from "@hitchquill/core";
import { ToolRequest } from "@hitchquill/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	deferAsyncEffect,
	deferEffect,
	ToolPrefetcher,
} from "../src/concurrent-tools.js";
import {
	applyCacheBreakpoints,
	cacheSupport,
	detectPrefixBreak,
	isPollingCommand,
	modelFamily,
	parseCacheUsage,
	prefixFingerprint,
	recordCacheRejection,
	resetCacheSupport,
} from "../src/prompt-cache.js";
import {
	DeterministicFakeProvider,
	OpenAICompatibleProvider,
} from "../src/provider.js";
import {
	approximateCallCostUsd,
	approximateRunCostUsd,
	resetBudgetPrices,
	runBudgetNotice,
	runBudgetStopReason,
} from "../src/run-budget.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import {
	pruneToolResults as pruneSpilledResults,
	removeSessionToolResults,
	saveFullOutput,
	spillToolResult,
} from "../src/tool-result-spill.js";
import { clearTranscripts } from "../src/transcript-cache.js";
import {
	cheapestUtilityCandidate,
	resetUtilityModelCache,
	utilityModel,
} from "../src/utility-model.js";
import {
	daemonWaitDeps,
	formatWaitResult,
	runWaitFor,
	validateWaitRequest,
	type WaitDeps,
	type WaitForRequest,
	waitForRequestFromArgs,
	waitPollsFromResult,
} from "../src/wait-tool.js";
import { waitFor } from "./support/wait-for.js";

// The organisation rate tables the price lookup reads (none by default).
process.env.HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE =
	"main.billing.cost_history";
process.env.HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE =
	"main.billing.model_pricing";

type Body = {
	messages: Array<Record<string, unknown>>;
	tools: unknown[];
	prompt_cache_key?: string;
};

function sse(...events: unknown[]): Response {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
		{ status: 200 },
	);
}

function toolCall(id: string, name: string, args: unknown): unknown {
	return {
		choices: [
			{
				delta: {
					tool_calls: [
						{
							index: 0,
							id,
							function: { name, arguments: JSON.stringify(args) },
						},
					],
				},
			},
		],
	};
}

function usage(prompt: number, extra: Record<string, unknown> = {}): unknown {
	return {
		choices: [{}],
		usage: { prompt_tokens: prompt, completion_tokens: 5, ...extra },
	};
}

/** Drives a provider run: `script(n)` answers the nth request; tool results
 * come from `result(name, n)`. */
async function drive(
	model: string,
	script: (call: number, body: Body) => Response,
	result: (request: { tool: string }, call: number) => string = () =>
		"file contents",
	profile: Record<string, unknown> = {
		kind: "databricks",
		id: "dbx",
		workspaceUrl: "https://workspace.example.com",
		apiMode: "serving-endpoints",
		auth: { type: "databricks-pat", token: "t" },
	},
) {
	const bodies: Body[] = [];
	const provider = new OpenAICompatibleProvider(
		{ ...profile, defaultModel: model } as never,
		async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as Body & {
				stream?: boolean;
			};
			// Databricks reasoning-capability probes are not part of the run.
			if (!body.stream)
				return new Response(
					JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
					{ status: 200 },
				);
			bodies.push(body);
			return script(bodies.length, body);
		},
	);
	const events: Array<Record<string, unknown>> = [];
	const run = provider.complete(
		{ sessionId: "chat-1", prompt: "fix the bug", context: [] } as never,
		new AbortController().signal,
	);
	let answer: string | undefined;
	for (;;) {
		const step = await run.next(answer);
		if (step.done) break;
		events.push(step.value as Record<string, unknown>);
		answer =
			step.value.type === "tool_request"
				? result(step.value.request, bodies.length)
				: undefined;
	}
	const done = events.find((event) => event.type === "done") as
		| { usage?: { calls: Array<Record<string, unknown>> } }
		| undefined;
	return { bodies, events, calls: done?.usage?.calls ?? [] };
}

/** Request messages with cache markers removed (what the provider caches). */
function unmarked(messages: Array<Record<string, unknown>>) {
	return messages.map((message) => {
		const content = message.content;
		if (!Array.isArray(content)) return message;
		const parts = content.map((part) => {
			const { cache_control: _marker, ...rest } = part as Record<
				string,
				unknown
			>;
			return rest;
		});
		return parts.length === 1 && parts[0]?.type === "text"
			? { ...message, content: parts[0].text }
			: { ...message, content: parts };
	});
}

function markerCount(body: Body): number {
	return JSON.stringify(body.messages).split('"cache_control"').length - 1;
}

beforeEach(() => {
	clearTranscripts();
	resetBudgetPrices();
	resetCacheSupport();
	resetUtilityModelCache();
});

describe("prompt cache wire format", () => {
	it("classifies model families", () => {
		expect(modelFamily("team_claude-opus-5-5")).toBe("claude");
		expect(modelFamily("databricks-claude-sonnet-4")).toBe("claude");
		expect(modelFamily("team_gpt-6-luna")).toBe("gpt");
		expect(modelFamily("llama-3")).toBe("other");
	});

	it("puts at most four breakpoints on system, the newest and previous tail", () => {
		const messages = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hi" },
			{ role: "assistant", content: null, tool_calls: [{ id: "a" }] },
			{ role: "tool", tool_call_id: "a", content: "one" },
			{ role: "assistant", content: null, tool_calls: [{ id: "b" }] },
			{ role: "tool", tool_call_id: "b", content: "two" },
		];
		const { messages: marked, markers } = applyCacheBreakpoints(messages, {
			level: "full",
			longTtl: false,
			previousLength: 4,
		});
		expect(markers).toBe(3);
		expect(marked[0]?.content).toEqual([
			{ type: "text", text: "sys", cache_control: { type: "ephemeral" } },
		]);
		expect(marked[3]?.content).toEqual([
			{ type: "text", text: "one", cache_control: { type: "ephemeral" } },
		]);
		expect(marked[5]?.content).toEqual([
			{ type: "text", text: "two", cache_control: { type: "ephemeral" } },
		]);
		expect(messages[5]?.content).toBe("two");
		expect(
			applyCacheBreakpoints(messages, { level: "system", longTtl: true })
				.markers,
		).toBe(1);
	});

	it("reads OpenAI and Anthropic-passthrough cache usage", () => {
		expect(
			parseCacheUsage({
				prompt_tokens: 1_000,
				prompt_tokens_details: { cached_tokens: 900 },
			}),
		).toEqual({ inputTokens: 1_000, cachedInputTokens: 900 });
		// Anthropic counts exclude cache reads/writes; they are added back.
		expect(
			parseCacheUsage({
				prompt_tokens: 50,
				cache_read_input_tokens: 900,
				cache_creation_input_tokens: 100,
			}),
		).toEqual({
			inputTokens: 1_050,
			cachedInputTokens: 900,
			cacheWriteTokens: 100,
		});
	});

	it("downgrades only the rejected cache field", () => {
		const used = { markers: 2, longTtl: true, cacheKey: false };
		expect(
			recordCacheRejection("p", "m", used, 400, "ttl is not supported"),
		).toBe(true);
		expect(
			recordCacheRejection(
				"p",
				"m",
				{ ...used, longTtl: false },
				400,
				"cache_control: Extra inputs are not permitted",
			),
		).toBe(true);
		expect(recordCacheRejection("p", "m", used, 400, "context too long")).toBe(
			false,
		);
		expect(recordCacheRejection("p", "m", used, 500, "cache_control")).toBe(
			false,
		);
	});

	it("leaves caching alone when a 400 is about some other field", () => {
		resetCacheSupport();
		const used = { markers: 3, longTtl: true, cacheKey: false };
		for (const body of [
			"Extra inputs are not permitted: thinking.display",
			"unrecognized request argument supplied: reasoning_effort",
			"Unknown parameter: 'foo'",
		])
			expect(recordCacheRejection("p", "claude", used, 400, body)).toBe(false);
		expect(cacheSupport("p", "claude")).toEqual({
			breakpoints: "full",
			longTtl: true,
			cacheKey: true,
		});
	});

	it("forgets a downgrade after ten minutes", () => {
		resetCacheSupport();
		const used = { markers: 3, longTtl: false, cacheKey: false };
		const start = 1_000_000;
		expect(
			recordCacheRejection(
				"p",
				"claude",
				used,
				400,
				"cache_control not allowed",
				start,
			),
		).toBe(true);
		expect(cacheSupport("p", "claude", start + 60_000).breakpoints).toBe(
			"system",
		);
		expect(cacheSupport("p", "claude", start + 11 * 60_000).breakpoints).toBe(
			"full",
		);
	});

	it("sends Claude breakpoints and records cache reads per call", async () => {
		const { bodies, calls } = await drive("team_claude-opus-5-5", (call) =>
			call === 1
				? sse(
						toolCall("c1", "read_file", { path: "a.ts" }),
						usage(4_000, { cache_creation_input_tokens: 3_900 }),
					)
				: sse(
						{ choices: [{ delta: { content: "done" } }] },
						usage(4_200, {
							prompt_tokens_details: {
								cached_tokens: 3_900,
								cache_creation_tokens: 250,
							},
						}),
					),
		);
		expect(markerCount(bodies[0] as Body)).toBe(2);
		expect(markerCount(bodies[1] as Body)).toBe(3);
		expect(bodies[0]?.prompt_cache_key).toBeUndefined();
		expect(calls[0]).toMatchObject({
			cacheWriteTokens: 3_900,
			cacheMarkers: 2,
		});
		expect(calls[1]).toMatchObject({
			inputTokens: 4_200,
			cachedInputTokens: 3_900,
			cacheWriteTokens: 250,
			cacheMarkers: 3,
		});
	});

	it("gives GPT endpoints on Databricks a stable per-session cache key", async () => {
		const { bodies } = await drive("team_gpt-5-2", (call) =>
			call === 1
				? sse(toolCall("c1", "read_file", { path: "a.ts" }), usage(100))
				: sse({ choices: [{ delta: { content: "ok" } }] }, usage(120)),
		);
		expect(bodies[0]?.prompt_cache_key).toMatch(/^[a-f0-9]{32}$/);
		expect(bodies[1]?.prompt_cache_key).toBe(bodies[0]?.prompt_cache_key);
		expect(markerCount(bodies[0] as Body)).toBe(0);
	});

	it("retries without cache markers an endpoint rejects, and remembers", async () => {
		const first = await drive("team_claude-sonnet-4", (_call, body) =>
			markerCount(body) > 0
				? new Response(
						JSON.stringify({
							message: "cache_control: Extra inputs are not permitted",
						}),
						{ status: 400 },
					)
				: sse({ choices: [{ delta: { content: "ok" } }] }, usage(10)),
		);
		// Rejected twice (full → system → off), then succeeds without markers.
		expect(first.bodies.map(markerCount)).toEqual([2, 1, 0]);
		const second = await drive("team_claude-sonnet-4", () =>
			sse({ choices: [{ delta: { content: "ok" } }] }, usage(10)),
		);
		expect(second.bodies.map(markerCount)).toEqual([0]);
	});
});

describe("byte-stable prefix", () => {
	it("two consecutive tool rounds resend an identical prefix", async () => {
		const { bodies, calls } = await drive(
			"team_claude-opus-5-5",
			(call) =>
				call <= 2
					? sse(
							toolCall(`c${call}`, "read_file", { path: `f${call}.ts` }),
							usage(1_000 * call),
						)
					: sse({ choices: [{ delta: { content: "done" } }] }, usage(3_000)),
			(_request, call) => `contents of file ${call}`,
		);
		expect(bodies).toHaveLength(3);
		for (const index of [1, 2]) {
			const previous = unmarked(bodies[index - 1]?.messages ?? []);
			const next = unmarked(bodies[index]?.messages ?? []);
			expect(next.slice(0, previous.length)).toEqual(previous);
			expect(bodies[index]?.tools).toEqual(bodies[index - 1]?.tools);
		}
		expect(calls.map((call) => call.prefixBreak)).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(new Set(calls.map((call) => call.prefixHash)).size).toBe(1);
	});

	it("names the segment that changed", () => {
		const base = prefixFingerprint(
			[{ name: "a" }],
			[
				{ role: "system", content: "s" },
				{ role: "user", content: "u" },
			],
		);
		expect(
			detectPrefixBreak(
				base,
				prefixFingerprint(
					[{ name: "a" }],
					[
						{ role: "system", content: "s" },
						{ role: "user", content: "u" },
						{ role: "tool", content: "new" },
					],
				),
			),
		).toBeUndefined();
		expect(
			detectPrefixBreak(
				base,
				prefixFingerprint(
					[{ name: "b" }],
					[
						{ role: "system", content: "s" },
						{ role: "user", content: "u" },
					],
				),
			),
		).toEqual({ segment: "tools" });
		expect(
			detectPrefixBreak(
				base,
				prefixFingerprint(
					[{ name: "a" }],
					[
						{ role: "system", content: "s2" },
						{ role: "user", content: "u" },
					],
				),
			),
		).toEqual({ segment: "system" });
		expect(
			detectPrefixBreak(
				base,
				prefixFingerprint(
					[{ name: "a" }],
					[
						{ role: "system", content: "s" },
						{ role: "user", content: "edited" },
					],
				),
			),
		).toEqual({ segment: "messages", index: 0 });
	});
});

describe("cross-turn prefix", () => {
	async function turn(
		prompt: Record<string, unknown>,
		script: (call: number) => Response,
		result: string,
	) {
		const bodies: Body[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "dbx",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
				defaultModel: "team_claude-opus-5-5",
			} as never,
			async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Body & {
					stream?: boolean;
				};
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
					);
				bodies.push(body);
				return script(bodies.length);
			},
		);
		const run = provider.complete(
			prompt as never,
			new AbortController().signal,
		);
		let answer: string | undefined;
		for (;;) {
			const step = await run.next(answer);
			if (step.done) break;
			answer = step.value.type === "tool_request" ? result : undefined;
		}
		return bodies;
	}

	it("turn N+1 request's prefix through turn N is byte-identical", async () => {
		const at = "2026-10-20T00:00:00.000Z";
		const narration = {
			choices: [{ delta: { content: "Reading both files." } }],
		};
		const parallel = {
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "c1",
								function: {
									name: "read_file",
									arguments: '{"path":"a.ts"}',
								},
							},
							{
								index: 1,
								id: "c2",
								function: {
									name: "read_file",
									arguments: '{"path":"b.ts"}',
								},
							},
						],
					},
				},
			],
		};
		const first = await turn(
			{
				sessionId: "chat-x",
				prompt: "fix it",
				context: [
					{
						path: "a.ts",
						content: "export const a = 1;",
						reason: "active editor",
					},
				],
				history: [{ id: "u1", role: "user", content: "fix it", createdAt: at }],
			},
			(call) =>
				call === 1
					? sse(narration, parallel, usage(1_000))
					: sse({ choices: [{ delta: { content: "Fixed." } }] }, usage(1_100)),
			"bounded result as sent",
		);
		// What the server persisted for turn 1: raw results, one assistant
		// message per call, a reasoning note, and the final answer.
		const history = [
			{ id: "u1", role: "user", content: "fix it", createdAt: at },
			{
				id: "r1",
				role: "assistant",
				content: "thinking…",
				metadata: { reasoning: true },
				createdAt: at,
			},
			{
				id: "a1",
				role: "assistant",
				content: "Reading both files.",
				toolRequest: {
					id: "c1",
					tool: "readFile",
					arguments: { path: "a.ts" },
				},
				createdAt: at,
			},
			{
				id: "t1",
				role: "tool",
				content: "raw full result ".repeat(500),
				toolCallId: "c1",
				createdAt: at,
			},
			{
				id: "a2",
				role: "assistant",
				content: "",
				toolRequest: {
					id: "c2",
					tool: "readFile",
					arguments: { path: "b.ts" },
				},
				createdAt: at,
			},
			{
				id: "t2",
				role: "tool",
				content: "raw full result ".repeat(500),
				toolCallId: "c2",
				createdAt: at,
			},
			{ id: "a3", role: "assistant", content: "Fixed.", createdAt: at },
			{ id: "u2", role: "user", content: "now add a test", createdAt: at },
		];
		const second = await turn(
			{
				sessionId: "chat-x",
				prompt: "now add a test",
				context: [
					{
						path: "b.ts",
						content: "export const b = 2;",
						reason: "active editor",
					},
				],
				history,
			},
			() => sse({ choices: [{ delta: { content: "Added." } }] }, usage(1_200)),
			"",
		);
		const sent = unmarked(first.at(-1)?.messages ?? []);
		const next = unmarked(second[0]?.messages ?? []);
		expect(next.slice(0, sent.length)).toEqual(sent);
		// Turn 1's context stays on its own message; turn 2's goes on the new one.
		expect(JSON.stringify(next[1])).toContain("export const a = 1;");
		expect(JSON.stringify(next.at(-1))).toContain("export const b = 2;");
		expect(JSON.stringify(next.at(-1))).toContain("now add a test");
		expect(next.at(-2)).toMatchObject({ role: "assistant", content: "Fixed." });
	});

	it("falls back to plain replay when the history diverged", async () => {
		const at = "2026-10-20T00:00:00.000Z";
		await turn(
			{
				sessionId: "chat-y",
				prompt: "one",
				context: [{ path: "a", content: "ctx-1", reason: "r" }],
				history: [{ id: "u1", role: "user", content: "one", createdAt: at }],
			},
			() => sse({ choices: [{ delta: { content: "ok" } }] }, usage(10)),
			"",
		);
		const second = await turn(
			{
				sessionId: "chat-y",
				prompt: "two",
				context: [],
				history: [
					{
						id: "s",
						role: "user",
						content: "[summary of earlier turns]",
						createdAt: at,
					},
					{ id: "u2", role: "user", content: "two", createdAt: at },
				],
			},
			() => sse({ choices: [{ delta: { content: "ok" } }] }, usage(10)),
			"",
		);
		expect(JSON.stringify(second[0]?.messages)).not.toContain("ctx-1");
	});
});

describe("batched pruning", () => {
	function toolRounds(count: number, size = 1_000) {
		const items: Array<Record<string, unknown>> = [
			{ role: "system", content: "s" },
			{ role: "user", content: "u" },
		];
		for (let index = 0; index < count; index++) {
			items.push({
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: `c${index}`,
						function: {
							name: index === 0 ? "update_plan" : "run",
							arguments: `{"command":"cmd${index}"}`,
						},
					},
				],
			});
			items.push({
				role: "tool",
				tool_call_id: `c${index}`,
				content: `${index}:${"x".repeat(size)}`,
			});
		}
		return items;
	}

	it("rewrites earlier messages only in one deliberate batch pass", () => {
		// A run that has already gone on long enough for a pass to pay back.
		const state = createPruneState();
		state.calls = 200;
		const items = toolRounds(15);
		expect(pruneToolResults(items, state)).toBeUndefined();
		const before = JSON.stringify(items);
		expect(pruneToolResults(items, state)).toBeUndefined();
		expect(JSON.stringify(items)).toBe(before);
		items.push(...toolRounds(16).slice(-2));
		const pass = pruneToolResults(items, state);
		expect(pass).toMatchObject({ reason: "batch", pruned: 12 });
		// The plan result is pinned; the three newest stay verbatim.
		expect(String(items[3]?.content)).toHaveLength(1_002);
		expect(String(items.at(-1)?.content)).toHaveLength(1_003);
		expect(String(items[5]?.content)).toContain("[Older tool output ");
		expect(pruneToolResults(items, state)).toBeUndefined();
	});

	it("stubs stale results with tool and arguments past the threshold", () => {
		const state = createPruneState();
		const items = toolRounds(6, 4_000);
		const pass = pruneToolResults(items, state, { contextWindow: 8_000 });
		expect(pass?.reason).toBe("threshold");
		expect(items[5]?.content).toBe(
			'[tool result elided: run {"command":"cmd1"}; re-run it or read the file it inspected if the detail is needed]',
		);
		expect(String(items[3]?.content).length).toBeGreaterThan(4_000);
		// Still over the threshold: later passes wait for a batch of six.
		const more = toolRounds(12, 4_000);
		for (let round = 6; round < 12; round++) {
			items.push(...more.slice(2 + round * 2, 4 + round * 2));
			const next = pruneToolResults(items, state, { contextWindow: 8_000 });
			expect(next?.reason).toBe(round < 11 ? undefined : "threshold");
		}
	});

	it("prunes Responses API items and replaces duplicates as they arrive", () => {
		const state = createPruneState();
		const items: Array<Record<string, unknown>> = [
			{ role: "system", content: "s" },
		];
		for (let index = 0; index < 6; index++) {
			items.push({
				type: "function_call",
				call_id: `c${index}`,
				name: "grep_search",
				arguments: `{"pattern":"p${index}"}`,
			});
			items.push({
				type: "function_call_output",
				call_id: `c${index}`,
				output:
					index === 5
						? `0:${"z".repeat(3_000)}`
						: `${index}:${"z".repeat(3_000)}`,
			});
		}
		const pass = pruneToolResults(items, state, { contextWindow: 3_000 });
		expect(pass?.reason).toBe("threshold");
		expect(items[2]?.output).toBe(
			'[tool result elided: grep_search {"pattern":"p0"}; re-run it or read the file it inspected if the detail is needed]',
		);
		expect(String(items[12]?.output)).toMatch(
			/^\[Duplicate tool output omitted; identical to earlier result/,
		);
	});

	function pruneBreaks(rounds: number) {
		return drive(
			"team_claude-opus-5-5",
			(call) =>
				call <= rounds
					? sse(
							toolCall(`c${call}`, "grep_search", { pattern: `p${call}` }),
							usage(1_000),
						)
					: sse({ choices: [{ delta: { content: "done" } }] }, usage(1_000)),
			(_request, call) => `${call}:${"y".repeat(1_200)}`,
		).then(({ calls }) =>
			calls
				.map((call) => [call.prefixBreak, call.prunedResults] as const)
				.filter(([segment]) => segment),
		);
	}

	it("does not prune a short run: it would not recoup the cache rewrite", async () => {
		expect(await pruneBreaks(16)).toEqual([]);
	});

	it("never prunes a warm cache by default, however long the run", async () => {
		// Each pass rewrote the prompt after the change at the write price; like
		// Claude Code, a warm cache is left alone until the window forces it.
		expect(await pruneBreaks(150)).toEqual([]);
	});

	it("records the prune on the call that rebuilt the cache in a long run (HITCHQUILL_PRUNE_WARM=1)", async () => {
		process.env.HITCHQUILL_PRUNE_WARM = "1";
		const breaks = await pruneBreaks(150).finally(() => {
			delete process.env.HITCHQUILL_PRUNE_WARM;
		});
		expect(breaks.length).toBeGreaterThan(0);
		// Only deliberate prunes, each of a whole batch, and well under one per dozen.
		for (const [segment, pruned] of breaks) {
			expect(segment).toBe("prune");
			expect(pruned).toBeGreaterThanOrEqual(12);
		}
		expect(breaks.length).toBeLessThan(150 / 12);
	});
});

describe("wait_for", () => {
	function request(fields: Record<string, unknown>): WaitForRequest {
		return ToolRequest.parse({
			id: "w1",
			tool: "waitFor",
			...fields,
		}) as WaitForRequest;
	}

	function fakeDeps(outputs: string[]): WaitDeps & { polls: number } {
		let clock = 0;
		const deps = {
			polls: 0,
			async runCommand() {
				const output = outputs[Math.min(deps.polls, outputs.length - 1)] ?? "";
				deps.polls++;
				return { exitCode: 0, stdout: output, stderr: "" };
			},
			async statFile() {
				return undefined;
			},
			processStatus: () => undefined,
			taskStatus: () => undefined,
			async sleep(ms: number) {
				clock += ms;
			},
			now: () => clock,
		};
		return deps;
	}

	it("waits for a CI pipeline to settle without model calls", async () => {
		const deps = fakeDeps([
			"build: running (1m 2s)\ntest: pending",
			"build: running (1m 32s)\ntest: pending",
			"build: success\ntest: running",
			"build: success\ntest: failed",
		]);
		const wait = request({
			condition: "command",
			command: "glab",
			args: ["ci", "status"],
			intervalSeconds: 30,
		});
		validateWaitRequest(wait, isReadOnlyCommand);
		const result = await runWaitFor(wait, deps, new AbortController().signal);
		expect(result).toMatchObject({ outcome: "failed", polls: 4 });
		// The duration-only change between poll 1 and 2 is not a transition.
		expect(result.transitions).toHaveLength(3);
		const text = formatWaitResult(wait, result);
		expect(text).toContain("polls: 4, every 30s");
		expect(waitPollsFromResult(text)).toBe(4);
	});

	it("honours success patterns, stability and timeouts", async () => {
		const success = await runWaitFor(
			request({
				condition: "command",
				command: "cat",
				args: ["status"],
				successPattern: "^deployed",
			}),
			fakeDeps(["deploying", "deploying", "deployed v2"]),
			new AbortController().signal,
		);
		expect(success).toMatchObject({ outcome: "succeeded", polls: 3 });
		const stable = await runWaitFor(
			request({
				condition: "command",
				command: "cat",
				args: ["log"],
				until: "stable",
			}),
			fakeDeps(["a", "a b", "a b"]),
			new AbortController().signal,
		);
		expect(stable).toMatchObject({ outcome: "stable", polls: 3 });
		const timeout = await runWaitFor(
			request({
				condition: "command",
				command: "cat",
				args: ["status"],
				successPattern: "never",
				intervalSeconds: 60,
				timeoutSeconds: 300,
			}),
			fakeDeps(["waiting"]),
			new AbortController().signal,
		);
		// Polls at 0, 60, …, 300s, then gives up.
		expect(timeout).toMatchObject({ outcome: "timed_out", polls: 6 });
	});

	it("ends a wait at once when the status command itself is broken", async () => {
		let polls = 0;
		const deps: WaitDeps = {
			...fakeDeps([""]),
			async runCommand() {
				polls++;
				return {
					exitCode: 2,
					stdout: "",
					stderr: "usage: grep [-abcdDEFGHhIJLlMmnOopqRSsUVvwXxZz] pattern",
				};
			},
		};
		const result = await runWaitFor(
			request({
				condition: "command",
				command: "grep",
				args: ["-E"],
				successPattern: "DONE=",
			}),
			deps,
			new AbortController().signal,
		);
		expect(result).toMatchObject({ outcome: "failed", polls: 1 });
		expect(polls).toBe(1);
		expect(result.lastOutput).toContain("status command itself failed");
	});

	it("refuses a file reader with no file, and reads path or a string of args", () => {
		// The chat that waited 30 minutes for a deploy that had finished:
		// `cat` with no file read nothing on every poll.
		expect(() =>
			validateWaitRequest(
				request({
					condition: "command",
					command: "cat",
					successPattern: "DONE=",
				}),
				isReadOnlyCommand,
			),
		).toThrow(/names no file/);
		expect(() =>
			validateWaitRequest(
				request({ condition: "command", command: "grep", args: ["DONE="] }),
				isReadOnlyCommand,
			),
		).toThrow(/names no file/);
		expect(() =>
			validateWaitRequest(
				request({
					condition: "command",
					command: "grep",
					args: ["-E", "DONE=", ".hitchquill/deploy.log"],
				}),
				isReadOnlyCommand,
			),
		).not.toThrow();
		// The file given as path, or args sent as one string, is not dropped.
		expect(
			waitForRequestFromArgs("w", {
				condition: "command",
				command: "cat",
				path: ".hitchquill/deploy.log",
			}).args,
		).toEqual([".hitchquill/deploy.log"]);
		expect(
			waitForRequestFromArgs("w", {
				condition: "command",
				command: "grep",
				args: "DONE= .hitchquill/deploy.log",
			}).args,
		).toEqual(["DONE=", ".hitchquill/deploy.log"]);
	});

	it("gives a poll no input, so a command that reads it ends at once", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-wait-stdin-"));
		const deps = daemonWaitDeps({
			root,
			runner: new ProcessManager({ workspaceRoot: root }),
			processes: [],
			taskStatus: () => undefined,
		});
		const started = Date.now();
		const result = await deps.runCommand("cat", [], undefined, 10_000);
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(result).toMatchObject({ exitCode: 0, stdout: "" });
		expect(result.timedOut).toBeFalsy();
	});

	it("a poll that never returns at all cannot hold the wait", async () => {
		vi.useFakeTimers();
		try {
			const deps: WaitDeps = {
				...fakeDeps([""]),
				// A process whose result promise never settles.
				runCommand: () => new Promise(() => undefined),
			};
			const done = runWaitFor(
				request({
					condition: "command",
					command: "glab",
					args: ["ci", "status"],
					intervalSeconds: 5,
				}),
				deps,
				new AbortController().signal,
			);
			await vi.advanceTimersByTimeAsync(30_000);
			const result = await done;
			expect(result).toMatchObject({ outcome: "failed", polls: 1 });
			expect(result.lastOutput).toContain("did not finish within a poll");
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends after three identical sign-in or not-found errors, not at the timeout", async () => {
		let polls = 0;
		const deps: WaitDeps = {
			...fakeDeps([""]),
			async runCommand() {
				polls++;
				return {
					exitCode: 1,
					stdout: "",
					stderr: "glab: 401 Unauthorized: token expired",
				};
			},
		};
		const result = await runWaitFor(
			request({
				condition: "command",
				command: "glab",
				args: ["ci", "status"],
				timeoutSeconds: 1800,
			}),
			deps,
			new AbortController().signal,
		);
		expect(result).toMatchObject({ outcome: "failed", polls: 3 });
		expect(polls).toBe(3);
		expect(result.lastOutput).toContain("kept failing the same way");
	});

	it("a CI check that errors is not read as a settled pipeline", async () => {
		const outputs = [
			{ exitCode: 1, stdout: "", stderr: "dial tcp: i/o timeout" },
			{ exitCode: 1, stdout: "build: failed\ntest: canceled", stderr: "" },
		];
		let polls = 0;
		const deps: WaitDeps = {
			...fakeDeps([""]),
			async runCommand() {
				return outputs[Math.min(polls++, outputs.length - 1)];
			},
		};
		const result = await runWaitFor(
			request({
				condition: "command",
				command: "glab",
				args: ["ci", "status"],
			}),
			deps,
			new AbortController().signal,
		);
		// The network error is not "succeeded"; the failed pipeline is "failed".
		expect(result).toMatchObject({ outcome: "failed", polls: 2 });
	});

	it("keeps waiting for a log that does not exist yet", async () => {
		let polls = 0;
		const deps: WaitDeps = {
			...fakeDeps([""]),
			async runCommand() {
				polls++;
				return polls < 3
					? {
							exitCode: 1,
							stdout: "",
							stderr: "cat: .hitchquill/deploy.log: No such file or directory",
						}
					: {
							exitCode: 0,
							stdout: "10:21:23 success\nDONE=success",
							stderr: "",
						};
			},
		};
		const result = await runWaitFor(
			request({
				condition: "command",
				command: "cat",
				args: [".hitchquill/deploy.log"],
				successPattern: "DONE=",
			}),
			deps,
			new AbortController().signal,
		);
		expect(result).toMatchObject({ outcome: "succeeded", polls: 3 });
	});

	it("ends the wait when the first poll never finishes", async () => {
		const deps: WaitDeps = {
			...fakeDeps([""]),
			async runCommand() {
				return { exitCode: null, stdout: "", stderr: "", timedOut: true };
			},
		};
		const result = await runWaitFor(
			request({
				condition: "command",
				command: "tail",
				args: ["-f", "log"],
				successPattern: "DONE=",
			}),
			deps,
			new AbortController().signal,
		);
		expect(result).toMatchObject({ outcome: "failed", polls: 1 });
		expect(result.lastOutput).toContain("did not finish within a poll");
	});

	it("refuses to poll a command that can change state", () => {
		expect(() =>
			validateWaitRequest(
				request({ condition: "command", command: "rm", args: ["-rf", "x"] }),
				isReadOnlyCommand,
			),
		).toThrow(/only polls read-only status commands/);
	});

	it("parses a wait_for call and credits the avoided polls to the next call", async () => {
		// The main chat starts on the 1-hour cache by default; this checks the
		// wait-driven switch from the short lifetime.
		const previousTtl = process.env.HITCHQUILL_PROMPT_CACHE_TTL;
		process.env.HITCHQUILL_PROMPT_CACHE_TTL = "5m";
		const { events, calls, bodies } = await drive(
			"team_claude-opus-5-5",
			(call) =>
				call === 1
					? sse(
							toolCall("w1", "wait_for", {
								condition: "command",
								command: "glab ci status",
								timeout_seconds: 1800,
							}),
							usage(300_000),
						)
					: sse({ choices: [{ delta: { content: "green" } }] }, usage(300_500)),
			() =>
				"Condition met after 20m waiting on `glab ci status` (polls: 41, every 30s).",
		);
		const requested = events.find((event) => event.type === "tool_request") as {
			request: Record<string, unknown>;
		};
		expect(requested.request).toMatchObject({
			tool: "waitFor",
			command: "glab",
			args: ["ci", "status"],
			timeoutSeconds: 1800,
		});
		expect(calls[1]).toMatchObject({
			waitPollsAvoided: 40,
			waitSavedTokens: 12_000_000,
		});
		// A long wait asks for the one-hour cache TTL from then on.
		expect(JSON.stringify(bodies[1]?.messages)).toContain('"ttl":"1h"');
		expect(JSON.stringify(bodies[0]?.messages)).not.toContain('"ttl"');
		if (previousTtl === undefined)
			delete process.env.HITCHQUILL_PROMPT_CACHE_TTL;
		else process.env.HITCHQUILL_PROMPT_CACHE_TTL = previousTtl;
	});

	it("asks for the 1-hour cache from the first call of a main chat", async () => {
		const { bodies } = await drive("team_claude-opus-5-5", () =>
			sse({ choices: [{ delta: { content: "ok" } }] }, usage(1_000)),
		);
		expect(JSON.stringify(bodies[0]?.messages)).toContain('"ttl":"1h"');
	});

	it("tags calls that follow a sleep/status polling loop", async () => {
		expect(isPollingCommand("bash", ["-c", "sleep 60 && glab ci status"])).toBe(
			true,
		);
		expect(isPollingCommand("gh", ["pr", "checks"])).toBe(true);
		expect(isPollingCommand("pnpm", ["test"])).toBe(false);
		const { calls } = await drive("team_gpt-5-2", (call) =>
			call === 1
				? sse(
						toolCall("r1", "run", {
							command: "bash",
							args: ["-c", "sleep 60 && glab ci status"],
						}),
						usage(100),
					)
				: sse({ choices: [{ delta: { content: "ok" } }] }, usage(100)),
		);
		expect(calls[0]?.pollingLoop).toBeUndefined();
		expect(calls[1]?.pollingLoop).toBe(true);
	});

	it("runs a read-only wait in the daemon through the fake provider", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-wait-"));
		await writeFile(join(root, "status.txt"), "pipeline passed\n");
		const messages: Array<Record<string, unknown>> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({
				events: [
					{
						type: "tool_request",
						request: {
							id: "wait-1",
							tool: "waitFor",
							condition: "command",
							command: "cat",
							args: ["status.txt"],
							successPattern: "passed",
							intervalSeconds: 5,
							timeoutSeconds: 60,
						},
						reason: "wait for CI",
					},
					{
						type: "tool_request",
						request: {
							id: "wait-2",
							tool: "waitFor",
							condition: "command",
							command: "rm",
							args: ["status.txt"],
							intervalSeconds: 5,
							timeoutSeconds: 60,
						},
						reason: "bad wait",
					},
					{ type: "done" },
				] as never,
			}),
			(message) => messages.push(message as Record<string, unknown>),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				checkpointRoot: join(root, "checkpoints"),
				harnesses: { defaultHarnessId: "native" },
			},
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "wait for CI" },
		});
		const updates = () =>
			messages
				.filter((message) => message.method === "session/update")
				.map(
					(message) =>
						(message.params as { event: Record<string, unknown> }).event,
				);
		// Without a grant the status command is approved once for the wait.
		await waitFor(
			() => updates().some((event) => event.type === "approval_request"),
			{ intervalMs: 10 },
		);
		expect(
			updates().find((event) => event.type === "approval_request"),
		).toMatchObject({ requestId: "wait-1", effect: "execute" });
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "approval/decide",
			params: {
				sessionId: "s1",
				runId: "r1",
				requestId: "wait-1",
				decision: "approve",
			},
		});
		await waitFor(() => updates().some((event) => event.type === "done"), {
			intervalMs: 10,
		});
		const results = updates().filter((event) => event.type === "tool_result");
		expect(String(results[0]?.result)).toMatch(
			/^Condition met after \d+s waiting on `cat status.txt` \(polls: 1, every 5s\)/,
		);
		expect(String(results[1]?.result)).toContain(
			"only polls read-only status commands",
		);
		expect(await readFile(join(root, "status.txt"), "utf8")).toContain(
			"passed",
		);
		await server.shutdown();
	});
});

describe("large tool results", () => {
	it("saves the full output and points the model at it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-spill-"));
		const output = Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join(
			"\n",
		);
		const bounded = await spillToolResult(output, {
			workspaceRoot: root,
			sessionId: "chat/1",
			tool: "run",
		});
		expect(bounded.length).toBeLessThanOrEqual(4_200);
		const path = bounded.match(/Full output saved to (\S+)/)?.[1] ?? "";
		// Absolute, so it reads the same from any folder a step works in.
		expect(path).toBe(
			join(
				root,
				".hitchquill",
				"tool-results",
				"chat_1",
				path.split("/").at(-1) ?? "",
			),
		);
		expect(path.split("/").at(-1)).toMatch(/^[a-f0-9]{16}\.txt$/);
		expect(await readFile(path, "utf8")).toBe(output);
		expect(bounded).toContain("read_file (offset/limit)");
		const small = await spillToolResult("ok", {
			workspaceRoot: root,
			sessionId: "chat/1",
			tool: "run",
		});
		expect(small).toBe("ok");
	});
});

describe("sub-agent output saved for the parent", () => {
	it("saves the full text beside the session's spill files and says where", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-save-"));
		const full = `report ${"y".repeat(9_000)}`;
		const path = await saveFullOutput(full, {
			workspaceRoot: root,
			sessionId: "chat/1",
			name: "subagent-run 7",
		});
		expect(path).toMatch(
			/^\.hitchquill\/tool-results\/chat_1\/subagent-run_7-[a-f0-9]{12}\.txt$/,
		);
		expect(await readFile(join(root, path ?? ""), "utf8")).toBe(full);
	});
});

describe("utility model", () => {
	it("prefers a configured endpoint, then the cheapest listed class", async () => {
		expect(
			cheapestUtilityCandidate([
				{ id: "team_claude-opus-5-5" },
				{ id: "team_gpt-5-mini" },
				{ id: "team_claude-haiku-4-5" },
			]),
		).toBe("team_claude-haiku-4-5");
		expect(
			cheapestUtilityCandidate([
				{ id: "team_claude-haiku-4-5", state: "NOT_READY" },
				{ id: "team_claude-opus-5-5" },
			]),
		).toBeUndefined();
		const provider = {
			listModels: async () => [
				{
					id: "team_gemini-2-5-flash",
					source: "databricks-endpoint" as const,
				},
			],
		};
		expect(
			await utilityModel("main", provider, {
				HITCHQUILL_UTILITY_MODEL: "cheap-1",
			}),
		).toBe("cheap-1");
		expect(
			await utilityModel("main", provider, {
				HITCHQUILL_UTILITY_MODEL: "same",
			}),
		).toBe("main");
		expect(await utilityModel("main", provider, {})).toBe(
			"team_gemini-2-5-flash",
		);
		expect(await utilityModel("main", undefined, {})).toBe("main");
	});
});

describe("run budget", () => {
	it("warns once when a run's estimate passes the budget", () => {
		const warned = new Set<string>();
		const usage = {
			inputTokens: 1_000_000,
			outputTokens: 10_000,
			cachedInputTokens: 900_000,
			model: "team_claude-opus-5-5",
		};
		// 100K uncached × $5 + 900K cached × $0.5 + 10K × $25 per million.
		expect(approximateRunCostUsd(usage)).toBeCloseTo(1.2, 5);
		expect(runBudgetNotice("r", usage, warned, 2)).toBeUndefined();
		const notice = runBudgetNotice("r", usage, warned, 1);
		expect(notice).toMatchObject({ costUsd: 1.2, budgetUsd: 1 });
		expect(notice?.message).toContain("over its $1.00 budget");
		expect(runBudgetNotice("r", usage, warned, 1)).toBeUndefined();
	});
});

describe("run budget stop", () => {
	const usage = {
		inputTokens: 1_000_000,
		outputTokens: 10_000,
		cachedInputTokens: 900_000,
		model: "claude-opus-4-8",
	};
	it("stops a run once it reaches the multiple of its budget, and only then", () => {
		resetBudgetPrices([]);
		// The run costs about $1.20.
		expect(runBudgetStopReason(usage, 1, 0, [])).toBeUndefined();
		expect(runBudgetStopReason(usage, 1, 2, [])).toBeUndefined();
		expect(runBudgetStopReason(usage, 1, 1, [])).toContain("1x its $1.00");
		expect(runBudgetStopReason(usage, 0, 1, [])).toBeUndefined();
	});
});

describe("concurrent read-only tool calls", () => {
	it("runs prefetched calls concurrently but applies effects in call order", async () => {
		const log: string[] = [];
		const prefetcher = new ToolPrefetcher();
		const gates = new Map<string, () => void>();
		const call = (id: string) => async () => {
			log.push(`start ${id}`);
			await new Promise<void>((resolve) => gates.set(id, resolve));
			if (!deferEffect(() => log.push(`event ${id}`))) log.push(`event ${id}`);
			await deferAsyncEffect(async () => {
				log.push(`persist ${id}`);
			});
			return `result ${id}`;
		};
		for (const id of ["a", "b", "c"]) prefetcher.start(id, call(id));
		// All three started before any finished.
		expect(log).toEqual(["start a", "start b", "start c"]);
		// Finish out of order; effects still wait for their turn.
		gates.get("c")?.();
		gates.get("b")?.();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(log).toEqual(["start a", "start b", "start c"]);
		gates.get("a")?.();
		const results = [];
		for (const id of ["a", "b", "c"]) results.push(await prefetcher.take(id));
		expect(results).toEqual(["result a", "result b", "result c"]);
		expect(log.slice(3)).toEqual([
			"event a",
			"persist a",
			"event b",
			"persist b",
			"event c",
			"persist c",
		]);
	});

	it("executes a response's reads concurrently and persists them in order", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-parallel-"));
		for (const name of ["a", "b", "c"])
			await writeFile(join(root, `${name}.txt`), `file ${name}\n`);
		const requests = ["a", "b", "c"].map((name) => ({
			id: `read-${name}`,
			tool: "readFile" as const,
			path: `${name}.txt`,
		}));
		const results: string[] = [];
		const provider = {
			async *complete(
				_prompt: unknown,
				_signal: AbortSignal,
				hooks?: {
					prefetchTools?: (
						calls: Array<{ request: unknown; reason: string }>,
					) => void;
				},
			) {
				hooks?.prefetchTools?.(
					requests.map((request) => ({ request, reason: "read" })),
				);
				for (const request of requests) {
					const result: string | undefined = yield {
						type: "tool_request" as const,
						request,
						reason: "read",
					};
					results.push(String(result));
				}
				yield { type: "done" as const };
			},
		};
		const messages: Array<Record<string, unknown>> = [];
		const sessions = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			provider as never,
			(message) => messages.push(message as Record<string, unknown>),
			sessions,
			{
				workspaceRoot: root,
				checkpointRoot: join(root, "checkpoints"),
				harnesses: { defaultHarnessId: "native" },
			},
		);
		const started: string[] = [];
		const finished: string[] = [];
		const target = server as unknown as {
			executeTool: (...args: unknown[]) => Promise<string>;
		};
		const execute = target.executeTool.bind(server);
		target.executeTool = async (...args: unknown[]) => {
			const id = (args[1] as { id: string }).id;
			started.push(id);
			// Later calls finish first.
			await new Promise((resolve) =>
				setTimeout(resolve, id === "read-a" ? 60 : id === "read-b" ? 30 : 0),
			);
			// Every call is already running when the first one's work ends.
			finished.push(`${id}@${started.length}`);
			return execute(...args);
		};
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s1", runId: "r1", prompt: "read three" },
		});
		const events = () =>
			messages
				.filter((message) => message.method === "session/update")
				.map(
					(message) =>
						(message.params as { event: Record<string, unknown> }).event,
				);
		await waitFor(() => events().some((event) => event.type === "done"), {
			intervalMs: 10,
		});
		expect(started).toEqual(["read-a", "read-b", "read-c"]);
		expect(finished).toEqual(["read-c@3", "read-b@3", "read-a@3"]);
		expect(results.map((result) => result.includes("file "))).toEqual([
			true,
			true,
			true,
		]);
		expect(results[0]).toContain("file a");
		expect(results[2]).toContain("file c");
		const order = events()
			.filter((event) => event.type === "tool_result")
			.map((event) => event.requestId);
		expect(order).toEqual(["read-a", "read-b", "read-c"]);
		const session = await sessions.get("s1");
		const persisted = (session?.messages ?? [])
			.filter((message) => message.role === "tool" || message.toolRequest)
			.map((message) =>
				message.role === "tool"
					? `result ${message.toolCallId}`
					: `call ${message.toolRequest?.id}`,
			);
		expect(persisted).toEqual([
			"call read-a",
			"result read-a",
			"call read-b",
			"result read-b",
			"call read-c",
			"result read-c",
		]);
		await server.shutdown();
	});
});

describe("probe-confirmed Databricks wire shapes", () => {
	it("Claude requests carry cache markers and never prompt_cache_key", async () => {
		for (const profile of [
			undefined,
			{
				kind: "openai-compatible",
				id: "openai",
				baseUrl: "https://api.openai.com/v1",
				auth: { type: "none" },
			},
		]) {
			const { bodies } = await drive(
				"team_claude-opus-5-5",
				(call) =>
					call === 1
						? sse(toolCall("c1", "read_file", { path: "a.ts" }), usage(100))
						: sse({ choices: [{ delta: { content: "ok" } }] }, usage(120)),
				undefined,
				profile,
			);
			expect(bodies).toHaveLength(2);
			for (const body of bodies) {
				expect(body).not.toHaveProperty("prompt_cache_key");
				expect(markerCount(body)).toBeGreaterThan(0);
			}
			expect(bodies[0]?.messages[0]).toMatchObject({
				role: "system",
				content: [{ type: "text", cache_control: { type: "ephemeral" } }],
			});
		}
	});

	it("reads Claude's OpenAI-route usage, where prompt_tokens includes cache reads", async () => {
		// Probe, second identical call on team_claude-opus-5-5.
		const second = {
			prompt_tokens: 20_616,
			completion_tokens: 5,
			total_tokens: 20_621,
			cache_read_input_tokens: 20_604,
			cache_creation_input_tokens: 0,
		};
		expect(parseCacheUsage(second)).toEqual({
			inputTokens: 20_616,
			cachedInputTokens: 20_604,
			cacheWriteTokens: 0,
		});
		// Probe, first call with a 1-hour marker.
		const longWrite = {
			prompt_tokens: 21_038,
			completion_tokens: 5,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 21_026,
			cache_creation: {
				ephemeral_5m_input_tokens: 0,
				ephemeral_1h_input_tokens: 21_026,
			},
		};
		expect(parseCacheUsage(longWrite)).toEqual({
			inputTokens: 21_038,
			cachedInputTokens: 0,
			cacheWriteTokens: 21_026,
			cacheWrite1hTokens: 21_026,
		});
		const { calls } = await drive("team_claude-opus-5-5", () =>
			sse(
				{ choices: [{ delta: { content: "ok" } }] },
				{ choices: [{}], usage: second },
			),
		);
		expect(calls[0]).toMatchObject({
			inputTokens: 20_616,
			cachedInputTokens: 20_604,
			cacheWriteTokens: 0,
		});
		// Uncached = 20,616 − 20,604 − 0 = 12 at $5; reads at $0.50; output $25.
		expect(
			approximateCallCostUsd({
				inputTokens: 20_616,
				outputTokens: 5,
				cachedInputTokens: 20_604,
				cacheWriteTokens: 0,
				model: "team_claude-opus-5-5",
			}),
		).toBeCloseTo((12 * 5 + 20_604 * 0.5 + 5 * 25) / 1e6, 10);
		// 1-hour writes bill at 2× input ($10/M), 5-minute ones at 1.25× ($6.25/M).
		expect(
			approximateCallCostUsd({
				inputTokens: 21_038,
				outputTokens: 0,
				cacheWriteTokens: 21_026,
				cacheWrite1hTokens: 21_026,
				model: "team_claude-opus-5-5",
			}),
		).toBeCloseTo((12 * 5 + 21_026 * 10) / 1e6, 10);
	});

	it("GPT reports cached tokens in prompt_tokens_details", () => {
		expect(
			parseCacheUsage({
				prompt_tokens: 16_408,
				prompt_tokens_details: { cached_tokens: 16_256 },
			}),
		).toEqual({ inputTokens: 16_408, cachedInputTokens: 16_256 });
	});
});

describe("run budget pricing", () => {
	it("prices with the Databricks rate table, list rates only as fallback", () => {
		const usage = {
			inputTokens: 1_000_000,
			outputTokens: 0,
			cachedInputTokens: 0,
			model: "team_claude-opus-5-5",
		};
		expect(approximateRunCostUsd(usage)).toBeCloseTo(5, 6);
		resetBudgetPrices([
			{
				modelPattern: "claude-opus-5-5",
				serviceTier: "standard",
				contextLength: "short",
				// As the undated model-pricing table's rows come back.
				effectiveDate: "1900-01-01",
				inputPerMillion: 4,
				cachedInputPerMillion: 0.4,
				cacheWritePerMillion: 5,
				outputPerMillion: 20,
				priority: 101,
				source: "main.billing.model_pricing",
			},
		]);
		expect(approximateRunCostUsd(usage)).toBeCloseTo(4, 6);
		const notice = runBudgetNotice("rate-run", usage, new Set(), 3);
		expect(notice?.message).toContain("Databricks model rates");
		// A model the table lacks falls back to list rates.
		const other = runBudgetNotice(
			"list-run",
			{ ...usage, model: "team_gpt-5-2" },
			new Set(),
			1,
		);
		expect(other?.costUsd).toBeCloseTo(1.25, 2);
		expect(other?.message).toContain("list rates");
	});
});

describe("tool-result retention", () => {
	it("removes a deleted chat's files and expires old ones", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-retention-"));
		const big = "x".repeat(10_000);
		for (const session of ["keep", "gone"])
			await spillToolResult(big, {
				workspaceRoot: root,
				sessionId: session,
				tool: "run",
			});
		await removeSessionToolResults(root, "gone");
		const dir = join(root, ".hitchquill/tool-results");
		expect(await readdir(dir)).toEqual(["keep"]);
		const old = join(dir, "keep", "old.txt");
		await writeFile(old, "stale");
		const fifteenDaysAgo = (Date.now() - 15 * 86_400_000) / 1_000;
		await utimes(old, fifteenDaysAgo, fifteenDaysAgo);
		await mkdir(join(dir, "empty-old"), { recursive: true });
		await writeFile(join(dir, "empty-old", "x.txt"), "stale");
		await utimes(
			join(dir, "empty-old", "x.txt"),
			fifteenDaysAgo,
			fifteenDaysAgo,
		);
		expect(await pruneSpilledResults(root, 14)).toBe(2);
		expect(await readdir(dir)).toEqual(["keep"]);
		expect((await readdir(join(dir, "keep"))).length).toBe(1);
		expect(await pruneSpilledResults(root, 0)).toBe(0);
	});

	it("deletes spill files with the chat", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-delete-"));
		const messages: Array<Record<string, unknown>> = [];
		const sessions = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as Record<string, unknown>),
			sessions,
			{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "chat-del", runId: "r1", prompt: "hi" },
		});
		await waitFor(
			() =>
				messages.some(
					(message) =>
						message.method === "session/update" &&
						(message.params as { event: { type: string } }).event.type ===
							"done",
				),
			{ intervalMs: 10 },
		);
		await waitFor(() => Reflect.get(server, "active").size === 0);
		await spillToolResult("y".repeat(10_000), {
			workspaceRoot: root,
			sessionId: "chat-del",
			tool: "run",
		});
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/delete",
			params: { sessionId: "chat-del" },
		});
		expect(messages.find((message) => message.id === 2)).toMatchObject({
			result: { deleted: 1 },
		});
		expect(await readdir(join(root, ".hitchquill/tool-results"))).toEqual([]);
		await server.shutdown();
	});
});

describe("hitchquill.cost.contextPrune: off", () => {
	it("never shortens a result, however many calls follow it", async () => {
		const previous = process.env.HITCHQUILL_CONTEXT_PRUNE;
		process.env.HITCHQUILL_CONTEXT_PRUNE = "off";
		try {
			const { calls } = await drive(
				"team_claude-opus-5-5",
				(call) =>
					call <= 16
						? sse(
								toolCall(`c${call}`, "grep_search", { pattern: `p${call}` }),
								usage(1_000),
							)
						: sse({ choices: [{ delta: { content: "done" } }] }, usage(1_000)),
				(_request, call) => `${call}:${"y".repeat(120_000)}`,
			);
			expect(calls.filter((call) => call.prefixBreak === "prune")).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.HITCHQUILL_CONTEXT_PRUNE;
			else process.env.HITCHQUILL_CONTEXT_PRUNE = previous;
		}
	});
});
