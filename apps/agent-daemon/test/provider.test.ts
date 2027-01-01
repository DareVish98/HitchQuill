import { createServer } from "node:http";
import { AgentEvent } from "@hitchquill/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetCacheTtlPolicy } from "../src/cache-ttl-policy.js";
import { databricksCostTables } from "../src/databricks-tables.js";
import {
	gatewayOnlyModelIds,
	modelPricesStatement,
	modelSupportsReasoningEffort,
	OpenAICompatibleProvider,
	ProviderRuntime,
	resetDatabricksUserSignIn,
	resetGatewayOnlyModels,
} from "../src/provider.js";

// The organisation tables the cost lookups read (none by default).
process.env.HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE =
	"main.billing.cost_history";
process.env.HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE =
	"main.billing.model_pricing";
process.env.HITCHQUILL_DATABRICKS_REQUEST_COST_TABLE =
	"costs.requests.inference_costs_v3";

// These tests check which tools the full catalog offers; the lean default is
// covered in lean-toolset.test.ts.
beforeAll(() => {
	process.env.HITCHQUILL_TOOLSET = "full";
});
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

function jsonResponse(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("provider runtime", () => {
	it("probes a model's reasoning effort in parallel, so the answer doesn't wait on six requests in a row", async () => {
		let inFlight = 0;
		let peak = 0;
		const bodies: Array<{ chat: boolean; level: string }> = [];
		const runtime = new ProviderRuntime(async (_url, init) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 20));
			inFlight -= 1;
			const body = JSON.parse(String(init?.body)) as {
				reasoning_effort?: string;
				reasoning?: { effort?: string };
			};
			const chat = "reasoning_effort" in body;
			const level = String(body.reasoning_effort ?? body.reasoning?.effort);
			bodies.push({ chat, level });
			// Only the chat endpoint, and only at "low" and "high", takes an effort.
			return new Response("{}", {
				status: chat && (level === "low" || level === "high") ? 200 : 400,
			});
		});
		const profile = {
			kind: "databricks" as const,
			id: "effort-probe",
			workspaceUrl: "https://effort.example.com",
			apiMode: "serving-endpoints" as const,
			reasoningEffortModels: [],
			auth: { type: "databricks-pat" as const, token: "secret" },
		};
		const result = await runtime.ensureReasoningSupport(
			profile,
			"databricks-effort-probe-model",
		);
		expect(result?.endpoint).toBe("chat");
		expect(result?.levels).toEqual(
			expect.arrayContaining(["low", "high"] as never),
		);
		expect(result?.levels).not.toContain("medium" as never);
		// The six first-round probes went out together.
		expect(peak).toBeGreaterThanOrEqual(6);
	});

	it("reports no effort support when every probe is refused, and retries when one is merely unavailable", async () => {
		const profile = {
			kind: "databricks" as const,
			id: "effort-none",
			workspaceUrl: "https://effort-none.example.com",
			apiMode: "serving-endpoints" as const,
			reasoningEffortModels: [],
			auth: { type: "databricks-pat" as const, token: "secret" },
		};
		const refused = new ProviderRuntime(
			async () => new Response("{}", { status: 400 }),
		);
		expect(
			await refused.ensureReasoningSupport(profile, "databricks-no-effort"),
		).toBeUndefined();

		let calls = 0;
		const unavailable = new ProviderRuntime(async () => {
			calls += 1;
			return new Response("{}", { status: 503 });
		});
		expect(
			await unavailable.ensureReasoningSupport(profile, "databricks-down"),
		).toBeUndefined();
		const first = calls;
		// An outage is not an answer: the next check asks again.
		await unavailable.ensureReasoningSupport(profile, "databricks-down");
		expect(calls).toBeGreaterThan(first);
	});

	beforeEach(() => {
		resetDatabricksUserSignIn();
		resetGatewayOnlyModels();
		// Each test is a new chat: what an earlier one sent under the same id
		// is not this one's previous turn.
		resetCacheTtlPolicy();
	});

	it("retries once with a token adopted while its refresh was in flight", async () => {
		const sent: string[] = [];
		let adopt: (() => void) | undefined;
		const runtime = new ProviderRuntime(async (url, init) => {
			if (!String(url).endsWith("/oidc/v1/token"))
				return jsonResponse({ status: { state: "SUCCEEDED" }, result: {} });
			const token = new URLSearchParams(String(init?.body)).get(
				"refresh_token",
			);
			sent.push(String(token));
			if (token === "race-old") {
				adopt?.();
				return jsonResponse({ error: "invalid_grant" }, 400);
			}
			return jsonResponse({ access_token: "ok", expires_in: 3600 });
		});
		adopt = () => runtime.adoptRefreshToken("race-new");
		await runtime.listModelPrices(
			{
				kind: "databricks",
				id: "race",
				workspaceUrl: "https://race.example.com",
				apiMode: "serving-endpoints",
				auth: {
					type: "databricks-oauth-user",
					clientId: "databricks-cli",
					refreshToken: "race-old",
				},
			},
			"0123456789abcdef",
		);
		expect(sent.slice(-2)).toEqual(["race-old", "race-new"]);
	});

	it("asks the host for a Databricks sign-in only when it is missing or rejected", async () => {
		let status = 400;
		const needed: string[] = [];
		const runtime = new ProviderRuntime(
			async (url) =>
				String(url).endsWith("/oidc/v1/token")
					? jsonResponse({ error: "invalid_grant" }, status)
					: jsonResponse({ status: { state: "SUCCEEDED" }, result: {} }),
			undefined,
			undefined,
			undefined,
			(reason) => needed.push(reason),
		);
		const profile = (workspaceUrl: string) => ({
			kind: "databricks" as const,
			id: "sign-in",
			workspaceUrl,
			apiMode: "serving-endpoints" as const,
			auth: {
				type: "databricks-oauth-user" as const,
				clientId: "databricks-cli",
				refreshToken: "dead",
			},
		});
		await expect(
			runtime.listModelPrices(
				profile("https://expired.example.com"),
				"0123456789abcdef",
			),
		).rejects.toThrow(/sign-in expired/);
		expect(needed).toEqual(["expired"]);
		// Databricks being down is not a dead sign-in.
		status = 503;
		await expect(
			runtime.listModelPrices(
				profile("https://outage.example.com"),
				"0123456789abcdef",
			),
		).rejects.toThrow();
		expect(needed).toEqual(["expired"]);
	});

	it("shares one rotating Databricks sign-in between runtimes", async () => {
		// Databricks revokes a refresh token once it rotates. The model provider
		// and the daemon's rate lookups each hold a runtime; the one that did not
		// rotate used to keep the dead token and fail as "sign-in expired".
		let valid = "refresh-1";
		let issued = 0;
		const fetchImpl = async (
			url: string | URL | Request,
			init?: RequestInit,
		) => {
			if (String(url).endsWith("/oidc/v1/token")) {
				const sent = new URLSearchParams(String(init?.body)).get(
					"refresh_token",
				);
				if (sent !== valid)
					return jsonResponse({ error: "invalid_grant" }, 400);
				issued += 1;
				valid = `refresh-${issued + 1}`;
				return jsonResponse({
					access_token: `access-${issued}`,
					expires_in: 1,
					refresh_token: valid,
				});
			}
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: { data_array: [] },
			});
		};
		const rotated: string[] = [];
		const lookups = new ProviderRuntime(
			fetchImpl,
			undefined,
			undefined,
			(token) => rotated.push(token),
		);
		const models = new ProviderRuntime(fetchImpl);
		const profile = {
			kind: "databricks" as const,
			id: "rotation",
			workspaceUrl: "https://rotation.example.com",
			apiMode: "serving-endpoints" as const,
			auth: {
				type: "databricks-oauth-user" as const,
				clientId: "databricks-cli",
				refreshToken: "refresh-1",
			},
		};
		await models.listModelPrices(profile, "0123456789abcdef");
		await lookups.listModelPrices(profile, "0123456789abcdef");
		expect(rotated[0]).toBe("refresh-2");
		expect(issued).toBe(2);

		// Another daemon rotates it: this one adopts the successor.
		valid = "from-other-daemon";
		lookups.adoptRefreshToken("from-other-daemon");
		await lookups.listModelPrices(profile, "0123456789abcdef");
		expect(issued).toBe(3);
	});

	it("loads dated token-type rates from Databricks model pricing history", async () => {
		let requested = "";
		const runtime = new ProviderRuntime(async (url, init) => {
			requested = String(init?.body);
			expect(String(url)).toBe(
				"https://workspace.example.com/api/2.0/sql/statements",
			);
			expect(init?.headers).toMatchObject({
				authorization: "Bearer secret-token",
			});
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: {
					data_array: [
						[
							"gpt-6.1-sol",
							"default",
							"short",
							"2026-10-01",
							"2",
							"0.1",
							"2.5",
							"10",
							"0",
							"main.billing.cost_history",
						],
					],
				},
			});
		});
		const prices = await runtime.listModelPrices(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
		);
		expect(requested).toContain("main.billing.model_pricing");
		expect(requested).toContain("main.billing.cost_history");
		expect(prices).toEqual([
			{
				modelPattern: "gpt-6.1-sol",
				serviceTier: "default",
				contextLength: "short",
				effectiveDate: "2026-10-01",
				inputPerMillion: 2,
				cachedInputPerMillion: 0.1,
				cacheWritePerMillion: 2.5,
				outputPerMillion: 10,
				priority: 0,
				source: "main.billing.cost_history",
			},
		]);
	});
	it("skips cost lookups for tables the workspace has not named", async () => {
		const saved = { ...process.env };
		try {
			delete process.env.HITCHQUILL_DATABRICKS_COST_HISTORY_TABLE;
			delete process.env.HITCHQUILL_DATABRICKS_MODEL_PRICING_TABLE;
			delete process.env.HITCHQUILL_DATABRICKS_REQUEST_COST_TABLE;
			let calls = 0;
			const runtime = new ProviderRuntime(async () => {
				calls++;
				return jsonResponse({});
			});
			const profile = {
				kind: "databricks" as const,
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints" as const,
				auth: { type: "databricks-pat" as const, token: "secret-token" },
			};
			expect(
				await runtime.listModelPrices(profile, "0123456789abcdef"),
			).toEqual([]);
			expect(
				await runtime.listRequestCosts(profile, "0123456789abcdef", ["r-1"]),
			).toEqual([]);
			expect(calls).toBe(0);
			// One rate table alone still queries just that table.
			expect(
				modelPricesStatement({
					costHistory: "",
					modelPricing: "a.b.pricing",
					requestCosts: "",
				}),
			).toMatch(
				/^SELECT model_pattern[\s\S]*FROM a\.b\.pricing[\s\S]*ORDER BY 9, 1, 2, 4$/,
			);
			// A name that is not a plain table reference is ignored, not interpolated.
			expect(
				databricksCostTables({
					HITCHQUILL_DATABRICKS_REQUEST_COST_TABLE: "x; DROP TABLE y",
				}).requestCosts,
			).toBe("");
		} finally {
			process.env = saved;
		}
	});

	it("looks up internal cost only for exact HitchQuill-captured request IDs", async () => {
		let statement = "";
		const runtime = new ProviderRuntime(async (_url, init) => {
			statement = String(JSON.parse(String(init?.body)).statement);
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: {
					data_array: [
						[
							"request-123",
							"gpt-6-sol",
							"default",
							"0.031",
							"10000",
							"2000",
							"500",
							"1000",
						],
						["other-request", "gpt-6-sol", "default", "99", "1", "0", "0", "1"],
					],
				},
			});
		});
		const costs = await runtime.listRequestCosts(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			["request-123"],
		);
		expect(statement).toContain("costs.requests.inference_costs_v3");
		expect(statement).toContain("databricks_request_id IN ('request-123')");
		expect(costs).toEqual([
			{
				requestId: "request-123",
				model: "gpt-6-sol",
				serviceTier: "default",
				costUsd: 0.031,
				inputTokens: 10000,
				cachedInputTokens: 2000,
				cacheWriteTokens: 500,
				outputTokens: 1000,
			},
		]);
	});
	it("batches up to 500 exact request IDs in one cost query", async () => {
		let statement = "";
		const runtime = new ProviderRuntime(async (_url, init) => {
			statement = String(JSON.parse(String(init?.body)).statement);
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: { data_array: [] },
			});
		});
		const ids = Array.from(
			{ length: 120 },
			(_, index) => `request-${String(index).padStart(5, "0")}`,
		);
		await runtime.listRequestCosts(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			ids,
		);
		expect(statement).toContain(`'${ids[0]}'`);
		expect(statement).toContain(`'${ids[119]}'`);
		expect(statement).toContain("LIMIT 1000");
	});
	it("accepts Databricks UUID rows corresponding to prefixed response request IDs", async () => {
		const runtime = new ProviderRuntime(async (_url, init) => {
			const statement = String(JSON.parse(String(init?.body)).statement);
			expect(statement).toContain("00000000-0000-4000-8000-0000000000bb");
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: {
					data_array: [
						[
							"00000000-0000-4000-8000-0000000000bb",
							"gpt-6-luna",
							"default",
							"0.001",
							"100",
							"0",
							"0",
							"10",
						],
					],
				},
			});
		});
		const costs = await runtime.listRequestCosts(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			["req_000000000000400080000000000000bb"],
		);
		expect(costs[0]?.requestId).toBe("req_000000000000400080000000000000bb");
	});
	it("does not treat duplicate Databricks cost rows as an exact request cost", async () => {
		const row = [
			"00000000-0000-4000-8000-0000000000bb",
			"gpt-6-luna",
			"default",
			"0.001",
			"100",
			"0",
			"0",
			"10",
		];
		const runtime = new ProviderRuntime(async () =>
			jsonResponse({
				status: { state: "SUCCEEDED" },
				result: { data_array: [row, row] },
			}),
		);
		const costs = await runtime.listRequestCosts(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			["req_000000000000400080000000000000bb"],
		);
		expect(costs).toEqual([]);
	});
	it("queries serving-endpoint usage by HitchQuill client request IDs", async () => {
		let statement = "";
		const runtime = new ProviderRuntime(async (_url, init) => {
			statement = String(JSON.parse(String(init?.body)).statement);
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: {
					data_array: [
						[
							"12345678-1234-1234-1234-123456789abc",
							"request-123",
							"gpt-6-sol",
							"default",
							"10000",
							"2000",
							"500",
							"100",
							"1000",
						],
					],
				},
			});
		});
		const calls = await runtime.listTaggedCalls(
			{
				kind: "databricks",
				id: "pricing",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			["12345678-1234-1234-1234-123456789abc"],
		);
		expect(statement).toContain("system.serving.endpoint_usage");
		expect(statement).toContain("status_code BETWEEN 200 AND 299");
		expect(statement).toContain("usage_context['application'] = 'hitchquill'");
		expect(statement).toContain(
			"client_request_id IN ('12345678-1234-1234-1234-123456789abc')",
		);
		expect(calls[0]).toMatchObject({
			requestId: "request-123",
			cachedInputTokens: 2000,
			cacheWriteTokens: 500,
			reasoningTokens: 100,
		});
	});
	it("keeps Unity Gateway request-tag lookups on its own usage table", async () => {
		let statement = "";
		const runtime = new ProviderRuntime(async (_url, init) => {
			statement = String(JSON.parse(String(init?.body)).statement);
			return jsonResponse({
				status: { state: "SUCCEEDED" },
				result: { data_array: [] },
			});
		});
		await runtime.listTaggedCalls(
			{
				kind: "databricks",
				id: "gateway",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "unity-ai-gateway",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			"0123456789abcdef",
			["12345678-1234-1234-1234-123456789abc"],
		);
		expect(statement).toContain("system.ai_gateway.usage");
		expect(statement).toContain("request_tags['application'] = 'hitchquill'");
	});
	it("auto-configures verified GPT-6 Sol/Luna reasoning and image input during discovery", async () => {
		const profile = {
			kind: "databricks" as const,
			id: "dbx-gpt6",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			auth: { type: "databricks-pat" as const, token: "secret-token" },
		};
		const runtime = new ProviderRuntime(async () =>
			jsonResponse({
				endpoints: [
					{
						name: "team_gpt-6-sol",
						task: "llm/v1/chat",
						state: { ready: "READY" },
					},
					{
						name: "team_gpt-6-luna",
						task: "llm/v1/chat",
						state: { ready: "READY" },
					},
					{
						name: "team_other-model",
						task: "llm/v1/chat",
						state: { ready: "READY" },
					},
				],
			}),
		);
		const models = await runtime.listModels(profile);
		for (const id of ["team_gpt-6-sol", "team_gpt-6-luna"]) {
			expect(models.find((model) => model.id === id)).toMatchObject({
				supportsReasoningEffort: true,
				supportsImageInput: true,
			});
			expect(
				modelSupportsReasoningEffort(
					{ ...profile, reasoningEffortModels: [] },
					id,
				),
			).toBe(true);
		}
		expect(
			models.find((model) => model.id === "team_other-model")
				?.supportsReasoningEffort,
		).toBeUndefined();
	});

	it("treats a saved endpoint name the catalog has renamed as the same model, and says so truthfully when a model is missing", async () => {
		const profile = (defaultModel: string) => ({
			kind: "databricks" as const,
			id: "renamed-endpoint",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			reasoningEffortModels: [],
			defaultModel,
			auth: { type: "databricks-pat" as const, token: "secret-token" },
		});
		const fetchMock = async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			if (!init?.body)
				return jsonResponse({
					endpoints: [
						{
							name: "databricks-gpt-5-6-sol",
							task: "llm/v1/chat",
							state: { ready: "READY" },
						},
						{
							name: "databricks-claude-sonnet-5-5",
							task: "llm/v1/chat",
							state: { ready: "READY" },
						},
					],
				});
			return jsonResponse({ error: "no probes in this test" }, 400);
		};
		const runtime = new ProviderRuntime(fetchMock);
		// A repository's settings still name team_gpt-5_6-sol.
		const renamed = await runtime.testConnection(profile("team_gpt-5_6-sol"));
		expect(renamed.selectedModel).toBe("databricks-gpt-5-6-sol");
		expect(renamed.issues.map((issue) => issue.code)).not.toContain(
			"model-unavailable",
		);
		expect(renamed.message).not.toContain("no available models");
		// A model that really isn't there is reported as that, not as "no models".
		const missing = await runtime.testConnection(profile("qwen2.5-coder"));
		expect(missing.ok).toBe(false);
		expect(missing.message).toContain("2 models");
		expect(missing.message).toContain("qwen2.5-coder");
		expect(missing.message).not.toContain("no available models");
	});

	it("discovers an unlisted model's reasoning route, levels, and image input without a manual entry", async () => {
		const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
		const fetchMock = async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const url = String(input);
			const body = init?.body
				? (JSON.parse(String(init.body)) as Record<string, unknown>)
				: undefined;
			requests.push({ url, body });
			if (!body)
				return jsonResponse({
					endpoints: [
						{
							name: "team_custom-reasoner",
							task: "llm/v1/chat",
							state: { ready: "READY" },
						},
					],
				});
			if (body.input && JSON.stringify(body.input).includes("input_image"))
				return jsonResponse({ output: [] });
			if (url.includes("/invocations"))
				return jsonResponse({ error: "use Responses API" }, 400);
			const level = (body.reasoning as { effort?: string } | undefined)?.effort;
			if (level === "xhigh" || level === "max")
				return jsonResponse({ error: "unsupported effort" }, 400);
			return jsonResponse({
				output: [
					{ type: "message", content: [{ type: "output_text", text: "OK" }] },
				],
			});
		};
		const profile = {
			kind: "databricks" as const,
			id: "unlisted-reasoner",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			defaultModel: "team_custom-reasoner",
			auth: { type: "databricks-pat" as const, token: "secret-token" },
		};
		const runtime = new ProviderRuntime(fetchMock);
		const first = await runtime.negotiateCapabilities(profile);
		expect(first.capabilities).toMatchObject({
			reasoningEffort: true,
			imageInput: true,
		});
		expect(first.models[0]?.reasoningEffortLevels).toEqual([
			"none",
			"low",
			"medium",
			"high",
		]);
		const probeCount = requests.filter((item) => item.body).length;
		await runtime.negotiateCapabilities(profile, undefined, { refresh: true });
		expect(requests.filter((item) => item.body)).toHaveLength(probeCount);
		const provider = new OpenAICompatibleProvider(profile, fetchMock);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "hello",
				context: [],
				model: profile.defaultModel,
				reasoningEffort: "high",
			},
			new AbortController().signal,
		)) {
			/* consume */
		}
		expect(requests.at(-1)?.url).toBe(
			"https://workspace.example.com/serving-endpoints/responses",
		);
		expect(requests.at(-1)?.body?.reasoning).toEqual({ effort: "high" });
	});
	it("capability-gates image generation and returns provider image bytes", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
		const runtime = new ProviderRuntime(async (url, init) => {
			requests.push({ url: String(url), init });
			if (String(url).endsWith("/models"))
				return jsonResponse({ data: [{ id: "image-1" }] });
			return jsonResponse({ data: [{ b64_json: png.toString("base64") }] });
		});
		const profile = {
			kind: "openai-compatible" as const,
			id: "images",
			baseUrl: "https://images.example.test/v1",
			defaultModel: "image-1",
			imageGenerationModels: ["image-1"],
			auth: { type: "api-key" as const, apiKey: "provider-secret" },
		};
		const result = await runtime.createImage({
			profile,
			operation: "generate",
			prompt: "A safe icon",
			size: "1024x1024",
			references: [],
		});
		expect(result).toMatchObject({
			mimeType: "image/png",
			provider: { id: "images", host: "images.example.test" },
		});
		expect(Buffer.from(result.data)).toEqual(png);
		expect(requests[1]).toMatchObject({
			url: "https://images.example.test/v1/images/generations",
			init: { method: "POST", redirect: "error" },
		});
		expect(String(requests[1]?.init?.body)).toContain(
			'"response_format":"b64_json"',
		);

		await expect(
			new ProviderRuntime(async () =>
				jsonResponse({ data: [{ id: "chat" }] }),
			).createImage({
				profile: {
					...profile,
					defaultModel: "chat",
					imageGenerationModels: [],
				},
				operation: "generate",
				prompt: "must not be sent",
				size: "1024x1024",
				references: [],
			}),
		).rejects.toThrow("does not support image generation");
	});

	it("discovers and probes an Ollama-compatible local server", async () => {
		const server = createServer((request, response) => {
			if (request.method === "GET" && request.url === "/api/tags") {
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify({ models: [{ name: "qwen-local" }] }));
				return;
			}
			if (request.method === "POST" && request.url === "/v1/chat/completions") {
				let body = "";
				request.setEncoding("utf8");
				request.on("data", (chunk) => {
					body += chunk;
				});
				request.on("end", () => {
					const payload = JSON.parse(body) as {
						stream?: boolean;
						tools?: unknown[];
					};
					if (payload.stream) {
						response.setHeader("content-type", "text/event-stream");
						response.end(
							'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
						);
						return;
					}
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({
							choices: [
								{
									message: payload.tools
										? {
												tool_calls: [
													{
														function: {
															name: "hitchquill_capability_probe",
															arguments: "{}",
														},
													},
												],
											}
										: { content: "OK" },
								},
							],
						}),
					);
				});
				return;
			}
			response.writeHead(404).end();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("no port");
			const runtime = new ProviderRuntime();
			const result = await runtime.testConnection({
				kind: "local",
				id: "ollama",
				server: "ollama",
				baseUrl: `http://127.0.0.1:${address.port}/v1`,
				defaultModel: "qwen-local",
				auth: { type: "none" },
			});

			expect(result).toMatchObject({
				ok: true,
				modelsDiscovered: 1,
				selectedModel: "qwen-local",
				capabilities: { chat: true, streaming: true, tools: true },
				diagnostics: [],
			});
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});

	it("rejects external local endpoints without explicit opt-in", async () => {
		let fetched = false;
		const runtime = new ProviderRuntime(async () => {
			fetched = true;
			return jsonResponse({ data: [] });
		});
		const result = await runtime.testConnection({
			kind: "local",
			id: "unsafe",
			server: "openai-compatible",
			baseUrl: "http://192.168.1.20:8000/v1",
			auth: { type: "none" },
		});
		expect(result.ok).toBe(false);
		expect(result.message).toContain("explicitly opt in");
		expect(fetched).toBe(false);
	});

	it("classifies provider authentication and network failures separately", async () => {
		const unauthorized = new ProviderRuntime(async () =>
			jsonResponse({ error: "expired" }, 401),
		);
		expect(
			await unauthorized.negotiateCapabilities({
				kind: "openai-compatible",
				id: "hosted",
				baseUrl: "https://provider.example.com/v1",
				auth: { type: "api-key", apiKey: "secret" },
			}),
		).toMatchObject({
			health: "unauthorized",
			issues: [{ code: "authentication", retryable: true }],
			capabilities: { chat: false, modelDiscovery: false },
		});

		const offline = new ProviderRuntime(async () => {
			throw new TypeError("fetch failed: ECONNREFUSED");
		});
		expect(
			await offline.negotiateCapabilities({
				kind: "local",
				id: "ollama",
				server: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
				auth: { type: "none" },
			}),
		).toMatchObject({
			health: "offline",
			issues: [{ code: "network", retryable: true }],
			capabilities: { localOffline: true },
		});
	});

	it("caches a negotiated matrix and refreshes on demand or model change", async () => {
		let discoveryRequests = 0;
		const runtime = new ProviderRuntime(async () => {
			discoveryRequests++;
			return jsonResponse({
				data: [
					{
						id: "model-a",
						capabilities: ["streaming", "tool_calling", "vision"],
					},
					{
						id: "model-b",
						supports_streaming: false,
						supports_tools: true,
					},
				],
			});
		});
		const profile = {
			kind: "openai-compatible" as const,
			id: "hosted",
			baseUrl: "https://provider.example.com/v1",
			defaultModel: "model-a",
			auth: { type: "none" as const },
		};
		const first = await runtime.negotiateCapabilities(profile);
		const cached = await runtime.negotiateCapabilities(profile);
		expect(first).toMatchObject({
			health: "healthy",
			selectedModel: "model-a",
			capabilities: { tools: true, imageInput: true, streaming: true },
			source: "discovery",
		});
		expect(cached.source).toBe("cache");
		expect(discoveryRequests).toBe(1);
		const changed = await runtime.negotiateCapabilities(profile, "model-b");
		expect(changed).toMatchObject({
			health: "degraded",
			selectedModel: "model-b",
			capabilities: { streaming: false, tools: true },
		});
		await runtime.negotiateCapabilities(profile, "model-b", { refresh: true });
		expect(discoveryRequests).toBe(3);
	});

	it("discovers Databricks serving endpoints with PAT bearer auth", async () => {
		const requests: Array<{ url: string; authorization: string | null }> = [];
		const runtime = new ProviderRuntime(async (input, init) => {
			const headers = new Headers(init?.headers);
			requests.push({
				url: String(input),
				authorization: headers.get("authorization"),
			});
			if (String(input).includes("/ai-gateway/"))
				return jsonResponse({ data: [] });
			return jsonResponse({
				endpoints: [{ name: "code-endpoint", state: "READY" }],
			});
		});

		const models = await runtime.listModels({
			kind: "databricks",
			id: "dbx",
			workspaceUrl: "https://workspace.example.com/",
			apiMode: "serving-endpoints",
			auth: { type: "databricks-pat", token: "pat-secret" },
		});

		expect(requests).toEqual([
			{
				url: "https://workspace.example.com/api/2.0/serving-endpoints",
				authorization: "Bearer pat-secret",
			},
			{
				url: "https://workspace.example.com/ai-gateway/mlflow/v1/models",
				authorization: "Bearer pat-secret",
			},
		]);
		expect(models).toEqual([
			{
				id: "code-endpoint",
				source: "databricks-endpoint",
				state: "READY",
				// No task: a custom model, not one to chat with.
				supportsChat: false,
			},
		]);
	});

	it("does not read a capability list that omits streaming as no streaming", async () => {
		const runtime = new ProviderRuntime(async () =>
			jsonResponse({
				endpoints: [
					{
						name: "databricks-claude-sonnet-4-6",
						state: { ready: "READY" },
						task: "llm/v1/chat",
						capabilities: { function_calling: true, image_input: true },
					},
					{
						name: "databricks-no-stream",
						state: { ready: "READY" },
						task: "llm/v1/chat",
						capabilities: { function_calling: true, streaming: false },
					},
				],
			}),
		);
		const models = await runtime.listModels({
			kind: "databricks",
			id: "dbx",
			workspaceUrl: "https://workspace.example.com/",
			apiMode: "serving-endpoints",
			endpointNamePrefix: "databricks-",
			auth: { type: "databricks-pat", token: "pat-secret" },
		});
		const byId = new Map(models.map((model) => [model.id, model]));
		expect(byId.get("databricks-claude-sonnet-4-6")?.supportsStreaming).toBe(
			undefined,
		);
		expect(byId.get("databricks-claude-sonnet-4-6")?.supportsTools).toBe(true);
		expect(byId.get("databricks-no-stream")?.supportsStreaming).toBe(false);
	});

	it("probes image input when Databricks omits capability metadata and reuses the result", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const runtime = new ProviderRuntime(async (url, init) => {
			requests.push({ url: String(url), init });
			return init?.method === "POST"
				? jsonResponse({ choices: [{ message: { content: "red" } }] })
				: jsonResponse({
						endpoints: [{ name: "team_gpt-5_6-sol", state: "READY" }],
					});
		});
		const profile = {
			kind: "databricks" as const,
			id: "dbx-vision",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			defaultModel: "team_gpt-5_6-sol",
			auth: { type: "databricks-pat" as const, token: "pat-secret" },
		};
		const first = await runtime.negotiateCapabilities(profile);
		expect(first.capabilities.imageInput).toBe(true);
		await runtime.negotiateCapabilities(profile, undefined, { refresh: true });
		const imageProbes = requests.filter((request) =>
			String(request.init?.body).includes("data:image/png;base64,"),
		);
		expect(imageProbes).toHaveLength(1);
		const probe = imageProbes[0];
		expect(probe?.url).toBe(
			"https://workspace.example.com/serving-endpoints/team_gpt-5_6-sol/invocations",
		);
		expect(
			JSON.parse(String(probe?.init?.body)).messages[0].content[1].image_url
				.url,
		).toMatch(/^data:image\/png;base64,/);
	});

	it("respects explicit Databricks image capability metadata", async () => {
		let imagePosts = 0;
		const runtime = new ProviderRuntime(async (_url, init) => {
			if (String(init?.body).includes("data:image/png;base64,")) imagePosts++;
			return jsonResponse({
				endpoints: [
					{ name: "text-only", state: "READY", supports_image_input: false },
				],
			});
		});
		const result = await runtime.negotiateCapabilities({
			kind: "databricks",
			id: "dbx-text",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints",
			defaultModel: "text-only",
			auth: { type: "databricks-pat", token: "pat-secret" },
		});
		expect(result.capabilities.imageInput).toBe(false);
		expect(imagePosts).toBe(0);
	});

	it("discovers only ready team chat endpoints through CLI auth", async () => {
		const authorizations: string[] = [];
		let tokenLoads = 0;
		const runtime = new ProviderRuntime(
			async (input, init) => {
				authorizations.push(
					new Headers(init?.headers).get("authorization") ?? "",
				);
				if (String(input).includes("/ai-gateway/"))
					return jsonResponse({ data: [] });
				return jsonResponse({
					endpoints: [
						{
							id: "opaque-databricks-endpoint-id",
							name: "team_gpt-5_6-sol",
							context_window: 500_000,
							max_output_tokens: 100_000,
							task: "llm/v1/chat",
							state: { ready: "READY" },
							tags: [{ key: "Team", value: "data-eng" }],
						},
						{
							name: "team_gpt-test",
							task: "llm/v1/chat",
							state: { ready: "READY" },
							tags: [{ key: "test", value: "tag" }],
						},
						{
							name: "team_whisper",
							state: { ready: "READY" },
						},
						{
							name: "team_gpt-starting",
							task: "llm/v1/chat",
							state: { ready: "NOT_READY" },
							tags: [{ key: "Team", value: "data-eng" }],
						},
					],
				});
			},
			() => 1_000,
			async (profile) => {
				tokenLoads++;
				expect(profile).toBe("work");
				return { accessToken: "cli-token", expiresAt: 600_000 };
			},
		);

		const profile = {
			kind: "databricks" as const,
			id: "team",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			endpointNamePrefix: "team_",
			endpointTask: "llm/v1/chat",
			endpointTagKey: "Team",
			endpointTagValue: "data-eng",
			onlyReadyEndpoints: true,
			auth: { type: "databricks-cli" as const, profile: "work" },
		};
		expect(await runtime.listModels(profile)).toEqual([
			{
				id: "team_gpt-5_6-sol",
				source: "databricks-endpoint",
				state: "READY",
				supportsChat: true,
				contextWindow: 500_000,
				outputLimit: 100_000,
				limitsSource: "provider",
			},
		]);
		await runtime.listModels(profile);
		expect(tokenLoads).toBe(1);
		expect(authorizations).toEqual(Array(4).fill("Bearer cli-token"));
	});

	it("finds gateway-only chat models that have no serving endpoint", () => {
		const found = gatewayOnlyModelIds(
			{ endpoints: [{ name: "databricks-gpt-6-sol" }] },
			{
				data: [
					{ id: "system.ai.gpt-6-sol", owned_by: "databricks" },
					{ id: "system.ai.gpt-6-2-astra", owned_by: "databricks" },
					{ id: "system.ai.bge-large-en", owned_by: "databricks" },
					{
						id: "system.ai.claude-fable-5-2-pre-efs-zdr",
						owned_by: "databricks",
					},
					{ id: "team.ai.code", owned_by: "organization" },
					{ id: "system.ai.copy", owned_by: "organization" },
				],
			},
		);
		expect([...found]).toEqual([
			["databricks-gpt-6-2-astra", "system.ai.gpt-6-2-astra"],
		]);
		expect(gatewayOnlyModelIds(null, "nope").size).toBe(0);
	});

	it("lists gateway-only models and sends only those through Unity AI Gateway", async () => {
		const requests: Array<{
			url: string;
			body: Record<string, unknown>;
			headers: Headers;
		}> = [];
		const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/2.0/serving-endpoints"))
				return jsonResponse({
					endpoints: [
						{ name: "databricks-claude-sonnet-5-5", state: { ready: "READY" } },
					],
				});
			if (url.endsWith("/ai-gateway/mlflow/v1/models"))
				return jsonResponse({
					data: [
						{ id: "system.ai.claude-sonnet-5-5", owned_by: "databricks" },
						{ id: "system.ai.claude-fable-5-2", owned_by: "databricks" },
					],
				});
			requests.push({
				url,
				body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				headers: new Headers(init?.headers),
			});
			return new Response("data: [DONE]\n\n", { status: 200 });
		};
		const profile = {
			kind: "databricks" as const,
			id: "gateway-only",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			endpointNamePrefix: "databricks-",
			defaultModel: "databricks-claude-fable-5-2",
			auth: { type: "databricks-pat" as const, token: "pat" },
		};
		const provider = new OpenAICompatibleProvider(profile, fetchMock);
		const models = await provider.listModels();
		expect(models.map((model) => model.id)).toEqual([
			"databricks-claude-sonnet-5-5",
			"databricks-claude-fable-5-2",
		]);
		const run = async (model: string) => {
			for await (const _event of provider.complete(
				{
					sessionId: "s",
					runId: "r",
					prompt: "hello",
					context: [],
					model,
				},
				new AbortController().signal,
			)) {
				// Consume the stream.
			}
		};
		await run("databricks-claude-fable-5-2");
		await run("databricks-claude-sonnet-5-5");
		const gateway = requests.find(
			(r) => r.url.includes("/ai-gateway/") && r.body.stream === true,
		);
		expect(gateway?.url).toBe(
			"https://workspace.example.com/ai-gateway/mlflow/v1/chat/completions",
		);
		expect(gateway?.body.model).toBe("system.ai.claude-fable-5-2");
		expect(gateway?.body.client_request_id).toBeUndefined();
		expect(
			gateway?.headers.get("databricks-ai-gateway-request-tags"),
		).toContain("hitchquill");
		// Effort probes hit the same URLs without attribution; pick the real call.
		const serving = requests.find(
			(r) => r.url.includes("/serving-endpoints/") && r.body.stream === true,
		);
		expect(serving?.url).toBe(
			"https://workspace.example.com/serving-endpoints/databricks-claude-sonnet-5-5/invocations",
		);
		expect(serving?.body.model).toBeUndefined();
		expect(serving?.body.client_request_id).toBeDefined();
	});

	it("sends gateway-only GPT-6 models through the gateway Responses route", async () => {
		const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "gateway-responses",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				endpointNamePrefix: "databricks-",
				defaultModel: "databricks-gpt-6-2-astra",
				auth: { type: "databricks-pat", token: "pat" },
			},
			async (input, init) => {
				const url = String(input);
				if (url.endsWith("/api/2.0/serving-endpoints"))
					return jsonResponse({ endpoints: [] });
				if (url.endsWith("/ai-gateway/mlflow/v1/models"))
					return jsonResponse({
						data: [{ id: "system.ai.gpt-6-2-astra", owned_by: "databricks" }],
					});
				requests.push({
					url,
					body: JSON.parse(String(init?.body ?? "{}")) as Record<
						string,
						unknown
					>,
				});
				return jsonResponse({
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: "ok" }],
						},
					],
					usage: { input_tokens: 3, output_tokens: 1 },
				});
			},
		);
		const [astra] = await provider.listModels();
		expect(astra).toMatchObject({
			id: "databricks-gpt-6-2-astra",
			supportsReasoningEffort: true,
			reasoningEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		});
		for await (const _event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		const sent = requests[0];
		expect(sent?.url).toBe(
			"https://workspace.example.com/ai-gateway/mlflow/v1/responses",
		);
		expect(sent?.body.model).toBe("system.ai.gpt-6-2-astra");
		expect(
			(sent?.body.reasoning as { effort?: string } | undefined)?.effort,
		).not.toBe("none");
	});

	it("finds a gateway-only model's effort levels by probing the gateway, and loads the catalog itself", async () => {
		const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
		const runtime = new ProviderRuntime(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/2.0/serving-endpoints"))
				return jsonResponse({ endpoints: [] });
			if (url.endsWith("/ai-gateway/mlflow/v1/models"))
				return jsonResponse({
					data: [
						{ id: "system.ai.claude-fable-5-2", owned_by: "databricks" },
						{ id: "system.ai.gemini-4-neon", owned_by: "databricks" },
					],
				});
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<
				string,
				unknown
			>;
			seen.push({ url, body });
			// Claude takes every level; Gemini 4 rejects reasoning_effort outright.
			return body.model === "system.ai.claude-fable-5-2" &&
				url.endsWith("/chat/completions")
				? jsonResponse({})
				: new Response("{}", { status: 400 });
		});
		const profile = {
			kind: "databricks" as const,
			id: "gateway-effort",
			workspaceUrl: "https://effort.example.com",
			apiMode: "serving-endpoints" as const,
			endpointNamePrefix: "databricks-",
			reasoningEffortModels: [],
			auth: { type: "databricks-pat" as const, token: "pat" },
		};
		// No listModels first: a saved chat can start on a gateway-only model.
		const claude = await runtime.ensureReasoningSupport(
			profile as never,
			"databricks-claude-fable-5-2",
		);
		expect(claude?.endpoint).toBe("chat");
		expect(claude?.levels).toContain("high");
		expect(
			seen.every((call) => call.body.model === "system.ai.claude-fable-5-2"),
		).toBe(true);
		expect(seen.every((call) => call.url.includes("/ai-gateway/"))).toBe(true);
		expect(
			await runtime.ensureReasoningSupport(
				profile as never,
				"databricks-gemini-4-neon",
			),
		).toBeUndefined();
	});

	it("keeps the serving-endpoints list when the gateway catalog is unavailable", async () => {
		const runtime = new ProviderRuntime(async (input) =>
			String(input).includes("/ai-gateway/")
				? new Response("{}", { status: 403 })
				: jsonResponse({
						endpoints: [
							{ name: "databricks-gpt-6-sol", state: { ready: "READY" } },
						],
					}),
		);
		const models = await runtime.listModels({
			kind: "databricks",
			id: "gateway-denied",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints",
			endpointNamePrefix: "databricks-",
			auth: { type: "databricks-pat", token: "pat" },
		});
		expect(models.map((model) => model.id)).toEqual(["databricks-gpt-6-sol"]);
	});

	it("reports when Databricks discovery filters have no available models", async () => {
		const runtime = new ProviderRuntime(async () =>
			jsonResponse({ endpoints: [] }),
		);
		const result = await runtime.testConnection({
			kind: "databricks",
			id: "team",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints",
			endpointNamePrefix: "team_",
			onlyReadyEndpoints: true,
			auth: { type: "databricks-pat", token: "pat" },
		});
		expect(result).toMatchObject({
			ok: false,
			modelsDiscovered: 0,
			diagnostics: [
				expect.stringContaining("prefix, task, tag, and readiness filters"),
			],
		});
	});

	it("invokes a Databricks serving endpoint by exact endpoint name", async () => {
		let requestUrl = "";
		let body: Record<string, unknown> = {};
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "team",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				defaultModel: "team_gpt-5_6-sol",
				auth: { type: "databricks-pat", token: "pat" },
			},
			async (input, init) => {
				requestUrl = String(input);
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		expect(requestUrl).toBe(
			"https://workspace.example.com/serving-endpoints/team_gpt-5_6-sol/invocations",
		);
		expect(body.model).toBeUndefined();
		expect(body.messages).toBeDefined();
		const messages = body.messages as Array<{
			role: string;
			content: string;
		}>;
		expect(messages[0]?.role).toBe("system");
		expect(messages[0]?.content).toContain("Default to concise final answers");
	});

	it("asks again when a turn ends with no words and no tool call, then says so", async () => {
		let requests = 0;
		const thinkingOnly =
			'data: {"choices":[{"delta":{"content":[{"type":"reasoning","summary":[{"type":"summary_text","text":"hmm"}]}]}}]}\n\ndata: [DONE]\n\n';
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "team",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				defaultModel: "databricks-claude-sonnet-5-5",
				auth: { type: "databricks-pat", token: "pat" },
			},
			async (_input, init) => {
				const sent = JSON.parse(String(init?.body ?? "{}")) as {
					stream?: boolean;
					tools?: unknown[];
				};
				if (sent.stream && sent.tools?.length) requests++;
				return new Response(thinkingOnly, { status: 200 });
			},
		);
		const events: Array<{ type: string; level?: string; message?: string }> =
			[];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		))
			events.push(event as (typeof events)[number]);
		expect(requests).toBe(2);
		expect(
			events.some(
				(e) => e.type === "notice" && /without replying/.test(e.message ?? ""),
			),
		).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("fails the turn when the stream carries an error event", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "team",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				defaultModel: "databricks-claude-opus-5-5",
				auth: { type: "databricks-pat", token: "pat" },
			},
			async () =>
				new Response(
					'data: {"error":{"message":"upstream overloaded"}}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				),
		);
		const run = async () => {
			for await (const _event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [] },
				new AbortController().signal,
			)) {
				// Consume the stream.
			}
		};
		await expect(run()).rejects.toThrow(/upstream overloaded/);
	});

	it("caches OAuth M2M tokens and refreshes before expiry", async () => {
		let now = 10_000;
		let tokenRequests = 0;
		const discoveryTokens: string[] = [];
		const runtime = new ProviderRuntime(
			async (input, init) => {
				const url = String(input);
				if (url.endsWith("/oidc/v1/token")) {
					tokenRequests++;
					expect(init?.method).toBe("POST");
					expect(String(init?.body)).toContain("grant_type=client_credentials");
					expect(new Headers(init?.headers).get("authorization")).toBe(
						`Basic ${Buffer.from("client:secret").toString("base64")}`,
					);
					return jsonResponse({
						access_token: `oauth-${tokenRequests}`,
						expires_in: 120,
					});
				}
				if (url.includes("/ai-gateway/")) return jsonResponse({ data: [] });
				discoveryTokens.push(
					new Headers(init?.headers).get("authorization") ?? "",
				);
				return jsonResponse({ endpoints: [] });
			},
			() => now,
		);
		const profile = {
			kind: "databricks" as const,
			id: "oauth",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints" as const,
			auth: {
				type: "databricks-oauth-m2m" as const,
				clientId: "client",
				clientSecret: "secret",
				scope: "all-apis",
			},
		};

		await runtime.listModels(profile);
		await runtime.listModels(profile);
		now += 61_000;
		await runtime.listModels(profile);

		expect(tokenRequests).toBe(2);
		expect(discoveryTokens).toEqual([
			"Bearer oauth-1",
			"Bearer oauth-1",
			"Bearer oauth-2",
		]);
	});

	it("uses Unity AI Gateway model-service conventions", async () => {
		const urls: string[] = [];
		const runtime = new ProviderRuntime(async (input) => {
			urls.push(String(input));
			return jsonResponse({
				model_services: [{ full_name: "team.ai.code" }],
			});
		});
		const models = await runtime.listModels({
			kind: "databricks",
			id: "gateway",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "unity-ai-gateway",
			auth: { type: "databricks-pat", token: "pat" },
		});
		expect(urls).toEqual([
			"https://workspace.example.com/api/2.2/unity-catalog/model-services",
		]);
		expect(models).toEqual([
			{ id: "team.ai.code", source: "unity-model-service" },
		]);
	});

	it("invokes Unity AI Gateway through its OpenAI-compatible base URL", async () => {
		let url = "";
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "gateway",
				workspaceUrl: "https://workspace.example.com/",
				apiMode: "unity-ai-gateway",
				defaultModel: "system.ai.code",
				auth: { type: "databricks-pat", token: "pat" },
			},
			async (input) => {
				url = String(input);
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			// Consume the complete stream.
		}
		expect(url).toBe(
			"https://workspace.example.com/ai-gateway/mlflow/v1/chat/completions",
		);
	});

	it("preserves streaming completions through an injected fetch", async () => {
		let requestUrl = "";
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (input, init) => {
				requestUrl = String(input);
				expect(JSON.parse(String(init?.body))).toMatchObject({
					model: "code-model",
					stream: true,
				});
				return new Response(
					'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);

		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			events.push(event);
		}
		expect(requestUrl).toBe("https://api.example.com/v1/chat/completions");
		expect(events).toEqual([{ type: "text", text: "hello" }, { type: "done" }]);
	});

	it("converts structured chat deltas to string events", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "structured-chat-delta",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "claude-model",
				auth: { type: "none" },
			},
			async () =>
				new Response(
					[
						'data: {"choices":[{"delta":{"content":[{"type":"text","text":"hello "},{"type":"image","data":"ignored"}]}}]}',
						'data: {"choices":[{"delta":{"content":[{"type":"text_delta","text":"world"}]}}]}',
						"data: [DONE]",
						"",
					].join("\n\n"),
					{ status: 200 },
				),
		);

		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			events.push(event);
		}
		expect(events).toEqual([
			{ type: "text", text: "hello " },
			{ type: "text", text: "world" },
			{ type: "done" },
		]);
		for (const event of events) AgentEvent.parse(event);
	});

	it("normalizes structured text in Responses API results", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "structured-responses",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				reasoningEffortModels: [
					{ id: "responses-model", levels: ["none"], endpoint: "responses" },
				],
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async () =>
				jsonResponse({
					output: [
						{
							type: "reasoning",
							summary: [{ type: "summary_text", text: "thinking" }],
						},
						{
							type: "message",
							content: [
								{ type: "output_text", text: ["hello ", "world"] },
								{ type: "image", data: "ignored" },
							],
						},
					],
				}),
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s",
				prompt: "hello",
				context: [],
				model: "responses-model",
			},
			new AbortController().signal,
		)) {
			events.push(event);
		}
		expect(events).toEqual([
			{ type: "reasoning", text: "thinking" },
			{ type: "text", text: "hello world" },
			{ type: "done" },
		]);
		for (const event of events) AgentEvent.parse(event);
	});

	it("normalizes structured non-streaming model text", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "structured-non-streaming",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "any-model",
				auth: { type: "none" },
			},
			async () =>
				jsonResponse({
					choices: [
						{
							message: {
								content: [
									{ type: "text", text: "Hello " },
									{ type: "output_text", text: "world" },
									{ type: "image_url", image_url: "ignored" },
								],
							},
						},
					],
				}),
		);
		const signal = new AbortController().signal;
		expect((await provider.generateTitle("name this chat", signal)).text).toBe(
			"Hello world",
		);
		expect((await provider.generateSummary(undefined, [], signal)).text).toBe(
			"Hello world",
		);
		expect(
			(
				await provider.completeInline(
					{
						path: "file.ts",
						language: "typescript",
						prefix: "",
						suffix: "",
						maxTokens: 32,
						multiline: true,
					},
					signal,
				)
			).text,
		).toBe("Hello world");
	});

	it("repairs saved tool exchanges before replaying them to a different chat provider", async () => {
		let sent: Array<Record<string, unknown>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "model-switch",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "claude-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				sent = (JSON.parse(String(init?.body)) as { messages: typeof sent })
					.messages;
				return new Response(
					'data: {"choices":[{"delta":{"content":"continued"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const at = "2026-10-15T00:00:00.000Z";
		const history = [
			{
				id: "call-a",
				role: "assistant" as const,
				content: "Inspecting",
				toolRequest: {
					id: "call-a",
					tool: "readFile" as const,
					arguments: { path: "a.ts" },
				},
				createdAt: at,
			},
			{
				id: "narration",
				role: "assistant" as const,
				content: "Still working",
				createdAt: at,
			},
			{
				id: "result-a",
				role: "tool" as const,
				content: "A",
				toolCallId: "call-a",
				createdAt: at,
			},
			{
				id: "call-b",
				role: "assistant" as const,
				content: "",
				toolRequest: {
					id: "call-b",
					tool: "readFile" as const,
					arguments: { path: "b.ts" },
				},
				createdAt: at,
			},
			{
				id: "orphan",
				role: "tool" as const,
				content: "old",
				toolCallId: "archived-call",
				createdAt: at,
			},
			{ id: "user", role: "user" as const, content: "Continue", createdAt: at },
		];
		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "Continue", context: [], history },
			new AbortController().signal,
		))
			events.push(event);
		const first = sent.findIndex(
			(item) =>
				(item.tool_calls as Array<{ id: string }> | undefined)?.[0]?.id ===
				"call-a",
		);
		expect(sent[first + 1]).toMatchObject({
			role: "tool",
			tool_call_id: "call-a",
			content: "A",
		});
		const second = sent.findIndex(
			(item) =>
				(item.tool_calls as Array<{ id: string }> | undefined)?.[0]?.id ===
				"call-b",
		);
		expect(sent[second + 1]).toMatchObject({
			role: "tool",
			tool_call_id: "call-b",
			content: expect.stringContaining("unavailable"),
		});
		expect(sent.some((item) => item.tool_call_id === "archived-call")).toBe(
			false,
		);
		expect(events).toContainEqual({ type: "text", text: "continued" });
	});

	it("retries a switched chat model without rejected saved tool exchanges", async () => {
		const requests: Array<Array<Record<string, unknown>>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "claude-retry",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "claude-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				requests.push(
					(
						JSON.parse(String(init?.body)) as {
							messages: Array<Record<string, unknown>>;
						}
					).messages,
				);
				if (requests.length === 1)
					return jsonResponse(
						{
							error_code: "BAD_REQUEST",
							message:
								"tool_use blocks immediately after must have a corresponding tool_result block",
						},
						400,
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"continued"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s",
				prompt: "Continue",
				context: [],
				history: [
					{
						id: "call",
						role: "assistant",
						content: "",
						toolRequest: {
							id: "old-call",
							tool: "readFile",
							arguments: { path: "old.ts" },
						},
						createdAt: "2026-10-15T00:00:00.000Z",
					},
					{
						id: "result",
						role: "tool",
						content: "saved output",
						toolCallId: "old-call",
						createdAt: "2026-10-15T00:00:00.000Z",
					},
					{
						id: "user",
						role: "user",
						content: "Continue",
						createdAt: "2026-10-15T00:00:00.000Z",
					},
				],
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(requests).toHaveLength(2);
		expect(
			requests[1]?.some((item) => item.role === "tool" || item.tool_calls),
		).toBe(false);
		// Claude endpoints get a rolling cache breakpoint on the newest message.
		expect(requests[1]?.at(-1)).toMatchObject({
			role: "user",
			content: [
				{
					type: "text",
					// The mode and the date ride on the newest user message.
					text: expect.stringMatching(/^Continue\n\n<system-reminder>/),
					cache_control: { type: "ephemeral" },
				},
			],
		});
		expect(events).toContainEqual({ type: "text", text: "continued" });
		expect(events.some((event) => event.type === "tool_request")).toBe(false);
	});

	it("explains a completion fetch failure without exposing endpoint details", async () => {
		let requests = 0;
		const waits: number[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "network-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				throw new TypeError("fetch failed", {
					cause: Object.assign(new Error("socket closed at secret.example"), {
						code: "ECONNRESET",
					}),
				});
			},
			async (ms) => {
				waits.push(ms);
			},
		);
		const notices: string[] = [];
		const consume = async () => {
			for await (const event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [] },
				new AbortController().signal,
			)) {
				if (event.type === "notice") notices.push(event.message);
			}
		};
		let message = "";
		try {
			await consume();
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toBe(
			"Model provider network request failed (ECONNRESET). Check the connection and retry. All 5 retries failed.",
		);
		expect(message).not.toContain("secret.example");
		expect(requests).toBe(6);
		expect(waits).toEqual([1000, 2000, 4000, 8000, 16000]);
		expect(notices).toHaveLength(5);
	});

	it("explains a Databricks Responses fetch failure", async () => {
		let requests = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "responses-network-test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				reasoningEffortModels: [
					{ id: "model", levels: ["none"], endpoint: "responses" },
				],
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async () => {
				requests++;
				throw new TypeError("fetch failed");
			},
			async () => {},
		);
		const consume = async () => {
			for await (const _event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [], model: "model" },
				new AbortController().signal,
			)) {
				// Consume until the network error is raised.
			}
		};
		await expect(consume()).rejects.toThrow(
			"Model provider network request failed. Check the connection and retry. All 5 retries failed.",
		);
		expect(requests).toBe(6);
	});

	it("asks again when a Databricks Responses reply drops while it arrives", async () => {
		let requests = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "responses-drop-test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				reasoningEffortModels: [
					{ id: "model", levels: ["none"], endpoint: "responses" },
				],
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async () => {
				requests++;
				if (requests === 1)
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"output":['));
								setTimeout(
									() => controller.error(new TypeError("terminated")),
									5,
								);
							},
						}),
					);
				return jsonResponse({
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: "back" }],
						},
					],
				});
			},
			async () => {},
		);
		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [], model: "model" },
			new AbortController().signal,
		))
			events.push(event);
		expect(requests).toBe(2);
		expect(
			events.some(
				(event) =>
					event.type === "notice" &&
					event.message ===
						"The model's connection dropped mid-reply (terminated). Retrying (1/2)…",
			),
		).toBe(true);
		expect(
			events.some((event) => event.type === "text" && event.text === "back"),
		).toBe(true);
	});

	it("recovers the same turn after transient model and HTTP errors", async () => {
		let requests = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "retry-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				if (requests === 1) throw new TypeError("fetch failed");
				if (requests === 2) return jsonResponse({ error: "busy" }, 503);
				return new Response(
					'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n',
				);
			},
			async () => {},
		);
		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		))
			events.push(event);
		expect(requests).toBe(3);
		expect(events.filter((event) => event.type === "notice")).toEqual([
			{
				type: "notice",
				level: "warning",
				message: "Model connection interrupted. Retrying (1/5)…",
				kind: "provider_retry",
				reason: "network",
				retryAfterMs: 1_000,
				attempt: 1,
				maxAttempts: 5,
			},
			{
				type: "notice",
				level: "warning",
				message: "Model provider returned HTTP 503. Retrying (2/5)…",
				kind: "provider_retry",
				reason: "server_error",
				retryAfterMs: 2_000,
				attempt: 2,
				maxAttempts: 5,
				status: 503,
			},
			{
				type: "notice",
				level: "info",
				message: "Model provider recovered after 2 retries.",
				kind: "provider_recovered",
				attempt: 2,
				maxAttempts: 5,
			},
		]);
		expect(events).toContainEqual({ type: "text", text: "recovered" });
		expect(events.at(-1)).toEqual({ type: "done" });
	});

	it("retries an upstream 500 before ending the turn and hides nested provider payloads", async () => {
		let requests = 0;
		const waits: number[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "upstream-error-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				return jsonResponse(
					{ error: { message: "secret upstream detail" } },
					500,
				);
			},
			async (ms) => {
				waits.push(ms);
			},
		);
		const consume = async () => {
			for await (const _event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [] },
				new AbortController().signal,
			)) {
				// Retry notices are consumed before the final error.
			}
		};
		await expect(consume()).rejects.toThrow(
			"Model provider returned HTTP 500 after 5 retries",
		);
		expect(requests).toBe(6);
		expect(waits).toEqual([1000, 2000, 4000, 8000, 16000]);
	});

	it("stops retrying promptly when the chat is cancelled", async () => {
		let requests = 0;
		const controller = new AbortController();
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "cancel-retry-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				throw new TypeError("fetch failed");
			},
		);
		const completion = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			controller.signal,
		);
		expect((await completion.next()).value).toMatchObject({ type: "notice" });
		controller.abort();
		await expect(completion.next()).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(requests).toBe(1);
	});

	it("does not retry authentication failures", async () => {
		let requests = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "auth-failure-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				return jsonResponse({ error: { message: "unauthorized" } }, 401);
			},
			async () => {
				throw new Error("retry should not be scheduled");
			},
		);
		const consume = async () => {
			for await (const _event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [] },
				new AbortController().signal,
			)) {
				// An authentication failure must terminate without retrying.
			}
		};
		await expect(consume()).rejects.toThrow();
		expect(requests).toBe(1);
	});

	it("does not retry a malformed request error", async () => {
		let requests = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "invalid-request-test",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				requests++;
				throw new TypeError("Invalid request body");
			},
			async () => {
				throw new Error("retry should not be scheduled");
			},
		);
		const consume = async () => {
			for await (const _event of provider.complete(
				{ sessionId: "s", prompt: "hello", context: [] },
				new AbortController().signal,
			)) {
				// An invalid request cannot recover through retrying.
			}
		};
		await expect(consume()).rejects.toThrow("Invalid request body");
		expect(requests).toBe(1);
	});

	it("never sends raw prompt or context secrets to the provider fetch", async () => {
		let body = "";
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "redaction-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = String(init?.body);
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "password=hunter22",
				context: [
					{
						path: ".env",
						reason: "selected",
						content: "ghp_abcdefghijklmnopqrstuvwxyz",
					},
				],
			},
			new AbortController().signal,
		)) {
			// Consume the complete stream.
		}
		expect(body).not.toMatch(/hunter22|ghp_abcdefghijklmnopqrstuvwxyz/);
		expect(body).toContain("[REDACTED]");
	});

	it("replays prior messages and durable tool exchanges on every call", async () => {
		let body: { messages: Array<Record<string, unknown>> } | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as {
					messages: Array<Record<string, unknown>>;
				};
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				runId: "new-run",
				prompt: "next",
				context: [{ path: "a.ts", content: "const a = 1", reason: "selected" }],
				history: [
					{
						id: "u1",
						role: "user",
						content: "prior",
						createdAt: "2026-01-01T00:00:00.000Z",
					},
					{
						id: "a1",
						role: "assistant",
						content: "",
						createdAt: "2026-01-01T00:00:01.000Z",
						toolRequest: {
							id: "call",
							tool: "readFile",
							arguments: { path: "a.ts" },
						},
					},
					{
						id: "t1",
						role: "tool",
						content: "const old = 0",
						createdAt: "2026-01-01T00:00:02.000Z",
						toolCallId: "call",
					},
					{
						id: "u2",
						role: "user",
						content: "next",
						createdAt: "2026-01-01T00:00:03.000Z",
						runId: "new-run",
					},
				],
			},
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		expect(body?.messages.slice(1)).toMatchObject([
			{ role: "user", content: "prior" },
			{
				role: "assistant",
				tool_calls: [{ id: "call", function: { name: "read_file" } }],
			},
			{ role: "tool", tool_call_id: "call", content: "const old = 0" },
			{ role: "user", content: expect.stringContaining("const a = 1") },
		]);
	});

	it("returns bounded provider errors without leaking credentials", async () => {
		const runtime = new ProviderRuntime(
			async () => new Response("denied", { status: 401 }),
		);
		await expect(
			runtime.listModels({
				kind: "databricks",
				id: "bad",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "never-print-me" },
			}),
		).rejects.toThrow("provider discovery returned 401: denied");
	});

	it("sends attached images as image_url content parts on Chat Completions", async () => {
		let body: { messages: Array<Record<string, unknown>> } | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "vision-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as {
					messages: Array<Record<string, unknown>>;
				};
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "what is in this screenshot?",
				context: [],
				images: [
					{
						id: "img1",
						mimeType: "image/png",
						dataBase64: "Zm9vYmFy",
					},
				],
			},
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		const userMessage = body?.messages.at(-1);
		expect(userMessage).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: expect.stringContaining("screenshot") },
				{
					type: "image_url",
					image_url: { url: "data:image/png;base64,Zm9vYmFy" },
				},
			],
		});
	});

	it("still sends plain string content when a message has no images", async () => {
		let body: { messages: Array<Record<string, unknown>> } | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as {
					messages: Array<Record<string, unknown>>;
				};
				return new Response("data: [DONE]\n\n", { status: 200 });
			},
		);
		for await (const _event of provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		expect(body?.messages.at(-1)).toMatchObject({
			role: "user",
			content: expect.stringMatching(/^hello\n\n<system-reminder>/),
		});
	});

	it("sends attached images as input_image parts on the Responses API", async () => {
		let body: { input: Array<Record<string, unknown>> } | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				reasoningEffortModels: [
					{ id: "vision-model", levels: ["none"], endpoint: "responses" },
				],
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as {
					input: Array<Record<string, unknown>>;
				};
				return jsonResponse({
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: "OK" }],
						},
					],
				});
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "describe this",
				context: [],
				model: "vision-model",
				images: [
					{ id: "img1", mimeType: "image/jpeg", dataBase64: "aGVsbG8=" },
				],
			},
			new AbortController().signal,
		)) {
			// Consume the stream.
		}
		// The mode reminder follows as its own message.
		expect(body?.input.at(-1)).toMatchObject({
			role: "user",
			content: expect.stringContaining("<system-reminder>"),
		});
		const userInput = body?.input.at(-2);
		expect(userInput).toMatchObject({
			role: "user",
			content: [
				{ type: "input_text", text: expect.stringContaining("describe this") },
				{ type: "input_image", image_url: "data:image/jpeg;base64,aGVsbG8=" },
			],
		});
	});

	it("routes automatically recognized GPT-6 image prompts and effort through Responses", async () => {
		let requestUrl = "";
		let requestBody: Record<string, unknown> = {};
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (input, init) => {
				requestUrl = String(input);
				requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return jsonResponse({
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: "red" }],
						},
					],
				});
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "",
				context: [],
				model: "team_gpt-6-luna",
				reasoningEffort: "xhigh",
				images: [{ id: "img1", mimeType: "image/png", dataBase64: "aGVsbG8=" }],
			},
			new AbortController().signal,
		)) {
			/* consume */
		}
		expect(requestUrl).toBe(
			"https://workspace.example.com/serving-endpoints/responses",
		);
		expect(requestBody).toMatchObject({
			model: "team_gpt-6-luna",
			reasoning: { effort: "xhigh" },
			prompt_cache_key: expect.stringMatching(/^[a-f0-9]{32}$/),
		});
		expect(JSON.stringify(requestBody.input)).toContain('"type":"input_image"');
		expect(JSON.stringify(requestBody.input)).not.toContain(
			'"type":"input_text"',
		);
	});

	it("omits orphaned checkpoint tool results from Responses replay", async () => {
		let input: Array<Record<string, unknown>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "checkpoint-replay-test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_url, init) => {
				input = (JSON.parse(String(init?.body)) as { input: typeof input })
					.input;
				return jsonResponse({ output: [] });
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s",
				prompt: "continue",
				context: [],
				model: "team_gpt-6-sol",
				history: [
					{
						id: "orphan",
						role: "tool",
						content: "archived result",
						toolCallId: "archived-call",
						createdAt: "2026-01-01T00:00:00.000Z",
					},
					{
						id: "user",
						role: "user",
						content: "continue",
						createdAt: "2026-01-01T00:00:01.000Z",
					},
				],
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(input.some((item) => item.type === "function_call_output")).toBe(
			false,
		);
		expect(input.at(-1)).toMatchObject({ role: "user" });
		expect(events).toContainEqual({
			type: "notice",
			level: "info",
			message: "Recovered incomplete tool history; continuing the chat.",
		});
	});

	it("repairs a provider-rejected saved tool exchange and retries the same turn", async () => {
		const inputs: Array<Array<Record<string, unknown>>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "rejected-history-test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_url, init) => {
				inputs.push(
					(
						JSON.parse(String(init?.body)) as {
							input: Array<Record<string, unknown>>;
						}
					).input,
				);
				if (inputs.length === 1)
					return jsonResponse(
						{
							error_code: "BAD_REQUEST",
							message: JSON.stringify({
								external_model_error: {
									error: {
										message:
											"No tool call found for function call output with call_id old-call",
									},
								},
							}),
						},
						400,
					);
				return jsonResponse({
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: "Recovered." }],
						},
					],
				});
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s",
				prompt: "continue",
				context: [],
				model: "team_gpt-6-sol",
				history: [
					{
						id: "call",
						role: "assistant",
						content: "",
						toolRequest: {
							id: "old-call",
							tool: "readFile",
							arguments: { path: "file.ts" },
						},
						createdAt: "2026-01-01T00:00:00.000Z",
					},
					{
						id: "result",
						role: "tool",
						content: "saved result",
						toolCallId: "old-call",
						createdAt: "2026-01-01T00:00:01.000Z",
					},
					{
						id: "user",
						role: "user",
						content: "continue",
						createdAt: "2026-01-01T00:00:02.000Z",
					},
				],
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(inputs).toHaveLength(2);
		expect(inputs[0]?.some((item) => item.call_id === "old-call")).toBe(true);
		expect(inputs[1]?.some((item) => item.call_id === "old-call")).toBe(false);
		expect(events).toContainEqual({ type: "text", text: "Recovered." });
		expect(events.at(-1)?.type).toBe("done");
	});

	it("requests and emits a reasoning summary for a subagent", async () => {
		let requestBody: Record<string, unknown> = {};
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_input, init) => {
				requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return jsonResponse({
					output: [
						{
							type: "reasoning",
							summary: [{ type: "summary_text", text: "Checked the source." }],
						},
						{
							type: "message",
							content: [{ type: "output_text", text: "Done." }],
						},
					],
				});
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "subagent:child-1",
				prompt: "inspect",
				context: [],
				model: "team_gpt-6-sol",
				reasoningEffort: "medium",
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(requestBody.reasoning).toEqual({
			effort: "medium",
			summary: "auto",
		});
		expect(events).toContainEqual({
			type: "reasoning",
			text: "Checked the source.",
		});
	});

	it("prefers local source tools over repository MCP reads on both provider APIs", async () => {
		for (const responses of [false, true]) {
			let body: Record<string, unknown> = {};
			const provider = new OpenAICompatibleProvider(
				responses
					? {
							kind: "databricks",
							id: "local-source-responses",
							workspaceUrl: "https://workspace.example.com",
							apiMode: "serving-endpoints",
							auth: { type: "databricks-pat", token: "token" },
						}
					: {
							kind: "openai-compatible",
							id: "local-source-chat",
							baseUrl: "https://api.example.com/v1",
							defaultModel: "code-model",
							auth: { type: "none" },
						},
				async (_input, init) => {
					body = JSON.parse(String(init?.body)) as Record<string, unknown>;
					return responses
						? jsonResponse({
								output: [
									{
										type: "message",
										content: [{ type: "output_text", text: "done" }],
									},
								],
							})
						: new Response(
								'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
								{ status: 200 },
							);
				},
			);
			for await (const _event of provider.complete(
				{
					sessionId: "s",
					prompt: "Read a local source file",
					context: [],
					...(responses ? { model: "team_gpt-6-sol" } : {}),
				},
				new AbortController().signal,
			)) {
				/* consume */
			}
			const instructions = JSON.stringify(
				responses ? body.input : body.messages,
			);
			const tools = JSON.stringify(body.tools);
			expect(instructions).toContain(
				"For source files in the current workspace checkout, use read_file directly",
			);
			expect(tools).toContain(
				"Prefer this over a repository MCP when the file is local",
			);
			expect(tools).not.toContain('"McpTool"');
		}
	});

	it("offers McpTool only when a connected server contributes discovered tools", async () => {
		let body: Record<string, unknown> = {};
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "mcp-catalog",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "Search a remote repo",
				context: [
					{
						id: "mcp:available-tools",
						path: "mcp://available-tools",
						content: "- sourcegraph/search",
						reason: "mcp-tool-catalog",
					},
				],
			},
			new AbortController().signal,
		)) {
			/* consume */
		}
		expect(JSON.stringify(body.tools)).toContain('"McpTool"');
	});

	it("generateSummary folds new messages into the prior summary via a cheap non-streaming call", async () => {
		let body: Record<string, unknown> | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "summary-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						choices: [{ message: { content: "Updated summary." } }],
						model: "code-model",
						usage: {
							prompt_tokens: 120,
							completion_tokens: 20,
							prompt_tokens_details: {
								cached_tokens: 80,
								cache_write_tokens: 10,
							},
							completion_tokens_details: { reasoning_tokens: 8 },
						},
					}),
					{ status: 200 },
				);
			},
		);
		const summary = await provider.generateSummary(
			"Prior summary text.",
			[{ role: "user", text: "Do the next thing." }],
			new AbortController().signal,
		);
		expect(summary).toMatchObject({
			text: "Updated summary.",
			usage: {
				inputTokens: 120,
				outputTokens: 20,
				cachedInputTokens: 80,
				cacheWriteTokens: 10,
				reasoningTokens: 8,
				modelCalls: 1,
				calls: [
					{
						inputTokens: 120,
						outputTokens: 20,
						cachedInputTokens: 80,
						cacheWriteTokens: 10,
						reasoningTokens: 8,
					},
				],
			},
		});
		expect(body).toMatchObject({
			stream: false,
			max_tokens: 2_000,
		});
		// Haiku 5.5 answers a request with temperature in it with a 400, which
		// stopped every rolling summary for weeks.
		expect(body).not.toHaveProperty("temperature");
		const messages = body?.messages as Array<{ role: string; content: string }>;
		expect(messages[0].role).toBe("system");
		// Fixed headings: compaction falls back to this summary, so it keeps
		// the specifics (requests, files, errors, next step), not a gist.
		for (const heading of [
			"Goal:",
			"Requests:",
			"Files, names and IDs:",
			"Problems:",
			"Next step:",
		])
			expect(messages[0].content).toContain(heading);
		expect(messages[1].content).toContain("Prior summary text.");
		expect(messages[1].content).toContain("Do the next thing.");
	});

	it("generateSummary never sends raw message secrets to the provider fetch", async () => {
		let body = "";
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "summary-redaction-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				body = String(init?.body);
				return new Response(
					JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
					{ status: 200 },
				);
			},
		);
		await provider.generateSummary(
			undefined,
			[{ role: "user", text: "my token is ghp_abcdefghijklmnopqrstuvwxyz" }],
			new AbortController().signal,
		);
		expect(body).not.toMatch(/ghp_abcdefghijklmnopqrstuvwxyz/);
		expect(body).toContain("[REDACTED]");
	});

	it("parses read_file offset, limit and pages and documents paging", async () => {
		let sentTools = "";
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				sentTools = String(init?.body ?? "");
				return new Response(
					'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"read_file","arguments":"{\\"path\\":\\"big.log\\",\\"offset\\":2001,\\"limit\\":\\"500\\",\\"pages\\":\\"3-7\\"}"}}]}}]}\n\n' +
						"data: [DONE]\n\n",
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "read", context: [] },
			new AbortController().signal,
		);
		const step = await gen.next();
		await gen.return(undefined);
		expect(step.value).toMatchObject({
			type: "tool_request",
			request: {
				tool: "readFile",
				path: "big.log",
				offset: 2001,
				limit: 500,
				pages: "3-7",
			},
		});
		expect(sentTools).toContain(
			"use offset/limit only for a larger file, after grep_search has located the part you need",
		);
		expect(sentTools).toContain('"offset":{"type":"integer"');
	});

	it("sends {} for a tool call the model made without arguments", async () => {
		const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				call += 1;
				if (call === 1)
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"list_dir"}}]}}]}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			toolResult = step.value.type === "tool_request" ? "entries" : undefined;
		}
		const assistant = bodies[1]?.messages.find(
			(message) => message.role === "assistant" && message.tool_calls,
		) as { tool_calls: Array<{ function: { arguments: string } }> };
		expect(assistant.tool_calls[0]?.function.arguments).toBe("{}");
	});

	it("sends a tool call's thought signature back with it", async () => {
		const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "gemini-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				call += 1;
				if (call === 1)
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"thoughtSignature":"sig-1","id":"call1","function":{"name":"list_dir","arguments":"{}"}}]}}]}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			toolResult = step.value.type === "tool_request" ? "entries" : undefined;
		}
		const assistant = bodies[1]?.messages.find(
			(message) => message.role === "assistant" && message.tool_calls,
		) as { tool_calls: Array<{ thoughtSignature?: string }> };
		expect(assistant.tool_calls[0]?.thoughtSignature).toBe("sig-1");
	});

	it("reads several files from one read_file call and joins the results", async () => {
		const requested: Array<{ id: string; path?: string }> = [];
		const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				call += 1;
				if (call === 1)
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"read_file","arguments":"{\\"paths\\":[\\"a.ts\\",\\"b.ts\\",\\"a.ts\\"]}"}}]}}]}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			if (step.value.type === "tool_request") {
				const request = step.value.request as { id: string; path?: string };
				requested.push(request);
				toolResult = `contents of ${request.path}`;
			} else toolResult = undefined;
		}
		expect(requested.map((request) => request.path)).toEqual(["a.ts", "b.ts"]);
		expect(new Set(requested.map((request) => request.id)).size).toBe(2);
		const reply = bodies[1]?.messages.find(
			(message) => message.role === "tool",
		) as { tool_call_id: string; content: string };
		expect(reply.tool_call_id).toBe("call1");
		expect(reply.content).toBe(
			"=== a.ts ===\ncontents of a.ts\n\n=== b.ts ===\ncontents of b.ts",
		);
	});

	it("answers a tool call whose arguments are not valid JSON instead of failing the run", async () => {
		const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
		const requested: string[] = [];
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				call += 1;
				if (call === 1)
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\" \\"limit\\":5}"}}]}}]}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		const events = [];
		while (true) {
			const step = await gen.next(undefined);
			if (step.done) break;
			events.push(step.value);
			if (step.value.type === "tool_request") requested.push("ran");
		}
		expect(requested).toEqual([]);
		expect(events.at(-1)?.type).toBe("done");
		const assistant = bodies[1]?.messages.find(
			(message) => message.role === "assistant" && message.tool_calls,
		) as { tool_calls: Array<{ function: { arguments: string } }> };
		expect(assistant.tool_calls[0]?.function.arguments).toBe("{}");
		const reply = bodies[1]?.messages.find(
			(message) => message.role === "tool",
		) as { content: string };
		expect(reply.content).toMatch(/not valid JSON/);
		expect(reply.content).toMatch(/Nothing ran/);
		// The model is told a long call was most likely cut off and to send smaller
		// parts, not to resend the same call, and the person is told on screen.
		expect(reply.content).toMatch(/cut off at the output limit/);
		expect(reply.content).toMatch(/smaller calls/);
		expect(
			events.some(
				(event) =>
					event.type === "notice" &&
					event.level === "warning" &&
					/read_file call was cut off or malformed/.test(event.message),
			),
		).toBe(true);
	});

	it("skips a garbled stream event instead of ending the run", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () =>
				new Response(
					'data: {"choices":[{"delta":{"content":"he"}}]}\n\n' +
						'data: {"choices":[{"delta":{"content":"llo"}] "x"}\n\n' +
						'data: {"choices":[{"delta":{"content":"!"}}]}\n\n' +
						"data: [DONE]\n\n",
					{ status: 200 },
				),
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		let text = "";
		while (true) {
			const step = await gen.next(undefined);
			if (step.done) break;
			if (step.value.type === "text") text += step.value.text;
		}
		expect(text).toBe("he!");
	});

	it("sums token usage across every round trip of a multi-step tool call", async () => {
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				call += 1;
				if (call === 1) {
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}\n\n' +
							'data: {"choices":[{}],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				}
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
						'data: {"choices":[{}],"usage":{"prompt_tokens":150,"completion_tokens":10}}\n\n' +
						"data: [DONE]\n\n",
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		const events = [];
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			events.push(step.value);
			toolResult =
				step.value.type === "tool_request" ? "file contents" : undefined;
		}
		expect(events.at(-1)).toEqual({
			type: "done",
			usage: {
				inputTokens: 250,
				outputTokens: 30,
				modelCalls: 2,
				model: "code-model",
				calls: [
					{
						inputTokens: 100,
						outputTokens: 20,
						prefixHash: expect.any(String),
						durationMs: expect.any(Number),
						firstTokenMs: expect.any(Number),
					},
					{
						inputTokens: 150,
						outputTokens: 10,
						prefixHash: expect.any(String),
						durationMs: expect.any(Number),
						firstTokenMs: expect.any(Number),
					},
				],
			},
		});
		expect(
			events
				.filter((event) => event.type === "model_usage")
				.map((event) => event.usage.modelCalls),
		).toEqual([1, 2]);
	});

	it("offers a clarification tool and passes a custom answer into the next model call", async () => {
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "clarification-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(String(init?.body));
				return new Response(
					bodies.length === 1
						? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"ask-1","function":{"name":"ask_user","arguments":"{\\"question\\":\\"Which format?\\",\\"options\\":[\\"JSON\\",\\"YAML\\"],\\"recommended_option\\":\\"YAML\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
						: 'data: {"choices":[{"delta":{"content":"I will use CSV."}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const stream = provider.complete(
			{ sessionId: "s", prompt: "Make a report", context: [] },
			new AbortController().signal,
		);
		let request: unknown;
		while (true) {
			const step = await stream.next(request ? "CSV" : undefined);
			if (step.done) break;
			if (step.value.type === "tool_request") request = step.value.request;
		}
		expect(request).toMatchObject({
			tool: "askUser",
			question: "Which format?",
			options: ["JSON", "YAML"],
			recommendedOption: "YAML",
		});
		expect(JSON.parse(bodies[0] ?? "{}").tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					function: expect.objectContaining({ name: "ask_user" }),
				}),
			]),
		);
		expect(bodies[1]).toContain('"content":"CSV"');
	});

	it("offers the user's past chats and parses the tool call", async () => {
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "chat-history-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(String(init?.body));
				return new Response(
					bodies.length === 1
						? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"chats-1","function":{"name":"chat_history","arguments":"{\\"action\\":\\"search\\",\\"query\\":\\"reconcile\\",\\"since\\":\\"2026-01-01\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
						: 'data: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const stream = provider.complete(
			{ sessionId: "s", prompt: "Summarise my work", context: [] },
			new AbortController().signal,
		);
		let request: unknown;
		while (true) {
			const step = await stream.next(request ? "[]" : undefined);
			if (step.done) break;
			if (step.value.type === "tool_request") request = step.value.request;
		}
		expect(request).toMatchObject({
			tool: "chatHistory",
			action: "search",
			query: "reconcile",
			since: "2026-01-01",
		});
		expect(JSON.parse(bodies[0] ?? "{}").tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					function: expect.objectContaining({ name: "chat_history" }),
				}),
			]),
		);
	});

	it("offers archived chat search and parses its tool call", async () => {
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "history-search-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(String(init?.body));
				return new Response(
					bodies.length === 1
						? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"history-1","function":{"name":"history_search","arguments":"{\\"query\\":\\"decision\\",\\"limit\\":3}"}}]}}]}\n\ndata: [DONE]\n\n'
						: 'data: {"choices":[{"delta":{"content":"Found it."}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const stream = provider.complete(
			{ sessionId: "s", prompt: "What did we decide?", context: [] },
			new AbortController().signal,
		);
		let request: unknown;
		while (true) {
			const step = await stream.next(request ? "Earlier decision" : undefined);
			if (step.done) break;
			if (step.value.type === "tool_request") request = step.value.request;
		}
		expect(request).toMatchObject({
			tool: "historySearch",
			query: "decision",
			limit: 3,
		});
		expect(JSON.parse(bodies[0] ?? "{}").tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					function: expect.objectContaining({ name: "history_search" }),
				}),
			]),
		);
	});

	it("offers use_skill and parses its tool call", async () => {
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "use-skill-test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(String(init?.body));
				return new Response(
					bodies.length === 1
						? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"skill-1","function":{"name":"use_skill","arguments":"{\\"skill\\":\\"taste-skill\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
						: 'data: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const stream = provider.complete(
			{ sessionId: "s", prompt: "Make this less generic", context: [] },
			new AbortController().signal,
		);
		let request: unknown;
		while (true) {
			const step = await stream.next(request ? "Skill: Taste" : undefined);
			if (step.done) break;
			if (step.value.type === "tool_request") request = step.value.request;
		}
		expect(request).toMatchObject({
			tool: "useSkill",
			skill: "taste-skill",
			source: "agent",
		});
		expect(JSON.parse(bodies[0] ?? "{}").tools).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					function: expect.objectContaining({ name: "use_skill" }),
				}),
			]),
		);
	});

	it("does not impose a fixed maximum on tool-call rounds", async () => {
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				call += 1;
				if (call <= 101) {
					return new Response(
						`data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call${call}","function":{"name":"read_file","arguments":"{\\"path\\":\\"file-${call}.ts\\"}"}}]}}]}\n\ndata: [DONE]\n\n`,
						{ status: 200 },
					);
				}
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "long task", context: [] },
			new AbortController().signal,
		);
		let toolRequests = 0;
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			if (step.value.type === "tool_request") {
				toolRequests += 1;
				toolResult = "file contents";
			} else {
				toolResult = undefined;
			}
		}
		expect(toolRequests).toBe(101);
		expect(call).toBe(102);
	});

	it("sums prompt-cache hits across round trips when the endpoint reports them", async () => {
		let call = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				call += 1;
				if (call === 1) {
					return new Response(
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}\n\n' +
							'data: {"choices":[{}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens_details":{"reasoning_tokens":12}}}\n\n' +
							"data: [DONE]\n\n",
						{ status: 200 },
					);
				}
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
						'data: {"choices":[{}],"usage":{"prompt_tokens":150,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":140},"completion_tokens_details":{"reasoning_tokens":4}}}\n\n' +
						"data: [DONE]\n\n",
					{ status: 200 },
				);
			},
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		const events = [];
		let toolResult: string | undefined;
		while (true) {
			const step = await gen.next(toolResult);
			if (step.done) break;
			events.push(step.value);
			toolResult =
				step.value.type === "tool_request" ? "file contents" : undefined;
		}
		expect(events.at(-1)).toEqual({
			type: "done",
			usage: {
				inputTokens: 250,
				outputTokens: 30,
				cachedInputTokens: 220,
				reasoningTokens: 16,
				modelCalls: 2,
				model: "code-model",
				calls: [
					{
						inputTokens: 100,
						outputTokens: 20,
						cachedInputTokens: 80,
						reasoningTokens: 12,
						prefixHash: expect.any(String),
						durationMs: expect.any(Number),
						firstTokenMs: expect.any(Number),
					},
					{
						inputTokens: 150,
						outputTokens: 10,
						cachedInputTokens: 140,
						reasoningTokens: 4,
						prefixHash: expect.any(String),
						durationMs: expect.any(Number),
						firstTokenMs: expect.any(Number),
					},
				],
			},
		});
	});
	it("retains cache-write, service tier and request ID from a provider response", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () =>
				new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: {"choices":[{}],"service_tier":"fast","usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":20,"cache_write_tokens":30},"completion_tokens_details":{"reasoning_tokens":4}}}\n\ndata: [DONE]\n\n',
					{
						status: 200,
						headers: { "x-databricks-request-id": "request-123" },
					},
				),
		);
		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "s", runId: "r", prompt: "hello", context: [] },
			new AbortController().signal,
		))
			events.push(event);
		expect(events.at(-1)).toMatchObject({
			type: "done",
			usage: {
				cacheWriteTokens: 30,
				reasoningTokens: 4,
				calls: [
					{
						cachedInputTokens: 20,
						cacheWriteTokens: 30,
						reasoningTokens: 4,
						serviceTier: "fast",
						requestId: "request-123",
					},
				],
			},
		});
	});
	it("attributes serving-endpoint calls in the request body", async () => {
		let tags: Record<string, string> | undefined;
		let clientRequestId: string | undefined;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "tag-test",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				defaultModel: "code-model",
				auth: { type: "databricks-pat", token: "secret-token" },
			},
			async (_url, init) => {
				expect(
					new Headers(init?.headers).has("Databricks-Ai-Gateway-Request-Tags"),
				).toBe(false);
				const body = JSON.parse(String(init?.body));
				tags = body.usage_context;
				clientRequestId = body.client_request_id;
				return new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: {"choices":[{}],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{ sessionId: "chat-1", runId: "run-1", prompt: "hello", context: [] },
			new AbortController().signal,
		))
			events.push(event);
		expect(tags).toMatchObject({
			application: "hitchquill",
			hitchquill_run_id: "run-1",
			hitchquill_session_id: "chat-1",
		});
		expect(tags?.hitchquill_call_id).toMatch(/^[a-f0-9-]{36}$/);
		expect(clientRequestId).toBe(tags?.hitchquill_call_id);
		expect(events.at(-1)).toMatchObject({
			type: "done",
			usage: { calls: [{ callId: clientRequestId }] },
		});
	});

	it("omits cachedInputTokens entirely when the endpoint never reports a cache hit", async () => {
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "test",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () =>
				new Response(
					'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
						'data: {"choices":[{}],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n' +
						"data: [DONE]\n\n",
					{ status: 200 },
				),
		);
		const gen = provider.complete(
			{ sessionId: "s", prompt: "hello", context: [] },
			new AbortController().signal,
		);
		const events = [];
		while (true) {
			const step = await gen.next();
			if (step.done) break;
			events.push(step.value);
		}
		expect(events.at(-1)).toEqual({
			type: "done",
			usage: {
				inputTokens: 100,
				outputTokens: 10,
				modelCalls: 1,
				model: "code-model",
				calls: [
					{
						inputTokens: 100,
						outputTokens: 10,
						prefixHash: expect.any(String),
						durationMs: expect.any(Number),
						firstTokenMs: expect.any(Number),
					},
				],
			},
		});
	});
});

