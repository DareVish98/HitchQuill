import assert from "node:assert/strict";
import test from "node:test";
import { nextStickToBottom } from "../extension/media/chat-ui.mjs";

test("scrolling up leaves the bottom even while auto-scroll is in flight", () => {
	assert.equal(
		nextStickToBottom({
			stick: true,
			movedUp: true,
			nearBottom: false,
			autoScrolling: true,
		}),
		false,
	);
});

test("growing content does not count as the reader leaving", () => {
	// Streamed text grew the page, so the bottom moved away; scrollTop did not go up.
	assert.equal(
		nextStickToBottom({
			stick: true,
			movedUp: false,
			nearBottom: false,
			autoScrolling: true,
		}),
		true,
	);
});

test("a tiny nudge up that stays at the bottom keeps following", () => {
	assert.equal(
		nextStickToBottom({
			stick: true,
			movedUp: true,
			nearBottom: true,
			autoScrolling: false,
		}),
		true,
	);
});

test("reaching the bottom again resumes following", () => {
	assert.equal(
		nextStickToBottom({
			stick: false,
			movedUp: false,
			nearBottom: true,
			autoScrolling: false,
		}),
		true,
	);
	assert.equal(
		nextStickToBottom({
			stick: false,
			movedUp: false,
			nearBottom: false,
			autoScrolling: false,
		}),
		false,
	);
});

import { readFileSync } from "node:fs";

test("the transcript follows through nextStickToBottom and skips off-screen re-parses", () => {
	const client = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(client, /stickToBottom = nextStickToBottom\(\{/);
	assert.match(client, /movedUp: top < lastScrollTop - 1/);
	assert.match(client, /if \(scrollToLatestPending\) return;/);
	assert.match(
		client,
		/if \(!force && !stickToBottom && !nearViewport\(reveal\.content\)\) return;/,
	);
});

import { stableMarkdownBoundary } from "../extension/media/chat-ui.mjs";

test("the stable boundary is the start of the last block, outside code fences", () => {
	assert.equal(stableMarkdownBoundary("one paragraph"), 0);
	const two = "first\n\nsecond";
	assert.equal(stableMarkdownBoundary(two), two.indexOf("second"));
	const three = "a\n\nb\n\nc streaming";
	assert.equal(stableMarkdownBoundary(three), three.indexOf("c streaming"));
	// A blank line inside an open code fence does not end the block.
	const fenced = "intro\n\n```js\nconst a = 1;\n\nconst b = 2;";
	assert.equal(stableMarkdownBoundary(fenced), fenced.indexOf("```js"));
	// After the fence closes, the next block is the live one.
	const closed = "```js\nx\n\ny\n```\n\nafter";
	assert.equal(stableMarkdownBoundary(closed), closed.indexOf("after"));
	// Leading blank lines do not make a boundary.
	assert.equal(stableMarkdownBoundary("\n\nstart"), 0);
	// Appending to the live block never moves the boundary backwards.
	const base = "para one\n\npara two";
	assert.equal(
		stableMarkdownBoundary(`${base} and more words`),
		stableMarkdownBoundary(base),
	);
});
