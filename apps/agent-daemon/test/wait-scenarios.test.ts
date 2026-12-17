import {
	appendFile,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CheckpointStore,
	isReadOnlyCommand,
	ProcessManager,
	ToolRuntime,
} from "@hitchquill/core";
import { ToolRequest } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommandParts, runTiming } from "../src/provider.js";
import {
	daemonWaitDeps,
	runWaitFor,
	validateWaitRequest,
	type WaitDeps,
	type WaitForRequest,
	waitForRequestFromArgs,
} from "../src/wait-tool.js";

// Every wait the model can ask for, run through the same path as a live chat:
// raw model arguments → waitForRequestFromArgs → protocol parse → the
// server's validation with the real read-only classifier → runWaitFor with
// the daemon's real dependencies (real processes, real files). Only the clock
// is virtual: each sleep advances it by the full interval but really waits
// 40ms, so a 30s interval and a 10 min timeout run in well under a second.

let root: string;
const extra: ProcessManager[] = [];

beforeAll(async () => {
	root = await realpath(
		await mkdtemp(join(tmpdir(), "hitchquill-wait-scenarios-")),
	);
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

function deps(options: {
	onSleep?: (polls: number) => Promise<void> | void;
	taskStatus?: WaitDeps["taskStatus"];
}): WaitDeps {
	const real = daemonWaitDeps({
		root,
		runner: new ProcessManager({ workspaceRoot: root }),
		processes: extra,
		taskStatus: options.taskStatus ?? (() => undefined),
	});
	let offset = 0;
	let sleeps = 0;
	return {
		...real,
		now: () => Date.now() + offset,
		async sleep(ms, signal) {
			offset += ms;
			sleeps++;
			await options.onSleep?.(sleeps);
			await real.sleep(40, signal);
		},
	};
}

/** Model arguments → the request the server would run, or its refusal. */
function request(args: Record<string, unknown>): WaitForRequest {
	const parsed = ToolRequest.parse(
		waitForRequestFromArgs("w", args),
	) as WaitForRequest;
	validateWaitRequest(parsed, isReadOnlyCommand);
	return parsed;
}

async function wait(
	args: Record<string, unknown>,
	options: Parameters<typeof deps>[0] & { signal?: AbortSignal } = {},
) {
	const seen: string[] = [];
	const result = await runWaitFor(
		request(args),
		deps(options),
		options.signal ?? new AbortController().signal,
		(line) => seen.push(line),
	);
	return { ...result, seen };
}

let count = 0;
async function log(content: string | undefined): Promise<string> {
	const name = `log-${++count}.log`;
	if (content !== undefined) await writeFile(join(root, name), content);
	return name;
}

const command = (extraArgs: Record<string, unknown>) => ({
	condition: "command",
	cwd: undefined,
	interval_seconds: 30,
	timeout_seconds: 600,
	...extraArgs,
});

describe("wait_for: command reading a log", () => {
	it.each([
		["args as a list", (file: string) => ({ args: [file] })],
		["args as one string", (file: string) => ({ args: file })],
		[
			"args as a JSON list written as text",
			(file: string) => ({
				args: JSON.stringify([file]),
			}),
		],
		[
			"a list holding a JSON list (the live chat)",
			(file: string) => ({
				args: [JSON.stringify([file])],
			}),
		],
		["the file in path", (file: string) => ({ path: file })],
	])("cat with %s succeeds once DONE is written", async (_label, shape) => {
		const file = await log("starting\n");
		const result = await wait(
			{
				...command({ command: "cat", success_pattern: "DONE" }),
				...shape(file),
				cwd: root,
			},
			{
				onSleep: (n) =>
					n === 2 ? appendFile(join(root, file), "DONE\n") : undefined,
			},
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(3);
	});

	it("the whole command line in command succeeds", async () => {
		const file = await log("DONE\n");
		const result = await wait({
			...command({ command: `cat ${file}`, success_pattern: "DONE" }),
			cwd: root,
		});
		expect(result.outcome).toBe("succeeded");
	});

	it("cat naming no file is refused before it starts", () => {
		expect(() =>
			request(command({ command: "cat", success_pattern: "DONE" })),
		).toThrow(/names no file/);
	});

	it("a file still wrapped in list brackets is refused", () => {
		expect(() =>
			request(
				command({
					command: "cat",
					args: ['["a.log"'],
					success_pattern: "DONE",
				}),
			),
		).toThrow(/list brackets/);
	});

	it("grep fails early on the failure pattern", async () => {
		const file = await log("tests running\n");
		const result = await wait(
			{
				...command({
					command: "grep",
					args: ["-E", "PASS|FAIL", file],
					success_pattern: "PASS",
					failure_pattern: "FAIL",
				}),
				cwd: root,
			},
			{
				onSleep: (n) =>
					n === 1 ? appendFile(join(root, file), "3 FAIL\n") : undefined,
			},
		);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(2);
	});

	it("tail succeeds on the pattern", async () => {
		const file = await log("a\nb\nALL CHECKS PASSED\n");
		const result = await wait({
			...command({
				command: "tail",
				args: ["-n", "5", file],
				success_pattern: "PASSED",
			}),
			cwd: root,
		});
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(1);
	});

	it("a log that does not exist yet keeps waiting, then succeeds", async () => {
		const file = await log(undefined);
		const result = await wait(
			{
				...command({ command: "cat", args: [file], success_pattern: "DONE" }),
				cwd: root,
			},
			{
				onSleep: (n) =>
					n === 4 ? writeFile(join(root, file), "DONE\n") : undefined,
			},
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(5);
	});

	it("a log that never gets DONE times out at the deadline", async () => {
		const file = await log("still going\n");
		const began = Date.now();
		const result = await wait({
			...command({
				command: "cat",
				args: [file],
				success_pattern: "DONE",
				interval_seconds: 60,
				timeout_seconds: 300,
			}),
			cwd: root,
		});
		expect(result.outcome).toBe("timed_out");
		expect(result.polls).toBeLessThanOrEqual(6);
		expect(Date.now() - began).toBeLessThan(5_000);
	});
});

describe("wait_for: commands that can never succeed", () => {
	it("a wrongly invoked command fails on the first poll", async () => {
		const result = await wait({
			...command({ command: "ls", args: ["--no-such-flag-xyz"] }),
			cwd: root,
		});
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(1);
	});

	it("a log in a folder that does not exist yet keeps waiting to the timeout", async () => {
		const result = await wait({
			...command({
				command: "cat",
				args: ["missing-dir/x.log"],
				success_pattern: "DONE",
			}),
			cwd: root,
		});
		// cat prints "No such file" (no persistent word), so this one waits:
		// a log that does not exist yet is a normal wait.
		expect(result.outcome).toBe("timed_out");
	});

	it("a command that always exits non-zero with 'not found' stops after 3 polls", async () => {
		const script = join(root, "notfound.js");
		await writeFile(
			script,
			"console.error('HTTP 404 Not Found'); process.exit(1);",
		);
		const result = await runWaitFor(
			ToolRequest.parse(
				waitForRequestFromArgs("w", {
					condition: "command",
					command: process.execPath,
					args: [script],
					interval_seconds: 30,
					timeout_seconds: 1800,
				}),
			) as WaitForRequest,
			deps({}),
			new AbortController().signal,
		);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(3);
	});

	it("a poll that hangs is bounded and ends the wait", async () => {
		const script = join(root, "hang.js");
		await writeFile(script, "setInterval(() => {}, 1000);");
		const began = Date.now();
		const result = await runWaitFor(
			ToolRequest.parse(
				waitForRequestFromArgs("w", {
					condition: "command",
					command: process.execPath,
					args: [script],
					interval_seconds: 5,
					timeout_seconds: 600,
				}),
			) as WaitForRequest,
			deps({}),
			new AbortController().signal,
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/did not finish within a poll/);
		expect(Date.now() - began).toBeLessThan(30_000);
	}, 40_000);

	it("a command that changes state is refused", () => {
		expect(() =>
			request(command({ command: "rm", args: ["-rf", "x"] })),
		).toThrow(/read-only/);
	});
});

/** A fake `gh` on PATH that prints whatever `state` holds. */
async function fakeGh(): Promise<string> {
	const bin = join(root, "bin");
	await mkdir(bin, { recursive: true });
	const state = join(root, "gh-state.txt");
	await writeFile(
		join(bin, "gh"),
		`#!/bin/sh\ncat "${state}"\ngrep -q "fail" "${state}" && exit 1\nexit 0\n`,
		{ mode: 0o755 },
	);
	if (!process.env.PATH?.startsWith(bin))
		process.env.PATH = `${bin}:${process.env.PATH}`;
	return state;
}

describe("wait_for: CI checks", () => {
	it.each([
		["passed", "build\tpass\t2m\nlint\tpass\t1m\n", "succeeded"],
		["failed", "build\tfail\t2m\nlint\tpass\t1m\n", "failed"],
	])("gh pr checks: pending, then %s", async (_label, final, outcome) => {
		const state = await fakeGh();
		await writeFile(state, "build\tpending\t0\nlint\tpass\t1m\n");
		const result = await wait(
			{
				...command({ command: "gh", args: ["pr", "checks"] }),
				cwd: root,
			},
			{ onSleep: (n) => (n === 2 ? writeFile(state, final) : undefined) },
		);
		expect(result.outcome).toBe(outcome);
		expect(result.polls).toBe(3);
	});

	it("gh signed out (401) three polls running stops the wait", async () => {
		const bin = join(root, "bin");
		await fakeGh();
		await writeFile(
			join(bin, "gh"),
			"#!/bin/sh\necho 'HTTP 401: Bad credentials' >&2\nexit 1\n",
			{ mode: 0o755 },
		);
		const result = await wait({
			...command({ command: "gh", args: ["pr", "checks"] }),
			cwd: root,
		});
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(3);
		await rm(join(bin, "gh"));
	});
});

describe("wait_for: gh / glab api", () => {
	const JOB = "projects/acme%2Fbeacon/jobs/53125701";
	it.each([
		["a job's status (the live chat)", "glab", ["api", JOB]],
		["with --jq", "gh", ["api", "repos/o/r/actions/runs/1", "--jq", ".status"]],
		["paginated", "gh", ["api", "--paginate", "repos/o/r/pulls"]],
	])("polls a plain GET: %s", (_label, cmd, args) => {
		expect(() =>
			request(command({ command: cmd, args, success_pattern: "success" })),
		).not.toThrow();
	});

	it.each([
		["-X POST", ["api", "-X", "POST", JOB]],
		["--method=DELETE", ["api", "--method=DELETE", JOB]],
		["a field (sends POST)", ["api", JOB, "-f", "a=b"]],
		["--input", ["api", JOB, "--input", "body.json"]],
		["a header", ["api", "-H", "X-HTTP-Method-Override: POST", JOB]],
		["GraphQL", ["api", "graphql", "-F", "query=x"]],
		["two paths", ["api", JOB, "other"]],
	])("refuses %s", (_label, args) => {
		expect(() =>
			request(command({ command: "glab", args, success_pattern: "x" })),
		).toThrow(/read-only/);
	});
});

describe("wait_for: until stable / change", () => {
	it("stable succeeds once the output stops changing", async () => {
		const file = await log("1\n");
		const result = await wait(
			{
				...command({ command: "cat", args: [file], until: "stable" }),
				cwd: root,
			},
			{
				onSleep: (n) =>
					n === 1 ? appendFile(join(root, file), "2\n") : undefined,
			},
		);
		expect(result.outcome).toBe("stable");
		expect(result.polls).toBe(3);
	});

	it("change succeeds once the output differs from the first poll", async () => {
		const file = await log("1\n");
		const result = await wait(
			{
				...command({ command: "cat", args: [file], until: "change" }),
				cwd: root,
			},
			{
				onSleep: (n) =>
					n === 2 ? appendFile(join(root, file), "2\n") : undefined,
			},
		);
		expect(result.outcome).toBe("changed");
		expect(result.polls).toBe(3);
	});
});

describe("wait_for: file condition", () => {
	it("a file that appears ends the wait", async () => {
		const file = await log(undefined);
		const result = await wait(
			{ condition: "file", path: file, interval_seconds: 5 },
			{
				onSleep: (n) =>
					n === 2 ? writeFile(join(root, file), "x") : undefined,
			},
		);
		expect(result.outcome).toBe("changed");
		expect(result.polls).toBe(3);
	});

	it("a file that already exists ends the wait when it changes", async () => {
		const file = await log("a");
		const result = await wait(
			{ condition: "file", path: file, interval_seconds: 5 },
			{
				onSleep: (n) =>
					n === 2 ? appendFile(join(root, file), "bc") : undefined,
			},
		);
		expect(result.outcome).toBe("changed");
	});

	it("with success_pattern, a write without it keeps waiting", async () => {
		const file = await log("starting\n");
		const result = await wait(
			{
				condition: "file",
				path: file,
				success_pattern: "DONE",
				interval_seconds: 5,
			},
			{
				onSleep: (n) =>
					n === 1
						? appendFile(join(root, file), "step 2\n")
						: n === 3
							? appendFile(join(root, file), "DONE\n")
							: undefined,
			},
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(4);
	});

	it("with success_pattern, a file already holding it succeeds at once", async () => {
		const file = await log("all done: DONE\n");
		const result = await wait({
			condition: "file",
			path: file,
			success_pattern: "DONE",
			interval_seconds: 5,
		});
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(1);
	});

	it("with failure_pattern, a failure in the file fails the wait", async () => {
		const file = await log(undefined);
		const result = await wait(
			{
				condition: "file",
				path: file,
				success_pattern: "PASSED",
				failure_pattern: "FAILED",
				interval_seconds: 5,
			},
			{
				onSleep: (n) =>
					n === 1 ? writeFile(join(root, file), "2 FAILED\n") : undefined,
			},
		);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(2);
	});

	it("a path outside the workspace is refused", async () => {
		await expect(
			wait({ condition: "file", path: "../../etc/passwd" }),
		).rejects.toThrow(/inside the workspace/);
	});
});

async function background(script: string) {
	await mkdir(join(root, ".checkpoints"), { recursive: true });
	let manager: ProcessManager | undefined;
	let id: string | undefined;
	const tools = new ToolRuntime(
		{ workspaceRoot: root, allowedEffects: ["execute"], allowedHosts: [] },
		async () => true,
		new CheckpointStore(join(root, ".checkpoints"), root),
		undefined,
		undefined,
		{
			onStart: (started, startedId) => {
				manager = started as ProcessManager;
				id = startedId;
			},
		},
	);
	const run = runCommandParts(process.execPath, ["-e", script]);
	// As the server maps the protocol's runInBackground for the runtime.
	const { runInBackground, ...timing } = runTiming(undefined, true);
	const started = await tools.execute({
		tool: "run",
		...run,
		...timing,
		...(runInBackground ? { background: true } : {}),
	} as never);
	if (!manager || !id) throw new Error(`not started: ${started}`);
	extra.push(manager);
	return { id, started };
}

describe("wait_for: background process", () => {
	it("succeeds when the command exits 0 and shows each new line", async () => {
		const { id, started } = await background(
			"let i=0; const t=setInterval(()=>{console.log('step '+(++i)); if(i===3){clearInterval(t);}},150);",
		);
		expect(started).toMatch(/^Started in the background/);
		const result = await wait(
			{ condition: "process", process_id: id, interval_seconds: 5 },
			{ onSleep: () => new Promise((r) => setTimeout(r, 120)) },
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.seen.join("\n")).toContain("step");
		expect(result.lastOutput).toContain("step 3");
	});

	it("fails when the command exits non-zero", async () => {
		const { id } = await background(
			"setTimeout(()=>{console.error('boom'); process.exit(2)},200);",
		);
		const result = await wait(
			{ condition: "process", process_id: id, interval_seconds: 5 },
			{ onSleep: () => new Promise((r) => setTimeout(r, 120)) },
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("exit 2");
	});

	it("a wait started after the command finished reports at once", async () => {
		const { id } = await background("console.log('quick')");
		await new Promise((r) => setTimeout(r, 500));
		const result = await wait({ condition: "process", process_id: id });
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(1);
	});

	it("an unknown process fails at once", async () => {
		const result = await wait({ condition: "process", process_id: "nope" });
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(1);
	});

	it("a background run gets up to an hour, a foreground one 10 min", () => {
		expect(runTiming(7_200, true)).toMatchObject({
			runInBackground: true,
			timeoutMs: 3_600_000,
		});
		expect(runTiming(7_200, false)).toMatchObject({ timeoutMs: 600_000 });
	});
});

describe("wait_for: tasks and stopping", () => {
	it("a task wait ends when the task finishes", async () => {
		let status = "running";
		const result = await wait(
			{ condition: "task", task_id: "t1", interval_seconds: 5 },
			{
				taskStatus: () => ({ status }),
				onSleep: (n) => {
					if (n === 2) status = "completed";
				},
			},
		);
		expect(result.outcome).toBe("succeeded");
	});

	it("an unknown task fails at once", async () => {
		const result = await wait({ condition: "task", task_id: "nope" });
		expect(result.outcome).toBe("failed");
	});

	it("stopping (a message or Stop) ends a long wait at once", async () => {
		const file = await log("waiting\n");
		const controller = new AbortController();
		const began = Date.now();
		const run = wait(
			{
				...command({ command: "cat", args: [file], success_pattern: "DONE" }),
				cwd: root,
				timeout_seconds: 3_600,
			},
			{
				signal: controller.signal,
				onSleep: (n) => {
					if (n === 3) controller.abort(new Error("stopped"));
				},
			},
		);
		// The server tells a message from a Stop by the signal's reason.
		await expect(run).rejects.toThrow();
		expect(controller.signal.aborted).toBe(true);
		expect(Date.now() - began).toBeLessThan(5_000);
	});
});

describe("run tool arguments", () => {
	it.each([
		[["npm", ["test"]], { command: "npm", args: ["test"] }],
		[
			["npm test -- --watch=false", undefined],
			{
				command: "npm",
				args: ["test", "--", "--watch=false"],
			},
		],
		[
			["bash", '["-c", "make test"]'],
			{
				command: "bash",
				args: ["-c", "make test"],
			},
		],
		[
			['bash -c "make test"', undefined],
			{
				command: "bash",
				args: ["-c", "make test"],
			},
		],
	] as const)("%j", ([cmd, args], expected) => {
		expect(runCommandParts(cmd, args)).toEqual(expected);
	});
});
