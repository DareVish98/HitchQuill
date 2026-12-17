import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { numberedDiffLines } from "../extension/media/chat-ui.mjs";

const chatClient = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
const chatStyles = await readFile(
	new URL("../extension/media/chat.css", import.meta.url),
	"utf8",
);

test("edit cards summarize changes and absorb their matching checkpoint", () => {
	assert.match(chatClient, /function diffStats\(files\)/);
	assert.match(chatClient, /className = "diff-summary"/);
	assert.match(chatClient, /function attachCheckpoint\(record, checkpoint\)/);
	assert.match(
		chatClient,
		/samePaths\(record\.paths \|\| \[\], checkpointPaths\)/,
	);
	assert.match(chatClient, /if \(matchingDiff && attachCheckpoint/);
	assert.match(chatStyles, /\.diff-checkpoint/);
	assert.match(chatStyles, /\.diff-line-hunk/);
	assert.match(chatClient, /highlightCode\(line\.text, language\)\.html/);
	assert.match(chatClient, /className = "diff-marker"/);
	assert.match(
		chatClient,
		/className = `diff-line-number diff-line-number-\$\{side\}`/,
	);
	assert.match(
		chatStyles,
		/grid-template-columns: 6ch 6ch 18px minmax\(0, 1fr\)/,
	);
	// Red and green, not the theme's own (blue-violet) "added" colour.
	assert.match(
		chatStyles,
		/\.diff-line-add \{[^}]*background: var\(--t-diff-add-bg\)/,
	);
	assert.match(
		chatStyles,
		/\.diff-line-del \{[^}]*background: var\(--t-diff-del-bg\)/,
	);
	assert.match(
		chatStyles,
		/\.diff-line-add \.diff-marker \{\s*color: var\(--t-diff-add-text\)/,
	);
	assert.match(
		chatStyles,
		/\.diff-line-context \{\s*color: var\(--vscode-editor-foreground/,
	);
	assert.match(chatClient, /className = "diff-file-section"/);
	assert.match(chatClient, /className = "diff-file-name"/);
	assert.match(chatClient, /expand a file to review/);
	assert.match(chatStyles, /max-height: min\(380px, 45vh\)/);
	assert.match(chatStyles, /\.diff-file-section\[open\]/);
});

test("unified diff gutters track both sides across separate hunks", () => {
	const lines = numberedDiffLines(
		[
			"--- a/example.py",
			"+++ b/example.py",
			"@@ -2,3 +2,4 @@",
			" context",
			"-removed",
			"+added",
			"+another",
			" trailing",
			"@@ -20 +21,2 @@",
			"-old",
			"+new",
			"+newer",
			"\\ No newline at end of file",
		].join("\n"),
	);
	assert.deepEqual(
		lines.map(({ kind, oldLine, newLine }) => [kind, oldLine, newLine]),
		[
			["hunk", null, null],
			["context", 2, 2],
			["del", 3, null],
			["add", null, 3],
			["add", null, 4],
			["context", 4, 5],
			["hunk", null, null],
			["del", 20, null],
			["add", null, 21],
			["add", null, 22],
			["meta", null, null],
		],
	);
});

test("completed edit runs end with a compact Codex-style change summary", () => {
	assert.match(chatClient, /function renderRunChanges\(runId\)/);
	assert.match(chatClient, /Edited \$\{files\.length\} file/);
	assert.match(chatClient, /type: "restoreCheckpoints"/);
	assert.match(chatClient, /type: "openChanges"/);
	assert.match(chatClient, /type: "openFileChange",\s*path: file\.path/);
	assert.match(
		chatClient,
		/line: firstChange\?\.newLine \|\| firstChange\?\.oldLine \|\| 1/,
	);
	// A file opens its diff under it, in the chat; there is no hover card.
	assert.match(chatClient, /className = "run-changes-detail"/);
	assert.match(chatClient, /row\.setAttribute\("aria-expanded", "false"\)/);
	assert.doesNotMatch(chatClient, /run-changes-preview/);
	assert.match(chatClient, /"Review changes"/);
	assert.match(chatClient, /Show \$\{files\.length - 3\} more file/);
	assert.match(chatStyles, /\.run-changes-header/);
	assert.match(chatStyles, /\.run-changes-file-stats/);
	assert.doesNotMatch(chatStyles, /run-changes-preview/);
});
