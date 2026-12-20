import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
async function load(file, fakes = {}) {
	const module = { exports: {} };
	new Function(
		"require",
		"module",
		"exports",
		transformSync(
			await readFile(
				new URL(`../extension/src/${file}`, import.meta.url),
				"utf8",
			),
			{ loader: "ts", format: "cjs", target: "node20" },
		).code,
	)(
		(name) => (name in fakes ? fakes[name] : require(name)),
		module,
		module.exports,
	);
	return module.exports;
}
const folders = await load("chatFolders.ts");
const {
	pickFilingFolder,
	filingChoices,
	fileScheduledChat,
	schedulingRoot,
	ensureTaskFolder,
	NO_FILING,
} = await load("scheduledFiling.ts", { "./chatFolders": folders });

let counter = 0;
const folder = (name, parentId, extra = {}) => ({
	id: `f${++counter}`,
	name,
	...(parentId ? { parentId } : {}),
	createdAt: counter,
	...extra,
});
const layout = (...list) => ({ version: 1, folders: list, membership: {} });

test("with no Scheduled tasks folder, nothing is filed and nothing is made", () => {
	assert.equal(
		pickFilingFolder(layout(folder("Work")), { name: "Weekly" }),
		undefined,
	);
	assert.equal(pickFilingFolder(layout(), { name: "Weekly" }), undefined);
});

test("chats go in the Scheduled tasks folder, however it is spelled", () => {
	for (const name of [
		"Scheduled tasks",
		"scheduled TASKS",
		"  Scheduled  tasks ",
		"Scheduled",
	]) {
		const root = folder(name);
		assert.equal(
			pickFilingFolder(layout(root), { name: "Anything" }),
			root.id,
			name,
		);
	}
});

test("a sub-folder named for the task takes its chats", () => {
	const root = folder("Scheduled tasks");
	const weekly = folder("Weekly", root.id);
	const summary = folder("Monday summary", root.id);
	const l = layout(root, weekly, summary);
	assert.equal(pickFilingFolder(l, { name: "Monday summary" }), summary.id);
	assert.equal(pickFilingFolder(l, { name: "monday  SUMMARY" }), summary.id);
	// A task with no folder of its own goes in the parent, not a sibling's.
	assert.equal(pickFilingFolder(l, { name: "Nightly check" }), root.id);
});

test("a folder named for the task is found however deep it is, nearest first", () => {
	const root = folder("Scheduled tasks");
	const weekly = folder("Weekly", root.id);
	const deep = folder("Monday summary", weekly.id);
	assert.equal(
		pickFilingFolder(layout(root, weekly, deep), { name: "Monday summary" }),
		deep.id,
	);
	// Two matches: the one nearer the top.
	const near = folder("Monday summary", root.id);
	assert.equal(
		pickFilingFolder(layout(root, weekly, deep, near), {
			name: "Monday summary",
		}),
		near.id,
	);
});

test("a folder with the task's name outside Scheduled tasks is not used", () => {
	const root = folder("Scheduled tasks");
	const elsewhere = folder("Monday summary");
	const inOther = folder("Monday summary", elsewhere.id);
	assert.equal(
		pickFilingFolder(layout(root, elsewhere, inOther), {
			name: "Monday summary",
		}),
		root.id,
	);
	assert.equal(
		pickFilingFolder(layout(elsewhere), { name: "Monday summary" }),
		undefined,
	);
});

test("a folder the person chose wins, and a deleted one falls back to the rules", () => {
	const root = folder("Scheduled tasks");
	const chosen = folder("Reports");
	assert.equal(
		pickFilingFolder(layout(root, chosen), {
			name: "Weekly",
			filingFolderId: chosen.id,
		}),
		chosen.id,
	);
	assert.equal(
		pickFilingFolder(layout(root), { name: "Weekly", filingFolderId: "gone" }),
		root.id,
	);
	assert.equal(
		pickFilingFolder(layout(), { name: "Weekly", filingFolderId: "gone" }),
		undefined,
	);
});

test("orchestration folders are never used, and the oldest Scheduled tasks folder is", () => {
	const orchestration = folder("Scheduled tasks", undefined, {
		kind: "orchestration",
	});
	assert.equal(
		pickFilingFolder(layout(orchestration), { name: "x" }),
		undefined,
	);
	const first = folder("Scheduled tasks");
	const second = folder("Scheduled tasks");
	assert.equal(
		schedulingRoot(layout(second, first, orchestration)).id,
		first.id,
	);
});

test("a folder cycle cannot hang the search", () => {
	const root = folder("Scheduled tasks");
	const a = folder("A", "f-b");
	const b = { ...folder("B", a.id), id: "f-b" };
	assert.equal(pickFilingFolder(layout(root, a, b), { name: "Nope" }), root.id);
});

