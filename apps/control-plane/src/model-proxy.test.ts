import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import {
	InMemoryModelControls,
	type ModelControlsRepository,
} from "./model-controls.js";
import {
	classifyModelRequest,
	extractUsage,
	modelUpstreamFromEnvironment,
	UsageCollector,
} from "./model-proxy.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";

describe("classifyModelRequest", () => {
	it("lets through the models only the AI gateway offers", () => {
		expect(classifyModelRequest("GET", "/ai-gateway/mlflow/v1/models")).toEqual(
			{ kind: "list" },
		);
		expect(
			classifyModelRequest("POST", "/ai-gateway/mlflow/v1/chat/completions"),
		).toEqual({ kind: "invoke" });
		expect(
			classifyModelRequest("POST", "/ai-gateway/mlflow/v1/responses"),
		).toEqual({ kind: "invoke" });
		expect(
			classifyModelRequest("POST", "/ai-gateway/mlflow/v1/models"),
		).toBeUndefined();
		expect(
			classifyModelRequest("GET", "/ai-gateway/mlflow/v1/../../api/2.0/token"),
		).toBeUndefined();
	});
	it("allows listing, describing and invoking serving endpoints", () => {
		expect(classifyModelRequest("GET", "/api/2.0/serving-endpoints")).toEqual({
			kind: "list",
		});
		expect(
			classifyModelRequest("GET", "/api/2.0/serving-endpoints/databricks-x"),
		).toEqual({ kind: "describe", model: "databricks-x" });
		expect(
			classifyModelRequest(
				"POST",
				"/serving-endpoints/databricks-x/invocations",
			),
		).toEqual({ kind: "invoke", model: "databricks-x" });
		expect(
			classifyModelRequest("POST", "/serving-endpoints/responses"),
		).toEqual({
			kind: "invoke",
		});
		expect(
			classifyModelRequest("POST", "/serving-endpoints/chat/completions"),
		).toEqual({ kind: "invoke" });
	});
	it.each([
		["POST", "/api/2.0/sql/statements"],
		["POST", "/oidc/v1/token"],
		["GET", "/api/2.0/serving-endpoints/a/b"],
		["POST", "/api/2.0/serving-endpoints"],
		["GET", "/serving-endpoints/x/invocations"],
		["DELETE", "/api/2.0/serving-endpoints/x"],
		["POST", "/serving-endpoints/../api/2.0/sql/statements"],
		["POST", "/serving-endpoints/%2e%2e/oidc/v1/token/invocations"],
		["POST", "//serving-endpoints/responses"],
		["POST", "/serving-endpoints/x/invocations/extra"],
	])("refuses %s %s", (method, path) => {
		expect(classifyModelRequest(method, path)).toBeUndefined();
	});
});

describe("extractUsage", () => {
	it("reads chat completion usage and cached tokens", () => {
		expect(
			extractUsage(
				"application/json",
				JSON.stringify({
					usage: {
						prompt_tokens: 100,
						completion_tokens: 20,
						prompt_tokens_details: { cached_tokens: 64 },
					},
				}),
			),
		).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 64 });
	});
	it("reads responses-API usage", () => {
		expect(
			extractUsage(
				"application/json",
				JSON.stringify({ usage: { input_tokens: 7, output_tokens: 3 } }),
			),
		).toMatchObject({ inputTokens: 7, outputTokens: 3 });
	});
	it("reads the final usage chunk of an event stream", () => {
		const stream = [
			'data: {"choices":[{"delta":{"content":"hi"}}]}',
			"",
			'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2}}',
			"",
			"data: [DONE]",
			"",
		].join("\n");
		expect(extractUsage("text/event-stream", stream)).toMatchObject({
			inputTokens: 11,
			outputTokens: 2,
		});
	});
	it("reads usage nested in a response.completed event", () => {
		const stream = `event: response.completed\ndata: ${JSON.stringify({
			type: "response.completed",
			response: { usage: { input_tokens: 5, output_tokens: 6 } },
		})}\n\n`;
		expect(extractUsage("text/event-stream", stream)).toMatchObject({
			inputTokens: 5,
			outputTokens: 6,
		});
	});
	it("returns nothing when there is no usage or the body is not JSON", () => {
		expect(extractUsage("application/json", "{}")).toBeUndefined();
		expect(extractUsage("application/json", "<html>")).toBeUndefined();
	});
});

