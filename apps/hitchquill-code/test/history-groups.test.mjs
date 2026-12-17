import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	dateBucket,
	groupHistory,
} from "../extension/media/history-groups.mjs";

// Wednesday 15 July 2026, 15:00 local.
const now = new Date(2026, 6, 15, 15, 0, 0).getTime();
const at = (month, day, hour = 12) =>
	new Date(2026, month, day, hour, 0, 0).getTime();

test("buckets by local calendar day, not by 24-hour windows", () => {
	assert.equal(dateBucket(at(6, 15, 0), now), "Today");
	assert.equal(dateBucket(now + 5 * 60_000, now), "Today");
	assert.equal(dateBucket(at(6, 14, 23), now), "Yesterday");
	assert.equal(dateBucket(at(6, 14, 0), now), "Yesterday");
	assert.equal(dateBucket(at(6, 13, 23), now), "Previous 7 days");
	assert.equal(dateBucket(at(6, 8, 0), now), "Previous 7 days");
	assert.equal(dateBucket(at(6, 7, 23), now), "Previous 30 days");
	assert.equal(dateBucket(at(5, 15, 0), now), "Previous 30 days");
	assert.equal(dateBucket(at(5, 14, 23), now), "June");
	assert.equal(dateBucket(at(2, 3), now), "March");
	assert.equal(
		dateBucket(new Date(2025, 11, 31, 12).getTime(), now),
		"December 2025",
	);
});

test("an unreadable time goes under Earlier", () => {
	assert.equal(dateBucket(undefined, now), "Earlier");
	assert.equal(dateBucket("not a date", now), "Earlier");
});

test("accepts ISO strings", () => {
	assert.equal(
		dateBucket(new Date(now - 3600_000).toISOString(), now),
		"Today",
	);
});

test("keeps folders apart and groups chats newest first", () => {
	const roots = [
		{ kind: "folder", id: "f", title: "Work", children: [] },
		{ kind: "session", id: "old", updatedAt: new Date(at(2, 3)).toISOString() },
		{
			kind: "session",
			id: "a",
			updatedAt: new Date(at(6, 15, 9)).toISOString(),
		},
		{
			kind: "session",
			id: "b",
			updatedAt: new Date(at(6, 15, 14)).toISOString(),
		},
		{
			kind: "session",
			id: "y",
			updatedAt: new Date(at(6, 14, 8)).toISOString(),
		},
		{ kind: "session", id: "blank" },
	];
	const { folders, groups } = groupHistory(roots, now);
	assert.deepEqual(
		folders.map((f) => f.id),
		["f"],
	);
	assert.deepEqual(
		groups.map((g) => [g.label, g.nodes.map((n) => n.id)]),
		[
			["Today", ["b", "a"]],
			["Yesterday", ["y"]],
			["March", ["old"]],
			["Earlier", ["blank"]],
		],
	);
});

test("a chat with newer replies under it is placed by the newest activity", () => {
	const { groups } = groupHistory(
		[
			{
				kind: "session",
				id: "parent",
				updatedAt: new Date(at(2, 3)).toISOString(),
				children: [
					{
						kind: "session",
						id: "fork",
						updatedAt: new Date(at(6, 15, 10)).toISOString(),
					},
				],
			},
		],
		now,
	);
	assert.equal(groups[0].label, "Today");
});

test("empty history gives no groups", () => {
	assert.deepEqual(groupHistory([], now), { folders: [], groups: [] });
});

test("the History panel uses the grouping, and a search stays flat", async () => {
	const source = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(source, /from "\.\/history-groups\.mjs"/);
	assert.match(source, /data\.query\s*\?\s*historyNodes/);
	assert.match(source, /lib-date-heading/);
});
