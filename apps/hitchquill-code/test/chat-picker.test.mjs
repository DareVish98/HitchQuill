import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

// The picker's own module has no imports: compile it and run it.
const picker = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		transformSync(read("../extension/src/chatPicker.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports);
	return module.exports;
})();

const minutesAgo = (minutes, now) =>
	new Date(now - minutes * 60_000).toISOString();

test("the chats offered are the newest first, without the tile's own, deleted ones or workers", () => {
	const now = Date.parse("2026-11-17T12:00:00Z");
	const chats = picker.chatsToAttach(
		[
			{ id: "old", title: "Old chat", updatedAt: minutesAgo(3000, now) },
			{ id: "new", title: "New chat", updatedAt: minutesAgo(5, now) },
			{ id: "mine", title: "This tile", updatedAt: minutesAgo(1, now) },
			{ id: "mine-session", title: "This tile", updatedAt: minutesAgo(1, now) },
			{ id: "gone", title: "Deleted", updatedAt: minutesAgo(2, now) },
			{ id: "subagent:abc", title: "Worker", updatedAt: minutesAgo(1, now) },
			{ id: "blank", title: "   ", updatedAt: minutesAgo(60, now) },
		],
		// The tile's chat under both of its ids, and a deleted chat.
		new Set(["mine", "mine-session", "gone"]),
	);
	assert.deepEqual(
		chats.map((chat) => chat.id),
		["new", "blank", "old"],
	);
	assert.equal(
		chats.find((chat) => chat.id === "blank").title,
		"Untitled chat",
		"a chat with no title still has a name to pick by",
	);
});

test("the list is capped, and an empty one is empty", () => {
	const now = Date.now();
	const many = Array.from({ length: 80 }, (_, index) => ({
		id: `c${index}`,
		title: `Chat ${index}`,
		updatedAt: minutesAgo(index, now),
	}));
	const shown = picker.chatsToAttach(many);
	assert.equal(shown.length, 50);
	assert.equal(shown[0].id, "c0");
	assert.deepEqual(picker.chatsToAttach([]), []);
});

test("a chat's age reads in words", () => {
	const now = Date.parse("2026-11-17T12:00:00Z");
	const age = (minutes) => picker.ageLabel(minutesAgo(minutes, now), now);
	assert.equal(age(0), "just now");
	assert.equal(age(12), "12 min ago");
	assert.equal(age(180), "3 h ago");
	assert.equal(age(60 * 24), "1 day ago");
	assert.equal(age(60 * 24 * 5), "5 days ago");
	assert.equal(age(60 * 24 * 40), "2026-10-08");
	assert.equal(picker.ageLabel("not a date", now), "");
});

test("the tile has an add-a-chat button, and the host attaches what is picked as a drag would", () => {
	const client = read("../extension/media/workspace.js");
	const host = read("../extension/src/multiChat.ts");
	const css = read("../extension/media/workspace.css");
	// The button sits beside the + (files) and says which tile it is for.
	assert.match(client, /"Add another chat as context"/);
	assert.match(
		client,
		/post\("tileChooseChat", attachKey, \{ targetId: item\.id \}\)/,
	);
	assert.match(css, /\.comp-attach \+ \.comp-attach \{/);
	// The host lists saved and unsent chats, leaves out the tile's own under each
	// id it has, and then attaches the pick through the same path as the drag.
	const choose = host.slice(
		host.indexOf("private async chooseChatToAttach("),
		host.indexOf("private async receiveTileAttachment("),
	);
	assert.match(
		host,
		/message\.type === "tileChooseChat" && message\.sessionId/,
	);
	assert.match(
		choose,
		/draft\.id === targetId \|\| draft\.sessionId === targetId/,
	);
	assert.match(choose, /this\.hiddenDeletionIds/);
	assert.match(choose, /!covered\.has\(session\.id\)/);
	assert.match(choose, /chatsToAttach\(/);
	assert.match(choose, /showQuickPick\(/);
	assert.match(choose, /this\.attachChatAsContext\(targetId, picked\.id\)/);
	// With nothing to pick the person is told, not shown an empty list.
	assert.match(choose, /There are no other chats to add yet/);
});