describe("UsageCollector", () => {
	it("still finds usage at the end of a stream longer than it keeps", () => {
		const collector = new UsageCollector(1024, 512);
		collector.push(Buffer.from(`data: {"x":"${"a".repeat(5_000)}"}\n\n`));
		collector.push(
			Buffer.from(
				'data: {"usage":{"prompt_tokens":9,"completion_tokens":1}}\n\n',
			),
		);
		expect(collector.usage("text/event-stream")).toMatchObject({
			inputTokens: 9,
		});
	});
	it("gives up on a JSON body too large to hold", () => {
		const collector = new UsageCollector(16, 16);
		collector.push(
			Buffer.from(
				JSON.stringify({ usage: { prompt_tokens: 1 }, pad: "x".repeat(100) }),
			),
		);
		expect(collector.usage("application/json")).toBeUndefined();
	});
});

describe("modelUpstreamFromEnvironment", () => {
	it("is off without a host", () => {
		expect(modelUpstreamFromEnvironment({})).toBeUndefined();
	});
	it("requires https", () => {
		expect(() =>
			modelUpstreamFromEnvironment({
				HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST: "http://dbc.example",
			}),
		).toThrow("https");
	});
	it("uses a token as given", async () => {
		const upstream = modelUpstreamFromEnvironment({
			HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST: "https://dbc.example/",
			HITCHQUILL_MODEL_PROXY_DATABRICKS_TOKEN: "dapi-1",
		});
		expect(upstream?.baseUrl).toBe("https://dbc.example");
		expect(await upstream?.authorization()).toBe("Bearer dapi-1");
	});
	it("fetches and caches service principal tokens, sharing one request", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls++;
			return new Response(
				JSON.stringify({ access_token: `t${calls}`, expires_in: 3600 }),
			);
		}) as unknown as typeof fetch;
		const upstream = modelUpstreamFromEnvironment(
			{
				HITCHQUILL_MODEL_PROXY_DATABRICKS_HOST: "https://dbc.example",
				HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_ID: "id",
				HITCHQUILL_MODEL_PROXY_DATABRICKS_CLIENT_SECRET: "secret",
			},
			fetchImpl,
		);
		const [a, b] = await Promise.all([
			upstream?.authorization(),
			upstream?.authorization(),
		]);
		expect(a).toBe("Bearer t1");
		expect(b).toBe("Bearer t1");
		expect(await upstream?.authorization()).toBe("Bearer t1");
		expect(calls).toBe(1);
	});
});

// --- through the control plane, with real auth and a fake Databricks ---

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};
function bearer(sub: string) {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: "tenant-1",
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return { authorization: `Bearer ${header}.${payload}.${signature}` };
}
const config: RemoteJobConfig = {
	namespace: "ns",
	image: "img",
	apiUrl: "http://cp",
	serviceAccountName: "hitchquill-worker",
	activeDeadlineSeconds: 1000,
	ttlSecondsAfterFinished: 60,
	cpuRequest: "1",
	cpuLimit: "1",
	memoryRequest: "1Gi",
	memoryLimit: "1Gi",
	ephemeralStorageLimit: "1Gi",
};

type Seen = { method?: string; url?: string; auth?: string; body: string };
let upstreamServer: http.Server | undefined;
let app: FastifyInstance | undefined;
afterEach(async () => {
	await app?.close();
	upstreamServer?.close();
	app = undefined;
	upstreamServer = undefined;
});

