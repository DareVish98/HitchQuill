import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";

const repo = new URL("../../../", import.meta.url);
const vendor = (file) => new URL(`vendor/code-oss/src/vs/${file}`, repo);
const ext = (file) => new URL(`apps/hitchquill-code/extension/${file}`, repo);

/** Compile a dependency-free TS module to CJS and load it. */
function load(url, modules = {}) {
	const compiled = transformSync(readFileSync(url, "utf8"), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code;
	const module = { exports: {} };
	const base = createRequire(import.meta.url);
	new Function("require", "module", "exports", compiled)(
		(name) => modules[name] ?? base(name),
		module,
		module.exports,
	);
	return module.exports;
}

const windows = load(vendor("workbench/common/hitchquillWindows.ts"));

// --------------------------------------------------------------- registry

test("one dedicated window per key: a live key is never stolen", () => {
	const registry = new windows.HitchQuillWindowRegistry();
	const events = [];
	const listener = registry.onDidChange((id) => events.push(id));
	assert.equal(
		registry.register(7, { key: "grid", title: "HitchQuill Grid · a" }),
		true,
	);
	assert.equal(registry.windowFor("grid"), 7);
	assert.equal(registry.isDedicated(7), true);
	// A second window cannot claim "grid" while window 7 holds it.
	assert.equal(registry.register(9, { key: "grid", title: "x" }), false);
	assert.equal(registry.windowFor("grid"), 7);
	assert.equal(registry.isDedicated(9), false);
	registry.retitle("grid", "HitchQuill Grid · b");
	assert.equal(registry.descriptorFor(7).title, "HitchQuill Grid · b");
	registry.register(9, { key: "library", title: "HitchQuill Library" });
	assert.deepEqual(registry.keys().sort(), ["grid", "library"]);
	registry.unregister(7);
	assert.equal(registry.windowFor("grid"), undefined);
	assert.equal(registry.isDedicated(7), false);
	// Once closed, the key can be claimed by a new window.
	assert.equal(
		registry.register(11, { key: "grid", title: "HitchQuill Grid" }),
		true,
	);
	listener.dispose();
	registry.unregister(11);
	assert.deepEqual(events, [7, 7, 9, 7, 11]);
});

test("window descriptors are validated before use or restore", () => {
	const { toHitchQuillWindowDescriptor: parse } = windows;
	assert.deepEqual(
		parse({
			key: "grid",
			title: " HitchQuill Grid · r ",
			persist: "workspace",
		}),
		{
			key: "grid",
			title: "HitchQuill Grid · r",
			persist: "workspace",
		},
	);
	assert.deepEqual(parse({ key: "chat:ab12-cd", title: "" }), {
		key: "chat:ab12-cd",
		title: "chat:ab12-cd",
		persist: false,
	});
	for (const bad of [
		undefined,
		null,
		"grid",
		{},
		{ key: "" },
		{ key: "a b" },
		{ key: "x:y:z" },
	])
		assert.equal(parse(bad), undefined, JSON.stringify(bad));
	assert.equal(
		windows.hitchquillLauncherCommand(
			"workbench.view.extension.hitchquillGrid",
		),
		"hitchquill.openAgentsWorkspace",
	);
	assert.equal(
		windows.hitchquillLauncherCommand(
			"workbench.view.extension.hitchquillLibrary",
		),
		"hitchquill.openLibrary",
	);
	assert.equal(windows.hitchquillLauncherCommand("toString"), undefined);
	assert.equal(
		windows.hitchquillLauncherCommand("workbench.view.explorer"),
		undefined,
	);
});

// ----------------------------------------------------------------- bounds

test("remembered bounds are parsed defensively", () => {
	const { parseHitchQuillWindowBounds: parse } = windows;
	assert.deepEqual(parse('{"x":10.4,"y":20,"width":900,"height":640}'), {
		x: 10,
		y: 20,
		width: 900,
		height: 640,
	});
	assert.deepEqual(parse('{"width":900,"height":640}'), {
		width: 900,
		height: 640,
	});
	for (const bad of [
		undefined,
		"",
		"nope",
		"[]",
		'{"width":0,"height":5}',
		'{"width":"9","height":5}',
	])
		assert.equal(parse(bad), undefined, bad);
});

test("bounds clamp to the visible displays", () => {
	const { clampHitchQuillWindowBounds: clamp } = windows;
	const laptop = { x: 0, y: 25, width: 1728, height: 1092 };
	const right = { x: 1728, y: 0, width: 2560, height: 1440 };
	// No displays known: only the size is sanitised (the main process places it).
	assert.deepEqual(clamp({ x: -5000, y: 3, width: 100, height: 50 }, []), {
		x: -5000,
		y: 3,
		width: 480,
		height: 360,
	});
	// On a display: unchanged.
	assert.deepEqual(
		clamp({ x: 100, y: 100, width: 900, height: 640 }, [laptop]),
		{ x: 100, y: 100, width: 900, height: 640 },
	);
	// Remembered on the second monitor: stays there.
	assert.deepEqual(
		clamp({ x: 2000, y: 100, width: 1180, height: 820 }, [laptop, right]),
		{ x: 2000, y: 100, width: 1180, height: 820 },
	);
	// Second monitor unplugged: centred on the remaining display.
	assert.deepEqual(
		clamp({ x: 2000, y: 100, width: 1180, height: 820 }, [laptop]),
		{ x: 274, y: 161, width: 1180, height: 820 },
	);
	// Hanging off the bottom-right: pulled in so 128px stay visible.
	assert.deepEqual(
		clamp({ x: 1700, y: 1100, width: 900, height: 640 }, [laptop]),
		{ x: 1600, y: 989, width: 900, height: 640 },
	);
	// Title bar above the work area: moved down to its top.
	assert.deepEqual(
		clamp({ x: 50, y: -40, width: 900, height: 640 }, [laptop]),
		{ x: 50, y: 25, width: 900, height: 640 },
	);
	// Bigger than the display: shrunk to fit it.
	assert.deepEqual(
		clamp({ x: 0, y: 25, width: 4000, height: 3000 }, [laptop]),
		{ x: 0, y: 25, width: 1728, height: 1092 },
	);
	// No position: centred on the primary display.
	assert.deepEqual(clamp({ width: 900, height: 640 }, [laptop, right]), {
		x: 414,
		y: 251,
		width: 900,
		height: 640,
	});
	// Picks the display the window overlaps most.
	assert.deepEqual(
		clamp({ x: 1500, y: 200, width: 1000, height: 600 }, [laptop, right]),
		{ x: 1500, y: 200, width: 1000, height: 600 },
	);
});

// ------------------------------------------------------- extension wrapper

function vscodeStub({
	commands = ["_hitchquill.openEditorInWindow", "_hitchquill.focusWindow"],
	fail = false,
} = {}) {
	const calls = [];
	const stub = {
		ViewColumn: { Active: -1, One: 1, Two: 2 },
		TabInputWebview: class {},
		window: { tabGroups: { all: [] } },
		commands: {
			getCommands: async (filterInternal) => {
				calls.push(["getCommands", filterInternal]);
				return filterInternal
					? commands.filter((id) => !id.startsWith("_"))
					: commands;
			},
			executeCommand: async (id, args) => {
				calls.push([id, args]);
				if (fail && id === "_hitchquill.openEditorInWindow")
					throw new Error("no aux windows");
			},
		},
	};
	return { stub, calls };
}

test("the Grid is created straight inside its window, then placed and focused", async () => {
	const { stub, calls } = vscodeStub();
	const helpers = load(ext("src/windows.ts"), { vscode: stub });
	const panel = { reveal() {}, viewColumn: 1 };
	let column;
	const spec = helpers.gridWindow("hitchquill.agentsWorkspace", "repo");
	assert.equal(spec.title, "HitchQuill Grid · repo");
	assert.equal(spec.persist, "workspace");
	const result = await helpers.showInWindow(spec, undefined, (value) => {
		column = value;
		calls.push(["create"]);
		return panel;
	});
	assert.deepEqual(result, { panel, windowed: true, created: true });
	assert.equal(column, stub.ViewColumn.Active);
	const order = calls.map(([id]) => id);
	// Internal commands are hidden by getCommands(true): ask for all.
	assert.deepEqual(calls[0], ["getCommands", false]);
	assert.deepEqual(order.slice(1), [
		"_hitchquill.openEditorInWindow",
		"create",
		"_hitchquill.openEditorInWindow",
	]);
	assert.equal(
		calls[1][1].viewType,
		undefined,
		"first call only opens the window",
	);
	assert.equal(calls[1][1].key, "grid");
	assert.deepEqual(calls[1][1].bounds, { width: 1180, height: 820 });
	assert.equal(calls[3][1].viewType, "hitchquill.agentsWorkspace");
	assert.equal(calls[3][1].preserveFocus, false);
	// Reopening focuses the existing window: no second panel.
	calls.length = 0;
	await helpers.showInWindow(spec, panel, () => assert.fail("created twice"));
	assert.deepEqual(
		calls.map(([id]) => id),
		["_hitchquill.openEditorInWindow"],
	);
	// A restored panel is placed without taking focus.
	calls.length = 0;
	await helpers.showInWindow(spec, panel, () => panel, { preserveFocus: true });
	assert.equal(calls[0][1].preserveFocus, true);
});

test("without dedicated windows the panel falls back to Move Editor into New Window", async () => {
	for (const options of [{ commands: [] }, { fail: true }]) {
		const { stub, calls } = vscodeStub(options);
		const helpers = load(ext("src/windows.ts"), { vscode: stub });
		const panel = { reveal() {}, viewColumn: 1 };
		const result = await helpers.showInWindow(
			helpers.libraryWindow("hitchquill.library"),
			undefined,
			() => panel,
		);
		assert.equal(result.windowed, true);
		assert.ok(
			calls.some(([id]) => id === "workbench.action.moveEditorToNewWindow"),
		);
	}
});

test("window specs: Library is smaller, chats are keyed per draft and never remembered", () => {
	const { stub } = vscodeStub();
	const helpers = load(ext("src/windows.ts"), { vscode: stub });
	assert.deepEqual(helpers.libraryWindow("hitchquill.library"), {
		key: "library",
		title: "HitchQuill Library",
		viewType: "hitchquill.library",
		persist: "global",
		bounds: { width: 900, height: 640 },
		screen: true,
	});
	assert.equal(helpers.gridWindowTitle(""), "HitchQuill Grid");
	assert.equal(helpers.chatWindowKey("ab12-CD_3.x"), "chat:ab12-CD_3.x");
	assert.equal(helpers.chatWindowKey("a/b c"), "chat:abc");
	const chat = helpers.chatWindow(
		"hitchquill.chatPanel",
		"d1",
		"Fix the build",
	);
	assert.equal(chat.key, "chat:d1");
	assert.equal(chat.persist, false);
	assert.equal(chat.match, "Fix the build");
	// Valid in the vendor registry too.
	assert.ok(windows.toHitchQuillWindowDescriptor(chat));
});

// ----------------------------------------------------------- contributions

const manifest = JSON.parse(await readFile(ext("package.json"), "utf8"));
const contributes = manifest.contributes;

test("Open Grid and Open Library have free shortcuts; chats get Open in New Window", async () => {
	const bindings = contributes.keybindings;
	const grid = bindings.find(
		(b) =>
			b.command === "hitchquill.openAgentsWorkspace" && b.mac === "cmd+alt+g",
	);
	assert.ok(grid, "Open Grid on ⌥⌘G");
	assert.equal(grid.key, "ctrl+alt+g");
	assert.match(
		grid.when,
		/isMac \|\| !terminalFocus/,
		"ctrl+alt+g is the terminal's go-to-directory sequence",
	);
	const library = bindings.find((b) => b.command === "hitchquill.openLibrary");
	assert.equal(library.mac, "cmd+alt+j");
	assert.equal(library.key, "ctrl+alt+j");
	// ⌘⇧G (Find Previous) and ⌘⇧L (Select All Occurrences) stay untouched.
	assert.ok(
		!bindings.some((b) => /^(cmd|ctrl)\+shift\+[gl]$/.test(b.mac ?? b.key)),
	);
	// No built-in default keybinding uses ⌥⌘J / Ctrl+Alt+J, and ⌥⌘G only on
	// Windows/Linux in the terminal (handled by the when clause above).
	const sources = await collectTs(new URL("vendor/code-oss/src/vs/", repo));
	const uses = (pattern) =>
		sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file);
	assert.deepEqual(
		uses(
			/KeyMod\.(?:CtrlCmd \| KeyMod\.Alt|Alt \| KeyMod\.CtrlCmd) \| KeyCode\.KeyJ\b/,
		),
		[],
	);
	assert.deepEqual(
		uses(
			/KeyMod\.(?:CtrlCmd \| KeyMod\.Alt|Alt \| KeyMod\.CtrlCmd) \| KeyCode\.KeyG\b/,
		).map((file) => path.basename(file)),
		["terminal.sendSequence.contribution.ts"],
	);

	const command = contributes.commands.find(
		(c) => c.command === "hitchquill.openChatInNewWindow",
	);
	assert.equal(command.title, "Open in New Window");
	const title = contributes.menus["editor/title"].find(
		(m) => m.command === "hitchquill.openChatInNewWindow",
	);
	assert.equal(title.when, "activeWebviewPanelId == hitchquill.chatPanel");
	assert.doesNotMatch(
		title.group,
		/^navigation/,
		"it lives in the overflow menu",
	);
	const extension = await readFile(ext("src/extension.ts"), "utf8");
	assert.match(
		extension,
		/command\("hitchquill\.openChatInNewWindow", \(\) =>\s*chat\.openCurrentChatInNewWindow\(\),?\s*\)/,
	);
	const host = await readFile(ext("src/multiChat.ts"), "utf8");
	assert.match(
		host,
		/chatWindow\(MultiChatManager\.panelType, controller\.draftId, panel\.title\)/,
	);
});

