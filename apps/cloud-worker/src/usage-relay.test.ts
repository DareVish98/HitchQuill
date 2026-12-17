import { describe, expect, it } from "vitest";
import { userModelEnv } from "./env.js";
import { relayedRoute, startUsageRelay } from "./usage-relay.js";

describe("the usage relay", () => {
	it("passes the daemon's usage reports on with the run's token, and nothing else", async () => {
		const seen: Array<{ url: string; auth?: string; body: string }> = [];
		const relay = await startUsageRelay({
			apiUrl: "http://hitchquill-control-plane:4310/",
			workerToken: "hitchquill-job.run-token",
			fetch: (async (url: string, init?: RequestInit) => {
				seen.push({
					url,
					auth: new Headers(init?.headers).get("authorization") ?? undefined,
					body: String(init?.body),
				});
				return new Response('{"accepted":true}', { status: 202 });
			}) as typeof fetch,
		});
		try {
			expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			const posted = await fetch(`${relay.url}/v1/usage/events`, {
				method: "POST",
				headers: { authorization: "Bearer whatever-the-daemon-has" },
				body: '{"runId":"r"}',
			});
			expect(posted.status).toBe(202);
			expect(await posted.json()).toEqual({ accepted: true });
			expect(seen).toEqual([
				{
					url: "http://hitchquill-control-plane:4310/v1/usage/events",
					auth: "Bearer hitchquill-job.run-token",
					body: '{"runId":"r"}',
				},
			]);
			// The daemon's check before each model call goes through too.
			const checked = await fetch(`${relay.url}/v1/usage/preflight`, {
				method: "POST",
				body: "{}",
			});
			expect(checked.status).toBe(202);
			expect(seen.at(-1)?.url).toBe(
				"http://hitchquill-control-plane:4310/v1/usage/preflight",
			);
			seen.pop();
			for (const [method, path] of [
				["POST", "/v1/remote-tasks"],
				["GET", "/v1/artifacts"],
				["DELETE", "/v1/artifacts/abc"],
				["PATCH", "/v1/artifacts/abc/visibility"],
				["GET", "/v1/usage/events"],
				["POST", "/v1/usage/events/../../remote-tasks"],
			]) {
				const refused = await fetch(`${relay.url}${path}`, { method });
				expect(refused.status, `${method} ${path}`).toBe(404);
			}
			expect(seen).toHaveLength(1);
		} finally {
			await relay.close();
		}
	});

	it("passes on publishing and updating an artifact, with the method and the run's token", async () => {
		const seen: Array<{ url: string; method?: string; auth?: string }> = [];
		const relay = await startUsageRelay({
			apiUrl: "http://cp",
			workerToken: "hitchquill-job.run-token",
			fetch: (async (url: string, init?: RequestInit) => {
				seen.push({
					url,
					method: init?.method,
					auth: new Headers(init?.headers).get("authorization") ?? undefined,
				});
				return new Response('{"id":"abc"}', { status: 201 });
			}) as typeof fetch,
		});
		try {
			const created = await fetch(`${relay.url}/v1/artifacts`, {
				method: "POST",
				body: "{}",
			});
			expect(created.status).toBe(201);
			const updated = await fetch(`${relay.url}/v1/artifacts/abc`, {
				method: "PUT",
				body: "{}",
			});
			expect(updated.status).toBe(201);
			expect(seen).toEqual([
				{
					url: "http://cp/v1/artifacts",
					method: "POST",
					auth: "Bearer hitchquill-job.run-token",
				},
				{
					url: "http://cp/v1/artifacts/abc",
					method: "PUT",
					auth: "Bearer hitchquill-job.run-token",
				},
			]);
		} finally {
			await relay.close();
		}
	});

	it("takes a bigger body for an artifact than for a usage report", () => {
		expect(relayedRoute("POST", "/v1/usage/events")?.maxBody).toBe(1024 * 1024);
		expect(relayedRoute("POST", "/v1/artifacts")?.maxBody).toBe(
			25 * 1024 * 1024,
		);
		expect(relayedRoute("PUT", "/v1/artifacts/abc")?.maxBody).toBe(
			25 * 1024 * 1024,
		);
		expect(relayedRoute("PUT", "/v1/artifacts/../remote-tasks")).toBe(
			undefined,
		);
		expect(relayedRoute("POST", "/v1/artifacts/abc")).toBe(undefined);
	});

	it("listens only on loopback", async () => {
		const relay = await startUsageRelay({
			apiUrl: "http://cp",
			workerToken: "t",
		});
		try {
			expect(new URL(relay.url).hostname).toBe("127.0.0.1");
		} finally {
			await relay.close();
		}
	});
});