async function setup(options: {
	reply?: (request: Seen, response: http.ServerResponse) => void;
	noUpstream?: boolean;
	modelControls?: ModelControlsRepository;
}) {
	const seen: Seen[] = [];
	upstreamServer = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			const entry = {
				method: req.method,
				url: req.url,
				auth: req.headers.authorization,
				body,
			};
			seen.push(entry);
			if (options.reply) return options.reply(entry, res);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					choices: [{ message: { content: "ok" } }],
					usage: { prompt_tokens: 60, completion_tokens: 40 },
				}),
			);
		});
	});
	await new Promise<void>((resolve) =>
		upstreamServer?.listen(0, "127.0.0.1", resolve),
	);
	const upstreamPort = (upstreamServer.address() as AddressInfo).port;

	const secrets: Array<Record<string, { [k: string]: string }>> = [];
	const kube: KubeApi = {
		async createSecret(_ns, body) {
			secrets.push(body as never);
		},
		async createJob() {
			return { uid: "uid" };
		},
		async getJob() {
			return undefined;
		},
		async patchSecret() {},
		async deleteJob() {},
		async deleteSecret() {},
	};
	const sealer = new OidcAuth(authOptions);
	app = createApp({
		authOptions,
		...(options.modelControls ? { modelControls: options.modelControls } : {}),
		operationalRepository: new InMemoryOperationalRepository(),
		remoteRunLauncher: new RemoteRunLauncher({
			kube,
			config,
			git: new StaticGitCredentials("glpat"),
			issueWorkerToken: (input) => sealer.issueWorkerToken(input),
		}),
		...(options.noUpstream
			? {}
			: {
					modelUpstream: {
						baseUrl: `http://127.0.0.1:${upstreamPort}`,
						authorization: async () => "Bearer dapi-control-plane",
					},
				}),
	});
	const created = await app.inject({
		method: "POST",
		url: "/v1/remote-tasks",
		headers: bearer("alice"),
		payload: {
			idempotencyKey: "k",
			repository: "https://gitlab.example/g/p.git",
			objective: "do it",
			// A task that brings its own sign-in may start without the proxy;
			// this one then asks the proxy anyway.
			...(options.noUpstream
				? {
						modelCredential: {
							provider: "databricks",
							workspaceUrl: "https://dbc.example.test",
							refreshToken: "r",
						},
					}
				: {}),
		},
	});
	const runId = created.json().run.id as string;
	const headers = {
		authorization: `Bearer ${secrets[0]?.stringData?.["worker-token"]}`,
	};
	const call = (
		method: "GET" | "POST",
		url: string,
		payload?: unknown,
		extra: Record<string, string> = {},
	) =>
		(app as FastifyInstance).inject({
			method,
			url,
			headers: { ...headers, ...extra },
			payload: payload as never,
		});
	const claim = async () => {
		await call("POST", "/v1/workers/register", {
			id: `worker-${runId}`,
			labels: { os: "linux", arch: "x64", runtime: "kubernetes-job" },
			capacity: 1,
			publicKey: "pem",
		});
		await call("POST", `/v1/agent-runs/${runId}/claim`, {
			commandId: "c",
			workerId: `worker-${runId}`,
			leaseSeconds: 60,
		});
	};
	const tokensUsed = async (expected: number) => {
		for (let i = 0; i < 50; i++) {
			const run = (await call("GET", `/v1/agent-runs/${runId}`)).json();
			if (run.modelTokensUsed === expected) return run.modelTokensUsed;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return (await call("GET", `/v1/agent-runs/${runId}`)).json()
			.modelTokensUsed;
	};
	return { seen, runId, headers, call, claim, tokensUsed };
}

