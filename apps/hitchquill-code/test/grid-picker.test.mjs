import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "../../../node_modules/esbuild/lib/main.js";
import {
	isUserChat,
	PICKER_LIMITS,
	pickerSections,
} from "../extension/media/grid-ui.mjs";

// The Grid's "Add chats" picker: only chats a person started, never ones
// already on the grid, in bounded sections, with a capped search.

const NOW = Date.parse("2026-10-21T12:00:00Z");
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const chat = (id, extra = {}) => ({
	id,
	title: `Chat ${id}`,
	status: "idle",
	updatedAt: hoursAgo(1),
	...extra,
});
const ids = (rows) => rows.map((row) => row.id);
const section = (model, id) =>
	model.sections.find((candidate) => candidate.id === id);

async function loadHost() {
	const source = await readFile(
		new URL("../extension/src/gridLayout.ts", import.meta.url),
		"utf8",
	);
	const { code } = await transform(source, {
		loader: "ts",
		format: "esm",
		target: "node20",
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
	);
}

test("sub-agent and background runs never appear; orchestration children do", async () => {
	const kinds = {
		"task-subagent": { subagent: true, kind: "Child run" },
		"chat-task-subagent": { subagent: true, parentSessionId: "p" },
		"follow-up-router": { followUpRouter: true },
		"side-answer": { sideAnswer: true },
		"background-task": { backgroundTask: true },
		"flagged-background": { background: true },
		"task-id": { taskId: "t1" },
		"parent-run": { parentRunId: "run-1" },
		"subagent-run": { subagentRunId: "sr-1" },
	};
	for (const [id, flags] of Object.entries(kinds))
		assert.equal(isUserChat(chat(id, flags)), false, id);
	const items = [
		...Object.entries(kinds).map(([id, flags]) => chat(id, flags)),
		chat("plain"),
		chat("fork", { parentSessionId: "plain", kind: "Child run" }),
		chat("side-chat", { sideChat: true }),
		chat("orchestration-child", {
			orchestrationChild: true,
			parentSessionId: "parent",
			folderId: "orch",
			parentRunId: "run-9",
		}),
	];
	const model = pickerSections(items, {
		folders: [{ id: "orch", name: "Ship it", kind: "orchestration" }],
		now: NOW,
	});
	const listed = model.sections.flatMap((entry) => ids(entry.rows));
	assert.deepEqual(listed.sort(), [
		"fork",
		"orchestration-child",
		"plain",
		"side-chat",
	]);
	// Orchestration children are listed under their orchestration.
	assert.deepEqual(ids(section(model, "folder:orch").rows), [
		"orchestration-child",
	]);

	// The host marks sessions from their context metadata.
	const { sessionChatFlags } = await loadHost();
	assert.deepEqual(sessionChatFlags(undefined), {});
	assert.deepEqual(sessionChatFlags({ workspaceRoot: "/r" }), {});
	assert.deepEqual(
		sessionChatFlags({ orchestrationChild: true, taskId: "x" }),
		{ orchestrationChild: true },
	);
	for (const key of [
		"subagent",
		"subagentRunId",
		"parentRunId",
		"taskId",
		"backgroundTask",
		"followUpRouter",
		"sideAnswer",
	])
		assert.deepEqual(sessionChatFlags({ [key]: true }), { background: true });
});

test("chats already on the grid are left out", () => {
	const model = pickerSections([chat("a"), chat("b"), chat("c")], {
		gridIds: ["a", "c"],
		now: NOW,
	});
	assert.deepEqual(ids(section(model, "recent").rows), ["b"]);
	assert.equal(model.total, 1);
	assert.equal(
		pickerSections([chat("a")], { gridIds: ["a"], now: NOW }).total,
		0,
	);
});

test("sections come in order, newest first, each capped with Show N more", () => {
	const items = [
		...Array.from({ length: 14 }, (_, index) =>
			chat(`w${index}`, { needsAction: true, status: "waiting_approval" }),
		),
		...Array.from({ length: 12 }, (_, index) =>
			chat(`r${index}`, { status: "running" }),
		),
		...Array.from({ length: 30 }, (_, index) =>
			chat(`n${index}`, { updatedAt: hoursAgo(index + 1) }),
		),
		chat("old", { updatedAt: hoursAgo(24 * 30) }),
	];
	const model = pickerSections(items, { now: NOW });
	assert.deepEqual(
		model.sections.map((entry) => entry.id),
		["waiting", "running", "recent"],
	);
	const waiting = section(model, "waiting");
	assert.equal(waiting.rows.length, PICKER_LIMITS.waiting);
	assert.equal(waiting.hidden, 4);
	assert.equal(section(model, "running").rows.length, PICKER_LIMITS.running);
	assert.equal(section(model, "running").hidden, 2);
	// Recent: last 7 days only, newest first; the budget of 40 rows leaves
	// 20 for it, of which its own cap of 15 shows.
	const recent = section(model, "recent");
	assert.equal(recent.rows.length, PICKER_LIMITS.recent);
	assert.deepEqual(ids(recent.rows).slice(0, 3), ["n0", "n1", "n2"]);
	assert.equal(recent.hidden, 15);
	assert.ok(model.rendered <= PICKER_LIMITS.initialRows);
	assert.equal(model.older, 1);
	// "Show N more" lifts one section's cap.
	const more = pickerSections(items, {
		now: NOW,
		expanded: new Set(["recent"]),
	});
	assert.equal(section(more, "recent").rows.length, 30);
	assert.equal(section(more, "recent").hidden, 0);
});

test("folders show 10 each; folders after the first two start collapsed", () => {
	const folders = ["f1", "f2", "f3", "f4"].map((id) => ({
		id,
		name: `Folder ${id}`,
	}));
	const items = folders.flatMap((folder) =>
		Array.from({ length: 12 }, (_, index) =>
			chat(`${folder.id}-${index}`, {
				folderId: folder.id,
				updatedAt: hoursAgo(index + 1),
			}),
		),
	);
	const model = pickerSections(items, { folders, now: NOW });
	const [first, second, third, fourth] = model.sections;
	assert.equal(first.rows.length, PICKER_LIMITS.folder);
	assert.equal(first.hidden, 2);
	assert.equal(second.rows.length, PICKER_LIMITS.folder);
	assert.equal(third.collapsed, true);
	assert.equal(third.collapsible, true);
	assert.equal(third.rows.length, 0);
	assert.equal(fourth.collapsed, true);
	assert.equal(first.collapsible, false);
	assert.ok(model.rendered <= PICKER_LIMITS.initialRows);
	// Opening a collapsed folder shows its first 10.
	const opened = pickerSections(items, {
		folders,
		now: NOW,
		expanded: new Set(["open:folder:f3"]),
	});
	assert.equal(section(opened, "folder:f3").collapsed, false);
	assert.equal(section(opened, "folder:f3").rows.length, PICKER_LIMITS.folder);
	assert.equal(section(opened, "folder:f3").hidden, 2);
});

test("200 chats render at most 40 rows; search matches titles and folders, capped at 50", () => {
	const folders = [
		{ id: "api", name: "Payments API" },
		{ id: "web", name: "Website" },
		{ id: "ops", name: "Ops" },
	];
	const items = Array.from({ length: 200 }, (_, index) =>
		chat(`c${index}`, {
			title: index % 2 ? `Fix bug ${index}` : `Refactor ${index}`,
			folderId: index < 60 ? folders[index % 3].id : undefined,
			status: index < 6 ? "running" : index < 9 ? "waiting_approval" : "idle",
			needsAction: index >= 6 && index < 9,
			updatedAt: hoursAgo(index),
		}),
	);
	const model = pickerSections(items, { folders, now: NOW });
	assert.ok(model.rendered <= 40, String(model.rendered));
	assert.equal(model.total, 200);
	const search = pickerSections(items, { folders, query: "fix", now: NOW });
	assert.equal(search.sections.length, 1);
	assert.equal(search.sections[0].rows.length, PICKER_LIMITS.search);
	assert.equal(search.more, 100 - PICKER_LIMITS.search);
	assert.ok(search.sections[0].rows.every((row) => /Fix/.test(row.title)));
	// Folder names match too.
	const byFolder = pickerSections(items, {
		folders,
		query: "payments",
		now: NOW,
	});
	assert.equal(byFolder.more, 0);
	assert.ok(byFolder.sections[0].rows.every((row) => row.folderId === "api"));
	assert.equal(byFolder.sections[0].rows.length, 20);
});

test("the picker is keyboard-first: search, ↑/↓, Space, Enter adds N, Esc closes", async () => {
	const [workspace, host] = await Promise.all([
		readFile(
			new URL("../extension/media/workspace.js", import.meta.url),
			"utf8",
		),
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
	]);
	assert.match(
		host,
		/<dialog id="picker"[^>]*><form method="dialog"><h2 id="pickerTitle">Add chats to the grid<\/h2><input id="pickerSearch"[^>]*type="search"/,
	);
	assert.match(
		workspace,
		/const model = pickerSections\(items, \{\s*gridIds: collectTileIds\(/,
	);
	assert.match(workspace, /`Show \$\{section\.hidden\} more`/);
	assert.match(workspace, /Refine your search to see more\./);
	assert.match(workspace, /`Add \$\{pickerChosen\.size\}`/);
	assert.match(
		workspace,
		/event\.key === "ArrowDown" \|\| event\.key === "ArrowUp"[\s\S]*?event\.key === "Enter"[\s\S]*?addPickedChats\(\);/,
	);
	assert.match(workspace, /pickerSearch\.addEventListener\("input"/);
	// Adding never removes tiles (the list only holds chats not on the grid).
	assert.match(
		workspace,
		/function addPickedChats\(\)[\s\S]*?next = insertTileLeaf\(next, id\);/,
	);
	assert.doesNotMatch(workspace, /let next = pruneTile\(tile, chosen\)/);
});
