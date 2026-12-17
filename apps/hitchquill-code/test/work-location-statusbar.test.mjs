import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const compiled = transformSync(read("../extension/src/workLocation.ts"), {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("module", "exports", compiled)(module, module.exports);
const {
	VersionGate,
	branchPill,
	branchStatusBarModel,
	collectBranchStatus,
	discardWarning,
	formatStatusBarText,
	launcherWorkLocation,
	parseAheadBehind,
	worktreeMenuItems,
} = module.exports;

const location = {
	mode: "new",
	path: "/repo/.hitchquill/worktrees/foo",
	branch: "hitchquill/foo",
	baseRef: "main",
	baseCommit: "0123456789abcdef",
};

test("status bar text shows branch, ahead/behind and dirty marker", () => {
	assert.equal(
		formatStatusBarText(
			"hitchquill/foo",
			{ ahead: 2, behind: 0, dirty: true },
			false,
		),
		"$(git-branch) hitchquill/foo  2↑ 0↓ *",
	);
	assert.equal(
		formatStatusBarText("hitchquill/foo", undefined, false),
		"$(git-branch) hitchquill/foo",
	);
	assert.equal(
		formatStatusBarText("main", { dirty: false }, true),
		"$(git-branch) main  (shared)",
	);
});

test("ahead/behind parses rev-list left-right output", () => {
	assert.deepEqual(parseAheadBehind("1\t3\n"), { ahead: 3, behind: 1 });
	assert.deepEqual(parseAheadBehind(""), { ahead: 0, behind: 0 });
});

test("status model carries worktree path, base and shared warning", () => {
	const model = branchStatusBarModel(location, { ahead: 1, behind: 0 });
	assert.match(model.tooltip, /Worktree: \/repo\/\.hitchquill\/worktrees\/foo/);
	assert.match(model.tooltip, /Base: main @ 01234567/);
	assert.equal(model.shared, false);
	const shared = branchStatusBarModel({ ...location, mode: "shared" }, {});
	assert.equal(shared.shared, true);
	assert.match(shared.text, /\(shared\)/);
});

test("branch status tolerates a missing upstream", async () => {
	const status = await collectBranchStatus(async (args) => {
		if (args[0] === "rev-list") throw new Error("no upstream");
		return " M file.ts\n";
	});
	assert.deepEqual(status, { dirty: true });
	const failing = await collectBranchStatus(async () => {
		throw new Error("git missing");
	});
	assert.deepEqual(failing, {});
	const clean = await collectBranchStatus(async (args) =>
		args[0] === "rev-list" ? "0\t2\n" : "",
	);
	assert.deepEqual(clean, { ahead: 2, behind: 0, dirty: false });
});

test("version gate marks earlier polls stale", () => {
	const gate = new VersionGate();
	const first = gate.next();
	assert.equal(gate.isCurrent(first), true);
	const second = gate.next();
	assert.equal(gate.isCurrent(first), false);
	assert.equal(gate.isCurrent(second), true);
});

test("sidebar pill is blue for own worktrees, amber when shared, absent without a location", () => {
	assert.deepEqual(branchPill({ mode: "new", branch: "hitchquill/foo" }), {
		label: "hitchquill/foo",
		tone: "blue",
	});
	assert.equal(branchPill({ mode: "existing", branch: "x" }).tone, "blue");
	assert.equal(branchPill({ mode: "shared", branch: "main" }).tone, "amber");
	assert.equal(branchPill(undefined), undefined);
	assert.equal(launcherWorkLocation(null), undefined);
	assert.deepEqual(launcherWorkLocation(location), {
		branch: "hitchquill/foo",
		mode: "new",
	});
});

test("worktree menu disables switch/rename/discard during a run and limits rename/discard to new worktrees", () => {
	const idle = worktreeMenuItems({ mode: "new" }, false);
	assert.deepEqual(
		idle.map((item) => item.action),
		["switch", "review", "open", "rename", "discard"],
	);
	assert.ok(idle.every((item) => !item.disabled));
	const running = worktreeMenuItems({ mode: "new" }, true);
	assert.deepEqual(
		running.filter((item) => item.disabled).map((item) => item.action),
		["switch", "rename", "discard"],
	);
	assert.ok(running.find((item) => item.action === "switch").description);
	assert.deepEqual(
		worktreeMenuItems({ mode: "shared" }, false).map((item) => item.action),
		["switch", "review", "open"],
	);
	assert.match(discardWarning("hitchquill/foo", true), /UNCOMMITTED/);
	assert.doesNotMatch(discardWarning("hitchquill/foo", false), /UNCOMMITTED/);
});

test("launcher, manifest and extension wire the branch UI", () => {
	const launcher = read("../extension/media/launcher.js");
	const css = read("../extension/media/launcher.css");
	assert.match(launcher, /branch-pill-\$\{shared \? "amber" : "blue"\}/);
	assert.match(launcher, /if \(branch\) copy\.append\(branch\)/);
	assert.match(css, /\.branch-pill-blue/);
	assert.match(css, /\.branch-pill-amber/);
	const manifest = JSON.parse(read("../extension/package.json"));
	assert.ok(
		manifest.contributes.commands.some(
			(item) => item.command === "hitchquill.chat.worktreeMenu",
		),
	);
	assert.match(
		read("../extension/src/extension.ts"),
		/hitchquill\.chat\.worktreeMenu/,
	);
	assert.match(
		read("../extension/src/multiChat.ts"),
		/branchItem\.command = "hitchquill\.chat\.worktreeMenu"/,
	);
});
