import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const review = await readFile(
	new URL("../extension/media/review.js", import.meta.url),
	"utf8",
);
const css = await readFile(
	new URL("../extension/media/review.css", import.meta.url),
	"utf8",
);

test("Files groups changed, read and scratch files, once each", () => {
	assert.match(review, /fileGroup\(\s*"Changed"/);
	// What the agent only looked at is kept, folded away.
	assert.match(review, /fileGroup\(\s*"Looked at"/);
	assert.match(review, /"Looked at",[\s\S]{0,120}collapsed: true/);
	assert.match(review, /"Scratch and tool output"[\s\S]{0,40}collapsed: true/);
	// A file touched twice is listed once, as the strongest thing done to it.
	assert.match(review, /earlier\.reason === "read" && file\.reason !== "read"/);
	assert.match(review, /\\\.hitchquill\\\/\|\^\\\/tmp\\\//);
	// The path's end stays visible; the whole path is in the tooltip.
	assert.match(css, /\.rv-entry-dir[^}]*direction: rtl/);
	assert.match(review, /: `Open \$\{file\.path\}`/);
});

test("Terminal shows one line per command with its state, expandable", () => {
	assert.match(review, /function processState\(status\)/);
	assert.match(review, /function commandTitle\(label\)/);
	assert.match(review, /\(\?:bash\|sh\|zsh\)/);
	assert.match(review, /\["Running", running\]/);
	assert.match(review, /"Open output"/);
	assert.match(review, /"Copy command"/);
	assert.match(review, /aria-expanded/);
});

test("Files lists only files that still exist", async () => {
	const chat = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		chat,
		/files: \[\.\.\.this\.reviewFiles\]\s+\.filter\(\(\[path\]\) => existsSync\(this\.deliverablePath\(path\)\)\)/,
	);
});

test("Changes opens a file's diff under it; Files sends a changed file there", () => {
	// The row toggles its diff in place, with the status, counts and a bar.
	assert.match(review, /function diffBlock\(file\)/);
	assert.match(review, /openPath = selected \? null : file\.path/);
	assert.match(review, /function changeBar\(file\)/);
	assert.match(review, /renderDiff\(file, wide \? diffMode : "unified"\)/);
	// A change the chat did not record says so and offers the editor's diff.
	assert.match(review, /so it can't be shown here/);
	// In Files a changed file goes to its diff in Changes; others just open.
	assert.match(review, /openPath = file\.path;\s*selectTab\("changes"\)/);
	// Side by side only when the panel is wide enough to read it.
	assert.match(review, /SPLIT_MIN_WIDTH = 560/);
});

test("diffs are red and green in every theme, in the panel and the chat", async () => {
	const tokens = await readFile(
		new URL("../extension/media/tokens.css", import.meta.url),
		"utf8",
	);
	const diffCss = await readFile(
		new URL("../extension/media/diff-render.css", import.meta.url),
		"utf8",
	);
	assert.match(tokens, /--t-diff-add: #3fb950/);
	assert.match(tokens, /--t-diff-del: #f85149/);
	assert.match(tokens, /body\.vscode-light[\s\S]*--t-diff-add: #1a7f37/);
	assert.match(diffCss, /\.dv-add \{[^}]*var\(--t-diff-add-bg\)/);
	assert.match(diffCss, /\.dv-del \{[^}]*var\(--t-diff-del-bg\)/);
	assert.match(css, /\.rv-add \{\s*color: var\(--t-diff-add-text\)/);
});

test("the chat's Review changes lands on the Changes tab, and Branch/Ship is one block", async () => {
	const src = (name) =>
		readFile(new URL(`../extension/src/${name}`, import.meta.url), "utf8");
	const [chat, ext, host] = await Promise.all([
		src("chat.ts"),
		src("extension.ts"),
		src("review.ts"),
	]);
	// The button runs one command; the panel is opened (even after a close) and
	// told which tab to show, optionally with one file's diff open.
	// The chat's own button opens the Changes tab (see changes-tab.test.mjs); the
	// panel's show command stays for the panel's own use.
	assert.match(ext, /command\("hitchquill\.reviewChanges"/);
	assert.match(
		host,
		/async show\(\s*tab: "changes" \| "files" \| "plan",\s*path\?: string,?\s*\)/,
	);
	assert.match(host, /postMessage\(\{ type: "show", tab, path \}\)/);
	assert.match(review, /data\?\.type === "show"/);
	assert.match(
		review,
		/openPath = typeof data\.path === "string" \? data\.path : undefined/,
	);
	// Branch and Ship are one quiet block, not two boxes.
	assert.match(review, /function shipStrip\(snapshot\)/);
	assert.doesNotMatch(review, /function branchBox|function shipBox/);
	assert.match(review, /Committed and pushed/);
	// All five tabs fit on a row at a narrow panel width.
	assert.match(css, /\.rv-tabs \{\s*display: flex;\s*gap: 1px;/);
	assert.match(css, /\.rv-tab \{[^}]*padding: 3px 7px/);
});
