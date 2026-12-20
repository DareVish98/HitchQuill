import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	plainFlattened,
	plainSnippet,
} from "../extension/media/plain-snippet.mjs";

const read = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");

// The orchestration page showed "## Outcome The best …" and "**Not usable**"
// as typed, its Made for you panel stayed on the last chat, and the child's
// details were a bare list ending in a small box.

test("a card's preview is plain text, not markdown", () => {
	assert.equal(
		plainSnippet("## Outcome\nAdded **token** middleware and `roles`."),
		"Outcome: Added token middleware and roles.",
	);
	assert.equal(plainSnippet("- one\n- two\n\n1. three"), "one two three");
	assert.equal(
		plainSnippet("See [the docs](https://x.example/a) now"),
		"See the docs now",
	);
	// Code blocks are not preview material.
	assert.equal(
		plainSnippet("Done.\n```js\nlet a = 1\n```\nNext."),
		"Done. Next.",
	);
	// Words with underscores and arithmetic are left alone.
	assert.equal(
		plainSnippet("snake_case_name and 2 * 3"),
		"snake_case_name and 2 * 3",
	);
	// An old one-line preview already flattened and cut mid-phrase.
	assert.equal(
		plainFlattened("## Verdict **Not usable in production today. At mo…"),
		"Verdict Not usable in production today. At mo…",
	);
	// Cut to length, with an ellipsis.
	assert.match(plainSnippet("word ".repeat(100), 40), /…$/);
});

test("the host sends each child's last report in full, as markdown", () => {
	const multi = read("src/multiChat.ts");
	assert.match(multi, /function lastReport\(session: Session\)/);
	assert.match(multi, /report: lastReport\(session\)/);
	assert.match(multi, /parentReport: parent \? lastReport\(parent\)/);
});

test("the selected child is a card: report rendered, short worktree, taller box", () => {
	const page =
		read("media/orchestration.js") + read("media/orchestration-ui.mjs");
	assert.match(page, /function selectedPanel\(selected, w\)/);
	assert.match(
		page,
		/body\.innerHTML = selected\.report\s*\?\s*renderMarkdown/,
	);
	assert.match(page, /plainFlattened\(child\.report \|\| child\.preview\)/);
	// A worktree path is one short line with the full path on hover.
	assert.match(
		page,
		/shortPath\(selected\.worktreePath\), selected\.worktreePath/,
	);
	// Business keeps its wording: no model, no worktree.
	assert.match(page, /if \(!business && selected\.worktreePath\)/);
	// The note box is tall enough to write in, and Enter sends.
	assert.match(page, /input\.rows = 5/);
	assert.match(page, /event\.key === "Enter" && !event\.shiftKey/);
	assert.match(read("media/orchestration.css"), /min-height: 112px/);
	// The hint says the parent chat is another way in.
	assert.match(page, /open the parent chat and tell it anything/);
});

test("Made for you follows an orchestration's tab, not the last chat", () => {
	const review = read("src/review.ts");
	assert.match(review, /"hitchquill\.orchestration"/);
	const views = read("src/orchestrationView.ts");
	assert.match(views, /onDidChangeViewState/);
	assert.match(views, /this\.actions\.follow\?\.\(folderId\)/);
	const multi = read("src/multiChat.ts");
	assert.match(multi, /private orchestrationReviewSource\(folderId: string\)/);
	// What its parent and every child made, deduplicated, newest first.
	assert.match(multi, /for \(const sessionId of sessionIds\(\)\)/);
	assert.match(multi, /deliverables: \[\.\.\.made\.values\(\)\]\.sort/);
	// Actions go to the chat that made the file, so publishing is that chat's own.
	assert.match(
		multi,
		/this\.orchestrationOwners\.get\(folderId\)\?\.get\(action\.id\)/,
	);
	// Layout events elsewhere do not snap Review back to a chat.
	assert.match(
		multi,
		/input\.viewType\.endsWith\("hitchquill\.orchestration"\)/,
	);
	assert.match(
		multi,
		/this\.activeOrchestration = undefined;\s*this\.markFailureSeen/,
	);
});

test("the orchestrator is told what to do with what you write in its chat", () => {
	const multi = read("src/multiChat.ts");
	// Relay a direction change, start a child for new work, and answer the rest.
	assert.match(multi, /changes what a child should be doing/);
	assert.match(multi, /send that child a ChatTask message right away/);
	assert.match(multi, /tell the user which children you told/);
	assert.match(
		multi,
		/adds new work that no child owns, create a child for it/,
	);
	assert.match(
		multi,
		/for questions, status requests, discussion or thanks, just answer/,
	);
	// Deploy-like steps ask first and wait for what they depend on.
	assert.match(
		multi,
		/deploys, publishes, sends or deletes something outside the workspace: ask the user before creating it/,
	);
	assert.match(
		multi,
		/a step has not started because something it waited for failed/,
	);
});

test("a step that waits for others shows as waiting, after what it follows", () => {
	const multi = read("src/multiChat.ts");
	assert.match(multi, /held: waiting && !blocked/);
	assert.match(multi, /orchestrationAfter/);
	const page =
		read("media/orchestration.js") + read("media/orchestration-ui.mjs");
	assert.match(page, /function orderChildren\(children\)/);
	assert.match(page, /if \(item\.held\) return "Waiting"/);
	assert.match(page, /`Waits for \$\{waitsFor\(child\)\}`/);
	assert.match(page, /selected\.blocked \? "Held back" : "Starts after"/);
});
