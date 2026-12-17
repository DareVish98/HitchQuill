import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const load = (path) => {
	const compiled = transformSync(read(path), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code;
	const module = { exports: {} };
	new Function("module", "exports", "require", compiled)(
		module,
		module.exports,
		() => ({}),
	);
	return module.exports;
};

const {
	classifyWorktree,
	matchesWorktreeFilter,
	groupWorktreeOptions,
	shortenPath,
	buildWorktreeOptions,
} = load("../extension/src/workLocation.ts");

test("HitchQuill's own sub-agent, follow-up and orchestration worktrees are automatic", () => {
	for (const branch of [
		"hitchquill/task-call_1LjANk3VBCbkUbIQUl0GrjEN",
		"hitchquill/task-fix-picker-ab12",
		"hitchquill/followup-14750ece-e474",
		"hitchquill/orchestration-12e3bba7-5644",
	])
		assert.equal(
			classifyWorktree({ path: "/r/.hitchquill/worktrees/x", branch }),
			"automatic",
			branch,
		);
});

test("a chat's own worktree named hitchquill/<slug> stays in Yours", () => {
	assert.equal(
		classifyWorktree({
			path: "/r/.hitchquill/worktrees/hii",
			branch: "hitchquill/hii",
		}),
		"yours",
	);
	assert.equal(
		classifyWorktree({
			path: "/r/x",
			branch: "jdoe-PROJ-1657-edit-actions-feedback",
		}),
		"yours",
	);
});

test("a hand-made branch that merely starts with task- is not hidden", () => {
	assert.equal(
		classifyWorktree({ path: "/Users/me/work/api", branch: "task-queue" }),
		"yours",
	);
});

test("Codex and Claude worktrees are grouped by folder or branch prefix", () => {
	assert.equal(
		classifyWorktree({
			path: "/Users/me/.codex/worktrees/4865/hitchquill",
			branch: "feature",
		}),
		"codex",
	);
	assert.equal(
		classifyWorktree({ path: "/p", branch: "codex/mcp-oauth-refresh" }),
		"codex",
	);
	assert.equal(
		classifyWorktree({
			path: "/private/tmp/claude-502/scratch/wt-permissions",
			branch: "claude/stable-mac-permissions",
		}),
		"claude",
	);
	assert.equal(
		classifyWorktree({
			path: "/Users/me/repo/.claude/worktrees/abc",
			branch: "wip",
		}),
		"claude",
	);
});

test("the filter needs every word and looks at branch, label and folder", () => {
	const item = {
		branch: "jdoe-chat-cross-visibility",
		label: "jdoe-chat-cross-visibility",
		path: "/Users/me/src/hitchquill-cross-chat",
	};
	assert.equal(matchesWorktreeFilter(item, ""), true);
	assert.equal(matchesWorktreeFilter(item, "cross chat"), true);
	assert.equal(matchesWorktreeFilter(item, "CROSS hitchquill-cross"), true);
	assert.equal(matchesWorktreeFilter(item, "cross missing"), false);
});

const entries = [
	{ path: "/h/a", branch: "jdoe-one" },
	{ path: "/h/.codex/worktrees/1/t", branch: "codex/two" },
	{ path: "/h/r/.hitchquill/worktrees/t1", branch: "hitchquill/task-call_abc" },
	{ path: "/h/r/.hitchquill/worktrees/t2", branch: "hitchquill/task-call_def" },
	{ path: "/h/bare", bare: true },
];

test("groups come out in a fixed order, with counts that ignore the filter", () => {
	const options = buildWorktreeOptions(entries, [], undefined, undefined, "/h");
	assert.equal(options.length, 4);
	const groups = groupWorktreeOptions(options);
	assert.deepEqual(
		groups.map((g) => [g.group, g.items.length, g.total]),
		[
			["yours", 1, 1],
			["codex", 1, 1],
			["automatic", 2, 2],
		],
	);
	const filtered = groupWorktreeOptions(options, "def");
	assert.deepEqual(
		filtered.map((g) => [g.group, g.items.length, g.total]),
		[["automatic", 1, 2]],
	);
});

test("home folders are shortened to ~ and other paths are left alone", () => {
	assert.equal(shortenPath("/Users/me/src/x", "/Users/me"), "~/src/x");
	assert.equal(shortenPath("/Users/me", "/Users/me"), "~");
	assert.equal(shortenPath("/Users/mellow/x", "/Users/me"), "/Users/mellow/x");
	assert.equal(shortenPath("/private/tmp/x", "/Users/me"), "/private/tmp/x");
	assert.equal(shortenPath("/a/b"), "/a/b");
});

test("a worktree used by another chat is flagged, the current one is not", () => {
	const options = buildWorktreeOptions(
		[
			{ path: "/h/a", branch: "one" },
			{ path: "/h/b", branch: "two" },
		],
		[{ sessionId: "s2", workLocation: { path: "/h/a" } }],
		"s1",
		"/h/b",
		undefined,
		{ chats: new Map([["s2", "Delete Option for Made For You"]]) },
	);
	assert.equal(options[0].inUse, true);
	assert.equal(options[0].inUseBy, "Delete Option for Made For You");
	assert.equal(options[1].inUse, false);
	assert.equal(options[1].current, true);
});

test("the webview filter and group order match the extension's", () => {
	const client = read("../extension/media/chat.js");
	assert.match(
		client,
		/const WL_GROUP_ORDER = \["yours", "codex", "claude", "automatic"\]/,
	);
	assert.match(
		client,
		/words\.every\(\(word\) => haystack\.includes\(word\)\)/,
	);
	// Only "Yours" is open by default, and filtering opens every matching group.
	assert.match(client, /open_groups: new Set\(\["yours"\]\)/);
	assert.match(
		client,
		/const open = filtering \|\| workLocation\.open_groups\.has\(group\)/,
	);
});

test("the shared-checkout warning only renders for a shared choice", () => {
	const client = read("../extension/media/chat.js");
	const warning = /Changes land in your own folder and can collide/;
	assert.equal(client.match(new RegExp(warning, "g"))?.length, 1);
	assert.match(client, /if \(shared\)\s*block\.append\(/);
});

test("a long worktree list scrolls inside a capped dialog", () => {
	const css = read("../extension/media/chat.css");
	const client = read("../extension/media/chat.js");
	const popover = css.match(/\.work-location-popover \{[^}]*\}/)[0];
	assert.match(popover, /max-height: min\(70vh, 420px\)/);
	assert.match(popover, /overflow: hidden/);
	const groups = css.match(/\.work-location-popover \.wl-groups \{[^}]*\}/)[0];
	assert.match(groups, /overflow: auto/);
	assert.match(groups, /min-height: 0/);
	assert.match(client, /const WL_GROUP_ROWS = 8;/);
	assert.match(client, /items\.slice\(0, WL_GROUP_ROWS\)/);
	assert.match(client, /`Show \$\{items\.length - visible\.length\} more`/);
});

