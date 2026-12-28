import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { AuthContext } from "./auth.js";
import { registerModelProxy } from "./model-proxy.js";

const person = {
	edition: "developer",
	tenantId: "t1",
	userId: "u1",
	roles: [],
	teams: [],
	via: "bearer",
	workspace: { id: "w1" },
} as unknown as AuthContext;

function proxy(
	personUpstream?: () => Promise<
		{ baseUrl: string; authorization: string } | undefined
	>,
) {
	const app = Fastify();
	registerModelProxy(app, {
		upstream: undefined,
		context: () => person,
		workspaceRunning: async () => true,
		getRun: async () => {
			throw new Error("no runs here");
		},
		addTokens: async () => undefined,
		...(personUpstream ? { personUpstream } : {}),
	});
	return { app };
}

describe("a workspace's model calls without a deployment credential", () => {
	it("use the person's own Databricks sign-in", async () => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const { app } = proxy(async () => ({
			baseUrl: "https://dbc-person.example.test",
			authorization: "Bearer person-token",
		}));
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			calls.push({
				url: String(url),
				authorization: new Headers(init.headers).get("authorization"),
			});
			return new Response(JSON.stringify({ endpoints: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;
		try {
			const response = await app.inject({
				method: "GET",
				url: "/v1/model-proxy/api/2.0/serving-endpoints",
			});
			expect(response.statusCode).toBe(200);
			expect(calls).toEqual([
				{
					url: "https://dbc-person.example.test/api/2.0/serving-endpoints",
					authorization: "Bearer person-token",
				},
			]);
		} finally {
			globalThis.fetch = realFetch;
			await app.close();
		}
	});

	it("ask for a sign-in when the person has none", async () => {
		const { app } = proxy(async () => undefined);
		const response = await app.inject({
			method: "GET",
			url: "/v1/model-proxy/api/2.0/serving-endpoints",
		});
		expect(response.statusCode).toBe(401);
		expect(response.json()).toMatchObject({ code: "model_sign_in_needed" });
		await app.close();
	});
});
