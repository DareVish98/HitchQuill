import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { changesLabel } from "../extension/media/multi-chat-ui.mjs";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/chatChanges.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	countUnifiedDiff,
	countTextLines,
	editPreviewTotals,
	EditPreviewLedger,
	parseNumstat,
	WorktreeChangeStats,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("counts added and removed lines inside unified diff hunks", () => {
	const diff = [
		"diff --git a/src/a.ts b/src/a.ts",
		"--- a/src/a.ts",
		"+++ b/src/a.ts",
		"@@ -1,4 +1,5 @@",
		" keep",
		"-old",
		"+new",
		"+added",
		" keep",
		" keep",
		"@@ -20 +21,2 @@",
		"-x",
		"+y",
		"+z",
		"\\ No newline at end of file",
	].join("\n");
	assert.deepEqual(countUnifiedDiff(diff), { added: 4, deleted: 2 });
});

test("a removed '-- comment' or added '++i' line is content, not a header", () => {
	const diff = [
		"--- a/q.sql",
		"+++ b/q.sql",
		"@@ -1,2 +1,2 @@",
		"--- old comment",
		"+++i;",
		" select 1;",
	].join("\n");
	assert.deepEqual(countUnifiedDiff(diff), { added: 1, deleted: 1 });
});

test("new and deleted files, empty input and CRLF diffs", () => {
	assert.deepEqual(countUnifiedDiff(""), { added: 0, deleted: 0 });
	assert.deepEqual(
		countUnifiedDiff(
			"--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,3 @@\n+a\n+b\n+c\n",
		),
		{ added: 3, deleted: 0 },
	);
	assert.deepEqual(
		countUnifiedDiff(
			"--- a/d.ts\r\n+++ /dev/null\r\n@@ -1,2 +0,0 @@\r\n-a\r\n-b\r\n",
		),
		{ added: 0, deleted: 2 },
	);
});

test("edit previews sum per-file diffs, else the combined diff", () => {
	assert.deepEqual(
		editPreviewTotals({
			path: "a.ts",
			diff: "ignored",
			files: [
				{ path: "a.ts", unified: "@@ -1 +1 @@\n-a\n+b\n" },
				{ path: "b.ts", unified: "@@ -0,0 +1,2 @@\n+x\n+y\n" },
			],
		}),
		{ added: 3, deleted: 1, paths: ["a.ts", "b.ts"] },
	);
	assert.deepEqual(
		editPreviewTotals({ path: "c.ts", diff: "@@ -1,2 +1 @@\n-a\n-b\n+c\n" }),
		{ added: 1, deleted: 2, paths: ["c.ts"] },
	);
});

test("the ledger sums a chat's edits once per request and forgets rejections", () => {
	const ledger = new EditPreviewLedger();
	const preview = (requestId, file, unified) => ({
		requestId,
		path: file,
		diff: unified,
	});
	ledger.record("chat", preview("r1", "a.ts", "@@ -1 +1,2 @@\n-a\n+b\n+c\n"));
	ledger.record("chat", preview("r1", "a.ts", "@@ -1 +1,2 @@\n-a\n+b\n+c\n"));
	ledger.record("chat", preview("r2", "a.ts", "@@ -5 +5 @@\n-x\n+y\n"));
	ledger.record("chat", preview("r3", "b.ts", "@@ -0,0 +1 @@\n+n\n"));
	ledger.record("other", preview("r9", "z.ts", "@@ -0,0 +1 @@\n+n\n"));
	assert.deepEqual(ledger.totals("chat"), { added: 4, deleted: 2, files: 2 });
	ledger.forget("chat", "r3");
	assert.deepEqual(ledger.totals("chat"), { added: 3, deleted: 2, files: 1 });
	assert.equal(ledger.totals("missing"), undefined);
});

test("numstat sums lines and counts binary files without lines", () => {
	assert.deepEqual(
		parseNumstat("10\t2\tsrc/a.ts\n-\t-\timg.png\n0\t5\tsrc/b.ts\n\n"),
		{ added: 10, deleted: 7, files: 3 },
	);
	assert.equal(countTextLines("a\nb\n"), 2);
	assert.equal(countTextLines("a\nb"), 2);
	assert.equal(countTextLines(""), 0);
});

