import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (name) =>
	readFileSync(new URL(`../extension/${name}`, import.meta.url), "utf8");

test("the chat view names the past-chats tool instead of showing an empty search", () => {
	const chat = read("media/chat.js");
	assert.match(
		chat,
		/case "chatHistory":\s+kind = "read";\s+verb = "Looked through your chats"/,
	);
	assert.match(chat, /Reading your past chats/);
});

test("summaries the extension already holds are handed to the daemon once", () => {
	const source = read("src/multiChat.ts");
	assert.match(source, /void this\.shareChatSummaries\(sessions\)/);
	assert.match(source, /saved\.chatSummary\.updatedAt >= at\) continue/);
	assert.match(source, /this\.daemon\.setSessionSummary\(/);
});

test("the sidebar falls back to the light chat list when the full one fails", () => {
	const source = read("src/multiChat.ts");
	assert.match(source, /this\.daemon\.listSessionSummaries\(\)/);
	assert.match(source, /sessionFromSummary/);
});