describe("the model proxy", () => {
	describe("with models switched off by an admin", () => {
		const invoke = (model: string) =>
			`/v1/model-proxy/serving-endpoints/${model}/invocations`;
		const body = { messages: [{ role: "user", content: "hi" }] };

		it("refuses a switched-off model and never reaches the upstream", async () => {
			const controls = new InMemoryModelControls();
			await controls.put("tenant-1", "admin", {
				disabledGroups: ["openai"],
				disabledModels: ["claude-opus-*"],
			});
			const t = await setup({ modelControls: controls });
			await t.claim();
			for (const model of [
				"databricks-gpt-6-1-sol",
				"team_gpt-5_6-sol",
				"databricks-claude-opus-5-5",
			]) {
				const response = await t.call("POST", invoke(model), body);
				expect(response.statusCode, model).toBe(403);
				expect(response.json()).toMatchObject({
					code: "model_disabled",
					error: expect.stringContaining("turned off by your administrator"),
				});
			}
			expect(t.seen).toHaveLength(0);
		});

		it("lets every other model through, and listing", async () => {
			const controls = new InMemoryModelControls();
			await controls.put("tenant-1", "admin", {
				disabledGroups: ["openai"],
				disabledModels: [],
			});
			const t = await setup({ modelControls: controls });
			await t.claim();
			const ok = await t.call(
				"POST",
				invoke("databricks-claude-sonnet-5-5"),
				body,
			);
			expect(ok.statusCode).toBe(200);
			const list = await t.call(
				"GET",
				"/v1/model-proxy/api/2.0/serving-endpoints",
			);
			expect(list.statusCode).toBe(200);
		});

		it("fails closed when the setting cannot be read", async () => {
			const broken: ModelControlsRepository = {
				get: async () => {
					throw new Error("database down");
				},
				put: async () => {
					throw new Error("database down");
				},
				catalog: async () => [],
			};
			const t = await setup({ modelControls: broken });
			await t.claim();
			const response = await t.call("POST", invoke("databricks-claude"), body);
			expect(response.statusCode).toBe(503);
			expect(t.seen).toHaveLength(0);
		});
	});

	it("forwards with the control plane's own credential, never the pod's", async () => {
		const t = await setup({});
		await t.claim();
		const response = await t.call(
			"GET",
			"/v1/model-proxy/api/2.0/serving-endpoints",
		);
		expect(response.statusCode).toBe(200);
		expect(t.seen[0]).toMatchObject({
			method: "GET",
			url: "/api/2.0/serving-endpoints",
			auth: "Bearer dapi-control-plane",
		});
	});

	it("passes a completion through and counts its tokens against the run", async () => {
		const t = await setup({});
		await t.claim();
		const response = await t.call(
			"POST",
			"/v1/model-proxy/serving-endpoints/databricks-claude/invocations",
			{ messages: [{ role: "user", content: "hi" }] },
		);
		expect(response.statusCode).toBe(200);
		expect(response.json().choices[0].message.content).toBe("ok");
		expect(JSON.parse(t.seen[0]?.body ?? "{}").messages).toHaveLength(1);
		expect(await t.tokensUsed(100)).toBe(100);
	});

	it("streams server-sent events through unchanged and counts them", async () => {
		const sse = [
			'data: {"choices":[{"delta":{"content":"he"}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n',
			'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":5}}\n\n',
			"data: [DONE]\n\n",
		];
		const t = await setup({
			reply: (_request, res) => {
				res.writeHead(200, { "content-type": "text/event-stream" });
				for (const chunk of sse) res.write(chunk);
				res.end();
			},
		});
		await t.claim();
		const response = await t.call(
			"POST",
			"/v1/model-proxy/serving-endpoints/chat/completions",
			{ model: "m", stream: true },
		);
		expect(response.headers["content-type"]).toContain("text/event-stream");
		expect(response.body).toBe(sse.join(""));
		expect(await t.tokensUsed(35)).toBe(35);
	});

	it("has no token limit: it keeps answering however many tokens the run has used", async () => {
		const t = await setup({});
		await t.claim();
		for (let call = 1; call <= 3; call++) {
			const response = await t.call(
				"POST",
				"/v1/model-proxy/serving-endpoints/m/invocations",
				{},
			);
			expect(response.statusCode).toBe(200);
			await t.tokensUsed(call * 100);
		}
		expect(t.seen).toHaveLength(3);
	});

	it("does not count a failed call", async () => {
		const t = await setup({
			reply: (_request, res) => {
				res.writeHead(500, { "content-type": "application/json" });
				res.end('{"error":"boom","usage":{"prompt_tokens":5}}');
			},
		});
		await t.claim();
		const response = await t.call(
			"POST",
			"/v1/model-proxy/serving-endpoints/m/invocations",
			{},
		);
		expect(response.statusCode).toBe(500);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(
			(await t.call("GET", `/v1/agent-runs/${t.runId}`)).json().modelTokensUsed,
		).toBeUndefined();
	});

	it("refuses every other upstream endpoint", async () => {
		const t = await setup({});
		await t.claim();
		for (const [method, path] of [
			["POST", "/v1/model-proxy/api/2.0/sql/statements"],
			["POST", "/v1/model-proxy/oidc/v1/token"],
			["GET", "/v1/model-proxy/api/2.0/preview/scim/v2/Users"],
			["POST", "/v1/model-proxy/serving-endpoints/../api/2.0/sql/statements"],
		] as const) {
			const response = await t.call(method, path, {});
			expect(response.statusCode, `${method} ${path}`).toBe(403);
		}
		expect(t.seen).toHaveLength(0);
	});

	it("is only for a pod's own token", async () => {
		const t = await setup({});
		await t.claim();
		const response = await (app as FastifyInstance).inject({
			method: "GET",
			url: "/v1/model-proxy/api/2.0/serving-endpoints",
			headers: bearer("alice"),
		});
		expect(response.statusCode).toBe(403);
		expect(t.seen).toHaveLength(0);
	});

	it("is closed to a task that is not running", async () => {
		const t = await setup({});
		const response = await t.call(
			"GET",
			"/v1/model-proxy/api/2.0/serving-endpoints",
		);
		expect(response.statusCode).toBe(409);
	});

	it("says so when model access is not configured", async () => {
		const t = await setup({ noUpstream: true });
		await t.claim();
		const response = await t.call(
			"GET",
			"/v1/model-proxy/api/2.0/serving-endpoints",
		);
		expect(response.statusCode).toBe(503);
	});
});