describe("the daemon's model environment with the task's own sign-in", () => {
	it("calls Databricks as the person, renews itself, and reports usage to the relay", () => {
		expect(
			userModelEnv(
				JSON.stringify({
					workspaceUrl: "https://dbc.example.test",
					refreshToken: "refresh-for-this-task",
					clientId: "databricks-cli",
				}),
				"http://127.0.0.1:4555",
				"hitchquill-job.t",
			),
		).toEqual({
			HITCHQUILL_PROVIDER: "databricks",
			DATABRICKS_HOST: "https://dbc.example.test",
			DATABRICKS_REFRESH_TOKEN: "refresh-for-this-task",
			DATABRICKS_OAUTH_USER_CLIENT_ID: "databricks-cli",
			HITCHQUILL_ARTIFACT_SERVER_URL: "http://127.0.0.1:4555",
			HITCHQUILL_ARTIFACT_SERVER_TOKEN: "hitchquill-job.t",
			HITCHQUILL_USAGE_REPORTING: "on",
			HITCHQUILL_USAGE_REPORT_LIVE: "true",
		});
	});

	it("refuses a credential that is incomplete or not https", () => {
		expect(() => userModelEnv("{}", "u", "t")).toThrow(/no workspaceUrl/);
		expect(() =>
			userModelEnv(
				JSON.stringify({
					workspaceUrl: "http://dbc",
					refreshToken: "r",
					clientId: "c",
				}),
				"u",
				"t",
			),
		).toThrow(/must be https/);
	});
});

describe("renewing the task's sign-in before the agent starts", () => {
	const sent = JSON.stringify({
		workspaceUrl: "https://dbc.example.test/",
		refreshToken: "seed",
		clientId: "databricks-cli",
	});

	it("hands the daemon the new refresh token", async () => {
		const { renewModelCredential } = await import("./model-sign-in.js");
		const calls: string[] = [];
		const result = await renewModelCredential(sent, (async (
			url: string,
			init?: RequestInit,
		) => {
			calls.push(`${url} ${String(init?.body)}`);
			return new Response(
				JSON.stringify({ access_token: "a", refresh_token: "next" }),
			);
		}) as typeof fetch);
		expect(calls).toEqual([
			"https://dbc.example.test/oidc/v1/token grant_type=refresh_token&client_id=databricks-cli&refresh_token=seed",
		]);
		expect(
			JSON.parse((result as { credential: string }).credential),
		).toMatchObject({
			refreshToken: "next",
			clientId: "databricks-cli",
		});
	});

	it("says plainly when Databricks refuses it", async () => {
		const { renewModelCredential } = await import("./model-sign-in.js");
		const refused = await renewModelCredential(
			sent,
			(async () =>
				new Response('{"error":"invalid_grant"}', {
					status: 400,
				})) as typeof fetch,
		);
		expect(refused).toEqual({
			problem:
				"Databricks refused the task's sign-in (it may have expired or been used already). Start the task again to sign in afresh.",
		});
		const down = await renewModelCredential(
			sent,
			(async () => new Response("", { status: 503 })) as typeof fetch,
		);
		expect((down as { problem: string }).problem).toMatch(/\(503\)/);
	});
});
