import { describe, expect, it } from "vitest";
import { HitchQuillAgent, HitchQuillApiError } from "../src/index.js";

const bundle = {
	id: "b1",
	kind: "input",
	sizeBytes: 10,
	uncompressedBytes: 20,
	fileCount: 1,
	sha256: "abc",
	files: [{ path: "a.txt", size: 20 }],
	createdAt: "2026-11-24T00:00:00Z",
};

function agentWith(
	respond: (url: string, init?: RequestInit) => Response,
	requests: Array<{ url: string; init?: RequestInit }> = [],
) {
	return HitchQuillAgent.create({
		baseUrl: "https://hitchquill.example/",
		token: "tok",
		fetch: (async (url: string | URL, init?: RequestInit) => {
			requests.push({ url: String(url), init });
			return respond(String(url), init);
		}) as typeof fetch,
	});
}

describe("tasks that bring files", () => {
	it("uploads the files as one gzip with the person's token", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const agent = agentWith(
			() => new Response(JSON.stringify({ bundle }), { status: 201 }),
			requests,
		);
		const stored = await agent.uploadTaskBundle(
			new Uint8Array([0x1f, 0x8b, 1]),
		);
		expect(stored.id).toBe("b1");
		expect(requests[0]?.url).toBe(
			"https://hitchquill.example/v1/remote-tasks/bundles",
		);
		expect(requests[0]?.init?.method).toBe("POST");
		expect(requests[0]?.init?.headers).toMatchObject({
			"content-type": "application/gzip",
			authorization: "Bearer tok",
		});
	});

	it("passes the server's own words when it refuses the files", async () => {
		const agent = agentWith(
			() =>
				new Response(
					JSON.stringify({ error: "the bundle is not a gzip file" }),
					{
						status: 400,
					},
				),
		);
		const error = await agent
			.uploadTaskBundle(new Uint8Array([1]))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HitchQuillApiError);
		expect((error as HitchQuillApiError).message).toBe(
			"the bundle is not a gzip file",
		);
	});

	it("starts a task from files, not a repository, and deletes unused ones", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const agent = agentWith(
			(_url, init) =>
				init?.method === "DELETE"
					? new Response(null, { status: 204 })
					: new Response(
							JSON.stringify({ run: { id: "r1", status: "queued" } }),
							{ status: 202 },
						),
			requests,
		);
		await agent.startCloudTask({ bundleId: "b1", objective: "run it" });
		const sent = JSON.parse(String(requests[0]?.init?.body));
		expect(sent).toMatchObject({ bundleId: "b1", objective: "run it" });
		expect(sent.repository).toBeUndefined();
		await agent.deleteTaskBundle("b1");
		expect(requests[1]?.url).toBe(
			"https://hitchquill.example/v1/remote-tasks/bundles/b1",
		);
	});

	it("says outright when a task has no repository and no files", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const agent = agentWith(
			() =>
				new Response(JSON.stringify({ run: { id: "r1", status: "queued" } }), {
					status: 202,
				}),
			requests,
		);
		await agent.startCloudTask({
			workspace: "empty",
			objective: "check the stock price",
		});
		const sent = JSON.parse(String(requests[0]?.init?.body));
		expect(sent).toMatchObject({ workspace: "empty" });
		expect(sent.repository).toBeUndefined();
		expect(sent.bundleId).toBeUndefined();
		// A repository with files goes as both.
		await agent.startCloudTask({
			repository: "https://gitlab.example/g/p.git",
			bundleId: "b1",
			objective: "use the notes",
		});
		expect(JSON.parse(String(requests[1]?.init?.body))).toMatchObject({
			repository: "https://gitlab.example/g/p.git",
			bundleId: "b1",
		});
	});

	it("lists and downloads what a task saved", async () => {
		const requests: string[] = [];
		const agent = agentWith((url) => {
			requests.push(url);
			return url.endsWith("/outputs/files")
				? new Response(
						JSON.stringify({ outputs: { ...bundle, kind: "outputs" } }),
					)
				: new Response(new Uint8Array([0x1f, 0x8b, 9]));
		});
		expect((await agent.listTaskOutputs("t1"))?.kind).toBe("outputs");
		const bytes = await agent.downloadTaskOutputs("t1");
		expect([...bytes]).toEqual([0x1f, 0x8b, 9]);
		expect(requests).toEqual([
			"https://hitchquill.example/v1/remote-tasks/t1/outputs/files",
			"https://hitchquill.example/v1/remote-tasks/t1/outputs",
		]);
	});

	it("says there are no outputs yet when the server has none", async () => {
		const agent = agentWith(
			() => new Response(JSON.stringify({ outputs: null })),
		);
		expect(await agent.listTaskOutputs("t1")).toBeNull();
	});
});
