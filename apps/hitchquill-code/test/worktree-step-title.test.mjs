import assert from "node:assert/strict";
import test from "node:test";
import { worktreeStepTitle } from "../extension/media/chat-ui.mjs";

const result = (fields) =>
	JSON.stringify({ workspaceRoot: "/r/.hitchquill/worktrees/x", ...fields });

test("a worktree step is titled from what HitchQuill did, not what was asked", () => {
	assert.deepEqual(
		worktreeStepTitle(result({ outcome: "created", branch: "hitchquill/a" })),
		{
			verb: "Created worktree",
			code: "hitchquill/a",
		},
	);
	assert.equal(
		worktreeStepTitle(result({ outcome: "switched", branch: "b" })).verb,
		"Switched to worktree",
	);
	assert.equal(
		worktreeStepTitle(result({ outcome: "kept", branch: "c" })).verb,
		"Kept worktree",
	);
	// Results from before outcomes existed still read sensibly.
	assert.equal(
		worktreeStepTitle(result({ branch: "d" })).verb,
		"Using worktree",
	);
});

test("a failure or a plain-folder note keeps the original title", () => {
	assert.equal(
		worktreeStepTitle("Tool failed: belongs to another repository"),
		undefined,
	);
	assert.equal(
		worktreeStepTitle(
			"This workspace is not a committed Git repository; use its existing folder.",
		),
		undefined,
	);
	assert.equal(worktreeStepTitle("{}"), undefined);
});
