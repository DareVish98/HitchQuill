import { describe, expect, it } from "vitest";
import { runTiming } from "../src/provider.js";
import { runWaitFor, type WaitDeps } from "../src/wait-tool.js";

describe("run timing from the model", () => {
	it("caps a foreground command at 10 min and a background one at an hour", () => {
		expect(runTiming(300, undefined)).toEqual({ timeoutMs: 300_000 });
		expect(runTiming(5_000, false)).toEqual({ timeoutMs: 600_000 });
		expect(runTiming(5_000, true)).toEqual({
			timeoutMs: 3_600_000,
			runInBackground: true,
		});
		expect(runTiming(undefined, "true")).toEqual({ runInBackground: true });
		expect(runTiming("nope", undefined)).toEqual({});
	});
});

describe("waiting on a background command", () => {
	it("shows each new line it prints while it keeps running", async () => {
		const outputs = [
			"compiling…",
			"\u001b[32mtsc\u001b[0m: 0 errors",
			"\u001b[32mtsc\u001b[0m: 0 errors",
			"jest: 162 passed",
		];
		let poll = 0;
		let clock = 0;
		const deps: WaitDeps = {
			async runCommand() {
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			async statFile() {
				return undefined;
			},
			processStatus: () => {
				const index = poll++;
				return index < outputs.length
					? { status: "running", output: outputs[index] }
					: { status: "exited", exitCode: 0, output: "jest: 162 passed" };
			},
			taskStatus: () => undefined,
			async sleep(ms: number) {
				clock += ms;
			},
			now: () => clock,
		};
		const shown: string[] = [];
		const result = await runWaitFor(
			{
				id: "w",
				tool: "waitFor",
				condition: "process",
				processId: "p1",
				until: "success",
				intervalSeconds: 5,
				timeoutSeconds: 600,
				args: [],
			} as Parameters<typeof runWaitFor>[0],
			deps,
			new AbortController().signal,
			(line) => shown.push(line),
		);
		expect(result.outcome).toBe("succeeded");
		// Each line once, colour codes gone; the "running" state counts as one
		// transition however much it printed.
		expect(shown[0]).toBe("running | compiling…");
		expect(shown).toContain("tsc: 0 errors");
		expect(shown.filter((line) => line === "tsc: 0 errors")).toHaveLength(1);
		expect(shown).toContain("jest: 162 passed");
		expect(result.transitions.length).toBeLessThanOrEqual(2);
	});
});
