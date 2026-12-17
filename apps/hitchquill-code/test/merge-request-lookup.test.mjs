import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/mergeRequestLookup.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { parseMergeRequestHeads, mergeRequestForCommits, mergeRequestWebUrl } =
	await import(
		`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
	);

const sha = (c) => c.repeat(40);

test("reads merge request heads out of ls-remote output", () => {
	const heads = parseMergeRequestHeads(
		`${sha("a")}\trefs/heads/feature\n${sha("b")}\trefs/merge-requests/12/head\n${sha("c")}\trefs/merge-requests/3/head\nnoise\n`,
	);
	assert.deepEqual(
		[...heads],
		[
			[12, sha("b")],
			[3, sha("c")],
		],
	);
});

test("picks the newest merge request whose head is the branch tip", () => {
	const heads = new Map([
		[3, sha("c")],
		[9, sha("c")],
		[12, sha("b")],
	]);
	assert.equal(mergeRequestForCommits(heads, [sha("c")]), 9);
	assert.equal(mergeRequestForCommits(heads, ["", sha("b")]), 12);
	assert.equal(mergeRequestForCommits(heads, [sha("d")]), undefined);
	assert.equal(mergeRequestForCommits(heads, [""]), undefined);
});

test("builds the merge request page from ssh, scp and https remotes", () => {
	const page = "https://gitlab.example.com/team/sub/repo/-/merge_requests/7";
	assert.equal(
		mergeRequestWebUrl("git@gitlab.example.com:team/sub/repo.git", 7),
		page,
	);
	assert.equal(
		mergeRequestWebUrl("ssh://git@gitlab.example.com/team/sub/repo.git", 7),
		page,
	);
	assert.equal(
		mergeRequestWebUrl("https://gitlab.example.com/team/sub/repo.git/", 7),
		page,
	);
	assert.equal(mergeRequestWebUrl("not a remote", 7), undefined);
});

test("pipeline summaries read jobs beyond the first page", async () => {
	const { fetchPipelineJobs } = await import(
		`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
	);
	const pages = [];
	const jobs = await fetchPipelineJobs(
		"gitlab.example.com",
		"project",
		1,
		async (_host, path) => {
			pages.push(path);
			return pages.length === 1
				? Array.from({ length: 100 }, (_, id) => ({ id, status: "success" }))
				: [{ id: 101, status: "failed", allow_failure: true, stage: "setup" }];
		},
	);
	assert.equal(jobs.length, 101);
	assert.equal(jobs[100].stage, "setup");
	assert.match(pages[1], /page=2$/);
	assert.equal(
		await fetchPipelineJobs("host", "project", 1, async () => undefined),
		undefined,
	);
});

test("trigger jobs bring their child pipelines, and those their own", async () => {
	const { fetchPipelineBridges, fetchDownstreams, runPipelineJob } =
		await import(
			`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
		);
	const answers = {
		"projects/p/pipelines/1/bridges?per_page=100&page=1": [
			{
				id: 10,
				name: "trigger-child",
				stage: "diff",
				status: "running",
				downstream_pipeline: {
					id: 2,
					project_id: 77,
					status: "running",
					web_url: "https://gitlab.example.com/g/p/-/pipelines/2",
				},
			},
			{ id: 11, name: "not-started", stage: "diff", status: "manual" },
		],
		"projects/77/pipelines/2/jobs?per_page=100&page=1": [
			{ id: 20, name: "terraform-fmt", stage: "lint", status: "failed" },
		],
		"projects/77/pipelines/2/bridges?per_page=100&page=1": [
			{
				id: 21,
				name: "grandchild",
				stage: "diff",
				status: "success",
				downstream_pipeline: { id: 3, project_id: 77, status: "success" },
			},
		],
		"projects/77/pipelines/3/jobs?per_page=100&page=1": [
			{ id: 30, name: "send-diff", stage: "comment", status: "success" },
		],
		"projects/77/pipelines/3/bridges?per_page=100&page=1": [],
	};
	const read = async (_host, path) => answers[path];
	const bridges = await fetchPipelineBridges("h", "p", 1, read);
	assert.equal(bridges.length, 2);
	const found = await fetchDownstreams("h", "p", bridges, { read });
	assert.deepEqual([...found.keys()], [10]);
	const child = found.get(10);
	assert.equal(child.id, 2);
	assert.equal(child.projectId, 77);
	assert.equal(child.stages[0].jobs[0].name, "terraform-fmt");
	const grandchild = child.stages
		.flatMap((stage) => stage.jobs)
		.find((job) => job.name === "grandchild");
	assert.equal(grandchild.downstream.id, 3);
	assert.equal(grandchild.downstream.stages[0].jobs[0].name, "send-diff");

	const calls = [];
	await runPipelineJob("h", "g/p", 5, "retry", async (...args) => {
		calls.push(args);
		return { id: 5 };
	});
	assert.deepEqual(calls[0], ["h", "projects/g%2Fp/jobs/5/retry", "POST"]);
	await assert.rejects(
		runPipelineJob("h", "g/p", 5, "play", async () => undefined),
		/did not play/,
	);
});
