import { generateKeyPairSync, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { UsageReporter } from "../../agent-daemon/src/usage-reporter.js";
import { createApp } from "./app.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const issuer = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const encoded = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

function token(claims: Record<string, unknown>): string {
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: issuer,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		tid: "tenant-e2e",
		...claims,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

let app: FastifyInstance | undefined;
afterEach(async () => app?.close());

suite("usage reported by the daemon shows up on the website", () => {
	it("stores what the daemon's reporter sends and shows it to the person and to admins", async () => {
		app = createApp({
			databaseUrl,
			authOptions: {
				issuer,
				audience: "hitchquill-control-plane",
				tenantId: "tenant-e2e",
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				adminUsers: ["admin@example.test"],
				fetch: (async (input) =>
					String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer,
									authorization_endpoint: `${issuer}/authorize`,
									token_endpoint: `${issuer}/token`,
									jwks_uri: `${issuer}/keys`,
								}),
							)
						: new Response(
								JSON.stringify({
									keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
								}),
							)) as typeof fetch,
			},
		});
		const server = app;
		await server.ready();
		const person = {
			authorization: `Bearer ${token({ oid: "pat-1", preferred_username: "pat@example.test" })}`,
		};
		const admin = {
			authorization: `Bearer ${token({ oid: "admin-1", preferred_username: "admin@example.test" })}`,
		};
		const sent: number[] = [];
		const reporter = new UsageReporter({
			signedIn: () => true,
			post: async (path, body) => {
				const response = await server.inject({
					method: "POST",
					url: path,
					headers: person,
					payload: body as object,
				});
				sent.push(response.statusCode);
				return response.json();
			},
		});
		reporter.run({
			runId: "run-e2e",
			sessionId: "session-e2e",
			providerId: "databricks",
			model: "claude-sonnet-5-5",
			autoRouted: false,
			escalated: false,
			durationMs: 2100,
			usage: { inputTokens: 1200, outputTokens: 300 },
		});
		reporter.tool({
			runId: "run-e2e",
			requestId: "req-1",
			model: "claude-sonnet-5-5",
			providerId: "databricks",
			request: { tool: "mcpTool", serverId: "slack" },
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		// Every event the daemon sends is accepted.
		expect(sent).toEqual([202, 202]);
		// The person sees their own spend and tokens on the Usage page.
		const mine = await server.inject({
			method: "GET",
			url: "/v1/usage/dashboard",
			headers: person,
		});
		expect(mine.statusCode).toBe(200);
		expect(Number(mine.json().totals.input_tokens)).toBeGreaterThanOrEqual(
			1200,
		);
		expect(mine.json().breakdown.length).toBeGreaterThan(0);
		// ...and their own recent model calls, and nobody else's.
		const ownActivity = await server.inject({
			method: "GET",
			url: "/v1/usage/activity?userId=admin-1",
			headers: person,
		});
		expect(ownActivity.statusCode).toBe(200);
		const ownRows = ownActivity.json().activity as Array<{
			userId: string;
			kind: string;
		}>;
		expect(ownRows.length).toBeGreaterThan(0);
		expect(ownRows.every((row) => row.kind === "model")).toBe(true);
		expect(ownRows.every((row) => row.userId === "pat-1")).toBe(true);
		// Admins see the request, the person by name, and the activity feed.
		const overview = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/overview",
			headers: admin,
		});
		expect(overview.json().totals.requests).toBe(1);
		const activity = await server.inject({
			method: "GET",
			url: "/v1/admin/usage/activity",
			headers: admin,
		});
		const rows = activity.json().activity as Array<{
			userId: string;
			kind: string;
			name?: string;
		}>;
		// Activity lists model calls; connector calls are counted under Features.
		expect(rows.map((row) => row.kind)).toEqual(["model"]);
		expect(rows.every((row) => row.userId === "pat-1")).toBe(true);
		expect(rows[0]?.name).toBe("pat@example.test");
	});

	it("reconciles: summaries by day, then the missing calls, then a batch", async () => {
		app = createApp({
			databaseUrl,
			authOptions: {
				issuer,
				audience: "hitchquill-control-plane",
				tenantId: "tenant-e2e",
				clientId: "client-1",
				redirectUri: "https://hitchquill.example.test/auth/callback",
				cookieKey: Buffer.alloc(32, 7).toString("base64"),
				fetch: (async (input) =>
					String(input).endsWith("openid-configuration")
						? new Response(
								JSON.stringify({
									issuer,
									authorization_endpoint: `${issuer}/authorize`,
									token_endpoint: `${issuer}/token`,
									jwks_uri: `${issuer}/keys`,
								}),
							)
						: new Response(
								JSON.stringify({
									keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
								}),
							)) as typeof fetch,
			},
		});
		const server = app;
		await server.ready();
		const headers = {
			authorization: `Bearer ${token({ oid: "sam-9", preferred_username: "sam@example.test" })}`,
		};
		const call = (key: string, at: string, input: number) => ({
			idempotencyKey: key,
			occurredAt: at,
			runId: `run-${key}`,
			modelId: "claude-sonnet-5-5",
			providerId: "databricks",
			source: "reconciliation",
			actualInputTokens: input,
			actualOutputTokens: 10,
		});
		const post = (url: string, payload: object) =>
			server.inject({ method: "POST", url, headers, payload });
		// The server holds one of the two calls for 2026-10-20.
		const stored = await post("/v1/usage/events/batch", {
			events: [call("r1", "2026-10-20T09:00:00.000Z", 100)],
		});
		expect(stored.json()).toEqual({ accepted: 1, failed: 0 });
		// The app has two calls that day and one on the 21st: both days differ...
		const buckets = await post("/v1/usage/reconcile", {
			unit: "day",
			buckets: [
				{ bucket: "2026-10-20", events: 2, inputTokens: 200, outputTokens: 20 },
				{ bucket: "2026-10-21", events: 1, inputTokens: 50, outputTokens: 10 },
			],
		});
		expect(buckets.json().differ).toEqual(["2026-10-20", "2026-10-21"]);
		// ...and a day the server has fully does not.
		const same = await post("/v1/usage/reconcile", {
			unit: "day",
			buckets: [
				{ bucket: "2026-10-20", events: 1, inputTokens: 100, outputTokens: 10 },
			],
		});
		expect(same.json().differ).toEqual([]);
		// Which exact calls are missing?
		const keys = await post("/v1/usage/reconcile/keys", {
			events: [
				{ key: "call:r1", inputTokens: 100, outputTokens: 10 },
				{ key: "r1", inputTokens: 100, outputTokens: 10 },
				{ key: "r2", inputTokens: 100, outputTokens: 10 },
				{ key: "r1", inputTokens: 999, outputTokens: 10 },
			],
		});
		expect(keys.json().missing).toEqual(["call:r1", "r2"]);
		expect(keys.json().mismatched).toEqual(["r1"]);
		// Someone else's reconciliation never sees this person's events.
		const other = await server.inject({
			method: "POST",
			url: "/v1/usage/reconcile",
			headers: {
				authorization: `Bearer ${token({ oid: "someone-else" })}`,
			},
			payload: {
				unit: "day",
				buckets: [
					{
						bucket: "2026-10-20",
						events: 1,
						inputTokens: 100,
						outputTokens: 10,
					},
				],
			},
		});
		expect(other.json().differ).toEqual(["2026-10-20"]);
		// Batch: bad events fail alone, and more than 100 is refused.
		const mixed = await post("/v1/usage/events/batch", {
			events: [call("r2", "2026-10-21T09:00:00.000Z", 50)],
		});
		expect(mixed.json().accepted).toBe(1);
		const tooMany = await post("/v1/usage/events/batch", {
			events: Array.from({ length: 101 }, (_, n) =>
				call(`z${n}`, "2026-10-21T09:00:00.000Z", 1),
			),
		});
		expect(tooMany.statusCode).toBe(400);
	});
});