test("the choices read as paths", () => {
	const root = folder("Scheduled tasks");
	const weekly = folder("Weekly", root.id);
	const monday = folder("Monday", weekly.id);
	const work = folder("Work");
	const hidden = folder("Group", undefined, { kind: "orchestration" });
	assert.deepEqual(filingChoices(layout(monday, work, root, weekly, hidden)), [
		{ id: root.id, label: "Scheduled tasks" },
		{ id: weekly.id, label: "Scheduled tasks / Weekly" },
		{ id: monday.id, label: "Scheduled tasks / Weekly / Monday" },
		{ id: work.id, label: "Work" },
	]);
});

test("a scheduled chat goes in its task's folder, made when it is missing", async () => {
	const project = await mkdtemp(join(tmpdir(), "hitchquill-filing-"));
	try {
		// No folders yet: "Scheduled tasks / Weekly" is made for it.
		const first = fileScheduledChat(project, "chat-1", { name: "Weekly" });
		const made = folders.readChatFolders(project);
		const root = made.folders.find((f) => f.name === "Scheduled tasks");
		const weekly = made.folders.find((f) => f.name === "Weekly");
		assert.ok(root && weekly);
		assert.equal(weekly.parentId, root.id);
		assert.equal(first, weekly.id);
		// The next run finds the same folder: nothing is made twice.
		assert.equal(
			fileScheduledChat(project, "chat-2", { name: "Weekly" }),
			weekly.id,
		);
		assert.equal(folders.readChatFolders(project).folders.length, 2);
		// Another task gets a folder of its own inside Scheduled tasks.
		const other = fileScheduledChat(project, "chat-3", { name: "Other" });
		const otherFolder = folders
			.readChatFolders(project)
			.folders.find((f) => f.id === other);
		assert.equal(otherFolder?.name, "Other");
		assert.equal(otherFolder?.parentId, root.id);
		// A chosen folder that was deleted falls back to the task's folder too.
		assert.equal(
			fileScheduledChat(project, "chat-4", {
				name: "Weekly",
				filingFolderId: "gone",
			}),
			weekly.id,
		);
		// A task that chose Scheduled tasks itself keeps it.
		assert.equal(
			fileScheduledChat(project, "chat-5", {
				name: "Weekly",
				filingFolderId: root.id,
			}),
			root.id,
		);
		const layoutNow = folders.readChatFolders(project);
		assert.equal(layoutNow.membership["chat-1"], weekly.id);
		assert.equal(layoutNow.membership["chat-3"], other);
		// A folder file that cannot be read never stops a run, and is not
		// written over.
		const broken = await mkdtemp(join(tmpdir(), "hitchquill-filing-broken-"));
		const { mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
		mkdirSync(join(broken, ".hitchquill"));
		const brokenFile = join(broken, ".hitchquill", "chat-folders.json");
		writeFileSync(brokenFile, "{ not json");
		assert.equal(
			fileScheduledChat(broken, "chat-6", { name: "Weekly" }),
			undefined,
		);
		assert.equal(readFileSync(brokenFile, "utf8"), "{ not json");
		// A project folder that no longer exists is not made again.
		const gone = join(project, "moved-away");
		assert.equal(
			fileScheduledChat(gone, "chat-7", { name: "Weekly" }),
			undefined,
		);
		assert.equal((await import("node:fs")).existsSync(gone), false);
		await rm(broken, { recursive: true, force: true });
	} finally {
		await rm(project, { recursive: true, force: true });
	}
});

test("a task told not to file its chats leaves them unfiled", () => {
	const root = folder("Scheduled tasks");
	const layout = { version: 1, folders: [root], membership: {} };
	assert.equal(
		pickFilingFolder(layout, { name: "x", filingFolderId: NO_FILING }),
		undefined,
	);
});

test("the suggested folder is made inside Scheduled tasks, once", async () => {
	const project = await mkdtemp(join(tmpdir(), "hitchquill-filing-new-"));
	try {
		const id = ensureTaskFolder(project, "  MR sweep ");
		const layout = folders.readChatFolders(project);
		const root = schedulingRoot(layout);
		assert.equal(root?.name, "Scheduled tasks");
		const made = layout.folders.find((entry) => entry.id === id);
		assert.equal(made?.name, "MR sweep");
		assert.equal(made?.parentId, root?.id);
		// Saving again (or another task with the same name) reuses it.
		assert.equal(ensureTaskFolder(project, "mr  SWEEP"), id);
		assert.equal(folders.readChatFolders(project).folders.length, 2);
		// An existing "Scheduled" folder is used, not a second root.
		const other = ensureTaskFolder(project, "Standup");
		assert.equal(
			folders.readChatFolders(project).folders.find((f) => f.id === other)
				?.parentId,
			root?.id,
		);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
});
