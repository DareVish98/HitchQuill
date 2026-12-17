import { ToolRequest } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	pollLoopRefusal,
	REPEAT_MS,
	repeatedTail,
	runWaitFor,
	validateWaitRequest,
	type WaitDeps,
	type WaitForRequest,
	waitForRequestFromArgs,
} from "../src/wait-tool.js";

// The live chat: a hand-written loop looked for compile_rsbuild in the parent
// pipeline's job list, but the job ran in a child pipeline, so it printed
// "compile_rsbuild=absent" every minute for ever, long after the job passed.

type Api = Record<string, unknown>;

/** `api` sees how many polls have finished (it moves on at each sleep). */
function ciDeps(
	api: (poll: number) => Api,
	clock = { now: 0 },
	state = { poll: 0 },
): WaitDeps {
	return {
		async runCommand(_command, args) {
			const path = String(args[1]).replace(/\?.*$/, "");
			const body = api(state.poll)[path];
			return body === undefined
				? { exitCode: 1, stdout: "", stderr: `404 Not Found: ${path}` }
				: { exitCode: 0, stdout: JSON.stringify(body), stderr: "" };
		},
		statFile: async () => undefined,
		processStatus: () => undefined,
		taskStatus: () => undefined,
		async sleep(ms) {
			clock.now += ms;
			state.poll++;
		},
		now: () => clock.now,
	};
}

const P = "projects/acme%2Fweb-app";
function request(extra: Record<string, unknown> = {}): WaitForRequest {
	const parsed = ToolRequest.parse(
		waitForRequestFromArgs("w", {
			condition: "ci_job",
			ci_project: "acme/web-app",
			ci_pipeline_id: 100,
			ci_job: "compile_rsbuild",
			interval_seconds: 30,
			...extra,
		}),
	) as WaitForRequest;
	validateWaitRequest(parsed, () => true);
	return parsed;
}

/** A parent pipeline whose own jobs do not include the build; its trigger job
 * started child pipeline 200, which holds it. */
function tree(childJob: string, childStatus = "running"): Api {
	return {
		[`${P}/pipelines/100`]: { id: 100, status: "running" },
		[`${P}/pipelines/100/jobs`]: [{ id: 1, name: "lint", status: "success" }],
		[`${P}/pipelines/100/bridges`]: [
			{
				id: 2,
				name: "frontend-child",
				status: "running",
				downstream_pipeline: { id: 200 },
			},
		],
		[`${P}/pipelines/200`]: { id: 200, status: childStatus },
		[`${P}/pipelines/200/jobs`]: [
			{ id: 9, name: "compile_rsbuild", status: childJob },
		],
		[`${P}/pipelines/200/bridges`]: [],
	};
}

const run = (req: WaitForRequest, deps: WaitDeps) =>
	runWaitFor(req, deps, new AbortController().signal);

