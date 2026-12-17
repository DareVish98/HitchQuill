import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReadOnlyCommand, ProcessManager } from "@hitchquill/core";
import { ToolRequest } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ciApiState,
	daemonWaitDeps,
	runWaitFor,
	validateWaitRequest,
	type WaitDeps,
	type WaitForRequest,
	waitForRequestFromArgs,
} from "../src/wait-tool.js";

// The live chat: a wait for the Beacon deploy-preview job, which only ever
// looked for "success". The build job failed, so the deploy job never ran
// and the wait would have polled to its timeout. A CI wait must end as soon
// as what it waits for can no longer happen.

let root: string;
let state: string;
/** This chat's background commands (a dev server, a build). */
let background: ProcessManager;

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "hitchquill-upstream-")));
	const bin = join(root, "bin");
	await mkdir(bin, { recursive: true });
	state = join(root, "ci-state.txt");
	// A fake glab / gh: prints whatever the CI "currently" reports.
	for (const name of ["glab", "gh"])
		await writeFile(join(bin, name), `#!/bin/sh\ncat "${state}"\n`, {
			mode: 0o755,
		});
	await writeFile(join(bin, "kubectl"), `#!/bin/sh\ncat "${state}"\n`, {
		mode: 0o755,
	});
	process.env.PATH = `${bin}:${process.env.PATH}`;
	background = new ProcessManager({ workspaceRoot: root });
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

function deps(onSleep?: (sleeps: number) => Promise<void> | void): WaitDeps {
	const real = daemonWaitDeps({
		root,
		runner: new ProcessManager({ workspaceRoot: root }),
		processes: [background],
		taskStatus: () => undefined,
		backgroundProcessIds: () => background.list(),
	});
	let offset = 0;
	let sleeps = 0;
	return {
		...real,
		now: () => Date.now() + offset,
		async sleep(ms, signal) {
			offset += ms;
			await onSleep?.(++sleeps);
			await real.sleep(20, signal);
		},
	};
}

/** Runs a wait whose CI reports `states` one poll after another. */
async function wait(args: Record<string, unknown>, states: string[]) {
	await writeFile(state, states[0] ?? "");
	const request = ToolRequest.parse(
		waitForRequestFromArgs("w", {
			condition: "command",
			cwd: root,
			interval_seconds: 30,
			timeout_seconds: 1800,
			...args,
		}),
	) as WaitForRequest;
	validateWaitRequest(request, isReadOnlyCommand);
	return runWaitFor(
		request,
		deps((n) => writeFile(state, states[Math.min(n, states.length - 1)] ?? "")),
		new AbortController().signal,
	);
}

const JOB = "projects/acme%2Fbeacon/jobs/53125701";
const job = (status: string, pipeline = "running") =>
	JSON.stringify({
		id: 53125701,
		name: "deploy-preview",
		stage: "deploy",
		status,
		pipeline: { id: 6305030, status: pipeline },
	});

describe("a wait for a CI job only told what success looks like", () => {
	const args = {
		command: "glab",
		args: ["api", JOB],
		success_pattern: '"status":"success"',
		description: "the preview deploy",
	};

	it("ends the poll the build fails at: the deploy job can never start", async () => {
		const result = await wait(args, [
			job("created"),
			job("created"),
			job("created", "failed"),
		]);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(3);
		expect(result.lastOutput).toMatch(
			/can never start: its pipeline already failed/,
		);
	});

	it.each([
		["skipped", /was skipped, usually because an earlier job/],
		["failed", /"deploy-preview" failed/],
		["canceled", /"deploy-preview" canceled/],
	])("ends when the job is %s", async (status, reason) => {
		const result = await wait(args, [job("running"), job(status, "failed")]);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(2);
		expect(result.lastOutput).toMatch(reason);
	});

	it("still succeeds when the job passes", async () => {
		const result = await wait(args, [
			job("created"),
			job("running"),
			job("success", "success"),
		]);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(3);
	});

	it("keeps waiting on a manual job: a person may still start it", async () => {
		const result = await wait({ ...args, timeout_seconds: 120 }, [
			job("manual", "manual"),
		]);
		expect(result.outcome).toBe("timed_out");
	});

	it("a bare status from --jq ends on skipped too", async () => {
		const result = await wait(
			{
				...args,
				args: ["api", JOB, "--jq", ".status"],
				success_pattern: "^success$",
			},
			["created", "skipped"],
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/skipped/);
	});

	it("with no pattern, the job's own status decides (not exit 0 at the first poll)", async () => {
		const pending = await wait({ ...args, success_pattern: undefined }, [
			job("pending"),
			job("running"),
			job("success", "success"),
		]);
		expect(pending.outcome).toBe("succeeded");
		expect(pending.polls).toBe(3);
	});
});

