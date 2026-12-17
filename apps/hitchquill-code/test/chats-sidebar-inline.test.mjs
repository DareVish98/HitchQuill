import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

/** The source of one function, by name, up to the next top-level one. */
function fn(source, name) {
	const start = source.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
	assert.ok(start >= 0, `missing function ${name}`);
	const end = source
		.slice(start + 1)
		.search(/\n(?:async )?function |\n\/\/ -{4,}/);
	return source.slice(start, end === -1 ? undefined : start + 1 + end);
}

/** The labels a context-menu branch adds, in order. */
function labels(block) {
	return [
		...block.matchAll(/add\(\s*(?:chat\.inWorkspace \? "[^"]+" : )?"([^"]+)"/g),
	].map((match) => match[1]);
}

test("folders are created in place: + inserts a named row, Enter saves, Esc cancels", async () => {
	const client = await read("media/launcher.js");
	const create = fn(client, "createFolder");
	assert.match(create, /startEdit\(\{ kind: "newFolder", parentId \}\)/);
	assert.doesNotMatch(create, /type: "createFolder", folderId/);
	// The "+" on Recent and the header menu's New folder both start it.
	assert.match(client, /"tree-add-folder"/);
	assert.match(
		client,
		/getElementById\("newFolder"\)\s*\?\.addEventListener\("click", \(\) => createFolder\(null\)\)/,
	);
	// The placeholder sits at the top level or inside the folder it was
	// started on, defaulting to an unused "New folder" name, all selected.
	assert.match(
		client,
		/if \(editMatches\("newFolder", undefined\)\) sessionTree\.append\(newFolderRow\(\)\)/,
	);
	assert.match(
		client,
		/if \(editMatches\("newFolder", folder\.id\)\)\s*children\.append\(newFolderRow\(folder\.id\)\)/,
	);
	assert.match(fn(client, "newFolderName"), /`New folder \$\{index\}`/);
	assert.match(fn(client, "startEdit"), /\[0, value\.length\]/);
	const editor = fn(client, "inlineEditor");
	assert.match(editor, /event\.key === "Enter"[\s\S]*?commitEdit\(\)/);
	assert.match(editor, /event\.key === "Escape"[\s\S]*?cancelEdit\(\)/);
	// Leaving the field saves; re-renders are not "leaving".
	assert.match(
		editor,
		/if \(rendering \|\| !input\.isConnected \|\| !editing\) return;/,
	);
	const commit = fn(client, "commitEdit");
	// An empty new folder is simply dropped; a name creates it.
	assert.match(
		commit,
		/if \(edit\.kind === "newFolder" && !name\) return cancelEdit\(\);/,
	);
	assert.match(
		commit,
		/post\("createFolder", \{ folderId: edit\.parentId, name \}\)/,
	);
	assert.match(
		commit,
		/post\("renameFolder", \{ folderId: edit\.id, name \}\)/,
	);
	assert.match(
		commit,
		/post\("renameChat", \{ sessionId: edit\.chatId, title: name \}\)/,
	);
	// Validation is inline: empty and duplicate sibling names.
	assert.match(
		fn(client, "folderNameError"),
		/A folder named “\$\{name\}” is already here\./,
	);
	assert.match(commit, /"A chat title is required\."/);
	assert.match(editor, /message\.setAttribute\("role", "alert"\)/);
	assert.match(editor, /input\.setAttribute\("aria-invalid", "true"\)/);
	// The host can reopen the field with its own error.
	assert.match(client, /data\.type === "inlineError" && data\.kind/);
	assert.match(client, /data\.type === "beginEdit" && data\.kind/);
});

test("chats and folders rename in place from F2, double-click and the menu", async () => {
	const client = await read("media/launcher.js");
	assert.match(
		client,
		/event\.key === "F2"[\s\S]{0,120}startEdit\(\{ kind: "renameChat", id: chatId \}\)/,
	);
	assert.match(client, /startEdit\(\{ kind: "renameFolder", id: folderId \}\)/);
	assert.match(
		client,
		/sessionTree\.addEventListener\("dblclick"[\s\S]*?startEdit\(\{ kind: "renameFolder", id: row\.dataset\.folderId \}\)/,
	);
	assert.match(client, /editMatches\("renameChat", item\.id\)/);
	assert.match(client, /editMatches\("renameFolder", folder\.id\)/);
});

test("right-click menus are native and carry every chat, folder and orchestration action", async () => {
	const client = await read("media/launcher.js");
	const manifest = JSON.parse(await read("package.json"));
	const menus = manifest.contributes.menus;
	const titles = new Map(
		manifest.contributes.commands.map((item) => [item.command, item.title]),
	);
	const section = (name) =>
		menus["webview/context"]
			.filter((item) => item.when?.includes(`webviewSection == ${name}`))
			.map((item) => titles.get(item.command) ?? item.submenu);
	assert.deepEqual(section("chat"), [
		"Open",
		"Open to the Side",
		"Open in New Window",
		"Show in Grid",
		"Add to Grid",
		"Rename",
		"Fork",
		"Export as Markdown",
		"Show Summary",
		"Copy Chat Details for Support",
		"Dismiss Failure",
		"Delete Chat…",
		"hitchquill.chatMenu.move",
		"Pin to Top",
		"Unpin",
	]);
	assert.deepEqual(
		menus["hitchquill.chatMenu.move"].map((item) => titles.get(item.command)),
		["Top Level", "Choose Folder…", "New Folder…"],
	);
	assert.deepEqual(section("folder"), [
		"New Chat Here",
		"New Subfolder",
		"Rename",
		"Delete Folder…",
	]);
	assert.deepEqual(section("orchestration"), [
		"Open Parent Chat",
		"Open on Grid",
		"Review Child Changes",
		"Rename",
		"Delete Orchestration Folder…",
	]);
	assert.deepEqual(section("list"), ["New Chat", "New Folder"]);
	// The sidebar describes each row to the host and never draws its own menu
	// for rows, so the menu floats over the whole window.
	assert.match(client, /data-vscode-context|dataset\.vscodeContext/);
	assert.doesNotMatch(client, /function showContextMenu/);
	assert.doesNotMatch(client, /function moveSubmenu/);
	assert.match(client, /function runMenuAction\(action, chatId, folderId\)/);
	assert.match(client, /post\("pickFolderForChat"/);
	// The in-webview menu keeps no submenu machinery.
	assert.doesNotMatch(client, /openSubMenu|hideSubMenu|has-sub/);
	// Rows show only their state; no hover icon buttons.
	assert.doesNotMatch(client, /"row-actions"/);
	assert.doesNotMatch(client, /New folder inside \$\{folder\.name\}/);
	assert.doesNotMatch(client, /More actions for \$\{folder\.name\}/);
});

test("the host creates and renames from the sidebar's names, never an input box", async () => {
	const host = await read("src/multiChat.ts");
	const extension = await read("src/extension.ts");
	const launcher = host.slice(
		host.indexOf("private async receiveLauncherMessage("),
		host.indexOf("private async receiveWorkspaceMessage("),
	);
	const create = launcher.slice(
		launcher.indexOf('message.type === "createFolder"'),
		launcher.indexOf('message.type === "deleteFolder"'),
	);
	assert.doesNotMatch(create, /showInputBox/);
	assert.match(
		create,
		/beginSidebarEdit\(\{\s*kind: "newFolder",\s*parentId: parent\?\.id,?\s*\}\)/,
	);
	assert.match(
		create,
		/beginSidebarEdit\(\{\s*kind: "renameFolder",\s*id: folder\.id,?\s*\}\)/,
	);
	assert.doesNotMatch(host, /At the top of Chat Navigator/);
	const rename = host.slice(
		host.indexOf("async renameChat("),
		host.indexOf("private pendingSidebarEdit"),
	);
	assert.doesNotMatch(rename, /showInputBox/);
	const renameCurrent = host.slice(
		host.indexOf("async renameCurrent("),
		host.indexOf("pinCurrent(): void"),
	);
	assert.doesNotMatch(renameCurrent, /showInputBox/);
	assert.match(
		renameCurrent,
		/beginSidebarEdit\(\{\s*kind: "renameChat",\s*id: current\.draftId,?\s*\}\)/,
	);
	const folderCommands = extension.slice(
		extension.indexOf('command("hitchquill.createChatFolder"'),
		extension.indexOf('command("hitchquill.deleteChatFolder"'),
	);
	assert.doesNotMatch(folderCommands, /showInputBox/);
	// New menu actions reach the host.
	for (const type of [
		"newChatInFolder",
		"openInNewWindow",
		"forkChat",
		"exportChat",
		"reviewWorktrees",
	])
		assert.match(launcher, new RegExp(`message\\.type === "${type}"`));
	assert.match(
		launcher,
		/commands\.includes\("hitchquill\.openChatInNewWindow"\)/,
	);
});

test("folder names clash only with siblings, case-insensitively", async () => {
	const host = await read("src/multiChat.ts");
	const source = host.slice(
		host.indexOf("export function chatFolderNameClash("),
		host.indexOf("export class MultiChatManager"),
	);
	// Evaluate the helper on its own (types stripped).
	const js = source
		.replace("export function", "function")
		.replace(/folders: readonly \{[^}]*\}\[\],/, "folders,")
		.replace(/: string \| undefined/, "")
		.replace(/(name|parentId|exceptId)\??: string/g, "$1")
		.replace(/\)\s*\{\n\tconst wanted/, ") {\n\tconst wanted");
	const clash = new Function(`${js}; return chatFolderNameClash;`)();
	const folders = [
		{ id: "a", name: "Bugs" },
		{ id: "b", name: "Notes", parentId: "a" },
	];
	assert.equal(clash(folders, "  "), "A folder name is required.");
	assert.match(clash(folders, "bugs"), /already here/);
	assert.equal(clash(folders, "Bugs", "a"), undefined);
	assert.match(clash(folders, "NOTES", "a"), /already here/);
	assert.equal(clash(folders, "Bugs", undefined, "a"), undefined);
});

test("a chat row shows its time, not an added-up line count", async () => {
	const { readFile } = await import("node:fs/promises");
	const launcher = await readFile(
		new URL("../extension/media/launcher.js", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(launcher, /changes\?\.added/);
	assert.doesNotMatch(launcher, /changesLabel/);
	assert.match(launcher, /element\("time", "", chatTime\(item, now\)\)/);
});

test("forks nest under the chat they were made from instead of listing alone", async () => {
	const client = await read("media/launcher.js");
	const nestForks = new Function(
		`let forkIndex = new Map(); ${fn(client, "nestForks")}; return { nestForks, index: () => forkIndex };`,
	)();
	const chat = (id, extra = {}) => ({ id, title: id, ...extra });
	const parent = chat("a");
	const fork = chat("b", { parentSessionId: "a" });
	const filed = chat("c", { parentSessionId: "a", folderId: "f1" });
	const waitingFork = chat("d", { parentSessionId: "a" });
	const forkOfFork = chat("e", { parentSessionId: "b" });
	const orphan = chat("g", { parentSessionId: "gone" });
	const items = [parent, fork, filed, waitingFork, forkOfFork, orphan];
	const nested = nestForks.nestForks(items, new Set([waitingFork]));
	assert.deepEqual([...nested].map((item) => item.id).sort(), ["b", "e"]);
	assert.deepEqual(
		nestForks
			.index()
			.get("a")
			.map((item) => item.id),
		["b"],
	);
	assert.deepEqual(
		nestForks
			.index()
			.get("b")
			.map((item) => item.id),
		["e"],
	);
	// Two chats naming each other as parent must both stay listed.
	const x = chat("x", { parentSessionId: "y" });
	const y = chat("y", { parentSessionId: "x" });
	assert.equal(nestForks.nestForks([x, y], new Set()).size, 0);
});