describe("what a pod may write into its run", () => {
	it("accepts progress and git facts", async () => {
		const t = await setup({});
		await t.claim();
		const response = await t.call("POST", `/v1/agent-runs/${t.runId}/events`, {
			commandId: "e1",
			type: "progress",
			payload: { toolCalls: 3, elapsedSeconds: 10, branch: "hitchquill/x" },
		});
		expect(response.statusCode).toBe(202);
	});

	it("cannot rewrite its own budget, owner, usage or lease", async () => {
		const t = await setup({});
		await t.claim();
		for (const payload of [
			{ modelTokensUsed: 0 },
			{ createdBy: "someone-else" },
			{ owner: "someone-else" },
			{ permissionMode: "workspace-write" },
			{ leaseToken: "x" },
			{ toolCalls: 1, spendBudgetUsd: 1_000_000 },
		]) {
			const response = await t.call(
				"POST",
				`/v1/agent-runs/${t.runId}/events`,
				{
					commandId: `e-${JSON.stringify(payload)}`,
					type: "progress",
					payload,
				},
			);
			expect(response.statusCode, JSON.stringify(payload)).toBe(403);
		}
		const run = (await t.call("GET", `/v1/agent-runs/${t.runId}`)).json();
		expect(run).toMatchObject({ createdBy: "alice" });
		expect(run.spendBudgetUsd ?? 0).toBe(0);
	});
});
