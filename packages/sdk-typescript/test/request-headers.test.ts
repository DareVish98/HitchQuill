import { describe, expect, it } from "vitest";
import { HitchQuillAgent } from "../src/index.js";

/**
 * The server refuses a request that says it carries JSON but has no body
 * (Fastify's empty JSON body, a 400), which broke deleting a cloud scheduled
 * task. Only a request with a body says it is JSON.
 */
describe("request headers", () => {
	function agent() {
		const seen: Array<{ method: string; type: string | undefined }> = [];
		const client = HitchQuillAgent.create({
			baseUrl: "https://hitchquill.example.test/",
			token: "hitchquill-cli.x",
			fetch: (async (_url: string, init?: RequestInit) => {
				const headers = (init?.headers ?? {}) as Record<string, string>;
				seen.push({
					method: init?.method ?? "GET",
					type: headers["content-type"],
				});
				return init?.method === "DELETE"
					? new Response(null, { status: 204 })
					: new Response(JSON.stringify({ task: { id: "t1" } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
			}) as typeof fetch,
		});
		return { client, seen };
	}

	it("sends no JSON content type on a delete with no body", async () => {
		const { client, seen } = agent();
		await client.deleteScheduledTask("t1");
		await client.disableScheduledTaskWebhook("t1");
		expect(seen).toEqual([
			{ method: "DELETE", type: undefined },
			{ method: "DELETE", type: undefined },
		]);
	});

	it("still sends it when there is a body", async () => {
		const { client, seen } = agent();
		await client.setScheduledTaskEnabled("t1", false);
		expect(seen[0]?.type).toBe("application/json");
	});
});
