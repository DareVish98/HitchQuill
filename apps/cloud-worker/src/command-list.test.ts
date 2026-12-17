import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	checkCommandList,
	commandLineOf,
	parseCommandList,
	programsOf,
} from "./command-list.js";

describe("programsOf", () => {
	it("names every program a line runs", () => {
		expect(programsOf("pnpm install && pnpm test")).toEqual(["pnpm", "pnpm"]);
		expect(
			programsOf("cd app && NODE_ENV=test node build.js | tee log"),
		).toEqual(["node", "tee"]);
		expect(programsOf("git add -A; git commit -m 'a; b'")).toEqual([
			"git",
			"git",
		]);
		expect(programsOf("echo $(git rev-parse HEAD)")).toEqual(["git"]);
		expect(programsOf("for f in a b; do cat $f; done")).toEqual(["cat"]);
		expect(programsOf("make 2>&1 | tail -5")).toEqual(["make", "tail"]);
		expect(programsOf("/usr/bin/git status")).toEqual(["git"]);
	});
	it("reads through wrappers, shells and eval", () => {
		expect(programsOf("timeout 60 pnpm test")).toEqual(["pnpm"]);
		expect(programsOf("env A=b nohup make")).toEqual(["make"]);
		expect(programsOf("find . -name x | xargs rm")).toEqual(["find", "rm"]);
		expect(programsOf("bash -c 'cd x && curl -s y'")).toEqual(["bash", "curl"]);
		expect(programsOf('eval "git status"')).toEqual(["git"]);
	});
	it("gives up on a program it cannot name", () => {
		expect(programsOf("$TOOL --run")).toBeUndefined();
		expect(programsOf('bash -c "$X"')).toBeUndefined();
	});
});

describe("checkCommandList", () => {
	const list = ["git", "pnpm", "node", "make", "bash"];
	it("lets a line through when every program is on the list, builtins aside", () => {
		expect(
			checkCommandList("cd app && pnpm install && echo done", list),
		).toEqual({
			ok: true,
		});
		expect(checkCommandList("bash -c 'git status && pnpm test'", list)).toEqual(
			{
				ok: true,
			},
		);
	});
	it("names the first program that is not", () => {
		expect(checkCommandList("pnpm test && curl -s x", list)).toEqual({
			ok: false,
			program: "curl",
		});
		expect(checkCommandList("bash -c 'git status && rm -rf x'", list)).toEqual({
			ok: false,
			program: "rm",
		});
		expect(checkCommandList("./script.sh", list)).toEqual({
			ok: false,
			program: "script.sh",
		});
		expect(checkCommandList("$X", list)).toEqual({ ok: false, program: "?" });
	});
	it("an empty list allows nothing but builtins", () => {
		expect(checkCommandList("echo hi", [])).toEqual({ ok: true });
		expect(checkCommandList("git status", [])).toMatchObject({ ok: false });
	});
});

describe("commandLineOf", () => {
	const ask = (extra: object) =>
		({
			type: "approval_request",
			requestId: "a",
			reason: "r",
			effect: "execute",
			...extra,
		}) as Extract<AgentEvent, { type: "approval_request" }>;
	it("says the command as it would be typed, and reads bash -c by its script", () => {
		expect(
			commandLineOf(ask({ command: "git", args: ["commit", "-m", "a b"] })),
		).toBe('git commit -m "a b"');
		expect(
			commandLineOf(ask({ command: "bash", args: ["-c", "pnpm test"] })),
		).toBe("pnpm test");
		expect(commandLineOf(ask({}))).toBe("");
	});
});

describe("parseCommandList", () => {
	it("reads the job's list, and treats a broken one as allowing nothing", () => {
		expect(parseCommandList(undefined)).toBeUndefined();
		expect(parseCommandList("")).toBeUndefined();
		expect(parseCommandList('["git","pnpm"]')).toEqual(["git", "pnpm"]);
		expect(parseCommandList('["git","bad name",5]')).toEqual(["git"]);
		expect(parseCommandList("{nope")).toEqual([]);
		expect(parseCommandList('"git"')).toEqual([]);
	});
});
