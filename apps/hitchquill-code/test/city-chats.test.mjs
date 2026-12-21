import assert from "node:assert/strict";
import test from "node:test";
import {
	cityFolders,
	cityRows,
	waitingBySession,
} from "../extension/src/cityChats.ts";

const at = (minutes) =>
	new Date(Date.UTC(2026, 11, 1, 12, 0) - minutes * 60_000).toISOString();

test("a city's chats: waiting, then running, then newest, each chat once", () => {
	const { chats, more } = cityRows([
		{
			root: "/src/api",
			chats: [
				{ id: "old", title: "Old", updatedAt: at(600) },
				{ id: "busy", title: "Busy", updatedAt: at(300), isRunning: true },
				{ id: "ask", title: "Ask", updatedAt: at(900) },
				{ id: "new", title: "  ", updatedAt: at(1) },
			],
			waitingBySession: waitingBySession([
				{ sessionId: "ask" },
				{ sessionId: "ask" },
			]),
		},
		{
			root: "/src/api-worktree",
			chats: [{ id: "old", title: "Old again", updatedAt: at(2) }],
		},
	]);
	assert.deepEqual(
		chats.map((chat) => `${chat.sessionId}:${chat.waiting}:${chat.running}`),
		["ask:2:false", "busy:0:true", "new:0:false", "old:0:false"],
	);
	assert.equal(
		chats.find((chat) => chat.sessionId === "new").title,
		"New chat",
	);
	assert.equal(chats.find((chat) => chat.sessionId === "old").root, "/src/api");
	assert.equal(more, 0);
});

test("orchestration steps stay in their orchestration; side chats are listed as forks", () => {
	const { chats } = cityRows([
		{
			root: "/src/web",
			chats: [
				{ id: "parent", title: "Plan", updatedAt: at(5) },
				{
					id: "step",
					title: "Step",
					parentSessionId: "parent",
					updatedAt: at(4),
				},
				{
					id: "side",
					title: "Side",
					parentSessionId: "parent",
					sideChat: true,
					updatedAt: at(3),
				},
			],
		},
	]);
	assert.deepEqual(
		chats.map((chat) => [chat.sessionId, chat.fork === true]),
		[
			["side", true],
			["parent", false],
		],
	);
});

test("a long list is cut, saying how many more there are", () => {
	const many = Array.from({ length: 35 }, (_, i) => ({
		id: `c${i}`,
		title: `Chat ${i}`,
		updatedAt: at(i),
	}));
	const { chats, more } = cityRows([{ root: "/r", chats: many }], 30);
	assert.equal(chats.length, 30);
	assert.equal(more, 5);
	assert.equal(chats[0].sessionId, "c0");
});

test("another city's chats keep the folders its own window filed them in", () => {
	const { chats } = cityRows([
		{
			root: "/work/harbour",
			chats: [
				{ id: "a", title: "Filed", updatedAt: "2026-12-02T00:00:00Z" },
				{ id: "b", title: "Loose", updatedAt: "2026-12-01T00:00:00Z" },
			],
			membership: { a: "f-reviews" },
		},
	]);
	assert.equal(chats[0].folderId, "f-reviews");
	assert.equal("folderId" in chats[1], false);
	// Each folder once across the city's checkouts; orchestrations have a page
	// of their own.
	assert.deepEqual(
		cityFolders([
			{
				folders: [
					{ id: "f-reviews", name: "Reviews" },
					{ id: "o", name: "Run", kind: "orchestration" },
				],
			},
			{
				folders: [
					{ id: "f-reviews", name: "Reviews" },
					{ id: "f-sub", name: "Old", parentId: "f-reviews" },
				],
			},
		]),
		[
			{ id: "f-reviews", name: "Reviews" },
			{ id: "f-sub", name: "Old", parentId: "f-reviews" },
		],
	);
});
