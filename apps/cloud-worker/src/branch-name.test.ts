import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	memoryMentionsBranches,
	nameBranch,
	parseBranchName,
	usableBranchName,
} from "./branch-name.js";
import type { AgentDriver } from "./executor.js";

describe("parseBranchName", () => {
	it("takes the name the agent gave, however it is dressed", () => {
		for (const said of [
			"jdoe-PROJ-1234-Fix-the-flaky-test",
			"  jdoe-PROJ-1234-Fix-the-flaky-test\n",
			"`jdoe-PROJ-1234-Fix-the-flaky-test`",
			'"jdoe-PROJ-1234-Fix-the-flaky-test".',
			"Branch: jdoe-PROJ-1234-Fix-the-flaky-test",
			"jdoe-PROJ-1234-Fix-the-flaky-test\nBecause the ticket says so.",
		])
			expect(parseBranchName(said), said).toBe(
				"jdoe-PROJ-1234-Fix-the-flaky-test",
			);
	});

	it("keeps the default for anything that is not a usable name", () => {
		for (const said of [
			"",
			"   ",
			"default",
			"Default.",
			"I would call it jdoe-PROJ-1-x",
			"feature branch for the thing",
			"main",
			"HEAD",
			"release/2.0",
			"../escape",
			"a..b",
			"ends-with-slash/",
			"name.lock",
			"-leading-dash",
			"hitchquill/start-abcd1234",
			`${"x".repeat(121)}`,
		])
			expect(parseBranchName(said), said).toBeUndefined();
	});
});

describe("usableBranchName", () => {
	it("allows ordinary names with slashes, dots and dashes", () => {
		for (const name of [
			"a",
			"jdoe-PROJ-1-x",
			"team/jdoe-PROJ-1-x",
			"v1.2.3-fix",
		])
			expect(usableBranchName(name), name).toBe(true);
	});
});

describe("memoryMentionsBranches", () => {
	it("only asks when the memory says something about branches", () => {
		expect(memoryMentionsBranches(undefined)).toBe(false);
		expect(memoryMentionsBranches("Keep MR descriptions short.")).toBe(false);
		expect(memoryMentionsBranches("Name my branches {alias}-{ticket}.")).toBe(
			true,
		);
		expect(memoryMentionsBranches("Branch names start with jdoe.")).toBe(true);
		expect(memoryMentionsBranches("a rebranch of nothing")).toBe(false);
	});
});

describe("nameBranch", () => {
	function driver(events: AgentEvent[], options: { fail?: boolean } = {}) {
		const seen: Array<Record<string, unknown>> = [];
		const denied: string[] = [];
		const value: AgentDriver = {
			async start(params) {
				seen.push(params);
				if (options.fail) throw new Error("the daemon is gone");
				return {
					sessionId: params.sessionId,
					runId: "r",
					events: (async function* () {
						for (const event of events) yield event;
					})(),
					async cancel() {},
				};
			},
			async deny(_s, _r, requestId) {
				denied.push(requestId);
			},
			async close() {},
		};
		return { value, seen, denied };
	}

	it("asks once, in a session of its own, read-only, with the task in the question", async () => {
		const { value, seen } = driver([
			{ type: "text", text: "jdoe-PROJ-1234-" },
			{ type: "text", text: "Fix-it" },
			{ type: "done" } as AgentEvent,
		]);
		const name = await nameBranch(value, {
			runId: "run-1",
			objective: "PROJ-1234: fix it",
		});
		expect(name).toBe("jdoe-PROJ-1234-Fix-it");
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			sessionId: "cloud-run-1-branch",
			mode: "ask",
			permissionMode: "review",
		});
		expect(String(seen[0]?.prompt)).toContain("PROJ-1234: fix it");
		expect(String(seen[0]?.prompt)).toContain("memory");
	});

	it("turns down anything that asks to act, and leaves the default when told 'default'", async () => {
		const { value, denied } = driver([
			{
				type: "approval_request",
				requestId: "q1",
				effect: "execute",
			} as AgentEvent,
			{ type: "text", text: "default" },
		]);
		expect(
			await nameBranch(value, { runId: "r", objective: "x" }),
		).toBeUndefined();
		expect(denied).toEqual(["q1"]);
	});

	it("never fails the task: an error leaves the default", async () => {
		const log: string[] = [];
		const { value } = driver([], { fail: true });
		expect(
			await nameBranch(value, {
				runId: "r",
				objective: "x",
				log: (l) => log.push(l),
			}),
		).toBeUndefined();
		expect(log[0]).toContain("naming the branch failed: the daemon is gone");
	});
});
