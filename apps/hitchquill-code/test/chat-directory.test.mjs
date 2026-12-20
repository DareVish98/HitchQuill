import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const bundle = async (entry) => {
	const output = await build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		platform: "node",
		format: "esm",
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
	);
};
const directory = await bundle(
	"apps/hitchquill-code/extension/src/chatDirectory.ts",
);
const folders = await bundle(
	"apps/hitchquill-code/extension/src/chatFolders.ts",
);
const temp = (name) => mkdtempSync(path.join(tmpdir(), `${name}-`));

test("business folders live in ~/HitchQuill; developers keep the repository's", () => {
	assert.equal(
		directory.businessFolderRoot("/home/ada"),
		"/home/ada/HitchQuill",
	);
	assert.equal(
		directory.chatFolderRoot(true, "/work/repo", "/home/ada"),
		"/home/ada/HitchQuill",
	);
	// A business user with no folder open still has somewhere to file chats.
	assert.equal(
		directory.chatFolderRoot(true, undefined, "/home/ada"),
		"/home/ada/HitchQuill",
	);
	assert.equal(directory.chatFolderRoot(false, "/work/repo"), "/work/repo");
	// A developer with no folder open files where an orchestration started
	// there was kept: their home.
	assert.equal(
		directory.chatFolderRoot(false, undefined, "/home/ada"),
		"/home/ada",
	);
});

test("a developer switching to business keeps their folders, once", () => {
	const home = temp("home");
	const repo = temp("repo");
	const parent = folders.createChatFolder(repo, "Reviews");
	folders.createChatFolder(repo, "Q4", parent.id);
	folders.moveChatSession(repo, "chat-1", parent.id);

	assert.equal(directory.seedBusinessFolders(repo, home), true);
	const seeded = folders.readChatFolders(directory.businessFolderRoot(home));
	assert.deepEqual(seeded.folders.map((f) => f.name).sort(), ["Q4", "Reviews"]);
	assert.equal(seeded.membership["chat-1"], parent.id);

	// Later folder changes in the repository never overwrite the business store.
	folders.createChatFolder(repo, "Later");
	folders.createChatFolder(directory.businessFolderRoot(home), "Mine");
	assert.equal(directory.seedBusinessFolders(repo, home), false);
	const names = folders
		.readChatFolders(directory.businessFolderRoot(home))
		.folders.map((f) => f.name)
		.sort();
	assert.deepEqual(names, ["Mine", "Q4", "Reviews"]);
});

test("nothing is copied when there is nothing to copy", () => {
	const home = temp("home");
	assert.equal(directory.seedBusinessFolders(undefined, home), false);
	assert.equal(directory.seedBusinessFolders(temp("empty"), home), false);
	const repo = temp("repo");
	mkdirSync(path.join(repo, ".hitchquill"));
	writeFileSync(
		path.join(repo, ".hitchquill", "chat-folders.json"),
		"not json",
	);
	assert.equal(directory.seedBusinessFolders(repo, home), false);
});

test("a chat from another repository is filed into a global folder with sub-folders", () => {
	const home = temp("home");
	const store = directory.businessFolderRoot(home);
	const parent = folders.createChatFolder(store, "Finance");
	const child = folders.createChatFolder(store, "Close", parent.id);
	// The chat lives in some other repository; the folder store does not care.
	folders.moveChatSession(store, "chat-from-other-repo", child.id);
	const layout = folders.readChatFolders(store);
	assert.equal(layout.membership["chat-from-other-repo"], child.id);
	const row = directory.foreignChatRow(
		{
			id: "chat-from-other-repo",
			root: "/elsewhere",
			title: "Close the books",
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: "2026-11-02T00:00:00.000Z",
			isRunning: false,
		},
		layout.membership["chat-from-other-repo"],
	);
	assert.equal(row.folderId, child.id);
	assert.equal(row.foreign, true);
	assert.equal(row.status, "idle");
});

test("other repositories are listed once, without this window's own", () => {
	assert.deepEqual(
		directory.otherChatRoots(["/a", "/b", "/a", "/own", ""], "/own"),
		["/a", "/b"],
	);
	assert.deepEqual(directory.otherChatRoots(["/a", "/home/ada"], "/home/ada"), [
		"/a",
	]);
});

