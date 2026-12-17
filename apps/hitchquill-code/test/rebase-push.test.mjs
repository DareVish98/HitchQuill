import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	explainRebasePushFailure,
	readRebasePushDetails,
	rebasePushDetail,
	rebasePushQuestion,
	rebasePushSuccess,
} from "../extension/src/rebasePush.ts";

const details = {
	branch: "jdoe-review-mr-sweep",
	remote: "origin",
	onto: "origin/master",
	expectedRemote: "9be5669de1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	commits: 2,
};

test("the dialog names the branch, the base and what protects the remote", () => {
	assert.equal(
		rebasePushQuestion(details),
		"Rebase jdoe-review-mr-sweep onto origin/master and force-push?",
	);
	const body = rebasePushDetail(details);
	assert.match(body, /2 commits get new hashes/);
	assert.match(body, /still at 9be5669de1/);
	assert.match(body, /nothing is overwritten/);
	assert.match(body, /backup ref/);
	assert.match(rebasePushDetail({ ...details, commits: 1 }), /1 commit get/);
});

test("proposal details are read defensively", () => {
	assert.deepEqual(readRebasePushDetails({ ...details }), details);
	assert.equal(readRebasePushDetails({ branch: "x" }), undefined);
	assert.equal(readRebasePushDetails({ ...details, commits: "2" }), undefined);
});

test("success says what happened, including the nothing-to-do case", () => {
	assert.equal(
		rebasePushSuccess({
			changed: true,
			branch: "feat",
			commit: "abcdef0123456",
		}),
		"Rebased and pushed feat (now abcdef0123).",
	);
	assert.match(
		rebasePushSuccess({ changed: false, branch: "feat" }),
		/nothing was pushed/,
	);
});

test("failures are explained in plain words and keep the backup ref", () => {
	const refused = explainRebasePushFailure(
		new Error(
			"feat was rebased locally but the push was refused, so origin is unchanged (x). Previous head abc is kept at refs/hitchquill/rebase-backup/11111111-2222-3333-4444-555555555555: rejected",
		),
	);
	assert.match(refused.message, /nothing on the remote changed/);
	assert.equal(
		refused.backupRef,
		"refs/hitchquill/rebase-backup/11111111-2222-3333-4444-555555555555",
	);
	assert.match(
		explainRebasePushFailure(
			new Error(
				"rebase onto origin/main failed and was aborted; feat is unchanged: x",
			),
		).message,
		/exactly as it was/,
	);
	assert.match(
		explainRebasePushFailure(
			new Error("stale Git proposal: workspace or index changed"),
		).message,
		/Run Rebase and push again/,
	);
	assert.equal(
		explainRebasePushFailure(new Error("git rev-parse failed: bad revision"))
			.message,
		"bad revision",
	);
});

test("the command is contributed and goes through proposal, confirmation, execute", async () => {
	const manifest = JSON.parse(
		await readFile(
			new URL("../extension/package.json", import.meta.url),
			"utf8",
		),
	);
	assert.ok(
		manifest.contributes.commands.some(
			(c) => c.command === "hitchquill.rebaseAndPushBranch",
		),
	);
	const extension = await readFile(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	const rpc = await readFile(
		new URL("../extension/src/rpc.ts", import.meta.url),
		"utf8",
	);
	assert.match(extension, /prepareGitRebasePush/);
	assert.match(rpc, /this\.client\.prepareGitRebasePush\(/);
});
