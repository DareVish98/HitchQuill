// No HitchQuill server (HITCHQUILL_LOCAL_ONLY=1, set by the app when no server address
// is configured): nothing that needs a server is offered, and nothing is sent.
import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactClient } from "../src/artifacts.js";
import {
	cloudTaskToolOffered,
	localOnly,
	toolsForPrompt,
} from "../src/provider.js";

const params = () =>
	({
		sessionId: "s",
		prompt: "make a page",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		mode: "Agent",
	}) as unknown as PromptParams;

const names = () =>
	new Set(toolsForPrompt(params(), "Agent").map((tool) => tool.function.name));

afterEach(() => {
	delete process.env.HITCHQUILL_LOCAL_ONLY;
	delete process.env.HITCHQUILL_TOOLSET;
});

describe("local-only daemon", () => {
	it("reads the flag", () => {
		expect(localOnly({})).toBe(false);
		expect(localOnly({ HITCHQUILL_LOCAL_ONLY: "1" })).toBe(true);
		expect(localOnly({ HITCHQUILL_LOCAL_ONLY: "" })).toBe(false);
	});

	it("offers no publish or cloud tools", () => {
		process.env.HITCHQUILL_TOOLSET = "full";
		expect(names().has("publish_artifact")).toBe(true);
		process.env.HITCHQUILL_LOCAL_ONLY = "1";
		expect(names().has("publish_artifact")).toBe(false);
		expect(names().has("propose_cloud_task")).toBe(false);
		expect(cloudTaskToolOffered()).toBe(false);
	});

	it("sends nothing to a server", async () => {
		const calls: string[] = [];
		const client = new ArtifactClient(
			"https://hitchquill.example.com",
			{ token: "t" },
			(async (url: string) => {
				calls.push(url);
				return new Response("[]", { status: 200 });
			}) as unknown as typeof fetch,
			() => undefined,
		);
		process.env.HITCHQUILL_LOCAL_ONLY = "1";
		await expect(
			client.getWithStatus("/v1/usage/dashboard", 1_000),
		).rejects.toThrow(/without a server/);
		expect(calls).toEqual([]);
	});

	it("an empty server address from the app switches to local-only, and back", () => {
		const client = new ArtifactClient(
			"https://hitchquill.example.com",
			{ token: "t" },
			globalThis.fetch,
			() => undefined,
		);
		client.configure({ serverUrl: "" });
		expect(process.env.HITCHQUILL_LOCAL_ONLY).toBe("1");
		expect(client.status().signedIn).toBe(false);
		client.configure({ serverUrl: "https://hitchquill.example.com" });
		expect(process.env.HITCHQUILL_LOCAL_ONLY).toBeUndefined();
	});
});
