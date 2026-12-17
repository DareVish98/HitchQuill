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
		path.join(root, "apps/hitchquill-code/extension/src/mergeRequestLinks.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	parseMergeRequestUrl,
	projectLabel,
	createsMergeRequest,
	mayRaiseMergeRequest,
	raisedMergeRequestUrls,
	createdMergeRequests,
	mergeRequestUrlsIn,
	workedOnMergeRequestUrls,
	mergeRequestStateFrom,
	mergeRequestCiStatusFrom,
	mergeRequestCiFrom,
	mergeRequestCiNeedsJobs,
	mergeRequestCiJobState,
	mergeRequestCiStageState,
	mergeRequestCiStagesFrom,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("a merge request link reads as 'Project !number'", () => {
	assert.deepEqual(
		parseMergeRequestUrl(
			"https://gitlab.example.com/team/sub/beacon/-/merge_requests/3021",
		),
		{
			url: "https://gitlab.example.com/team/sub/beacon/-/merge_requests/3021",
			host: "gitlab.example.com",
			project: "team/sub/beacon",
			iid: 3021,
			label: "Beacon !3021",
		},
	);
	assert.equal(
		parseMergeRequestUrl("https://g.example.com/a/web-app/-/merge_requests/9/")
			?.label,
		"web-app !9",
	);
	assert.equal(projectLabel("team/NOVA"), "NOVA");
	assert.equal(parseMergeRequestUrl("https://g.example.com/a/b"), undefined);
	assert.equal(parseMergeRequestUrl("not a url"), undefined);
});

test("only a command that opens a merge request counts", () => {
	assert.equal(createsMergeRequest("glab", ["mr", "create", "--draft"]), true);
	assert.equal(
		createsMergeRequest("/opt/homebrew/bin/glab", ["mr", "new"]),
		true,
	);
	assert.equal(createsMergeRequest("glab", ["mr", "view", "5"]), false);
	assert.equal(createsMergeRequest("git", ["mr", "create"]), false);
	assert.deepEqual(
		mergeRequestUrlsIn(
			"Creating\nhttps://g.example.com/a/b/-/merge_requests/4\nsee https://g.example.com/a/b/-/merge_requests/4 and https://g.example.com/a/c/-/merge_requests/7)",
		),
		[
			"https://g.example.com/a/b/-/merge_requests/4",
			"https://g.example.com/a/c/-/merge_requests/7",
		],
	);
});

test("a saved transcript yields the merge requests it created, in every repository", () => {
	const messages = [
		{
			role: "assistant",
			toolRequest: {
				id: "t1",
				tool: "run",
				arguments: { command: "glab", args: ["mr", "create", "--draft"] },
			},
		},
		{
			role: "tool",
			toolCallId: "t1",
			content: "!401\nhttps://g.example.com/team/nova/-/merge_requests/401",
		},
		{
			role: "assistant",
			toolRequest: {
				id: "t2",
				tool: "run",
				arguments: { command: "glab", args: ["mr", "view", "3188"] },
			},
		},
		{
			role: "tool",
			toolCallId: "t2",
			content: "https://g.example.com/team/beacon/-/merge_requests/3188",
		},
		{
			role: "assistant",
			toolRequest: {
				id: "t3",
				tool: "run",
				arguments: { command: "glab", args: ["mr", "create"] },
			},
		},
		{
			role: "tool",
			toolCallId: "t3",
			content: "Tool failed: glab exited with 1: nope",
		},
		{
			role: "assistant",
			toolRequest: {
				id: "t4",
				tool: "run",
				arguments: { command: "glab", args: ["mr", "create"] },
			},
		},
		{
			role: "tool",
			toolCallId: "t4",
			content: "https://g.example.com/team/web-app/-/merge_requests/88",
		},
	];
	assert.deepEqual(createdMergeRequests(messages), [
		"https://g.example.com/team/nova/-/merge_requests/401",
		"https://g.example.com/team/web-app/-/merge_requests/88",
	]);
});

test("GitLab's merge request states map to Open, Draft, Merged and Closed", () => {
	assert.equal(mergeRequestStateFrom({ state: "opened" }), "open");
	assert.equal(
		mergeRequestStateFrom({ state: "opened", draft: true }),
		"draft",
	);
	assert.equal(mergeRequestStateFrom({ state: "merged" }), "merged");
	assert.equal(mergeRequestStateFrom({ state: "closed" }), "closed");
	assert.equal(mergeRequestStateFrom({ state: "locked" }), undefined);
});

test("a push that prints the branch's merge request counts, so does an API create", () => {
	const push = [
		"remote: View merge request for fix/x:",
		"remote:   https://g.example.com/team/hitchquill/-/merge_requests/87",
		"remote: ",
	].join("\n");
	assert.equal(
		mayRaiseMergeRequest("git", ["push", "-u", "origin", "x"]),
		true,
	);
	assert.equal(mayRaiseMergeRequest("git", ["status"]), false);
	assert.deepEqual(
		raisedMergeRequestUrls("git", ["push", "origin", "x"], push),
		["https://g.example.com/team/hitchquill/-/merge_requests/87"],
	);
	assert.deepEqual(
		raisedMergeRequestUrls("git", ["push"], "Everything up-to-date"),
		[],
	);
	// A merge request link merely printed by a read-only glab call is not one
	// this chat raised.
	assert.deepEqual(
		raisedMergeRequestUrls(
			"glab",
			["mr", "view", "5"],
			"https://g.example.com/a/b/-/merge_requests/5",
		),
		[],
	);
	assert.deepEqual(
		raisedMergeRequestUrls(
			"glab",
			["api", "-X", "POST", "projects/1/merge_requests"],
			'{"web_url":"https://g.example.com/a/b/-/merge_requests/9"}',
		),
		["https://g.example.com/a/b/-/merge_requests/9"],
	);
});

test("a merge request opened inside a shell wrapper is found too", () => {
	const wrapped = [
		"-c",
		"cd /Users/me/src/eng-org-structure && git remote -v | head -4; glab mr create --source-branch jdoe-1817 --target-branch master --title 'Update roster'",
	];
	assert.equal(mayRaiseMergeRequest("sh", wrapped), true);
	assert.equal(mayRaiseMergeRequest("/bin/zsh", ["-lc", wrapped[1]]), true);
	const output =
		"origin\tssh://git@g.example.com/team/eng-org.git (fetch)\n\nCreating merge request for jdoe-1817 into master in team/eng-org\n\nhttps://g.example.com/team/eng-org/-/merge_requests/4063\n";
	assert.deepEqual(raisedMergeRequestUrls("sh", wrapped, output), [
		"https://g.example.com/team/eng-org/-/merge_requests/4063",
	]);
	// A wrapper that only lists merge requests opened nothing.
	assert.equal(
		mayRaiseMergeRequest("sh", ["-c", "cd repo && glab mr list"]),
		false,
	);
	assert.deepEqual(
		raisedMergeRequestUrls("sh", ["-c", "cd repo && glab mr list"], output),
		[],
	);
	// A failed wrapper opened nothing.
	assert.deepEqual(
		raisedMergeRequestUrls(
			"sh",
			wrapped,
			`Tool failed: sh exited with 1\n${output}`,
		),
		[],
	);
});

test("a push inside a shell wrapper names the merge request it updated", () => {
	const args = ["-c", "cd /Users/me/src/beacon && git push origin HEAD"];
	assert.equal(mayRaiseMergeRequest("bash", args), true);
	const output =
		"remote: View merge request for jdoe-1816:\nremote:   https://g.example.com/team/beacon/-/merge_requests/3533\n";
	assert.deepEqual(raisedMergeRequestUrls("bash", args, output), [
		"https://g.example.com/team/beacon/-/merge_requests/3533",
	]);
});

test("a saved transcript finds a merge request opened through a shell wrapper", () => {
	const messages = [
		{
			role: "assistant",
			toolRequest: {
				id: "a",
				tool: "run",
				arguments: {
					command: "glab",
					args: ["mr", "create", "--repo", "team/beacon"],
				},
			},
		},
		{
			role: "tool",
			toolCallId: "a",
			content: "https://g.example.com/team/beacon/-/merge_requests/3533\n",
		},
		{
			role: "assistant",
			toolRequest: {
				id: "b",
				tool: "run",
				arguments: {
					command: "sh",
					args: ["-c", "cd ../eng-org && glab mr create --title x"],
				},
			},
		},
		{
			role: "tool",
			toolCallId: "b",
			content: "https://g.example.com/team/eng-org/-/merge_requests/4063\n",
		},
	];
	assert.deepEqual(createdMergeRequests(messages), [
		"https://g.example.com/team/beacon/-/merge_requests/3533",
		"https://g.example.com/team/eng-org/-/merge_requests/4063",
	]);
});

test("a sub-agent's report names the merge requests it opened, and a failed one names none", () => {
	const messages = [
		{
			role: "assistant",
			toolRequest: {
				id: "t1",
				tool: "task",
				arguments: { prompt: "open them" },
			},
		},
		{
			role: "tool",
			toolCallId: "t1",
			content:
				"Pushed both. Frontend: https://g.example.com/team/web-app/-/merge_requests/88 and Beacon: https://g.example.com/team/beacon/-/merge_requests/3813.",
		},
		{
			role: "assistant",
			toolRequest: { id: "t2", tool: "task", arguments: {} },
		},
		{
			role: "tool",
			toolCallId: "t2",
			content:
				"Tool failed: see https://g.example.com/team/other/-/merge_requests/1",
		},
	];
	assert.deepEqual(createdMergeRequests(messages), [
		"https://g.example.com/team/web-app/-/merge_requests/88",
		"https://g.example.com/team/beacon/-/merge_requests/3813",
	]);
});

test("a merge request someone else opened counts once the chat works on it", () => {
	const url = "https://g.example.com/team/beacon/-/merge_requests/3851";
	assert.deepEqual(
		workedOnMergeRequestUrls("mergeRequest", { url, action: "discussions" }),
		[url],
	);
	assert.deepEqual(
		workedOnMergeRequestUrls("run", {
			command: "glab",
			args: ["mr", "note", url, "-m", "hi"],
		}),
		[url],
	);
	assert.deepEqual(
		workedOnMergeRequestUrls("run", {
			command: "sh",
			args: [
				"-c",
				"glab api --hostname g.example.com projects/team%2Fbeacon/merge_requests/3851/notes",
			],
		}),
		[url],
	);
	assert.deepEqual(
		workedOnMergeRequestUrls("run", { command: "echo", args: [url] }),
		[],
	);
	assert.deepEqual(
		createdMergeRequests([
			{ role: "user", content: `please review ${url}` },
			{
				role: "assistant",
				toolRequest: {
					id: "m",
					tool: "mergeRequest",
					arguments: { url: "https://g.example.com/team/x/-/merge_requests/7" },
				},
			},
		]),
		[url, "https://g.example.com/team/x/-/merge_requests/7"],
	);
});

test("a pipeline reads as one status, with warnings kept apart from a pass", () => {
	assert.equal(mergeRequestCiStatusFrom(undefined), "none");
	assert.equal(mergeRequestCiStatusFrom(null), "none");
	assert.equal(mergeRequestCiStatusFrom({ status: "success" }), "passed");
	assert.equal(
		mergeRequestCiStatusFrom({
			status: "success",
			detailed_status: { group: "success-with-warnings" },
		}),
		"warnings",
	);
	assert.equal(mergeRequestCiStatusFrom({ status: "failed" }), "failed");
	for (const status of ["created", "pending", "running", "preparing"])
		assert.equal(mergeRequestCiStatusFrom({ status }), "running");
	for (const status of ["canceled", "skipped"])
		assert.equal(mergeRequestCiStatusFrom({ status }), "none");
	// Waiting for someone to play a manual job is a state worth showing.
	assert.equal(mergeRequestCiStatusFrom({ status: "manual" }), "manual");
});

test("the jobs worth a look are listed worst first, and the rest are counted", () => {
	const jobs = [
		{ name: "build", status: "success" },
		{ name: "deploy preview", status: "failed", allow_failure: true },
		{ name: "unit", status: "failed", allow_failure: false },
		{ name: "e2e", status: "running" },
		{ name: "release", status: "pending" },
	];
	const ci = mergeRequestCiFrom(
		{ id: 7, status: "failed", web_url: "https://g.example.com/p/7" },
		jobs,
	);
	assert.equal(ci.status, "failed");
	assert.equal(ci.pipelineId, 7);
	assert.equal(ci.pipelineUrl, "https://g.example.com/p/7");
	assert.deepEqual(
		ci.jobs.map((job) => [job.name, job.status]),
		[
			["unit", "failed"],
			["deploy preview", "warning"],
			["e2e", "running"],
			["release", "pending"],
			["build", "passed"],
		],
	);
	assert.equal(ci.unfinished, 2);
	assert.equal(ci.total, 5);
	assert.equal(ci.moreJobs, 0);

	const many = Array.from({ length: 63 }, (_, index) => ({
		name: `job ${index}`,
		status: "failed",
	}));
	const capped = mergeRequestCiFrom({ id: 1, status: "failed" }, many);
	assert.equal(capped.jobs.length, 60);
	assert.equal(capped.moreJobs, 3);
});

test("an allowed failure turns a pass into warnings, and no pipeline is 'none'", () => {
	assert.equal(
		mergeRequestCiFrom({ id: 2, status: "success" }, [
			{ name: "lint", status: "failed", allow_failure: true },
		]).status,
		"warnings",
	);
	const none = mergeRequestCiFrom(undefined);
	assert.equal(none.status, "none");
	assert.deepEqual(none.jobs, []);
	assert.equal(none.pipelineId, undefined);
});

test("jobs are read for any pipeline that shows a card, not for none", () => {
	assert.equal(mergeRequestCiNeedsJobs({ status: "success" }), true);
	assert.equal(mergeRequestCiNeedsJobs(undefined), false);
	assert.equal(mergeRequestCiNeedsJobs({ status: "canceled" }), false);
	assert.equal(mergeRequestCiNeedsJobs({ status: "failed" }), true);
	assert.equal(mergeRequestCiNeedsJobs({ status: "running" }), true);
	assert.equal(
		mergeRequestCiNeedsJobs({
			status: "success",
			detailed_status: { group: "success-with-warnings" },
		}),
		true,
	);
});

test("a running job carries how long it has run, and approval is passed through", () => {
	const now = Date.parse("2026-11-25T10:02:00Z");
	const ci = mergeRequestCiFrom(
		{ id: 6209521, status: "running" },
		[
			{
				name: "rider-test",
				status: "running",
				started_at: "2026-11-25T10:00:00Z",
			},
			{ name: "typescript", status: "success", duration: 30 },
		],
		{ approved: true, now },
	);
	assert.equal(ci.jobs[0].seconds, 120);
	assert.equal(ci.approved, true);
	assert.equal(
		"approved" in mergeRequestCiFrom({ id: 1, status: "failed" }),
		false,
	);
});

test("every GitLab job status folds to one graph state", () => {
	const state = (status, extra = {}) =>
		mergeRequestCiJobState({ status, ...extra });
	assert.equal(state("success"), "passed");
	assert.equal(state("failed"), "failed");
	assert.equal(state("failed", { allow_failure: true }), "warning");
	assert.equal(state("running"), "running");
	for (const status of [
		"pending",
		"preparing",
		"waiting_for_resource",
		"scheduled",
	])
		assert.equal(state(status), "pending");
	assert.equal(state("created"), "created");
	assert.equal(state("skipped"), "skipped");
	assert.equal(state("manual"), "manual");
	assert.equal(state("canceled"), "canceled");
	assert.equal(state("canceling"), "canceled");
	assert.equal(state("something_new"), undefined);
	assert.equal(mergeRequestCiJobState(null), undefined);
});

test("a stage takes the most pressing state of its jobs", () => {
	assert.equal(
		mergeRequestCiStageState(["passed", "failed", "running"]),
		"failed",
	);
	assert.equal(
		mergeRequestCiStageState(["passed", "running", "pending"]),
		"running",
	);
	assert.equal(mergeRequestCiStageState(["passed", "pending"]), "pending");
	assert.equal(mergeRequestCiStageState(["passed", "warning"]), "warning");
	assert.equal(mergeRequestCiStageState(["passed", "skipped"]), "passed");
	assert.equal(mergeRequestCiStageState(["skipped", "skipped"]), "skipped");
	assert.equal(mergeRequestCiStageState(["created", "manual"]), "created");
});

test("jobs group into stages in pipeline order, not the order GitLab lists them", () => {
	// GitLab lists newest first; ids rise stage by stage.
	const jobs = [
		{ id: 9, name: "deploy", stage: "deploy", status: "created" },
		{
			id: 7,
			name: "image b",
			stage: "build",
			status: "running",
			started_at: "2026-11-25T10:00:00Z",
			web_url: "https://g.example.com/j/7",
		},
		{
			id: 6,
			name: "image a",
			stage: "build",
			status: "success",
			duration: 12.4,
			web_url: "javascript:alert(1)",
		},
		{
			id: 3,
			name: "lint",
			stage: "validate",
			status: "failed",
			allow_failure: true,
		},
		{ id: 2, name: "format", stage: "validate", status: "success" },
		{ id: 8, name: "mystery", stage: "build", status: "brand_new" },
		{ id: 5, name: "unit", status: "success" },
	];
	const stages = mergeRequestCiStagesFrom(
		jobs,
		Date.parse("2026-11-25T10:01:00Z"),
	);
	assert.deepEqual(
		stages.map((stage) => stage.name),
		["validate", "other", "build", "deploy"],
	);
	const [validate, , build, deploy] = stages;
	assert.deepEqual(
		validate.jobs.map((job) => job.name),
		["format", "lint"],
	);
	assert.equal(validate.status, "warning");
	assert.equal(validate.passed, 2);
	assert.equal(validate.total, 2);
	// Unknown statuses are left out; names are by name within a stage.
	assert.deepEqual(
		build.jobs.map((job) => job.name),
		["image a", "image b"],
	);
	assert.equal(build.status, "running");
	assert.equal(build.passed, 1);
	assert.equal(build.jobs[0].seconds, 12);
	assert.equal(build.jobs[0].url, undefined);
	assert.equal(build.jobs[1].url, "https://g.example.com/j/7");
	assert.equal(build.jobs[1].seconds, 60);
	assert.equal(deploy.status, "created");
});

test("without ids, stages keep the order they first appear in", () => {
	const stages = mergeRequestCiStagesFrom([
		{ name: "a", stage: "verify", status: "success" },
		{ name: "b", stage: "build", status: "success" },
		{ name: "c", stage: "verify", status: "success" },
	]);
	assert.deepEqual(
		stages.map((stage) => stage.name),
		["verify", "build"],
	);
	assert.deepEqual(mergeRequestCiStagesFrom(undefined), []);
});

test("the card summary carries the stages only when jobs were read", () => {
	const ci = mergeRequestCiFrom({ id: 3, status: "running" }, [
		{ id: 1, name: "build", stage: "build", status: "running" },
	]);
	assert.equal(ci.stages.length, 1);
	assert.equal(ci.stages[0].name, "build");
	// The flat list is unchanged.
	assert.equal(ci.jobs[0].name, "build");
	assert.equal(
		"stages" in mergeRequestCiFrom({ id: 3, status: "running" }),
		false,
	);
});