test("an in-use worktree with an untitled owner still says it is taken", () => {
	const [option] = buildWorktreeOptions(
		[{ path: "/h/a", branch: "one" }],
		[{ sessionId: "gone", workLocation: { path: "/h/a" } }],
		"s1",
	);
	assert.equal(option.inUseBy, "another chat");
});

test("automatic worktrees read as their task", () => {
	const { automaticWorktreeLabel } = load("../extension/src/workLocation.ts");
	assert.equal(
		automaticWorktreeLabel("hitchquill/task-fix-linker-contract-tests-3f9a"),
		"Fix linker contract tests",
	);
	// Old id-based names, orchestration and follow-up ids have nothing to read.
	for (const branch of [
		"hitchquill/task-call_1LjANk3VBCbkUbIQUl0GrjEN",
		"hitchquill/task-3f9a",
		"hitchquill/orchestration-12e3bba7-5644",
	])
		assert.equal(automaticWorktreeLabel(branch), branch);
	const [row] = buildWorktreeOptions(
		[
			{
				path: "/r/.hitchquill/worktrees/t",
				branch: "hitchquill/task-check-usage-totals-aa01",
			},
		],
		[],
	);
	assert.equal(row.group, "automatic");
	assert.equal(row.label, "Check usage totals");
});

test("the chip and menu use plain text, not pills or glyphs", () => {
	const { chipState } = load("../extension/src/workLocation.ts");
	const client = read("../extension/media/chat.js");
	assert.doesNotMatch(client, /wl-tag/);
	assert.match(client, /"Switch worktree"/);
	assert.match(client, /wlBranchIcon\(\), label/);
	const shared = chipState({ isGit: true, choice: { mode: "shared" } });
	assert.equal(shared.text, "Shared checkout");
	assert.doesNotMatch(shared.text, /⎇|▾/);
});
