import { describe, expect, it } from "vitest";
import {
	branchSlug,
	chooseCloudBranches,
	chooseMergeTarget,
	describeCloudTasksForChat,
	describeEvent,
	isTrunkBranch,
} from "../src/index.js";

describe("what a task's branch is called", () => {
	it("makes a short slug from what the task does", () => {
		expect(branchSlug("add a one-line comment at the top of README.md")).toBe(
			"add-one-line-comment-at-top",
		);
		expect(branchSlug("Fix the failing tests, please!")).toBe(
			"fix-failing-tests",
		);
		expect(branchSlug("see https://example.com/x for details")).toBe(
			"see-for-details",
		);
		expect(branchSlug("!!!")).toBe("task");
		expect(branchSlug("x".repeat(100)).length).toBeLessThanOrEqual(40);
	});

	it("knows the trunk", () => {
		for (const name of ["main", "master", "develop", "HEAD", undefined, ""])
			expect(isTrunkBranch(name)).toBe(true);
		expect(isTrunkBranch("jdoe-PROJ-1520-linker")).toBe(false);
	});

	it("keeps the chat's branch in the name, so a ticket in it carries over", async () => {
		const names = await chooseCloudBranches({
			currentBranch: "jdoe-PROJ-1520-linker-api-contract",
			objective: "add a one-line comment at the top of README.md",
			exists: async () => false,
		});
		expect(names).toEqual({
			taskBranch:
				"jdoe-PROJ-1520-linker-api-contract-cloud-add-one-line-comment-at-top",
			startBranch:
				"jdoe-PROJ-1520-linker-api-contract-cloud-add-one-line-comment-at-top-start",
		});
	});

	it("is cloud/<what it does> on the trunk or with no branch, never hitchquill/<GUID>", async () => {
		for (const currentBranch of ["main", undefined]) {
			const names = await chooseCloudBranches({
				currentBranch,
				objective: "fix the flaky payments test",
				exists: async () => false,
			});
			expect(names.taskBranch).toBe("cloud/fix-flaky-payments-test");
			expect(names.taskBranch).not.toMatch(/^hitchquill\//);
		}
	});

	it("never takes a branch the remote has: -2, -3 and so on", async () => {
		const taken = new Set([
			"cloud/fix-it",
			"cloud/fix-it-start",
			"cloud/fix-it-2-start",
		]);
		const names = await chooseCloudBranches({
			objective: "fix it",
			exists: async (name) => taken.has(name),
		});
		expect(names.taskBranch).toBe("cloud/fix-it-3");
	});

	it("keeps the whole name within a sensible length", async () => {
		const names = await chooseCloudBranches({
			currentBranch: "a".repeat(200),
			objective: "do a thing",
			exists: async () => false,
		});
		expect(names.taskBranch.length).toBeLessThanOrEqual(100);
		expect(names.taskBranch).not.toMatch(/[-./]$/);
	});
});

describe("where a task's merge request points", () => {
	it("is the branch the chat was on, when the remote has it", () => {
		expect(
			chooseMergeTarget({
				branch: "feature-x",
				defaultBranch: "main",
				remoteHasBranch: true,
				snapshotBranch: "feature-x-cloud-y-start",
			}),
		).toBe("feature-x");
	});
	it("is the snapshot of the chat's work when the branch is only here, or the chat is on the trunk", () => {
		expect(
			chooseMergeTarget({
				branch: "feature-x",
				defaultBranch: "main",
				remoteHasBranch: false,
				snapshotBranch: "feature-x-cloud-y-start",
			}),
		).toBe("feature-x-cloud-y-start");
		expect(
			chooseMergeTarget({
				branch: "main",
				defaultBranch: "main",
				remoteHasBranch: true,
				snapshotBranch: "cloud/y-start",
			}),
		).toBe("cloud/y-start");
	});
	it("is the default branch when there was nothing to snapshot, and nothing when it is not known", () => {
		expect(
			chooseMergeTarget({
				branch: "main",
				defaultBranch: "main",
				remoteHasBranch: true,
			}),
		).toBe("main");
		expect(chooseMergeTarget({ remoteHasBranch: false })).toBeUndefined();
	});
});

describe("telling the chat's agent about a task's merge request", () => {
	const base = {
		id: "58389306-d0ab",
		objective: "add a comment",
		status: "completed",
		branch: "feature-x-cloud-add-comment",
		createdAt: "2026-11-19T13:51:00Z",
		updatedAt: "2026-11-19T13:52:00Z",
	};
	it("gives the link and the branch it points at, and says what the person can do", () => {
		const text =
			describeCloudTasksForChat(
				[
					{
						...base,
						mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
						mergeTarget: "feature-x",
					},
				],
				Date.parse("2026-11-19T14:00:00Z"),
			) ?? "";
		expect(text).toContain(
			"merge request: https://gitlab.example/g/p/-/merge_requests/9 (into feature-x)",
		);
		expect(text).toMatch(/never touches this chat's worktree/);
		expect(text).toMatch(
			/review the merge request, merge it, bring its branch into this worktree/,
		);
		expect(text).toMatch(/do not do it unasked/);
	});
	it("says when no merge request could be opened, and why", () => {
		const text =
			describeCloudTasksForChat([
				{ ...base, mergeRequestError: "GitLab answered 403: not allowed" },
			]) ?? "";
		expect(text).toContain("merge request: none opened (GitLab answered 403");
	});
});

describe("a finished task's activity line", () => {
	it("names its merge request, or says none was opened", () => {
		const done = (extra: Record<string, unknown>) =>
			describeEvent({
				type: "completed",
				payload: { branch: "b", commit: "0123456789", ...extra },
			} as never);
		expect(
			done({
				mergeRequestUrl: "https://gitlab.example/g/p/-/merge_requests/9",
			}),
		).toBe(
			"done: b @ 01234567; merge request https://gitlab.example/g/p/-/merge_requests/9",
		);
		expect(done({ mergeRequestError: "GitLab answered 403" })).toBe(
			"done: b @ 01234567; no merge request (GitLab answered 403)",
		);
		expect(done({})).toBe("done: b @ 01234567");
	});
});
