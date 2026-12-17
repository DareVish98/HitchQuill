import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const source = readFileSync(
	new URL("../extension/src/chatActivity.ts", import.meta.url),
	"utf8",
);
const compiled = transformSync(source, {
	loader: "ts",
	format: "cjs",
	target: "node20",
}).code;
const module = { exports: {} };
new Function("require", "module", "exports", compiled)(
	createRequire(import.meta.url),
	module,
	module.exports,
);
const { chatNavigatorActivityAt, sortChatNavigatorItems } = module.exports;

test("model and sub-agent updates do not change a chat's navigator activity", () => {
	const draft = {
		createdAt: "2026-10-01T10:00:00Z",
		history: [
			{ role: "user", createdAt: "2026-10-02T10:00:00Z" },
			{ role: "assistant", createdAt: "2026-10-03T10:00:00Z" },
		],
	};
	const session = {
		createdAt: draft.createdAt,
		updatedAt: "2026-10-04T10:00:00Z",
		runs: [{ startedAt: "2026-10-02T10:00:01Z" }],
		messages: [],
	};
	assert.equal(chatNavigatorActivityAt(draft, session), "2026-10-02T10:00:01Z");
	session.updatedAt = "2026-10-05T10:00:00Z";
	assert.equal(chatNavigatorActivityAt(draft, session), "2026-10-02T10:00:01Z");
	assert.equal(
		chatNavigatorActivityAt(undefined, session),
		"2026-10-02T10:00:01Z",
	);
	draft.history.push({ role: "user", createdAt: "2026-10-06T10:00:00Z" });
	assert.equal(chatNavigatorActivityAt(draft, session), "2026-10-06T10:00:00Z");
	session.runs.push({ startedAt: "2026-10-07T10:00:00Z" });
	assert.equal(
		chatNavigatorActivityAt(draft, session),
		"2026-10-07T10:00:00Z",
		"a newer native Agents prompt must move a bound chat to the top",
	);
});

test("new chats and recently active older chats move to the top", () => {
	const older = {
		id: "older",
		createdAt: "2026-10-01T10:00:00Z",
		activityAt: "2026-10-01T10:00:00Z",
	};
	const newer = {
		id: "newer",
		createdAt: "2026-10-02T10:00:00Z",
		activityAt: "2026-10-02T10:00:00Z",
	};
	const items = [older, newer];
	assert.deepEqual(
		sortChatNavigatorItems(items).map((item) => item.id),
		["newer", "older"],
	);
	assert.deepEqual(items, [older, newer], "sorting must not mutate the cache");
	assert.deepEqual(
		sortChatNavigatorItems([
			{ ...older, activityAt: "2026-10-03T10:00:00Z" },
			newer,
		]).map((item) => item.id),
		["older", "newer"],
	);
});

test("drafts and saved sessions share one order with stable ties", () => {
	const items = [
		{ id: "saved", activityAt: "2026-10-02T10:00:00Z" },
		{ id: "draft", activityAt: "2026-10-03T10:00:00Z" },
		{ id: "a", activityAt: "invalid" },
		{ id: "b", activityAt: "invalid" },
	];
	assert.deepEqual(
		sortChatNavigatorItems(items).map((item) => item.id),
		["draft", "saved", "a", "b"],
	);
});
