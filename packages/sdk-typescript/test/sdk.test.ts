import { describe, expect, it } from "vitest";
import { HitchQuillAgent } from "../src/index.js";

describe("TypeScript SDK", () => {
	it("creates idempotent versioned REST runs without exposing credentials", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const agent = HitchQuillAgent.create({
			baseUrl: "https://hitchquill.example/",
			token: "secret-token",
			fetch: async (url, init) => {
				requests.push({ url: String(url), init });
				return new Response(
					JSON.stringify({
						run: {
							id: "run-1",
							status: "queued",
							objective: "inspect",
							cursor: 1,
						},
					}),
					{ status: 202 },
				);
			},
		});
		const run = await agent.run({
			repository: "repository",
			objective: "inspect",
			owner: "owner",
			idempotencyKey: "request-1",
		});
		expect(run.id).toBe("run-1");
		expect(requests[0]?.url).toBe("https://hitchquill.example/v1/agent-runs");
		expect(requests[0]?.init?.headers).toMatchObject({
			authorization: "Bearer secret-token",
		});
		expect(JSON.parse(String(requests[0]?.init?.body))).toMatchObject({
			idempotencyKey: "request-1",
		});
	});
});
