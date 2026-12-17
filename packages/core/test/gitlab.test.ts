import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabClient } from "../src/gitlab.js";

const client = () =>
	new GitLabClient({
		baseUrl: "https://gitlab.example.test/",
		projectId: "group/project",
		token: "private-token-value",
	});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("GitLab delivery client", () => {
	it("rejects cleartext non-loopback GitLab endpoints", () => {
		expect(
			() =>
				new GitLabClient({
					baseUrl: "http://gitlab.example.test",
					projectId: "group/project",
					token: "private-token-value",
				}),
		).toThrow("must use HTTPS");
		expect(
			() =>
				new GitLabClient({
					baseUrl: "http://127.0.0.1:8080",
					projectId: "group/project",
					token: "private-token-value",
				}),
		).not.toThrow();
	});

	it("creates draft merge requests only after explicit approval", async () => {
		const fetchMock = vi.fn(
			async (_url: string, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						id: 10,
						iid: 3,
						title: "Draft: Ship it",
						state: "opened",
						web_url: "https://gitlab.example.test/mr/3",
						source_branch: "feature",
						target_branch: "main",
					}),
					{ status: 201, headers: { "content-type": "application/json" } },
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		await expect(
			client().createMergeRequest({
				sourceBranch: "feature",
				targetBranch: "main",
				title: "Ship it",
				draft: true,
				approved: false,
			}),
		).rejects.toThrow("requires approval");
		expect(fetchMock).not.toHaveBeenCalled();

		await client().createMergeRequest({
			sourceBranch: "feature",
			targetBranch: "main",
			title: "Ship it",
			description: "Checks: pnpm test",
			draft: true,
			approved: true,
		});
		expect(fetchMock).toHaveBeenCalledOnce();
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toContain("projects/group%2Fproject/merge_requests");
		expect(JSON.parse(String(init.body))).toMatchObject({
			title: "Draft: Ship it",
			description: "Checks: pnpm test",
			source_branch: "feature",
			target_branch: "main",
		});
		expect((init.headers as Record<string, string>)["private-token"]).toBe(
			"private-token-value",
		);
	});

	it("reads pipeline jobs and bounded redacted traces", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify([
						{ id: 8, name: "test", stage: "verify", status: "failed" },
					]),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(`password=hunter2\n${"failure ".repeat(30)}`, {
					status: 200,
				}),
			);
		vi.stubGlobal("fetch", fetchMock);
		const jobs = await client().getPipelineJobs(7);
		expect(jobs[0]?.status).toBe("failed");
		const trace = await client().getJobTrace(8, { maxBytes: 64 });
		expect(trace.content).toContain("password=[REDACTED]");
		expect(trace.content).not.toContain("hunter2");
		expect(trace.ingestedBytes).toBeLessThanOrEqual(64);
		expect(trace.truncated).toBe(true);
	});

	it("requires approval before retrying a failed job", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						id: 8,
						name: "test",
						stage: "verify",
						status: "pending",
					}),
					{ status: 201 },
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		await expect(client().retryJob(8, false)).rejects.toThrow(
			"requires approval",
		);
		expect(fetchMock).not.toHaveBeenCalled();
		await expect(client().retryJob(8, true)).resolves.toMatchObject({ id: 8 });
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("redacts and bounds GitLab error details", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						`access_token=leakedsecret\nprivate-token-value\n${"x".repeat(10_000)}`,
						{
							status: 500,
						},
					),
			),
		);
		const error = await client()
			.getPipeline(2)
			.catch((value: unknown) => value);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("access_token=[REDACTED]");
		expect((error as Error).message).not.toContain("leakedsecret");
		expect((error as Error).message).not.toContain("private-token-value");
		expect((error as Error).message.length).toBeLessThan(4_200);
	});

	it("finds the open merge request for a branch, or none", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify([
						{ iid: 7, web_url: "https://gitlab.example.test/mr/7" },
					]),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response("[]", {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		vi.stubGlobal("fetch", fetchMock);
		const found = await client().findOpenMergeRequest("feat/x y");
		expect(found?.iid).toBe(7);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
			"state=opened&source_branch=feat%2Fx%20y",
		);
		expect(await client().findOpenMergeRequest("none")).toBeUndefined();
	});
});
