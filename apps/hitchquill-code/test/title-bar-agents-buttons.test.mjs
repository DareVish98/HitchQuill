import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const chat =
	"../../../vendor/code-oss/src/vs/workbench/contrib/chat/electron-browser";
const read = (path) =>
	readFileSync(new URL(`${chat}/${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(
	readFileSync(new URL("../extension/package.json", import.meta.url), "utf8"),
);

// HitchQuill has no Agents window. Open in Agents and Open Agents Window were
// upstream commands that HitchQuill's staging script rewires to open the Grid, so
// they showed up as two title bar buttons, two palette entries, Shift+Cmd+A and
// a chat menu item, all named for something that does not exist. HitchQuill: Open
// Grid is the real command.

test("neither upstream Agents window command is registered", () => {
	const contribution = read("chat.contribution.ts");
	assert.doesNotMatch(
		contribution,
		/registerAction2\(OpenAgentsWindowAction\)/,
	);
	assert.doesNotMatch(
		contribution,
		/registerAction2\(OpenWorkspaceInAgentsWindowAction\)/,
	);
	assert.doesNotMatch(
		contribution,
		/registerAction2\(ToggleOpenInAgentsWindowTitleBarAction\)/,
	);
	// Nothing is imported only to sit unused (the editor's build rejects that).
	assert.doesNotMatch(contribution, /\bOpenAgentsWindowAction\b/);
	assert.doesNotMatch(contribution, /\bOpenWorkspaceInAgentsWindowAction\b/);
	assert.doesNotMatch(
		contribution,
		/\bToggleOpenInAgentsWindowTitleBarAction\b/,
	);
});

test("neither is in the title bar, and the classes stay for the staging script to rewrite", () => {
	const actions = read("agentSessions/agentSessionsActions.ts");
	const open = actions.slice(
		actions.indexOf("export class OpenWorkspaceInAgentsWindowAction"),
		actions.indexOf("export class ToggleOpenInAgentsWindowTitleBarAction"),
	);
	const agents = actions.slice(
		actions.indexOf("export class OpenAgentsWindowAction"),
		actions.indexOf("export class OpenChatSessionInAgentsWindowAction"),
	);
	assert.ok(
		open.length > 0 && agents.length > 0,
		"both classes are still there",
	);
	assert.doesNotMatch(open, /MenuId\.TitleBarAdjacentCenter/);
	assert.doesNotMatch(agents, /MenuId\.TitleBarAdjacentCenter/);
	// scripts/code-oss-stage.mjs replaces these bodies and fails if they move.
	assert.match(open, /nativeHostService\.openAgentsWindow\(\{ folderUri:/);
	assert.match(agents, /nativeHostService\.openAgentsWindow\(args\)/);
});

test("the Grid is one command and two shortcuts away, under its own name", () => {
	const command = manifest.contributes.commands.find(
		(entry) => entry.command === "hitchquill.openAgentsWorkspace",
	);
	assert.equal(command?.title, "Open Grid");
	const keys = manifest.contributes.keybindings
		.filter((entry) => entry.command === "hitchquill.openAgentsWorkspace")
		.map((entry) => entry.mac);
	assert.deepEqual(keys.sort(), ["cmd+alt+g", "cmd+shift+alt+a"]);
});