describe("a wait on a pipeline's job list", () => {
	const list = (...jobs: Array<[string, string, boolean?]>) =>
		JSON.stringify(
			jobs.map(([name, status, allow_failure]) => ({
				name,
				status,
				allow_failure: allow_failure ?? false,
			})),
		);
	const args = {
		command: "glab",
		args: ["api", "projects/x/pipelines/6305030/jobs"],
		success_pattern: '"name":"deploy-preview","status":"success"',
	};

	it("ends once nothing runs any more and the build failed", async () => {
		const result = await wait(args, [
			list(["build", "running"], ["deploy-preview", "created"]),
			list(["build", "failed"], ["deploy-preview", "skipped"]),
		]);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/"build" failed/);
	});

	it("an allowed failure does not end it", async () => {
		const result = await wait(args, [
			list(["lint", "failed", true], ["deploy-preview", "running"]),
			list(["lint", "failed", true], ["deploy-preview", "success"]),
		]);
		expect(result.outcome).toBe("succeeded");
	});
});

describe("a GitHub Actions run", () => {
	const run = (status: string, conclusion: string | null) =>
		JSON.stringify({ name: "CI", status, conclusion });
	it("ends when the run concludes failure", async () => {
		const result = await wait(
			{
				command: "gh",
				args: ["api", "repos/o/r/actions/runs/1"],
				success_pattern: '"conclusion":"success"',
			},
			[run("in_progress", null), run("completed", "failure")],
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/"CI" ended failure/);
	});
});

describe("glab ci status after the pipeline failed", () => {
	it("ends even though a later job is still listed as created", async () => {
		const result = await wait({ command: "glab", args: ["ci", "status"] }, [
			"(running) build\n(created) deploy-preview\nPipeline state: running",
			"(failed) build\n(created) deploy-preview\nPipeline state: failed",
		]);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(2);
		expect(result.lastOutput).toMatch(/will never start/);
	});
});

describe("ciApiState", () => {
	it.each([
		["plain text", "Pipeline #1 running"],
		["a non-CI object", JSON.stringify({ id: 1, title: "MR" })],
		["a list of MRs", JSON.stringify([{ id: 1, state: "opened" }])],
	])("is undefined for %s", (_label, output) => {
		expect(ciApiState(output)).toBeUndefined();
	});
});

/** Starts a background command, as run_in_background does. */
async function startBackground(script: string): Promise<string> {
	const started = await background.start({
		command: "sh",
		args: ["-c", script],
		timeoutMs: 60_000,
	});
	return started.id;
}

describe("a wait on something a background command serves or writes", () => {
	const health = {
		command: "curl",
		args: ["-sf", "http://127.0.0.1:9/health"],
		description: "the dev server",
	};

	it("a health check fails as soon as the dev server it waits for crashes", async () => {
		await startBackground(
			"echo starting; sleep 0.3; echo 'Error: EADDRINUSE' >&2; exit 3",
		);
		const result = await wait(health, [""]);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/ended \(exit 3\) first/);
		expect(result.lastOutput).toMatch(/EADDRINUSE/);
	});

	it("another background command finishing cleanly does not end it", async () => {
		await startBackground("sleep 0.2; exit 0");
		const result = await wait({ ...health, timeout_seconds: 300 }, [""]);
		expect(result.outcome).toBe("timed_out");
	});

	it("a remote URL is not tied to local background commands", async () => {
		await startBackground("sleep 0.2; exit 1");
		const result = await wait(
			{
				command: "glab",
				args: ["api", JOB],
				success_pattern: "never",
				timeout_seconds: 300,
			},
			["{}"],
		);
		expect(result.outcome).toBe("timed_out");
	});

	it("with process_id, a file wait fails when the build exits without writing it", async () => {
		const id = await startBackground("sleep 0.2; echo built nothing; exit 0");
		const result = await wait(
			{ condition: "file", path: "dist/out.js", process_id: id },
			[""],
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/ended \(exit 0\) first/);
	});

	it("with process_id, a build that writes the file and exits still succeeds", async () => {
		const id = await startBackground(
			`sleep 0.15; mkdir -p "${root}/dist2"; echo ok > "${root}/dist2/out.js"; exit 0`,
		);
		const result = await wait(
			{ condition: "file", path: "dist2/out.js", process_id: id },
			[""],
		);
		expect(result.outcome).toBe("changed");
	});
});

describe("a status that stays stuck", () => {
	const pods = (state: string) =>
		`NAME                     READY   STATUS             RESTARTS\napi-7d9f-x2k   0/1     ${state}   4`;
	const args = {
		command: "kubectl",
		args: ["get", "pods", "-n", "preview"],
		success_pattern: "1/1\\s+Running",
		description: "the preview pod",
	};

	it.each(["CrashLoopBackOff", "ImagePullBackOff"])(
		"a pod in %s ends the wait after 3 polls",
		async (stuck) => {
			const result = await wait(args, [pods("ContainerCreating"), pods(stuck)]);
			expect(result.outcome).toBe("failed");
			expect(result.polls).toBe(4);
			expect(result.lastOutput).toMatch(new RegExp(`stuck: ${stuck}`));
		},
	);

	it("a crash that clears before the third poll still succeeds", async () => {
		const result = await wait(args, [
			pods("CrashLoopBackOff"),
			pods("CrashLoopBackOff"),
			pods("Running").replace("0/1", "1/1"),
		]);
		expect(result.outcome).toBe("succeeded");
	});
});
