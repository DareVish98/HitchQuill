import { describe, expect, it } from "vitest";
import { mergeRequestTarget, summarizeMergeRequest } from "../src/gitlab-mr.js";

describe("which merge request", () => {
	it("reads a link, with its host and nested project", () => {
		expect(
			mergeRequestTarget({
				url: "https://gitlab.example.com/team/sub/beacon/-/merge_requests/3533",
			}),
		).toEqual({
			host: "gitlab.example.com",
			project: "team/sub/beacon",
			iid: 3533,
		});
	});

	it("takes a project and number when there is no link", () => {
		expect(mergeRequestTarget({ project: "team/beacon", iid: 7 })).toEqual({
			project: "team/beacon",
			iid: 7,
		});
	});

	it("refuses anything that could be an argument or a different page", () => {
		expect(() => mergeRequestTarget({})).toThrow(/link, or a project/);
		expect(() => mergeRequestTarget({ url: "not a url" })).toThrow(
			/not a merge request link/,
		);
		expect(() =>
			mergeRequestTarget({
				url: "https://g.example.com/team/beacon/-/issues/4",
			}),
		).toThrow(/not a GitLab merge request/);
		expect(() =>
			mergeRequestTarget({ project: "--hostname evil", iid: 1 }),
		).toThrow(/group\/subgroup\/name/);
		expect(() => mergeRequestTarget({ project: "../x/y z", iid: 1 })).toThrow();
	});
});

describe("the summary", () => {
	it("keeps what a reviewer needs and trims the description", () => {
		const summary = summarizeMergeRequest({
			web_url: "https://g/x/-/merge_requests/1",
			title: "Remove the agent",
			state: "opened",
			draft: false,
			source_branch: "jdoe-1",
			target_branch: "master",
			author: { username: "jane.doe" },
			detailed_merge_status: "not_approved",
			has_conflicts: false,
			head_pipeline: { status: "running" },
			changes_count: "47",
			updated_at: "2026-11-07T10:00:00Z",
			description: "x".repeat(900),
		});
		expect(summary).toMatchObject({
			title: "Remove the agent",
			state: "opened",
			mergeStatus: "not_approved",
			pipeline: "running",
			changes: "47",
			author: "jane.doe",
		});
		expect(summary.description.length).toBe(601);
	});

	it("copes with a bare response", () => {
		expect(summarizeMergeRequest({})).toMatchObject({
			title: "",
			state: "",
			hasConflicts: false,
		});
	});
});

import {
	readMergeRequest,
	readMergeRequestChanges,
	readMergeRequestDiscussions,
	summarizeChanges,
	summarizeDiscussions,
} from "../src/gitlab-mr.js";

const target = { host: "g.example.com", project: "team/beacon", iid: 3533 };

describe("review discussions", () => {
	const discussions = [
		{
			notes: [
				{
					system: false,
					resolvable: true,
					resolved: false,
					author: { username: "reviewer" },
					created_at: "2026-11-07T10:00:00Z",
					body: "Why is this removed?",
					position: { new_path: "src/a.py", new_line: 12 },
				},
				{
					system: false,
					resolvable: true,
					resolved: false,
					author: { username: "jane" },
					created_at: "2026-11-07T11:00:00Z",
					body: "Because v2 is dead.",
				},
			],
		},
		{
			notes: [
				{
					system: false,
					resolvable: true,
					resolved: true,
					author: { username: "r" },
					body: "nit",
					position: { new_path: "b.py", old_line: 3 },
				},
			],
		},
		{ notes: [{ system: true, body: "added 1 commit" }] },
		{
			notes: [
				{
					system: false,
					resolvable: false,
					author: { username: "r" },
					body: "Nice work",
				},
			],
		},
	];

	it("lists threads with who said what, where, and whether they are settled", () => {
		const { threads, open, resolved } = summarizeDiscussions(discussions);
		expect(threads).toHaveLength(3);
		expect(threads[0]).toMatchObject({ resolved: false, file: "src/a.py:12" });
		expect(threads[0]?.notes.map((n) => n.author)).toEqual([
			"reviewer",
			"jane",
		]);
		expect(threads[1]).toMatchObject({ resolved: true, file: "b.py:3" });
		expect(threads[2]?.resolved).toBeNull();
		expect({ open, resolved }).toEqual({ open: 1, resolved: 1 });
	});

	it("can show only what is still open", () => {
		const { threads } = summarizeDiscussions(discussions, {
			unresolvedOnly: true,
		});
		expect(threads).toHaveLength(1);
		expect(threads[0]?.file).toBe("src/a.py:12");
	});

	it("reads them through the injected glab", async () => {
		const seen: string[] = [];
		const result = await readMergeRequestDiscussions(target, {
			glab: async (endpoint, options) => {
				seen.push(`${options.method} ${endpoint} ${options.host}`);
				return JSON.stringify(discussions);
			},
		});
		expect(seen).toEqual([
			"GET projects/team%2Fbeacon/merge_requests/3533/discussions?per_page=100&page=1 g.example.com",
		]);
		expect(result.open).toBe(1);
	});
});

describe("changed files", () => {
	const diffs = [
		{ new_path: "a.py", old_path: "a.py", diff: "@@\n-old\n+new\n+newer\n" },
		{ new_path: "b.py", old_path: "b.py", new_file: true, diff: "@@\n+x\n" },
		{
			new_path: "c.py",
			old_path: "c.py",
			deleted_file: true,
			diff: "@@\n-gone\n-too\n",
		},
		{ new_path: "d2.py", old_path: "d.py", renamed_file: true, diff: "" },
	];

	it("counts each file's lines and its kind of change", () => {
		const summary = summarizeChanges(diffs);
		if (!("files" in summary)) throw new Error("expected a file list");
		expect(
			summary.files.map((f) => [f.path, f.status, f.added, f.removed]),
		).toEqual([
			["a.py", "modified", 2, 1],
			["b.py", "added", 1, 0],
			["c.py", "deleted", 0, 2],
			["d2.py", "renamed", 0, 0],
		]);
		expect(summary.files[3]?.oldPath).toBe("d.py");
		expect([summary.added, summary.removed]).toEqual([3, 3]);
	});

	it("shows one file's diff, cut when huge, and says when a file is not changed", () => {
		const one = summarizeChanges(diffs, { path: "a.py" });
		expect(one).toMatchObject({ path: "a.py", truncated: false });
		const big = summarizeChanges(
			[{ new_path: "x", diff: "+".repeat(50_000) }],
			{ path: "x" },
		);
		expect(big).toMatchObject({ truncated: true });
		expect(() => summarizeChanges(diffs, { path: "zzz" })).toThrow(
			/not changed/,
		);
	});

	it("falls back to the older endpoint when /diffs is missing", async () => {
		const calls: string[] = [];
		const result = await readMergeRequestChanges(target, {
			glab: async (endpoint) => {
				calls.push(endpoint);
				if (endpoint.includes("/diffs")) throw new Error("404");
				return JSON.stringify({ changes: diffs });
			},
		});
		expect(calls).toHaveLength(2);
		expect("files" in result && result.files).toHaveLength(4);
	});
});

describe("the summary through glab", () => {
	it("uses a GET only", async () => {
		const methods: Array<string | undefined> = [];
		const summary = await readMergeRequest(target, {
			glab: async (_endpoint, options) => {
				methods.push(options.method);
				return JSON.stringify({ title: "T", state: "opened" });
			},
		});
		expect(methods).toEqual(["GET"]);
		expect(summary.title).toBe("T");
	});
});
