import { describe, expect, it } from "vitest";
import {
	ciTarget,
	listJobs,
	listPipelines,
	parseRemote,
	readJobLog,
	retryCi,
	summarizeJobs,
	tidyLog,
} from "../src/gitlab-ci.js";
import type { GlabRunner } from "../src/gitlab-mr.js";

describe("which project", () => {
	it("reads ssh, scp-style and https remotes", () => {
		expect(
			parseRemote("ssh://git@gitlab.example.com/team/sub/beacon.git"),
		).toEqual({
			host: "gitlab.example.com",
			project: "team/sub/beacon",
		});
		expect(parseRemote("git@gitlab.example.com:team/beacon.git\n")).toEqual({
			host: "gitlab.example.com",
			project: "team/beacon",
		});
		expect(parseRemote("https://user@gitlab.example.com/team/beacon")).toEqual({
			host: "gitlab.example.com",
			project: "team/beacon",
		});
		expect(parseRemote("not a remote")).toBeUndefined();
	});

	const ask = async (_cwd: string, ...args: string[]) =>
		args[0] === "remote"
			? "git@gitlab.example.com:team/beacon.git"
			: "jdoe-1816";

	it("defaults to this folder's project and current branch", async () => {
		expect(await ciTarget({}, "/repo", ask)).toEqual({
			host: "gitlab.example.com",
			project: "team/beacon",
			ref: "jdoe-1816",
		});
	});

	it("reads pipeline, job and merge request links", async () => {
		expect(
			await ciTarget(
				{ url: "https://g.example.com/team/beacon/-/pipelines/55" },
				"/r",
				ask,
			),
		).toMatchObject({
			host: "g.example.com",
			project: "team/beacon",
			pipelineId: 55,
		});
		expect(
			await ciTarget(
				{ url: "https://g.example.com/team/beacon/-/jobs/9" },
				"/r",
				ask,
			),
		).toMatchObject({ jobId: 9 });
		expect(
			await ciTarget(
				{ url: "https://g.example.com/team/beacon/-/merge_requests/3" },
				"/r",
				ask,
			),
		).toMatchObject({ mergeRequest: 3 });
	});

	it("refuses an odd link, project or branch name", async () => {
		await expect(
			ciTarget(
				{ url: "https://g.example.com/team/beacon/-/issues/3" },
				"/r",
				ask,
			),
		).rejects.toThrow(/not a GitLab pipeline/);
		await expect(
			ciTarget({ project: "--hostname x" }, "/r", ask),
		).rejects.toThrow(/group\/subgroup/);
		await expect(
			ciTarget({ project: "team/beacon", ref: "--delete" }, "/r", ask),
		).rejects.toThrow(/not a branch/);
	});

	it("says so when the folder is not a GitLab project", async () => {
		const noRemote = async () => {
			throw new Error("no remote");
		};
		await expect(ciTarget({}, "/r", noRemote)).rejects.toThrow(
			/give a link or a project/,
		);
	});
});

const pipelines = [
	{
		id: 902,
		status: "failed",
		ref: "jdoe-1816",
		sha: "abcdef1234567",
		created_at: "2026-11-07T10:00:00Z",
		web_url: "https://g/p/902",
	},
	{
		id: 900,
		status: "success",
		ref: "jdoe-1816",
		sha: "1111111111",
		created_at: "2026-11-06T10:00:00Z",
		web_url: "https://g/p/900",
	},
];
const jobs = [
	{
		id: 11,
		name: "lint",
		stage: "test",
		status: "success",
		duration: 12.4,
		web_url: "u",
	},
	{
		id: 12,
		name: "typescript",
		stage: "test",
		status: "failed",
		failure_reason: "script_failure",
		allow_failure: false,
		duration: 80,
		web_url: "u",
	},
	{
		id: 13,
		name: "typescript",
		stage: "test",
		status: "failed",
		failure_reason: "script_failure",
		web_url: "u",
	},
	{ id: 14, name: "deploy", stage: "deploy", status: "skipped", web_url: "u" },
];

function fake(
	map: Record<string, string>,
	seen: Array<{ endpoint: string; method?: string }> = [],
): GlabRunner {
	return async (endpoint, options) => {
		seen.push({ endpoint, method: options.method });
		const key = Object.keys(map).find((k) => endpoint.startsWith(k));
		if (!key) throw new Error(`unexpected ${endpoint}`);
		return map[key] as string;
	};
}

