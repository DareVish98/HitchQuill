import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { followUpRouteLine } from "../extension/media/chat-ui.mjs";

test("a side question links to its helper's steps once the helper has a card", () => {
	assert.deepEqual(
		followUpRouteLine({ route: "side_question", side: { status: "done" } }),
		{ text: "Answered on the side", tone: "info" },
	);
	assert.deepEqual(
		followUpRouteLine({
			route: "side_question",
			subagentId: "run-1",
			side: { status: "done" },
		}),
		{ text: "Answered on the side", tone: "info", title: "view steps" },
	);
	assert.equal(
		followUpRouteLine({
			route: "side_question",
			subagentId: "run-1",
			side: { status: "failed", error: "x" },
		}).title,
		"view steps",
	);
});

test("a question asked mid-run is placed inside that run, before its answer", () => {
	const page = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const css = readFileSync(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(page, /function placeSideExchange\(messageId, runId\)/);
	// Only while the run is live; a finished run's exchange stays at the bottom.
	assert.match(page, /turnAnswerLocked\(turn\)\) return;/);
	// It joins the work log as a step, so what the run does afterwards reads
	// after it; it was placed after the whole log and later steps showed above it.
	assert.match(
		page,
		/element\.classList\.add\("side-exchange"\);\s*addStep\(element, turn\);/,
	);
	assert.doesNotMatch(
		page,
		/turn\.element\.insertBefore\(element, turn\.body\)/,
	);
	// When the run ends the log folds, so the question moves out above the answer.
	assert.match(
		page,
		/":scope > \.message\.user\.side-exchange",\s*\)\)\s*turn\.element\.insertBefore\(exchange, turn\.body\)/,
	);
	assert.match(css, /\.worklog-steps > \.message\.user\.side-exchange/);
	// Both routes that answer without queueing use it.
	assert.match(
		page,
		/showQueuedUserMessage\(id\);\s*placeSideExchange\(id, event\.runId\);/,
	);
	assert.match(css, /Asked while this ran/);
});
