import assert from "node:assert/strict";
import test from "node:test";
import {
	describedSubject,
	waitDescription,
} from "../extension/media/chat-ui.mjs";

test("what a description is about, without its verb", () => {
	assert.equal(
		describedSubject("Ran the Search API v3 test suite."),
		"the Search API v3 test suite",
	);
	assert.equal(describedSubject("Frontend checks"), "Frontend checks");
	// No dangling preposition: "Waiting on for Beacon preview deploy".
	assert.equal(
		describedSubject("Waited for Beacon preview deploy"),
		"Beacon preview deploy",
	);
});

test("a wait on a background command is named after it", () => {
	const wait = { condition: "process", processId: "p1" };
	assert.equal(
		waitDescription(wait, "Ran the Search API v3 test suite"),
		"Waiting on the Search API v3 test suite",
	);
	assert.equal(waitDescription(wait), "Waiting on a background process");
	// The wait's own words still come first.
	assert.equal(
		waitDescription({ ...wait, description: "the V3 suite" }, "Ran x"),
		"Waiting on the V3 suite",
	);
});

test("a wait on a background command in the chat folds into its card", async () => {
	const { readFile } = await import("node:fs/promises");
	const client = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.equal(
		client.match(/foldWaitIntoCommand\(record, request\);/g)?.length,
		2,
	);
	assert.match(client, /record\.details\.hidden = true;/);
	// Not counted as a step, and the live line opens the command's card.
	assert.match(client, /if \(step\.hidden\) continue;/);
	assert.match(client, /\(record\?\.watchedRecord \|\| record\)\?\.details/);
	// Shown after all when the wait gave up or was refused.
	assert.match(client, /\^\(\?:Tool failed\|Timed out\)/);
});
