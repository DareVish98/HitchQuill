import { describe, expect, it } from "vitest";
import { serverModels } from "./server-models.js";
import type { HostContext } from "./types.js";

const cloud = {
	cloud: true,
	modelProxyProfile: async () => ({
		workspaceUrl: "https://hq.example.test/v1/model-proxy/",
		token: "workspace-token",
	}),
} as unknown as HostContext;

const answering = (status: number, body: unknown, seen: string[] = []) =>
	(async (url: string) => {
		seen.push(url);
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch;

describe("whether the browser can use models", () => {
	it("needs a sign-in when the server keeps none of the person's", async () => {
		const seen: string[] = [];
		expect(
			await serverModels(
				cloud,
				answering(401, { code: "model_sign_in_needed" }, seen),
			),
		).toBe("needed");
		expect(seen).toEqual([
			"https://hq.example.test/v1/model-proxy/api/2.0/serving-endpoints",
		]);
	});

	it("is fine when the models are listed", async () => {
		expect(await serverModels(cloud, answering(200, { endpoints: [] }))).toBe(
			"ok",
		);
	});

	it("says nothing when it can't tell", async () => {
		expect(
			await serverModels(cloud, answering(401, { code: "other" })),
		).toBeUndefined();
		expect(await serverModels(cloud, answering(503, {}))).toBeUndefined();
	});
});