describe("runDescription", () => {
	it("keeps the model's few words for a command, tidied and bounded", async () => {
		const { runDescription } = await import("../src/provider.js");
		expect(runDescription("  Showed the   failing test\ndetails ")).toEqual({
			description: "Showed the failing test details",
		});
		expect(runDescription("")).toEqual({});
		expect(runDescription(42)).toEqual({});
		expect(runDescription("x ".repeat(100)).description?.length).toBe(120);
	});
	it("is offered on the run tool, and the narration rule bans thinking out loud", async () => {
		const source = await import("node:fs").then((fs) =>
			fs.readFileSync(new URL("../src/provider.ts", import.meta.url), "utf8"),
		);
		expect(source).toMatch(
			/description: \{\s*type: "string",\s*description:\s*'What this command does/,
		);
		expect(source).toMatch(/\.\.\.runDescription\(\s*args\.description,?\s*\)/);
		expect(source).toMatch(
			/Never restate the request or think out loud in visible text/,
		);
	});
});

describe("the run request schema", () => {
	it("carries an optional description, bounded, and never requires one", async () => {
		const { ToolRequest } = await import("@hitchquill/protocol");
		expect(
			ToolRequest.parse({
				id: "1",
				tool: "run",
				command: "git",
				description: "Listed branches",
			}),
		).toMatchObject({ description: "Listed branches" });
		expect(
			ToolRequest.parse({ id: "1", tool: "run", command: "git" }),
		).not.toHaveProperty("description");
		expect(() =>
			ToolRequest.parse({
				id: "1",
				tool: "run",
				command: "git",
				description: "x".repeat(121),
			}),
		).toThrow();
	});
});

describe("runCommandParts", () => {
	it("keeps arrays and recovers arguments sent as a string or inside command", async () => {
		const { runCommandParts } = await import("../src/provider.js");
		expect(runCommandParts("git", ["log", "-1"])).toEqual({
			command: "git",
			args: ["log", "-1"],
		});
		expect(runCommandParts("git", "-C /a/b log --oneline")).toEqual({
			command: "git",
			args: ["-C", "/a/b", "log", "--oneline"],
		});
		expect(runCommandParts('git commit -m "two words"', undefined)).toEqual({
			command: "git",
			args: ["commit", "-m", "two words"],
		});
		expect(runCommandParts("ls", undefined)).toEqual({
			command: "ls",
			args: [],
		});
	});
});

describe("wireToolCallId", () => {
	it("keeps clean ids and cleans the rest the same way each time", async () => {
		const { wireToolCallId } = await import("../src/provider.js");
		expect(wireToolCallId("toolu_01Abc-9")).toBe("toolu_01Abc-9");
		expect(wireToolCallId("functions.read_file:3")).toBe(
			"functions_read_file_3",
		);
		expect(wireToolCallId("call/ab|c")).toBe("call_ab_c");
		expect(wireToolCallId("")).toBe("call");
	});
});

describe("saved history recovery", () => {
	it("flattens tool calls and results to text, and level 2 keeps text only", async () => {
		const { flattenSavedHistory, rejectsSavedHistory } = await import(
			"../src/provider.js"
		);
		const history = [
			{ role: "system", content: "sys" },
			{ role: "user", content: "read it" },
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{ function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
				],
			},
			{ role: "tool", tool_call_id: "x.y:1", content: "file body" },
			{
				role: "user",
				content: [{ type: "text", text: "now this" }, { type: "image_url" }],
			},
		];
		const one = flattenSavedHistory(history, 1);
		expect(one.some((m) => m.role === "tool" || m.tool_calls)).toBe(false);
		expect(JSON.stringify(one)).toContain("read_file");
		expect(JSON.stringify(one)).toContain("file body");
		const two = flattenSavedHistory(history, 2);
		expect(
			two.every((m) => m.role === "system" || typeof m.content === "string"),
		).toBe(true);
		expect(JSON.stringify(two)).toContain("now this");
		expect(JSON.stringify(two)).not.toContain("image_url");
		expect(
			rejectsSavedHistory(
				"messages.12.content.1.tool_use.id: String should match pattern",
			),
		).toBe(true);
		expect(rejectsSavedHistory("prompt is too long: 250000 tokens")).toBe(
			false,
		);
		expect(rejectsSavedHistory("Invalid API key")).toBe(false);
	});

	it("keeps going when the endpoint refuses the saved history for any reason", async () => {
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "strict",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "strict-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				bodies.push(String(init?.body));
				if (/"tool_calls"|"role":"tool"/.test(String(init?.body)))
					return jsonResponse(
						{
							error_code: "BAD_REQUEST",
							message:
								"messages.1.content.0.tool_use.id: String should match pattern",
						},
						400,
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"continued"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s-recover",
				prompt: "Continue",
				context: [],
				history: [
					{
						id: "call",
						role: "assistant",
						content: "",
						toolRequest: {
							id: "weird.id:7",
							tool: "readFile",
							arguments: { path: "old.ts" },
						},
						createdAt: "2026-10-15T00:00:00.000Z",
					},
					{
						id: "result",
						role: "tool",
						content: "saved output",
						toolCallId: "weird.id:7",
						createdAt: "2026-10-15T00:00:00.000Z",
					},
					{
						id: "user",
						role: "user",
						content: "Continue",
						createdAt: "2026-10-15T00:00:00.000Z",
					},
				],
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(events).toContainEqual({ type: "text", text: "continued" });
		expect(bodies.at(-1)).toContain("saved output");
		expect(bodies.at(-1)).not.toContain("tool_calls");
	});

	it("keeps going when the endpoint refuses a tool call's arguments, and tells the model why", async () => {
		const long = `sh -c "echo \\"${"x".repeat(5_000)}\\""`;
		const bodies: string[] = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "strict-json",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "strict-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				const body = String(init?.body);
				bodies.push(body);
				// Databricks' own parser refuses what ours accepted.
				if (body.includes("x".repeat(5_000)))
					return jsonResponse(
						{
							error_code: "INVALID_PARAMETER_VALUE",
							message:
								"INVALID_PARAMETER_VALUE: Param 'arguments' in the tool_calls function specification is not a valid JSON string. Unexpected character (''' (code 39)): was expecting comma to separate OBJECT entries",
						},
						400,
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"carried on"}}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				);
			},
		);
		const events = [];
		for await (const event of provider.complete(
			{
				sessionId: "s-arguments",
				prompt: "Start the run",
				context: [],
				history: [
					{
						id: "call",
						role: "assistant",
						content: "",
						toolRequest: {
							id: "call-1",
							tool: "readFile",
							arguments: { path: long },
						},
						createdAt: "2026-12-04T00:00:00.000Z",
					},
					{
						id: "result",
						role: "tool",
						content: "updated",
						toolCallId: "call-1",
						createdAt: "2026-12-04T00:00:00.000Z",
					},
					{
						id: "user",
						role: "user",
						content: "Start the run",
						createdAt: "2026-12-04T00:00:00.000Z",
					},
				],
			},
			new AbortController().signal,
		))
			events.push(event);
		expect(events).toContainEqual({ type: "text", text: "carried on" });
		expect(
			events.some(
				(event) =>
					event.type === "notice" && /refused a tool call/.test(event.message),
			),
		).toBe(true);
		const last = bodies.at(-1) ?? "";
		// The call stays a call, without its long arguments, and the model is told.
		expect(last).toContain("tool_calls");
		expect(last).not.toContain("x".repeat(5_000));
		expect(last).toContain("keep every tool call's arguments short");
	});

	it("re-encodes tool arguments and leaves out only the long ones", async () => {
		const { plainToolArguments, rejectsToolArguments } = await import(
			"../src/provider.js"
		);
		const messages: Array<Record<string, unknown>> = [
			{
				role: "assistant",
				tool_calls: [
					{
						function: { name: "read_file", arguments: '{ "path" : "a\\/b" }' },
					},
					{
						function: {
							name: "manage_scheduled_task",
							arguments: JSON.stringify({ prompt: "y".repeat(5_000) }),
						},
					},
					{ function: { name: "broken", arguments: '{"a":' } },
				],
			},
		];
		expect(plainToolArguments(messages)).toEqual(["manage_scheduled_task"]);
		const calls = messages[0]?.tool_calls as Array<{
			function: { arguments: string };
		}>;
		expect(calls[0]?.function.arguments).toBe('{"path":"a/b"}');
		expect(calls[1]?.function.arguments).toMatch(/omitted/);
		expect(calls[2]?.function.arguments).toBe("{}");
		expect(
			rejectsToolArguments(
				"Param 'arguments' in the tool_calls function specification is not a valid JSON string",
			),
		).toBe(true);
		expect(rejectsToolArguments("prompt is too long")).toBe(false);
	});
});