test("worktree totals come from git against the base, cached and bounded", async () => {
	const repo = await mkdtemp(path.join(tmpdir(), "hitchquill-changes-"));
	try {
		const git = (...args) =>
			execFileSync("git", args, { cwd: repo, encoding: "utf8" });
		git("init", "-q");
		git("config", "user.email", "t@example.test");
		git("config", "user.name", "Test");
		await writeFile(path.join(repo, "a.txt"), "one\ntwo\nthree\n");
		git("add", ".");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD").trim();
		// A committed change and an uncommitted one both count against base.
		await writeFile(path.join(repo, "a.txt"), "one\n2\nthree\nfour\n");
		git("commit", "-qam", "child");
		await writeFile(path.join(repo, "b.txt"), "new\nfile\n");
		await writeFile(path.join(repo, ".gitignore"), "ignored.txt\n");
		await writeFile(path.join(repo, "ignored.txt"), "x\n");

		let changed = 0;
		let calls = 0;
		const stats = new WorktreeChangeStats(() => changed++, {
			git: async (args, cwd, timeout) => {
				calls += 1;
				return execFileSync("git", args, { cwd, encoding: "utf8", timeout });
			},
		});
		assert.equal(stats.get(repo, base), undefined, "never blocks");
		await stats.idle();
		// a.txt +2 −1, b.txt +2, .gitignore +1.
		assert.deepEqual(stats.get(repo, base), {
			added: 5,
			deleted: 1,
			files: 3,
		});
		assert.equal(changed, 1);
		const before = calls;
		stats.get(repo, base);
		await stats.idle();
		assert.equal(calls, before, "a fresh entry is served from cache");
		stats.invalidate(repo);
		stats.get(repo, base);
		await stats.idle();
		assert.equal(calls, before + 2, "invalidation re-reads once");
		assert.equal(changed, 1, "unchanged totals do not repaint");

		const gone = path.join(repo, "missing-worktree");
		stats.get(gone);
		await stats.idle();
		assert.equal(stats.get(gone), null, "a removed worktree has no changes");
		stats.dispose();
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});

test("worktree refreshes run with bounded concurrency and survive git errors", async () => {
	let running = 0;
	let peak = 0;
	const stats = new WorktreeChangeStats(() => undefined, {
		concurrency: 2,
		git: async (args) => {
			running += 1;
			peak = Math.max(peak, running);
			// The diff fails at once while ls-files is still running: a refresh
			// must not free its slot until both commands have settled.
			const failing = args[0] === "diff-index";
			await new Promise((resolve) => setTimeout(resolve, failing ? 1 : 25));
			running -= 1;
			if (failing) throw new Error("timed out");
			return "";
		},
	});
	const roots = [
		tmpdir(),
		root,
		path.join(root, "apps"),
		path.join(root, "packages"),
		path.join(root, "scripts"),
	];
	for (const dir of roots) stats.get(dir);
	await stats.idle();
	// Each refresh runs two git commands in parallel; two refreshes at most.
	assert.ok(peak <= 4, `peak ${peak}`);
	for (const dir of roots) assert.equal(stats.get(dir), undefined);
	stats.dispose();
});

test("rows and cards describe the totals in words", () => {
	assert.equal(changesLabel(undefined), "");
	assert.equal(changesLabel({ added: 0, deleted: 0, files: 2 }), "");
	assert.equal(
		changesLabel({ added: 1220, deleted: 191, files: 10 }),
		"1,220 lines added, 191 removed in 10 files",
	);
	assert.equal(
		changesLabel({ added: 1, deleted: 0, files: 1 }),
		"1 line added, 0 removed in 1 file",
	);
});

test("the host sends per-chat changes on board items and navigator rows", async () => {
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(host, /changes: this\.chatChanges\(id, session\)/);
	assert.match(host, /this\.editLedger\.record\(sessionId, event\.preview\)/);
	assert.match(host, /this\.editLedger\.forget\(/);
	assert.match(host, /this\.worktreeChanges\.invalidate\(worktree\.root\)/);
	assert.match(host, /worktreeBaseCommit/);
	const board = await readFile(
		new URL("../extension/media/workspace.js", import.meta.url),
		"utf8",
	);
	assert.match(board, /changes\?\.files \|\| item\.editedFiles/);
});