async function collectTs(url) {
	const out = [];
	const walk = async (dir) => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "test" && entry.name !== "node_modules")
					await walk(full);
			} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
				out.push({ file: full, text: await readFile(full, "utf8") });
		}
	};
	await walk(new URL(url).pathname);
	return out;
}

// --------------------------------------------- vendor wiring and restore

test("the vendor entry point, title, tab strip, columns and reveal honour dedicated windows", async () => {
	const [
		commandsSource,
		auxPart,
		parts,
		title,
		column,
		webviews,
		activity,
		contribution,
	] = await Promise.all(
		[
			"workbench/browser/parts/editor/hitchquillEditorWindows.ts",
			"workbench/browser/parts/editor/auxiliaryEditorPart.ts",
			"workbench/browser/parts/editor/editorParts.ts",
			"workbench/browser/parts/titlebar/windowTitle.ts",
			"workbench/services/editor/common/editorGroupColumn.ts",
			"workbench/contrib/webviewPanel/browser/webviewWorkbenchService.ts",
			"workbench/browser/parts/paneCompositeBar.ts",
			"workbench/browser/parts/editor/editor.contribution.ts",
		].map((file) => readFile(vendor(file), "utf8")),
	);
	assert.match(contribution, /import '\.\/hitchquillEditorWindows\.js';/);
	for (const id of [
		"_hitchquill.openEditorInWindow",
		"_hitchquill.focusWindow",
		"_hitchquill.editorWindows",
	])
		assert.match(
			commandsSource,
			new RegExp(`registerCommand\\('${id.replace(".", "\\.")}'`),
		);
	// Reuses the live window for a key instead of creating a duplicate.
	assert.match(
		commandsSource,
		/let part = partForWindow\(editorGroupsService, hitchquillWindows\.windowFor\(descriptor\.key\)\);/,
	);
	// No tab strip for that part only; one locked group; remembered bounds.
	assert.match(
		auxPart,
		/editorPart\.enforcePartOptions\(\{ showTabs: 'none', closeEmptyGroups: true \}\)/,
	);
	assert.match(auxPart, /group\.lock\(true\)/);
	assert.match(auxPart, /hitchquillWindowStorageKey\(descriptor\.key\)/);
	assert.match(auxPart, /onBeforeUnload\(\(\) => remember\(\)\)/);
	assert.match(auxPart, /clampHitchQuillWindowBounds\(/);
	// Fixed native title.
	assert.match(
		title,
		/const dedicated = hitchquillWindows\.descriptorFor\(this\.windowId\);/,
	);
	// Numbered columns never resolve into a dedicated window; reveal keeps
	// a dedicated webview where it is.
	assert.match(
		column,
		/filter\(group => !hitchquillWindows\.isDedicated\(group\.windowId\)\)/,
	);
	assert.match(
		webviews,
		/if \(current && hitchquillWindows\.isDedicated\(current\.windowId\)\) \{\s*group = current;/,
	);
	// Activity-bar Grid entry runs Open Grid.
	assert.match(
		activity,
		/const launcherCommand = hitchquillLauncherCommand\(this\.compositeBarActionItem\.id\);/,
	);
	// Session restore: the descriptor is saved with the window and re-applied.
	assert.match(
		parts,
		/hitchquill: hitchquillWindows\.descriptorFor\(part\.windowId\)/,
	);
	assert.match(
		parts,
		/const hitchquill = toHitchQuillWindowDescriptor\(auxiliaryEditorPartState\.hitchquill\);/,
	);
});

test("session restore reopens Grid and Library in their windows, never as main-window tabs", async () => {
	const [host, library] = await Promise.all([
		readFile(ext("src/multiChat.ts"), "utf8"),
		readFile(ext("src/library.ts"), "utf8"),
	]);
	const restore = host.slice(
		host.indexOf("async deserializeWebviewPanel("),
		host.indexOf("async focus(): Promise<void>"),
	);
	assert.match(
		restore,
		/panel\.viewType === MultiChatManager\.workspaceType\)[\s\S]*?this\.bindWorkspace\(panel\);[\s\S]*?showInWindow\(\s*gridWindow\(MultiChatManager\.workspaceType, vscode\.workspace\.name\),\s*panel,[\s\S]*?preserveFocus: true/,
	);
	const libraryRestore = library.slice(
		library.indexOf("async deserializeWebviewPanel("),
		library.indexOf("private attach("),
	);
	assert.match(
		libraryRestore,
		/showInWindow\(\s*libraryWindow\(LibraryPanel\.viewType\),\s*panel,\s*\(\) => panel,\s*\{\s*preserveFocus: true,/,
	);
	// Enter / double-click on a tile opens the chat in the main window and focuses it.
	assert.match(
		host,
		/message\.type === "open" && message\.sessionId\) \{[\s\S]*?this\.fromGrid\(\(\) => this\.openFromGrid\(sessionId\)\)/,
	);
});

test("everything the Grid opens lands in the main window, never in the Grid window or a new split", async () => {
	const host = await readFile(ext("src/multiChat.ts"), "utf8");
	const grid = host.slice(
		host.indexOf("private async receiveWorkspaceMessage("),
		host.indexOf("private async refreshLauncher("),
	);
	// No grid → host path picks a numbered column (a split) or "beside the
	// Grid" itself.
	assert.doesNotMatch(
		grid,
		/ViewColumn\.(?:Two|Three|Four|Beside)|openFromView\(/,
	);
	for (const [type, call] of [
		['"open"', /this\.openFromGrid\(sessionId\)/],
		[
			'"retry"',
			/this\.openFromGrid\(sessionId\)[\s\S]*?controller\?\.resume\(\)/,
		],
		[
			'"dock" || message.type === "restore"',
			/this\.openFromGrid\(sessionId\);\s*await vscode\.commands\.executeCommand\("workbench\.action\.keepEditor"\)/,
		],
		[
			'"new"',
			/this\.openChat\(undefined, \{ column: vscode\.ViewColumn\.Active \}\)/,
		],
		['"side"', /this\.openToSide\(sessionId\)/],
		[
			'"splitRight" || message.type === "splitDown"',
			/this\.split\(direction, sessionId\)/,
		],
		['"newOrchestration"', /this\.startOrchestration\(\{ fromGrid: true \}\)/],
		['"openRun"', /"hitchquill\.viewTaskOutput", runId/],
		['"previewDiff"', /this\.diffs\.preview\(requestId\)/],
	])
		assert.match(
			grid,
			new RegExp(
				`message\\.type === ${type}[\\s\\S]{0,400}?this\\.fromGrid\\([\\s\\S]{0,200}?${call.source}`,
			),
			type,
		);
	// fromGrid makes the main window active first (bounded wait for the Grid
	// to stop being the active editor), opens, then keeps the main window
	// focused; a chat that is already open is revealed where it is.
	assert.match(
		host,
		/private async fromGrid<T>\([\s\S]*?await this\.leaveGridWindow\(\);[\s\S]*?return await open\(\);[\s\S]*?finally \{\s*await focusMainWindow\(\);/,
	);
	assert.match(
		host,
		/private async leaveGridWindow\(\)[\s\S]*?if \(!\(await focusMainWindow\(\)\) \|\| !grid\?\.active\) return;[\s\S]*?setTimeout\(done, 750\)[\s\S]*?onDidChangeViewState/,
	);
	assert.match(
		host,
		/private async openFromGrid\(sessionId: string\)[\s\S]*?column: open \? undefined : vscode\.ViewColumn\.Active,/,
	);
	assert.match(
		host,
		/if \(options\.fromGrid\)\s*await this\.openSession\(parent\.id, \{ column: vscode\.ViewColumn\.Active \}\);\s*else await this\.openFromView\(parent\.id\);/,
	);
});

test("the Grid window header carries the old title actions", async () => {
	const [host, script, styles] = await Promise.all([
		readFile(ext("src/multiChat.ts"), "utf8"),
		readFile(ext("media/grid-window.js"), "utf8"),
		readFile(ext("media/grid-window.css"), "utf8"),
	]);
	assert.match(
		host,
		/media\("tokens\.css"\)[\s\S]*media\("workspace\.css"\)[\s\S]*media\("grid-window\.css"\)/,
	);
	assert.match(
		host,
		/<header id="gridHeader" class="grid-head" hidden><h1 class="grid-head-title">Grid<\/h1><span id="gridSummary"[^>]*aria-live="polite"/,
	);
	assert.match(host, /media\("grid-window\.js"\)/);
	for (const command of [
		"addChats",
		"maximize",
		"balance",
		"closeTile",
		"presets",
		"savePreset",
		"refresh",
	])
		assert.match(script, new RegExp(`gridCommand\\("${command}"\\)`));
	for (const type of [
		"new",
		"newOrchestration",
		"reviewWorktrees",
		"openNavigator",
		"library",
	])
		assert.match(script, new RegExp(`type: "${type}"`));
	assert.match(script, /"aria-expanded"/);
	assert.match(script, /"aria-label", "More grid actions"/);
	assert.match(
		styles,
		/\.grid-head-summary \.attention \{\s*color: var\(--t-attn\);/,
	);
	assert.match(styles, /font-variant-numeric: tabular-nums/);
	assert.doesNotMatch(styles, /transition: all|#[0-9a-f]{3,6}\b/i);
});

test("the header counts what needs you and what is running", async () => {
	globalThis.window = {
		__hitchquillVsCodeApi: undefined,
		addEventListener() {},
	};
	globalThis.document = { getElementById: () => null };
	const { gridHeaderSummary } = await import(
		"../extension/media/grid-window.js"
	);
	assert.deepEqual(gridHeaderSummary([]), [
		{ text: "Nothing running", attention: false },
	]);
	assert.deepEqual(
		gridHeaderSummary([
			{ status: "waiting_approval" },
			{ status: "needs_input" },
			{ status: "running" },
			{ status: "completed" },
		]),
		[
			{ text: "2 need you", attention: true },
			{ text: "1 running", attention: false },
		],
	);
	assert.equal(
		gridHeaderSummary([{ status: "waiting" }])[0].text,
		"1 needs you",
	);
	delete globalThis.window;
	delete globalThis.document;
});