test("merging keeps one row per chat and survives an unreadable repository", () => {
	const summary = (id, updatedAt, isRunning = false) => ({
		id,
		title: id,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt,
		isRunning,
	});
	const merged = directory.mergeForeignChats(
		new Set(["mine"]),
		new Map([
			["/a", [summary("mine", "x"), summary("a1", "2026-11-03T00:00:00.000Z")]],
			["/broken", undefined],
			["/b", [summary("a1", "dupe"), summary("b1", "2026-11-04", true)]],
		]),
	);
	assert.deepEqual(
		merged.map((chat) => [chat.id, chat.root]),
		[
			["a1", "/a"],
			["b1", "/b"],
		],
	);
	assert.equal(directory.foreignChatRow(merged[1]).status, "running");
});

test("the business sidebar wires the merged list, routing and folders", async () => {
	const read = (file) =>
		readFile(path.join(root, "apps/hitchquill-code/extension", file), "utf8");
	const multi = await read("src/multiChat.ts");
	// Folders come from the user's store in the business view.
	assert.match(multi, /private folderRoot\(\)/);
	// The business view lists every repository's chats (the central app too, by city).
	assert.match(
		multi,
		/\.\.\.\(this\.listsOtherChats\(\) \? this\.foreignChats : \[\]\)/,
	);
	assert.match(
		multi,
		/return isBusiness\(\) \|\| \(shellOn\(\) && cityLink\(\) !== undefined\);/,
	);
	// Open, side, delete and rename reach the manager that owns the chat.
	for (const action of ["openSession", "openToSide", "renameChat"])
		assert.match(multi, new RegExp(`manager\\.${action}\\(other\\.id`));
	// Delete goes through a method that also hides the row at once.
	assert.match(multi, /deleteForeignChat\(other\)/);
	assert.match(multi, /manager\.deleteChat\(chat\.id, false,/);
	// Business windows never add repositories to the window.
	const registry = await read("src/repoWorkspaces.ts");
	assert.match(registry, /options\.mount !== false/);
	const host = await read("src/extension.ts");
	assert.match(host, /getOrCreate\(root, \{ mount: false \}\)/);
	// Hidden in the menu for chats from other repositories.
	const manifest = JSON.parse(await read("package.json"));
	const hidden = manifest.contributes.menus["webview/context"]
		.filter((item) => /!chatForeign/.test(item.when ?? ""))
		.map((item) => item.command.replace("hitchquill.chatMenu.", ""))
		.sort();
	assert.deepEqual(hidden, [
		"addToGrid",
		"copySupportDetails",
		"dismissFailure",
		"export",
		"fork",
		"openWindow",
		"showInGrid",
		"summary",
	]);
	// No repo grouping or repo label for business users.
	const launcher = await read("media/launcher.js");
	assert.match(launcher, /inBusinessView\(\) && groupBy === "repo"/);
	assert.match(
		launcher,
		/if \(value === "repo" && inBusinessView\(\)\) continue;/,
	);
	assert.match(multi, /repoRoot && !isBusiness\(\) \? basename\(repoRoot\)/);
});

test("the saved layout is plain JSON a person could read", () => {
	const store = temp("store");
	folders.createChatFolder(store, "One");
	const text = readFileSync(
		path.join(store, ".hitchquill", "chat-folders.json"),
		"utf8",
	);
	assert.equal(JSON.parse(text).version, 1);
});

test("opening a chat from another repository does not re-register the canvas commands", async () => {
	// The log showed "command 'hitchquill.openCanvas' already exists": the window's
	// own canvas manager owns those commands, so a second one must not
	// register them, or getOrCreate throws and the chat never opens.
	const registry = await readFile(
		new URL("../extension/src/repoWorkspaces.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		registry,
		/if \(mount\) \{\s*canvas\.register\(this\.extensionContext\);/,
	);
	const manager = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	const start = manager.indexOf("private async withForeignManager");
	const body = manager.slice(start, start + 1400);
	assert.match(body, /catch \(error\)/);
	assert.match(body, /Could not \$\{what\} that chat/);
	assert.match(body, /what = "open"/);
});
