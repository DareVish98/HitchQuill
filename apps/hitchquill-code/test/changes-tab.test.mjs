import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [host, page, css, shared, chat, ext] = await Promise.all([
	read("../extension/src/changesView.ts"),
	read("../extension/media/changes.js"),
	read("../extension/media/changes.css"),
	read("../extension/media/diff-render.css"),
	read("../extension/src/chat.ts"),
	read("../extension/src/extension.ts"),
]);

test("Review changes opens a tab of its own, one per chat", () => {
	// The chat hands the tab its snapshot (with the diffs it recorded) and the
	// actions to open a file or its diff, so it works wherever the files live.
	assert.match(chat, /executeCommand\(\s*"hitchquill\.openChangesTab"/);
	assert.match(chat, /snapshot: \(\) => this\.reviewSnapshot\(\)/);
	assert.match(
		chat,
		/openDiff: \(path: string\) => this\.openFileDiff\(path\)/,
	);
	assert.match(ext, /command\(\s*"hitchquill\.openChangesTab"/);
	assert.match(ext, /new ChangesTabs\(extensionContext\.extensionUri\)/);
	assert.match(host, /static readonly viewType = "hitchquill\.changes"/);
	// A second click brings the same chat's tab forward instead of opening another.
	assert.match(host, /this\.tabs\.get\(source\.key\)/);
	assert.match(host, /existing\.panel\.reveal/);
	// The old editor-diff route is only the fallback.
	assert.match(chat, /catch \{\s*await this\.openWorkingTreeChanges\(\);/);
});

test("the tab keeps in step with the chat and answers the page's actions", () => {
	assert.match(
		host,
		/source\.onDidChange\?\.\(\(\) => this\.schedule\(source\.key\)\)/,
	);
	assert.match(host, /message\.type === "openFile" && path/);
	assert.match(host, /message\.type === "openDiff" && path/);
	assert.match(host, /current\.setScope\(message\.scope as ReviewScope\)/);
	assert.match(host, /type: "focus", path/);
});

test("the page shows every file's diff with a file list, split or unified, and a Viewed tick", () => {
	assert.match(page, /import \{ renderDiff \} from "\.\/diff-render\.mjs"/);
	assert.match(page, /function fileCard\(file\)/);
	assert.match(page, /renderDiff\(file, layout\(\)\)/);
	// Marked viewed or collapsed files fold, and the choice survives a reload.
	assert.match(
		page,
		/folded\.has\(file\.path\) \|\| viewed\.has\(file\.path\)/,
	);
	assert.match(
		page,
		/vscode\.setState\(\{\s*mode,\s*viewed: \[\.\.\.viewed\],\s*folded: \[\.\.\.folded\],/,
	);
	assert.match(page, /"Collapse all"/);
	assert.match(page, /viewed`/);
	// Split is the default only where there is room for two columns.
	assert.match(page, /SPLIT_MIN_WIDTH = 900/);
	// A change the chat did not record says so and offers the editor's diff.
	assert.match(page, /so it can't be shown here/);
	// File headers stay in view while their diff scrolls.
	assert.match(css, /\.ch-card-head \{[^}]*position: sticky/);
	assert.match(css, /\.ch-side \{[^}]*position: sticky/);
	assert.match(css, /\.ch-card \.dv \{[^}]*max-height: none/);
});

test("the diff styles are shared by the panel and the tab, and read red and green", () => {
	assert.match(host, /diff-render\.css/);
	assert.match(shared, /\.dv-add \{[^}]*var\(--t-diff-add-bg\)/);
	assert.match(shared, /\.dv-del \{[^}]*var\(--t-diff-del-bg\)/);
	// Split halves are equal and wrap, so neither side is pushed out of view.
	assert.match(
		shared,
		/\.dv-split \.dv-body \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\)/,
	);
	assert.match(css, /\.ch-add \{\s*color: var\(--t-diff-add-text\)/);
});

test("the file list is a folder tree: folders first, single-child folders joined, files by name", async () => {
	const { runInNewContext } = await import("node:vm");
	const from = page.indexOf("/** A path as folder names");
	const to = page.indexOf("function anchor(path)");
	assert.ok(from > 0 && to > from);
	const buildTree = runInNewContext(`${page.slice(from, to)}\nbuildTree`, {});
	const paths = [
		"apps/hitchquill-code/extension/src/rpc.ts",
		"apps/hitchquill-code/extension/src/extension.ts",
		"apps/hitchquill-code/extension/config.json",
		"apps/hitchquill-code/test/default-config.test.mjs",
		"apps/agent-daemon/src/server.ts",
		"README.md",
	];
	// Built in another context: compare plain data, not its array objects.
	const plain = (value) => JSON.parse(JSON.stringify(value));
	const tree = plain(buildTree(paths.map((path) => ({ path }))));
	// A file at the top level sits beside the folders, after them.
	assert.deepEqual(
		tree.files.map((entry) => entry.name),
		["README.md"],
	);
	// "apps" holds only folders and joins nothing, since it has two: it stays.
	assert.deepEqual(
		tree.dirs.map((dir) => dir.name),
		["apps"],
	);
	const apps = tree.dirs[0];
	assert.deepEqual(
		apps.dirs.map((dir) => `${dir.name} @ ${dir.path}`),
		[
			"agent-daemon/src @ apps/agent-daemon/src",
			"hitchquill-code @ apps/hitchquill-code",
		],
	);
	const hitchquill = apps.dirs[1];
	assert.deepEqual(
		hitchquill.dirs.map((dir) => dir.name),
		["extension", "test"],
	);
	const extension = hitchquill.dirs[0];
	assert.deepEqual(
		extension.files.map((entry) => entry.name),
		["config.json"],
	);
	assert.deepEqual(
		extension.dirs[0].files.map((entry) => entry.name),
		["extension.ts", "rpc.ts"],
	);
	// Windows separators group the same way.
	const win = plain(
		buildTree([{ path: "a\\b\\x.ts" }, { path: "a\\b\\y.ts" }]),
	);
	assert.equal(win.dirs[0].name, "a/b");
	assert.equal(win.dirs[0].files.length, 2);
});

test("folders open and close, and the choice survives a reload", () => {
	assert.match(page, /closedDirs/);
	assert.match(page, /closedDirs: \[\.\.\.closedDirs\]/);
	assert.match(page, /row\.setAttribute\("aria-expanded", String\(open\)\)/);
	assert.match(page, /setAttribute\("role", "tree"\)/);
	// Jumping to a file inside a closed folder opens the folders above it.
	assert.match(page, /where\.startsWith\(`\$\{dir\}\/`\)/);
	assert.match(css, /\.ch-dir-link \{/);
	assert.match(css, /calc\(6px \+ var\(--depth, 0\) \* 14px\)/);
});