describe("wait_for ci_job", () => {
	it("finds the job in a child pipeline and succeeds when it does", async () => {
		const result = await run(
			request(),
			ciDeps(() => tree("success", "success")),
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.lastOutput).toContain("compile_rsbuild: success");
		expect(result.lastOutput).toContain("child pipeline 200");
	});

	it("waits while the job runs, then reports it", async () => {
		const result = await run(
			request(),
			ciDeps((poll) => tree(poll < 2 ? "running" : "success", "running")),
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(3);
	});

	it("ends as failed when the job fails, is canceled or is skipped", async () => {
		for (const status of ["failed", "canceled", "skipped"]) {
			const result = await run(
				request(),
				ciDeps(() => tree(status)),
			);
			expect(result.outcome).toBe("failed");
			expect(result.lastOutput).toContain("can no longer succeed");
		}
	});

	it("keeps waiting while the job has not been created yet", async () => {
		const api = (poll: number) => {
			const body = tree("success", "running");
			if (poll < 2) body[`${P}/pipelines/200/jobs`] = [];
			return body;
		};
		const result = await run(request(), ciDeps(api));
		expect(result.outcome).toBe("succeeded");
		expect(result.transitions[0]?.summary).toContain("not been created");
	});

	it("ends as failed when every pipeline has finished and the job never existed", async () => {
		const body = tree("success", "success");
		body[`${P}/pipelines/200/jobs`] = [];
		body[`${P}/pipelines/100`] = { id: 100, status: "success" };
		const result = await run(
			request(),
			ciDeps(() => body),
		);
		expect(result.outcome).toBe("failed");
		expect(result.polls).toBe(1);
		expect(result.lastOutput).toContain('No job named "compile_rsbuild"');
		expect(result.lastOutput).toContain("Jobs seen: lint");
	});

	it("ends when the pipeline does not exist", async () => {
		const result = await run(
			request(),
			ciDeps(() => ({})),
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("404");
	});

	it("ends when an earlier job failed and the job can never start", async () => {
		const api = tree("created", "failed");
		const result = await run(
			request(),
			ciDeps(() => api),
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("can never start");
	});

	it("hands a manual job back to the agent to play, then follows it", async () => {
		const manual = await run(
			request(),
			ciDeps(() => tree("manual")),
		);
		expect(manual.outcome).toBe("changed");
		expect(manual.polls).toBe(1);
		expect(manual.lastOutput).toContain("manual job");
		expect(manual.lastOutput).toContain("/jobs/9/play");
		const played = await run(
			request(),
			ciDeps((poll) => tree(poll < 2 ? "running" : "success", "running")),
		);
		expect(played.outcome).toBe("succeeded");
	});

	it("needs the project and pipeline", () => {
		const bad = ToolRequest.parse(
			waitForRequestFromArgs("w", { condition: "ci_job", ci_job: "x" }),
		) as WaitForRequest;
		expect(() => validateWaitRequest(bad, () => true)).toThrow(/ci_project/);
	});

	it("takes a pipeline URL for the number", async () => {
		const result = await run(
			request({
				ci_pipeline_id:
					"https://gitlab.example.com/acme/web-app/-/pipelines/100",
			}),
			ciDeps(() => tree("success", "success")),
		);
		expect(result.outcome).toBe("succeeded");
	});
});

describe("wait_for a whole pipeline (ci_job without a job name)", () => {
	const whole = () => request({ ci_job: undefined });

	it("waits until the pipeline and its child pipelines have all finished", async () => {
		const result = await run(
			whole(),
			ciDeps((poll) => ({
				...tree(
					poll < 2 ? "running" : "success",
					poll < 2 ? "running" : "success",
				),
				[`${P}/pipelines/100`]: {
					id: 100,
					status: poll < 2 ? "running" : "success",
				},
			})),
		);
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBe(3);
	});

	it("fails as soon as a job in a child pipeline fails", async () => {
		const result = await run(
			whole(),
			ciDeps(() => tree("failed")),
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("compile_rsbuild failed");
		expect(result.lastOutput).toContain("child pipeline 200");
	});

	it("ignores a failed job that is allowed to fail", async () => {
		const api = tree("success", "success");
		api[`${P}/pipelines/100`] = { id: 100, status: "success" };
		api[`${P}/pipelines/100/jobs`] = [
			{ id: 1, name: "lint", status: "failed", allow_failure: true },
		];
		const result = await run(
			whole(),
			ciDeps(() => api),
		);
		expect(result.outcome).toBe("succeeded");
	});

	it("a retried job's newest attempt decides", async () => {
		const api = tree("success", "success");
		api[`${P}/pipelines/100`] = { id: 100, status: "success" };
		api[`${P}/pipelines/200/jobs`] = [
			{ id: 9, name: "compile_rsbuild", status: "failed" },
			{ id: 12, name: "compile_rsbuild", status: "success" },
		];
		const result = await run(
			whole(),
			ciDeps(() => api),
		);
		expect(result.outcome).toBe("succeeded");
	});
});

describe("a status that keeps saying what it waits for is absent", () => {
	const statusRequest = () =>
		ToolRequest.parse(
			waitForRequestFromArgs("w", {
				condition: "command",
				command: "glab",
				args: ["api", "projects/1/jobs/2"],
				success_pattern: "success",
				interval_seconds: 60,
				timeout_seconds: 3_600,
			}),
		) as WaitForRequest;

	it("ends the wait instead of polling to the timeout", async () => {
		const clock = { now: 0 };
		let poll = 0;
		const deps: WaitDeps = {
			...ciDeps(() => ({}), clock),
			async runCommand() {
				poll++;
				return {
					exitCode: 0,
					stdout: `compile_rsbuild=absent (check ${poll})`,
					stderr: "",
				};
			},
		};
		const result = await run(statusRequest(), deps);
		expect(result.outcome).toBe("failed");
		expect(result.elapsedMs).toBeGreaterThanOrEqual(REPEAT_MS);
		expect(result.elapsedMs).toBeLessThan(3_600_000);
		expect(result.lastOutput).toContain("not progressing");
	});

	it("does not end a status that is simply still running", async () => {
		const clock = { now: 0 };
		const deps: WaitDeps = {
			...ciDeps(() => ({}), clock),
			async runCommand() {
				return {
					exitCode: 0,
					stdout: clock.now > 20 * 60_000 ? "success" : "status: running",
					stderr: "",
				};
			},
		};
		const result = await run(statusRequest(), deps);
		expect(result.outcome).toBe("succeeded");
	});
});

describe("a process that only repeats itself", () => {
	const lines = (n: number) =>
		Array.from({ length: n }, (_, i) => {
			const minute = String(i).padStart(2, "0");
			return `20:${minute}:05 compile_rsbuild=absent`;
		}).join("\n");

	it("counts repeats with the clock removed, not progress", () => {
		expect(repeatedTail(lines(7))).toEqual({
			line: "compile_rsbuild=absent",
			count: 7,
		});
		expect(repeatedTail("downloading 1/9\ndownloading 2/9")?.count).toBe(1);
	});

	it("ends the wait once it has looped long enough", async () => {
		const clock = { now: 0 };
		let output = lines(5);
		const deps: WaitDeps = {
			...ciDeps(() => ({}), clock),
			processStatus: () => ({ status: "running", output, text: output }),
			async sleep(ms) {
				clock.now += ms;
				output = `${output}\n20:59:05 compile_rsbuild=absent`;
			},
		};
		const result = await run(
			ToolRequest.parse(
				waitForRequestFromArgs("w", {
					condition: "process",
					process_id: "p1",
					interval_seconds: 60,
					timeout_seconds: 3_600,
				}),
			) as WaitForRequest,
			deps,
		);
		expect(result.outcome).toBe("failed");
		expect(result.elapsedMs).toBeGreaterThanOrEqual(REPEAT_MS);
		expect(result.lastOutput).toContain("not progressing");
	});

	it("does not end a process whose output moves on", async () => {
		const clock = { now: 0 };
		let n = 0;
		let output = "start";
		const deps: WaitDeps = {
			...ciDeps(() => ({}), clock),
			processStatus: () => ({
				status: n >= 20 ? "exited" : "running",
				exitCode: n >= 20 ? 0 : undefined,
				output,
				text: output,
			}),
			async sleep(ms) {
				clock.now += ms;
				output = `${output}\nstep ${++n} of 20`;
			},
		};
		const result = await run(
			ToolRequest.parse(
				waitForRequestFromArgs("w", {
					condition: "process",
					process_id: "p1",
					interval_seconds: 60,
					timeout_seconds: 3_600,
				}),
			) as WaitForRequest,
			deps,
		);
		expect(result.outcome).toBe("succeeded");
	});
});

describe("hand-written poll loops are refused", () => {
	const script = `#!/bin/zsh
P=$1
api() { glab api "projects/acme%2Fweb-app/$1"; }
while true; do
  echo "$(date +%T) compile_rsbuild=absent"
  sleep 60
done`;

	it("refuses a script file that loops with sleep on glab", async () => {
		const refusal = await pollLoopRefusal(
			"zsh",
			["wait_build.sh", "123"],
			"/w",
			async () => script,
		);
		expect(refusal).toContain('condition "ci_job"');
	});

	it("refuses an inline loop", async () => {
		expect(
			await pollLoopRefusal(
				"bash",
				["-c", "while true; do glab ci status; sleep 30; done"],
				"/w",
			),
		).toBeDefined();
	});

	it("refuses poll loops around other tools and file tests too", async () => {
		for (const script of [
			"until kubectl get pod web | grep Running; do sleep 5; done",
			"while ! curl -sf localhost:3000; do sleep 2; done",
			"while [ ! -f build/out.js ]; do sleep 3; done",
		])
			expect(await pollLoopRefusal("bash", ["-c", script], "/w")).toBeDefined();
	});

	it("leaves ordinary commands and unrelated loops alone", async () => {
		expect(
			await pollLoopRefusal("glab", ["ci", "status"], "/w"),
		).toBeUndefined();
		expect(
			await pollLoopRefusal(
				"bash",
				["-c", "for f in *.log; do tail -1 $f; sleep 1; done"],
				"/w",
			),
		).toBeUndefined();
		expect(
			await pollLoopRefusal(
				"zsh",
				["build.sh"],
				"/w",
				async () => "pnpm build",
			),
		).toBeUndefined();
	});
});

describe("a big GitLab reply", () => {
	// Live: a 100-job pipeline's job list is over 150 KB and the poll kept only
	// 64 KB, so the JSON was cut off and the wait said "did not return JSON".
	it("asks for room to hold a full job list", async () => {
		const caps: Array<number | undefined> = [];
		const deps = ciDeps(() => ({
			[`${P}/pipelines/100`]: { id: 100, status: "success" },
			[`${P}/pipelines/100/jobs`]: [
				{ id: 1, name: "compile_rsbuild", status: "success" },
			],
			[`${P}/pipelines/100/bridges`]: [],
		}));
		const inner = deps.runCommand;
		deps.runCommand = async (command, args, cwd, timeoutMs, cap) => {
			caps.push(cap);
			return inner(command, args, cwd, timeoutMs, cap);
		};
		const result = await runWaitFor(
			request(),
			deps,
			new AbortController().signal,
		);
		expect(result.outcome).toBe("succeeded");
		expect(caps.length).toBeGreaterThan(0);
		for (const cap of caps) expect(cap ?? 0).toBeGreaterThan(1_000_000);
	});

	it("says so when a reply is still cut off, and stops retrying", async () => {
		const deps = ciDeps(() => ({}));
		deps.runCommand = async () => ({
			exitCode: 0,
			stdout: `[${'{"id":1},'.repeat(1_000_000)}`.slice(0, 8_000_000),
			stderr: "",
		});
		const result = await runWaitFor(
			request(),
			deps,
			new AbortController().signal,
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("too much to read");
	});
});

describe("a job that finishes with a warning", () => {
	it("ends the wait and says it was allowed to fail", async () => {
		const deps = ciDeps(() => ({
			[`${P}/pipelines/100`]: { id: 100, status: "success" },
			[`${P}/pipelines/100/jobs`]: [
				{
					id: 9,
					name: "compile_rsbuild",
					status: "failed",
					allow_failure: true,
				},
			],
			[`${P}/pipelines/100/bridges`]: [],
		}));
		const result = await runWaitFor(
			request(),
			deps,
			new AbortController().signal,
		);
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toContain("allowed to fail");
		expect(result.lastOutput).toContain("warning");
	});
});