describe("pipelines and jobs", () => {
	const target = { project: "team/beacon", ref: "jdoe-1816" };

	it("lists the latest pipelines for a branch", async () => {
		const seen: Array<{ endpoint: string; method?: string }> = [];
		const result = await listPipelines(target, {
			glab: fake(
				{ "projects/team%2Fbeacon/pipelines": JSON.stringify(pipelines) },
				seen,
			),
		});
		expect(result.map((p) => [p.id, p.status, p.sha])).toEqual([
			[902, "failed", "abcdef12"],
			[900, "success", "11111111"],
		]);
		expect(seen[0]).toEqual({
			endpoint: "projects/team%2Fbeacon/pipelines?per_page=8&ref=jdoe-1816",
			method: "GET",
		});
	});

	it("lists a merge request's pipelines through the merge request", async () => {
		const seen: Array<{ endpoint: string; method?: string }> = [];
		await listPipelines(
			{ project: "team/beacon", mergeRequest: 3 },
			{
				glab: fake(
					{ "projects/team%2Fbeacon/merge_requests/3/pipelines": "[]" },
					seen,
				),
			},
		);
		expect(seen[0]?.endpoint).toBe(
			"projects/team%2Fbeacon/merge_requests/3/pipelines",
		);
	});

	it("shows the newest pipeline's jobs with counts", async () => {
		const result = await listJobs(target, {
			glab: fake({
				"projects/team%2Fbeacon/pipelines?": JSON.stringify(pipelines),
				"projects/team%2Fbeacon/pipelines/902/jobs": JSON.stringify(jobs),
			}),
		});
		expect(result.pipelineId).toBe(902);
		expect(result.counts).toEqual({ success: 1, failed: 2, skipped: 1 });
		expect(result.jobs[1]).toMatchObject({
			name: "typescript",
			failureReason: "script_failure",
			seconds: 80,
		});
		expect(summarizeJobs([]).counts).toEqual({});
	});

	it("says so when a branch has no pipelines", async () => {
		await expect(
			listJobs(target, {
				glab: fake({ "projects/team%2Fbeacon/pipelines?": "[]" }),
			}),
		).rejects.toThrow(/no pipelines/);
	});
});

describe("job logs", () => {
	const trace = `\u001b[32;1mRunning\u001b[0;m\nsection_start:1:build\r\u001b[0Kinstalling\nline 3\nline 4\nERROR: tests failed\n`;

	it("removes colour codes and section markers and keeps the end", () => {
		const tidy = tidyLog(trace, 3);
		expect(tidy.log).toBe("line 3\nline 4\nERROR: tests failed");
		expect(tidy).toMatchObject({ lines: 5, shown: 3 });
		expect(tidyLog(trace, 100).log).toContain("Running");
		expect(tidyLog(trace, 100).log).not.toContain("\u001b");
	});

	it("finds a job by name in the newest pipeline, taking the latest run", async () => {
		const result = await readJobLog(
			{ project: "team/beacon", ref: "jdoe-1816" },
			{
				jobName: "typescript",
				tailLines: 2,
				glab: fake({
					"projects/team%2Fbeacon/pipelines?": JSON.stringify(pipelines),
					"projects/team%2Fbeacon/pipelines/902/jobs": JSON.stringify(jobs),
					"projects/team%2Fbeacon/jobs/13/trace": trace,
				}),
			},
		);
		expect(result).toMatchObject({ jobId: 13, name: "typescript", shown: 2 });
		expect(result.log).toContain("ERROR: tests failed");
	});

	it("lists the job names when the one asked for does not exist", async () => {
		await expect(
			readJobLog(
				{ project: "team/beacon", ref: "jdoe-1816" },
				{
					jobName: "nope",
					tailLines: 5,
					glab: fake({
						"projects/team%2Fbeacon/pipelines?": JSON.stringify(pipelines),
						"projects/team%2Fbeacon/pipelines/902/jobs": JSON.stringify(jobs),
					}),
				},
			),
		).rejects.toThrow(/no job named "nope".*lint, typescript/);
	});
});

describe("retrying", () => {
	it("posts to a job's retry, or to the pipeline's when no job is given", async () => {
		const seen: Array<{ endpoint: string; method?: string }> = [];
		const glab = fake(
			{
				"projects/team%2Fbeacon/jobs/12/retry": JSON.stringify({
					id: 99,
					status: "pending",
					web_url: "u",
				}),
				"projects/team%2Fbeacon/pipelines/902/retry": JSON.stringify({
					id: 902,
					status: "running",
					web_url: "p",
				}),
			},
			seen,
		);
		expect(
			await retryCi({ project: "team/beacon", jobId: 12 }, { glab }),
		).toMatchObject({
			retried: "job",
			id: 99,
			status: "pending",
		});
		expect(
			await retryCi({ project: "team/beacon", pipelineId: 902 }, { glab }),
		).toMatchObject({
			retried: "pipeline",
			id: 902,
		});
		expect(seen.map((s) => s.method)).toEqual(["POST", "POST"]);
	});
});
