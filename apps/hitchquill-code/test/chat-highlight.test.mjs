import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { highlightedChatId } = await import(
	"../extension/media/chat-highlight.mjs"
);

test("the active editor's chat is highlighted", () => {
	const items = [
		{ id: "a", open: true },
		{ id: "b", open: true, active: true },
	];
	assert.equal(highlightedChatId(items, "a"), "b");
});

test("a chat last opened from the list stays highlighted only while its tab is open", () => {
	// Another editor (a file) is active, the chat's tab is still open.
	assert.equal(
		highlightedChatId([{ id: "a", open: true }, { id: "b" }], "a"),
		"a",
	);
	// The tab was closed: nothing is highlighted any more.
	assert.equal(
		highlightedChatId([{ id: "a", open: false }, { id: "b" }], "a"),
		undefined,
	);
	// The chat is gone from the list.
	assert.equal(highlightedChatId([{ id: "b" }], "a"), undefined);
	assert.equal(highlightedChatId([], undefined), undefined);
	assert.equal(highlightedChatId(undefined, "a"), undefined);
});

test("the Chats list asks the helper instead of keeping a stale selection", async () => {
	const source = await readFile(
		new URL("../extension/media/launcher.js", import.meta.url),
		"utf8",
	);
	assert.match(
		source,
		/import \{ highlightedChatId \} from "\.\/chat-highlight\.mjs"/,
	);
	assert.match(
		source,
		/return highlightedChatId\(latestSessionsData\?\.items, selectedChatId\)/,
	);
});
