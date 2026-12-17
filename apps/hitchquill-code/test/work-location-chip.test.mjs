import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const load = (path, requires = {}) => {
	const compiled = transformSync(read(path), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code;
	const module = { exports: {} };
	new Function("module", "exports", "require", compiled)(
		module,
		module.exports,
		(id) => requires[id] ?? {},
	);
	return module.exports;
};

const workLocation = load("../extension/src/workLocation.ts");
const { promptLocationOptions, isWorktreeNameError, isWorktreeInUseError } =
	load("../extension/src/workLocationPicker.ts", {
		"./workLocation": workLocation,
	});

const settings = { worktreeDefault: "new", branchPrefix: "hitchquill/" };

test("a new-worktree choice forwards name and base ref with the settings", () => {
	assert.deepEqual(
		promptLocationOptions(
			{ mode: "new", worktreeName: "fix-login", baseRef: "origin/main" },
			settings,
			false,
		),
		{
			branchPrefix: "hitchquill/",
			worktreeDefault: "new",
			mode: "new",
			baseRef: "origin/main",
			worktreeName: "fix-login",
		},
	);
});

test("no choice falls back to the settings only", () => {
	assert.deepEqual(promptLocationOptions(undefined, settings, false), {
		branchPrefix: "hitchquill/",
		worktreeDefault: "new",
	});
});

test("a shared choice sends mode shared", () => {
	assert.equal(
		promptLocationOptions({ mode: "shared" }, settings, false).mode,
		"shared",
	);
});

test("a pre-send existing worktree rides along as mode existing", () => {
	const options = promptLocationOptions(
		{
			mode: "existing",
			existingPath: "/repo/wt/a",
			existingBranch: "feature/a",
		},
		settings,
		false,
	);
	assert.equal(options.mode, "existing");
	assert.equal(options.worktreeName, "/repo/wt/a");
});

test("an existing choice is ignored once the chat already has a location", () => {
	const options = promptLocationOptions(
		{ mode: "existing", existingPath: "/repo/wt/a", existingBranch: "a" },
		settings,
		true,
	);
	assert.equal(options.mode, undefined);
	assert.equal(options.worktreeName, undefined);
});

test("overlong existing paths fall back to the branch name", () => {
	const options = promptLocationOptions(
		{
			mode: "existing",
			existingPath: `/${"a".repeat(250)}`,
			existingBranch: "feature/a",
		},
		settings,
		false,
	);
	assert.equal(options.worktreeName, "feature/a");
});

test("daemon error classification for inline name errors and takeover", () => {
	assert.equal(isWorktreeNameError("Invalid worktree name"), true);
	assert.equal(isWorktreeNameError("branch already exists"), true);
	assert.equal(isWorktreeNameError("network down"), false);
	assert.equal(
		isWorktreeInUseError("Worktree is in use by another active chat"),
		true,
	);
	assert.equal(isWorktreeInUseError("something else"), false);
});

test("the popover and chip are wired between extension and webview", () => {
	const chat = read("../extension/src/chat.ts");
	const js = read("../extension/media/chat.js");
	for (const type of [
		"workLocationPicker",
		"workLocationChoose",
		"workLocationRename",
		"workLocationSwitch",
	]) {
		assert.match(chat, new RegExp(`"${type}"`), `chat.ts handles ${type}`);
		assert.match(js, new RegExp(`${type}`), `chat.js uses ${type}`);
	}
	assert.match(js, /aria-expanded/);
	assert.match(js, /Escape/);
	assert.match(chat, /hitchquill\.chat/);
});

test("automatic isolation remains an agent decision after choosing the picker option", () => {
	assert.deepEqual(
		promptLocationOptions(
			{ mode: "new", baseRef: "origin/main" },
			{ worktreeDefault: "shared", branchPrefix: "hitchquill/" },
			false,
		),
		{
			branchPrefix: "hitchquill/",
			worktreeDefault: "new",
			baseRef: "origin/main",
		},
	);
});
