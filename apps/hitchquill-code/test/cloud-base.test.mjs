import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const base = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/cloudBase.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

test("the base line names the branch, how far behind it is, and the uncommitted files", () => {
	assert.equal(
		base.describeBase({
			branch: "codex/context-popover-opus-55",
			defaultBranch: "main",
			behindDefault: 427,
			uncommitted: 21,
		}),
		"Starts from codex/context-popover-opus-55, 427 commits behind main, with 21 uncommitted files.",
	);
	// Singular, and nothing said about what is not true.
	assert.equal(
		base.describeBase({
			branch: "feature",
			defaultBranch: "main",
			behindDefault: 1,
			uncommitted: 1,
		}),
		"Starts from feature, 1 commit behind main, with 1 uncommitted file.",
	);
	assert.equal(
		base.describeBase({ branch: "feature", behindDefault: 0, uncommitted: 0 }),
		"Starts from feature.",
	);
	assert.equal(base.describeBase({}), "Starts from your current work.");
});

test("a branch is called out only when it is far behind", () => {
	assert.equal(base.FAR_BEHIND_COMMITS, 50);
	assert.equal(base.isFarBehind({ behindDefault: 49 }), false);
	assert.equal(base.isFarBehind({ behindDefault: 50 }), true);
	assert.equal(base.isFarBehind({ behindDefault: 427 }), true);
	assert.equal(base.isFarBehind({}), false);
});

test("a far-behind branch leads the banner; the card gets the base line from git", () => {
	const host = read("../extension/src/chat.ts");
	const chat = read("../extension/media/chat.js");
	const cloud = read("../extension/src/cloudTasks.ts");
	// Banner: warning kind and the heads-up in the headline, not under Details.
	assert.match(
		host,
		/result\.base && isFarBehind\(result\.base\)\s*\?\s*` Heads up:/,
	);
	assert.match(
		host,
		/kind: result\.base && isFarBehind\(result\.base\) \? "warning" : "info"/,
	);
	// What the task started from is reported by the service.
	assert.match(cloud, /uncommitted: snapshot\.included/);
	// The suggestion's card asks git, and shows the answer.
	assert.match(
		host,
		/loose\.type === "cloud_task_proposal"[\s\S]{0,160}postCloudProposalBase/,
	);
	assert.match(host, /"hitchquill\.cloudTask\.describeBase"/);
	assert.match(chat, /data\.type === "cloudProposalBase"/);
	assert.match(chat, /cloud-base-far/);
});

test("a far-behind branch is offered three ways to start, only the third of which changes the checkout", () => {
	const options = base.baseChoices({
		branch: "codex/context-popover-opus-55",
		defaultBranch: "main",
		behindDefault: 447,
		uncommitted: 21,
	});
	assert.deepEqual(
		options.map((option) => option.value),
		["main", "branch", "rebased"],
	);
	const [main, branch, rebased] = options;
	assert.equal(main.label, "Start from main (a fresh branch)");
	assert.match(
		main.description,
		/without codex\/context-popover-opus-55's work or your uncommitted files/,
	);
	assert.match(main.description, /merge request goes into main/);
	assert.equal(branch.label, "This branch, as it is now");
	assert.match(
		branch.description,
		/codex\/context-popover-opus-55, 447 commits behind main and 21 uncommitted files\. Its merge request goes into codex\/context-popover-opus-55/,
	);
	assert.equal(rebased.label, "This branch, updated from main first");
	assert.match(
		rebased.description,
		/This chat's branch is rebased onto main first/,
	);
	assert.match(rebased.description, /old branch is kept as a backup ref/);
	assert.match(rebased.description, /changing nothing, if it conflicts/);
	// Without the optional facts it still reads.
	const bare = base.baseChoices({});
	assert.equal(bare[0].label, "Start from main (a fresh branch)");
	assert.match(bare[1].description, /^this branch\./);
});

test("the question is asked only for a far-behind branch, before anything is signed in or pushed", () => {
	const cloud = read("../extension/src/cloudTasks.ts");
	const host = read("../extension/src/chat.ts");
	// Asked when the choice was not made already, and only for a far-behind branch;
	// before the sign-in that opens a browser.
	const ask = cloud.indexOf("if (local && !args.base) {");
	const signIn = cloud.indexOf("signInToDatabricks({");
	assert.ok(ask > 0 && ask < signIn, "the question comes before the sign-in");
	assert.match(
		cloud,
		/isFarBehind\(\{ behindDefault: early\.behindDefault \}\)/,
	);
	assert.match(
		cloud,
		/if \(!picked\)\s*return \{\s*ok: false,\s*cancelled: true,/,
	);
	// main: no snapshot, the default branch's commit, a cloud/<task> branch, the MR into main.
	assert.match(
		cloud,
		/remoteBranchCommit\(\s*folder,\s*`origin\/\$\{info\.defaultBranch\}`/,
	);
	assert.match(
		cloud,
		/currentBranch: baseChoice === "main" \? undefined : info\.branch/,
	);
	assert.match(
		cloud,
		/baseChoice === "main"\s*\? info\.defaultBranch\s*: baseChoice === "rebased"\s*\? snapshot\.branch/,
	);
	// rebased: the chat's own branch is rebased onto origin/<default> before the snapshot.
	assert.match(
		cloud,
		/rebaseCheckout\(folder, `origin\/\$\{info\.defaultBranch\}`\)/,
	);
	// A conflict or a refusal starts nothing; uncommitted changes that collide are reported.
	assert.match(cloud, /rebase\.stashConflicts\.length > 0/);
	assert.doesNotMatch(cloud, /rebaseOnto/);
	// A dismissed question is not an error, and the typed /cloud line gets an outcome.
	assert.match(host, /!result\.ok && result\.cancelled/);
	assert.match(host, /recordCloud\("notice", "Cloud task not started\."\)/);
});
