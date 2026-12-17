import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chatSource = await readFile(
	new URL("../extension/src/chat.ts", import.meta.url),
	"utf8",
);
const chatClient = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
const chatStyles = await readFile(
	new URL("../extension/media/chat.css", import.meta.url),
	"utf8",
);

const tokens = await readFile(
	new URL("../extension/media/tokens.css", import.meta.url),
	"utf8",
);

test("the review panel gets a live working-tree diff stat that opens changes", () => {
	// The stat moved from the composer to the review panel's Changes tab.
	assert.doesNotMatch(chatSource, /class="change-stats" id="changes"/);
	assert.match(chatSource, /files: trackedFiles \+ untrackedFiles/);
	assert.match(chatSource, /"diff-index",\s*"--numstat",\s*"-M",\s*"HEAD"/);
	assert.match(
		chatSource,
		/"diff-index",\s*"--name-status",\s*"-M",\s*"-z",\s*"HEAD"/,
	);
	assert.match(chatSource, /":\(exclude\)\.hitchquill\/\*\*"/);
	assert.match(chatSource, /ensureHitchQuillGitExclude/);
	assert.match(chatSource, /\.hitchquill\/\\n/);
	assert.match(chatSource, /"ls-files",\s*"--others",\s*"--exclude-standard"/);
	assert.match(chatSource, /untrackedFiles/);
	assert.doesNotMatch(chatSource, /for \(const relativePath of untracked/);
	assert.match(chatSource, /workspaceGitRepository/);
	assert.match(chatSource, /this\.draft\.workspaceRoot/);
	assert.match(chatSource, /request === this\.gitStatsRequest/);
	assert.doesNotMatch(
		chatSource,
		/type: "changeStats",\s*added: 0,\s*deleted: 0,\s*untrackedFiles: 0/,
	);
	// Per-file numbers and status for the "working tree" scope.
	assert.match(chatSource, /this\.workingTreeFiles = files;/);
	assert.match(
		chatSource,
		/files\.push\(\{ path, added: 0, deleted: 0, status: "A" \}\)/,
	);
	// "Review changes" is still one call away for the panel.
	assert.match(
		chatSource,
		/async openAllChanges\(\): Promise<void> \{\s*await this\.openWorkingTreeChanges\(\);/,
	);
	assert.match(chatSource, /message\.type === "openChanges"/);
	assert.match(chatClient, /\{ type: "openChanges" \}/);
	assert.match(chatStyles, /class="diff-added"|\.diff-added/);
	assert.match(
		tokens,
		/--t-added: var\(--vscode-gitDecoration-addedResourceForeground/,
	);
	assert.match(
		tokens,
		/--t-removed: var\(--vscode-gitDecoration-deletedResourceForeground/,
	);
});

test("the chat exposes the review data contract", () => {
	assert.match(chatSource, /export type ReviewSnapshot = \{/);
	assert.match(
		chatSource,
		/export type ReviewScope = "last turn" \| "this chat" \| "working tree";/,
	);
	for (const signature of [
		"reviewSnapshot(): ReviewSnapshot",
		"readonly onDidChangeReview: vscode.Event<void>",
		"setReviewScope(scope: ReviewScope): void",
		"async openFileDiff(path: string): Promise<void>",
		"async openFile(path: string): Promise<void>",
		"openProcess(id: string): void",
	])
		assert.ok(chatSource.includes(signature), signature);
	// Every posted message passes the review observer first.
	assert.match(
		chatSource,
		/private post\(message: unknown\): void \{\s*this\.observeForReview/,
	);
	// Turn change summaries reach the host with their checkpoints.
	assert.match(chatClient, /type: "turnChanges",\s*runId,/);
	assert.match(chatSource, /message\.type === "turnChanges"/);
	// The change summary and Review panel no longer offer git or undo buttons.
	assert.doesNotMatch(chatSource, /beginCommit|commitChanges|pushFromReview/);
	assert.doesNotMatch(chatClient, /run-commit|run-changes-undo|Undo all/);
	assert.match(chatSource, /type: "revealStep", requestId: id/);
	assert.match(chatClient, /function revealStep\(requestId\)/);
	assert.match(
		chatSource,
		/await this\.restoreRunCheckpoints\(\s*message\.checkpointIds,/,
	);
	assert.match(chatSource, /"git\.openChange"/);
});
