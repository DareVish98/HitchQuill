import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	otherReposInPlan,
	planAbsolutePaths,
	type RepoResolver,
	splitIntoCloudTasksInstruction,
} from "../src/plan-repos.js";
import { systemPrompt, toolsForPrompt } from "../src/provider.js";

const repos: Record<string, { remote: boolean }> = {
	"/work/aria": { remote: true },
	"/work/beacon": { remote: true },
	"/work/nova": { remote: true },
	"/work/frontends": { remote: true },
	"/work/scratch": { remote: false },
};
const resolver: RepoResolver = {
	home: "/home/me",
	async root(path) {
		return Object.keys(repos).find(
			(root) => path === root || path.startsWith(`${root}/`),
		);
	},
	async hasRemote(root) {
		return repos[root]?.remote ?? false;
	},
};

describe("repositories a plan reaches into", () => {
	it("finds the paths a plan names", () => {
		expect(
			planAbsolutePaths(
				"1. **Beacon** edit `/work/beacon/src/page.py` and /work/nova/ui/a.ts, then ~/code/x/y.ts.",
			),
		).toEqual([
			"/work/beacon/src/page.py",
			"/work/nova/ui/a.ts",
			"~/code/x/y.ts",
		]);
	});

	it("a three-repo plan names two repositories besides the chat's own", async () => {
		const found = await otherReposInPlan(
			"Edit /work/aria/a.ts, /work/beacon/src/page.py, /work/nova/ui/a.ts and /work/beacon/src/other.py",
			["/work/aria"],
			resolver,
		);
		expect(found.map((repo) => repo.name)).toEqual(["beacon", "nova"]);
		expect(found.every((repo) => repo.reachable)).toBe(true);
		const instruction = splitIntoCloudTasksInstruction(found, "aria");
		expect(instruction).toMatch(/exactly one repository/);
		expect(instruction).toMatch(/word for word/);
	});

	it("a single-repo plan names nothing else", async () => {
		expect(
			await otherReposInPlan(
				"Edit /work/aria/a.ts and src/b.ts",
				["/work/aria"],
				resolver,
			),
		).toEqual([]);
		expect(
			await otherReposInPlan("No paths here.", ["/work/aria"], resolver),
		).toEqual([]);
	});

	it("flags a repository a cloud task cannot reach, instead of dropping it", async () => {
		const found = await otherReposInPlan(
			"Edit /work/scratch/a.ts and /opt/elsewhere/proj/b.ts",
			["/work/aria"],
			resolver,
		);
		expect(found.map((repo) => repo.reachable)).toEqual([false, false]);
		expect(found[0]?.reason).toMatch(/no remote/);
		expect(found[1]?.reason).toMatch(/not a Git checkout/);
		expect(splitIntoCloudTasksInstruction(found, "aria")).toMatch(
			/locally from a worktree/,
		);
	});
});

describe("what the model is told about the one-repo limit", () => {
	beforeEach(() => {
		process.env.HITCHQUILL_TOOLSET = "full";
		process.env.HITCHQUILL_APP_BRIDGE = "on";
	});
	afterEach(() => {
		delete process.env.HITCHQUILL_TOOLSET;
		delete process.env.HITCHQUILL_APP_BRIDGE;
	});
	it("the tool description and the plan prompt both state it", () => {
		const tool = toolsForPrompt(
			{
				sessionId: "chat",
				mode: "Agent",
				context: [],
			} as unknown as Parameters<typeof toolsForPrompt>[0],
			"Agent",
		).find((item) => item.function.name === "propose_cloud_task");
		const text = JSON.stringify(tool);
		expect(text).toContain("exactly one repository");
		expect(text).toContain("once per repository");
		expect(text).toContain('"repository"');
		expect(systemPrompt("plan")).toContain(
			"A cloud task covers one repository",
		);
	});
});
