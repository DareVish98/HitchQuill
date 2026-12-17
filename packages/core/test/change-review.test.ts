import { describe, expect, it } from "vitest";
import {
	addChangeReviewComment,
	assertChangeReviewFresh,
	attachChangeReviewVerification,
	createChangeReview,
	decideChangeReviewHunk,
	validateChangeReviewSnapshot,
} from "../src/index.js";

const mainFile = {
	path: "src/main.ts",
	beforeHash: "main-before",
	afterHash: "main-after",
	before: "one\ntwo\nthree\n",
	after: "one\nTWO\nthree\n",
	unified:
		"--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,3 +1,3 @@ function main\n one\n-two\n+TWO\n three\n",
};

const childFile = {
	path: "src/child.ts",
	beforeHash: "child-before",
	afterHash: "child-after",
	before: "old\n",
	after: "new\n",
	unified: "--- a/src/child.ts\n+++ b/src/child.ts\n@@ -1 +1 @@\n-old\n+new\n",
};

function review() {
	return createChangeReview({
		id: "review-1",
		createdAt: "2026-09-23T10:00:00.000Z",
		snapshot: {
			headCommit: "abc123",
			stateDigest: "clean-index-and-tree",
			fileHashes: {
				"src/main.ts": "main-before",
				"src/child.ts": "child-before",
			},
		},
		sources: [
			{
				provenance: {
					sourceId: "main",
					kind: "main-run",
					runId: "run-main",
					tool: "edit",
				},
				files: [mainFile],
			},
			{
				provenance: {
					sourceId: "child-1",
					kind: "child-run",
					runId: "run-child",
					taskId: "task-child",
					worktreePath: "/repo/.hitchquill/worktrees/task-child",
					branch: "hitchquill/task-child",
				},
				files: [childFile],
			},
		],
	});
}

describe("unified change review", () => {
	it("combines main and child changes with explicit provenance and structured hunks", () => {
		const first = review();
		const again = review();
		expect(first.files).toHaveLength(2);
		expect(first.files[0]?.provenance).toMatchObject({
			kind: "main-run",
			runId: "run-main",
			tool: "edit",
		});
		expect(first.files[1]?.provenance).toMatchObject({
			kind: "child-run",
			runId: "run-child",
			taskId: "task-child",
			branch: "hitchquill/task-child",
		});
		const hunk = first.files[0]?.hunks[0];
		expect(hunk).toMatchObject({
			oldStart: 1,
			oldCount: 3,
			newStart: 1,
			newCount: 3,
			section: "function main",
			decision: "pending",
		});
		expect(hunk?.lines).toEqual([
			{ kind: "context", content: "one", oldLine: 1, newLine: 1 },
			{ kind: "deletion", content: "two", oldLine: 2 },
			{ kind: "addition", content: "TWO", newLine: 2 },
			{ kind: "context", content: "three", oldLine: 3, newLine: 3 },
		]);
		expect(hunk?.anchor).toBe(again.files[0]?.hunks[0]?.anchor);
		expect(first.digest).toBe(again.digest);
	});

	it("keeps the review digest stable when equivalent sources are reordered", () => {
		const first = review();
		const reordered = createChangeReview({
			snapshot: {
				fileHashes: {
					"src/child.ts": "child-before",
					"src/main.ts": "main-before",
				},
				stateDigest: "clean-index-and-tree",
				headCommit: "abc123",
			},
			sources: [
				{
					provenance: {
						branch: "hitchquill/task-child",
						worktreePath: "/repo/.hitchquill/worktrees/task-child",
						taskId: "task-child",
						runId: "run-child",
						kind: "child-run",
						sourceId: "child-1",
					},
					files: [childFile],
				},
				{
					provenance: {
						tool: "edit",
						runId: "run-main",
						kind: "main-run",
						sourceId: "main",
					},
					files: [mainFile],
				},
			],
		});
		expect(reordered.digest).toBe(first.digest);
	});

	it("records per-hunk decisions without changing stable anchors or the source digest", () => {
		const pending = review();
		const anchor = pending.files[1]?.hunks[0]?.anchor as string;
		const accepted = decideChangeReviewHunk(pending, anchor, "accepted");
		expect(pending.files[1]?.hunks[0]?.decision).toBe("pending");
		expect(accepted.files[1]?.hunks[0]).toMatchObject({
			anchor,
			decision: "accepted",
		});
		expect(accepted.digest).toBe(pending.digest);
		expect(() =>
			decideChangeReviewHunk(pending, "missing", "rejected"),
		).toThrow("unknown review hunk");
	});

	it("accepts comments only on added or removed lines", () => {
		const base = review();
		const hunkAnchor = base.files[0]?.hunks[0]?.anchor as string;
		const commented = addChangeReviewComment(base, {
			id: "comment-1",
			createdAt: "2026-09-23T10:01:00.000Z",
			anchor: { hunkAnchor, path: "src/main.ts", side: "new", line: 2 },
			body: " Keep the original casing? ",
		});
		expect(commented.comments[0]).toMatchObject({
			id: "comment-1",
			body: "Keep the original casing?",
			resolved: false,
		});
		expect(() =>
			addChangeReviewComment(base, {
				anchor: { hunkAnchor, path: "src/main.ts", side: "new", line: 1 },
				body: "context line",
			}),
		).toThrow("changed line");
	});

	it("detects stale target snapshots and file contents", () => {
		const base = review();
		expect(validateChangeReviewSnapshot(base, base.snapshot)).toEqual({
			fresh: true,
			reasons: [],
		});
		const stale = {
			headCommit: "def456",
			stateDigest: "dirty",
			fileHashes: { "src/main.ts": "changed" },
		};
		const result = validateChangeReviewSnapshot(base, stale);
		expect(result.fresh).toBe(false);
		expect(result.reasons).toEqual(
			expect.arrayContaining([
				"target HEAD changed after review creation",
				"target working tree or index changed after review creation",
				"reviewed file changed after preview: src/main.ts",
			]),
		);
		expect(() => assertChangeReviewFresh(base, stale)).toThrow(
			"stale change review",
		);
	});

	it("attaches verification evidence to the exact review digest", () => {
		const base = review();
		const verified = attachChangeReviewVerification(base, {
			id: "evidence-1",
			command: "pnpm test",
			status: "passed",
			summary: "42 tests passed",
			recordedAt: "2026-09-23T10:05:00.000Z",
			reviewDigest: base.digest,
		});
		expect(verified.verificationEvidence[0]).toMatchObject({
			id: "evidence-1",
			status: "passed",
			reviewDigest: base.digest,
		});
		expect(() =>
			attachChangeReviewVerification(base, {
				command: "pnpm test",
				status: "passed",
				recordedAt: "2026-09-23T10:05:00.000Z",
				reviewDigest: "stale",
			}),
		).toThrow("stale review");
	});

	it("rejects ambiguous source identities and incomplete child provenance", () => {
		expect(() =>
			createChangeReview({
				snapshot: { headCommit: "a", stateDigest: "b" },
				sources: [
					{
						provenance: {
							sourceId: "child",
							kind: "child-run",
							runId: "run",
						},
						files: [childFile],
					},
				],
			}),
		).toThrow("taskId or worktreePath");
	});
});
