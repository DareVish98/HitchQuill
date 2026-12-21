import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BUSINESS_WORKBENCH_SETTINGS } from "../extension/src/edition.ts";
import {
	accountItems,
	adminPage,
	FULL_WIDTH,
	findAccountItem,
	findSearchItem,
	footerConnection,
	footerWorkspace,
	initials,
	parseRoute,
	routeForViewType,
	routeTarget,
	SHELL_ROUTES,
	ShellHistory,
	searchItems,
	workspaceChat,
} from "../extension/src/shellLogic.ts";

const vendor = (path) =>
	readFileSync(
		new URL(
			`../../../vendor/code-oss/src/vs/workbench/${path}`,
			import.meta.url,
		),
		"utf8",
	);
const extension = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("the business view turns the app shell on, and the developer view gets it back off", () => {
	assert.equal(BUSINESS_WORKBENCH_SETTINGS["workbench.hitchquill.shell"], true);
	// The theme button switches between HitchQuill's own two themes.
	assert.equal(
		BUSINESS_WORKBENCH_SETTINGS["workbench.preferredDarkColorTheme"],
		"HitchQuill Soft Dark",
	);
	assert.equal(
		BUSINESS_WORKBENCH_SETTINGS["workbench.preferredLightColorTheme"],
		"HitchQuill Light",
	);
	// Every business setting is snapshotted and restored on the way back, so
	// the developer view never keeps the shell.
	assert.match(
		extension("src/editionService.ts"),
		/for \(const key of Object\.keys\(BUSINESS_WORKBENCH_SETTINGS\)\)\s*snapshot\[key\]/,
	);
});

test("the editor knows the shell setting, and it is off unless the business view sets it", () => {
	assert.match(
		vendor("services/layout/browser/layoutService.ts"),
		/HITCHQUILL_SHELL = 'workbench\.hitchquill\.shell'/,
	);
	const contribution = vendor("browser/workbench.contribution.ts");
	assert.match(
		contribution,
		/\[LayoutSettings\.HITCHQUILL_SHELL\]: \{\s*'type': 'boolean',\s*'default': false/,
	);
});

test("the top bar is the editor's own title bar, in the main window only", () => {
	const titlebar = vendor("browser/parts/titlebar/titlebarPart.ts");
	assert.match(titlebar, /new MutableDisposable<HitchQuillShellBar>/);
	assert.match(titlebar, /const on = !this\.isAuxiliary &&/);
	assert.match(titlebar, /this\.shellBar\?\.value \? HITCHQUILL_SHELL_HEIGHT/);
	// macOS draws its own title bar size; the shell's height wins there too.
	assert.match(
		vendor("electron-browser/parts/titlebar/titlebarPart.ts"),
		/this\.isShellVisible \? HITCHQUILL_SHELL_HEIGHT/,
	);
	const bar = vendor("browser/parts/titlebar/hitchquillShell.ts");
	assert.match(bar, /HITCHQUILL_SHELL_HEIGHT = 64/);
	// The account button opens a dropdown profile menu, not a picker: the
	// extension says what is in it and runs the row chosen.
	assert.match(bar, /'hitchquill\.shell\.accountMenu'/);
	assert.match(bar, /'hitchquill\.shell\.accountRun'/);
	assert.match(bar, /openHitchQuillProfile\(/);
	// Every "pick one" question opens as a menu over the window, drawn by
	// the same plain-DOM file the shell preview serves.
	assert.match(
		bar,
		/CommandsRegistry\.registerCommand\('_hitchquill\.menu\.show'/,
	);
	const menus = vendor("browser/parts/titlebar/hitchquillMenuView.ts");
	assert.match(menus, /'hq-profile-menu'/);
	assert.match(menus, /export function showHitchQuillMenu\(/);
	assert.doesNotMatch(menus, /^import /m);
	assert.match(
		bar,
		/this\.onClick\(this\.accountButton, \(\) => this\.toggleProfileMenu\(\)\)/,
	);
	// The bar never builds a screen: it asks the extension to navigate.
	assert.match(
		bar,
		/HITCHQUILL_SHELL_NAVIGATE = 'hitchquill\.shell\.navigate'/,
	);
	for (const key of [
		"hitchquill.shell.route",
		"hitchquill.shell.admin",
		"hitchquill.shell.attention",
		"hitchquill.shell.initials",
	])
		assert.ok(bar.includes(`'${key}'`), key);
	// Admin is drawn only for admins.
	assert.match(bar, /if \(tab\.adminOnly && !admin\)/);
	// Search is the shell's own ⌘K; theme and notifications are the editor's.
	for (const command of [
		"hitchquill.shell.search",
		"workbench.action.toggleLightDarkThemes",
		"notifications.toggleList",
	])
		assert.ok(bar.includes(`'${command}'`), command);
	// Every control has a name a screen reader can read.
	assert.match(bar, /aria-current', 'page'/);
	assert.match(bar, /setAttribute\('aria-label'/);
});

test("the footer is taller in the shell and keeps HitchQuill's own entries", () => {
	const part = vendor("browser/parts/statusbar/statusbarPart.ts");
	assert.match(part, /SHELL_HEIGHT = 30/);
	const model = vendor("browser/parts/statusbar/statusbarModel.ts");
	assert.match(model, /entry\.name\.startsWith\('HitchQuill: footer'\)/);
	const shell = extension("src/shell.ts");
	assert.match(shell, /name = "HitchQuill: footer workspace"/);
	assert.deepEqual(
		footerWorkspace("Acme site (Workspace)")?.label,
		"Acme site",
	);
	// No folder open: the footer says nothing rather than "No folder".
	assert.equal(footerWorkspace(undefined), null);
	assert.match(shell, /name = "HitchQuill: footer view"/);
	assert.match(shell, /name = "HitchQuill: footer usage"/);
});

test("⌘K searches only while the shell is on and no editor or terminal has focus, so their chords still work", () => {
	const manifest = JSON.parse(extension("package.json"));
	const binding = manifest.contributes.keybindings.find(
		(entry) => entry.command === "hitchquill.shell.search",
	);
	assert.equal(binding?.mac, "cmd+k");
	assert.equal(
		binding?.when,
		"config.workbench.hitchquill.shell && !terminalFocus && !editorTextFocus",
	);
});

test("every screen has a route and opens an existing surface", () => {
	assert.deepEqual(
		[...SHELL_ROUTES],
		[
			"headquarters",
			"workspace",
			"orchestrations",
			"scheduled",
			"library",
			"admin",
		],
	);
	assert.equal(routeTarget("library").command, "hitchquill.openLibrary");
	assert.equal(routeTarget("scheduled").command, "hitchquill.openScheduled");
	// Every screen but the Workspace is full width: no chat list, no Review.
	for (const route of [
		"headquarters",
		"orchestrations",
		"scheduled",
		"library",
		"admin",
	])
		assert.deepEqual(routeTarget(route).after, FULL_WIDTH, route);
	assert.deepEqual(FULL_WIDTH, [
		"workbench.action.closeSidebar",
		"workbench.action.closeAuxiliaryBar",
	]);
	assert.equal(
		routeTarget("headquarters").command,
		"hitchquill.headquarters.open",
	);
	// The Workspace's middle is the newest chat, or "Open a chat" with none.
	assert.equal(routeTarget("workspace").command, "hitchquill.shell.workspace");
	// The Workspace is three panes: Review (Made for you) opens on the right.
	assert.deepEqual(routeTarget("workspace").after, [
		"workbench.view.extension.hitchquillReview",
		"workbench.view.extension.hitchquill",
	]);
	assert.equal(
		workspaceChat([
			{ id: "old", updatedAt: "2026-12-17T10:00:00Z" },
			{ id: "step", updatedAt: "2026-12-18T10:00:00Z", parentSessionId: "old" },
			{ id: "side", updatedAt: "2026-12-18T11:00:00Z", sideChat: true },
			{ id: "new", updatedAt: "2026-12-18T09:00:00Z" },
		]),
		"new",
	);
	assert.equal(workspaceChat([]), undefined);
	const empty = extension("src/workspaceEmpty.ts");
	assert.match(empty, /Open a chat/);
	assert.match(empty, /hitchquill\.newChat/);
	assert.match(
		extension("src/shell.ts"),
		/for \(const command of target\.after \?\? \[\]\)/,
	);
	assert.equal(
		routeTarget("orchestrations").command,
		"hitchquill.openOrchestrations",
	);
	assert.equal(routeTarget("admin").command, "hitchquill.shell.admin");
	assert.equal(parseRoute("library"), "library");
	assert.equal(parseRoute("workbench.action.reloadWindow"), undefined);
	assert.equal(parseRoute(7), undefined);
});

test("the screen showing follows the tab in front", () => {
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.businessHome"),
		"headquarters",
	);
	// Mini HQ's own window never moves the top bar off the screen showing.
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.miniHeadquarters"),
		undefined,
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.library"),
		"library",
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.library", "scheduled"),
		"scheduled",
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.orchestration"),
		"orchestrations",
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.chat"),
		"workspace",
	);
	assert.equal(
		routeForViewType("mainThreadWebview-markdown.preview"),
		undefined,
	);
	assert.equal(routeForViewType(undefined), undefined);
});

test("the top bar never stays on Workspace over another screen", () => {
	const shell = extension("src/shell.ts");
	// After a closed chat's wait, the tab in front says the screen again.
	assert.match(shell, /recheck = setTimeout\(follow, KEEP_WORKSPACE_MS/);
	// A screen chosen while the Workspace read its chats is not covered by one.
	assert.match(
		shell,
		/await recentChats\(\)[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(route !== "workspace"\) return;/,
	);
	// Saved tabs back after the first look, and the window in front again:
	// the tab in front says the screen again.
	assert.match(
		shell,
		/\[800, 2500, 6000\]\.map\(\(ms\) => setTimeout\(follow, ms\)\)/,
	);
	assert.match(
		shell,
		/onDidChangeWindowState\(\(state\) => \{\s*if \(state\.focused\) follow\(\);/,
	);
});

test("the Library is a screen of the main window while the shell is on", () => {
	const windows = extension("src/windows.ts");
	assert.match(windows, /if \(spec\.screen && shellOn\(\)\)/);
	assert.match(
		windows,
		/bounds: \{ \.\.\.LIBRARY_WINDOW_SIZE \},\s*screen: true/,
	);
});

test("the account button shows initials", () => {
	assert.equal(initials("Ada Lovelace"), "AL");
	assert.equal(initials("Grace Brewster Hopper"), "GH");
	assert.equal(initials("ada.lovelace@example.org"), "A");
	assert.equal(initials("Plato"), "P");
	assert.equal(initials(""), "");
	assert.equal(initials(undefined), "");
});

test("the account menu offers the developer view only to those who may switch", () => {
	const business = accountItems({ canSwitchView: false });
	assert.ok(!business.some((item) => item.id === "developer"));
	const developer = accountItems({ canSwitchView: true, name: "Ada Lovelace" });
	const item = findAccountItem(developer, "developer");
	assert.equal(item?.command, "hitchquill.switchToDeveloperView");
	assert.equal(developer.at(-1)?.id, "signout");
	assert.equal(developer.at(-1)?.danger, true);
	// Signing out ends the work-account sign-in when there is one.
	assert.match(
		accountItems({ canSwitchView: false, workAccount: true }).at(-1)
			?.description ?? "",
		/Azure AD and Databricks/,
	);
	// The developer view offers the way back, and the classic layout.
	const inDeveloper = accountItems({ canSwitchView: true, developer: true });
	assert.ok(inDeveloper.some((item) => item.id === "business"));
	assert.ok(inDeveloper.some((item) => item.id === "classic"));
	// Rows of a section sit together, in order.
	const sections = developer.map((item) => item.section);
	assert.deepEqual(
		[...new Set(sections)],
		["settings", "accounts", "usage", "help", "view", "session"],
	);
	for (let i = 1; i < sections.length; i++)
		assert.ok(
			sections.indexOf(sections[i]) >= sections.indexOf(sections[i - 1]),
		);
	// Only items from our own list run.
	assert.equal(
		findAccountItem(developer, "workbench.action.reloadWindow"),
		undefined,
	);
});

test("in the shell the navigator leaves Headquarters and the Library to the top bar", () => {
	const launcher = extension("media/launcher.js");
	assert.match(launcher, /const shell = data\.shell === true;/);
	assert.match(launcher, /menuButton\.hidden = shell;/);
	assert.match(launcher, /libraryButton\.hidden = !business \|\| shell;/);
	const multiChat = extension("src/multiChat.ts");
	assert.match(multiChat, /shell: shellOn\(\),/);
	assert.match(
		multiChat,
		/affectsConfiguration\("workbench\.hitchquill\.shell"\)\)\s*void this\.refreshLauncher\(\)/,
	);
	// A narrow navigator clips its tabs rather than drawing them under New.
	assert.match(
		extension("media/launcher.css"),
		/\.nav-tabs \{[^}]*overflow: hidden;/,
	);
});

test("the business composer is the mock's rounded box", () => {
	const css = extension("media/chat.css");
	assert.match(
		css,
		/body\[data-edition="business"\] \.prompt-bubble \{[^}]*border-radius: 15px;/,
	);
});

test("Admin is a screen of the app, signed in as the person: no browser", async () => {
	assert.equal(routeTarget("admin").command, "hitchquill.shell.admin");
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.adminScreen"),
		"admin",
	);
	const shell = extension("src/shell.ts");
	assert.match(
		shell,
		/if \(!edition\.isAdmin\) return;[\s\S]{0,120}"hitchquill\.openAdmin"/,
	);
	assert.doesNotMatch(shell, /workbench\.action\.browser\.open/);
});

test("Orchestrations and Scheduled are full pages of their own", () => {
	const manifest = JSON.parse(extension("package.json"));
	for (const id of [
		"hitchquill.openOrchestrations",
		"hitchquill.openScheduled",
	])
		assert.ok(
			manifest.contributes.commands.some((command) => command.command === id),
			id,
		);
	const main = extension("src/extension.ts");
	assert.match(
		main,
		/"hitchquill\.openOrchestrations", \(\) => orchestrationsPage\.open\(\)/,
	);
	assert.match(
		main,
		/"hitchquill\.openScheduled", \(\) => scheduledPage\.open\(\)/,
	);
	// Each page is the Library's section on its own, restored after a restart.
	assert.match(main, /viewType: "hitchquill\.orchestrationsScreen"/);
	assert.match(main, /viewType: "hitchquill\.scheduledScreen"/);
	assert.match(
		main,
		/registerWebviewPanelSerializer\(\s*"hitchquill\.scheduledScreen"/,
	);
	const panel = extension("src/library.ts");
	assert.match(panel, /page: this\.page\?\.tab/);
	assert.match(panel, /case "openOrchestration":/);
	const view = extension("media/library.js");
	assert.match(view, /orchestrations: renderOrchestrations/);
	assert.match(view, /newOrchestrationFromTemplate/);
	// Opening one goes to the Board, which still counts as Orchestrations.
	assert.match(
		extension("src/multiChat.ts"),
		/async openOrchestration\(id: string\)[^}]*this\.openNavigatorBoard\(id\)/,
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.orchestrationsScreen"),
		"orchestrations",
	);
	assert.equal(routeForViewType("hitchquill.scheduledScreen"), "scheduled");
});

test("an orchestration and a scheduled task open as pages, as in the mocks", () => {
	const view = extension("media/library.js");
	// A row opens the orchestration's map, not the coordination chat.
	assert.match(view, /function orchestrationDetail\(item\)/);
	assert.match(view, /orch\.detail = item\.id/);
	assert.match(view, /import \{ campus \} from "\.\/headquarters\/art\.js"/);
	// The picked step is drawn with the full orchestration tab's own parts.
	assert.match(view, /orchestrationMapParts\(/);
	assert.match(view, /act\("orchestrationMessage"/);
	assert.match(view, /act\("orchestrationRetry"/);
	assert.match(view, /"Execution plan"/);
	assert.match(view, /function scheduledDetail\(task, now\)/);
	assert.match(view, /`Runs · \${runs.length}`/);
	assert.match(view, /classList\.toggle\("lib-detail", pageDetail\)/);
	const panel = extension("src/library.ts");
	assert.match(panel, /case "orchestrationStop":[\s\S]*?this\.confirm\.ask/);
	assert.match(panel, /case "orchestrationRetry":/);
	const chat = extension("src/multiChat.ts");
	assert.match(chat, /async retryOrchestrationStep\(/);
	assert.match(chat, /children: item\.children\.map/);
	// The workspace navigator no longer has an Orchestrations tab.
	assert.match(
		extension("media/launcher.css"),
		/body\[data-shell="on"\] #tabOrchestrations \{\s*display: none;/,
	);
});

test("the Library takes the shell's catalog look, with Scheduled in the business view", () => {
	const view = extension("media/library.js");
	const css = extension("media/library.css");
	const panel = extension("src/library.ts");
	// The Scheduled tab of the shell opens the Library at Scheduled, so the
	// business view lists it (and Activity, as in the design).
	const business = view.match(/const BUSINESS_TABS = \[([^\]]*)\]/)?.[1] ?? "";
	for (const tab of ["scheduled", "activity", "history", "canvases"])
		assert.match(business, new RegExp(`"${tab}"`));
	// Every section has an icon and a line about it for the page title.
	for (const match of view.matchAll(/\{\s*id: "(\w+)",([^}]*)\}/g)) {
		if (!/label:/.test(match[2])) continue;
		assert.match(match[2], /icon: "[a-z-]+"/, match[1]);
		assert.match(match[2], /about: "[^"]+\."/, match[1]);
	}
	// The panel tells the page whether the shell is on, and again when it changes.
	assert.equal(panel.match(/shell: shellOn\(\)/g)?.length, 3);
	assert.match(panel, /affectsConfiguration\("workbench\.hitchquill\.shell"\)/);
	assert.match(view, /document\.body\.dataset\.shell = shell \? "on" : "off"/);
	assert.match(view, /class: "lib-page-title"/);
	assert.match(css, /body\[data-shell="on"\] \.library/);
	assert.match(css, /\.lib-page-about/);
});

test("⌘K jumps to screens, chats and Library sections, then files and commands", () => {
	const now = Date.parse("2026-12-18T12:00:00Z");
	const items = searchItems({
		admin: false,
		now,
		chats: [
			{ id: "a", title: "Older", updatedAt: "2026-12-17T12:00:00Z" },
			{ id: "b", title: "Newer", updatedAt: "2026-12-18T11:55:00Z" },
			{
				id: "s",
				title: "Side",
				updatedAt: "2026-12-18T11:59:00Z",
				sideChat: true,
			},
			{
				id: "c",
				title: "Step",
				updatedAt: "2026-12-18T11:59:00Z",
				parentSessionId: "b",
			},
		],
	});
	const groups = [...new Set(items.map((item) => item.group))];
	assert.deepEqual(groups, [
		"Go to",
		"Chats",
		"Library",
		"Tools",
		"Settings",
		"More",
	]);
	// The developer view adds the terminal and git; open editors come back from ⌘K.
	const developer = searchItems({
		admin: false,
		developer: true,
		chats: [],
		openEditors: [{ id: "1:0", label: "app.ts", description: "src/app.ts" }],
	});
	assert.deepEqual(
		[...new Set(developer.map((item) => item.group))],
		["Go to", "Open", "Library", "Tools", "Git", "Settings", "More"],
	);
	assert.equal(
		findSearchItem(developer, "open:1:0")?.command,
		"hitchquill.shell.showEditor",
	);
	assert.equal(
		findSearchItem(developer, "git:scm")?.command,
		"workbench.view.scm",
	);
	assert.equal(
		findSearchItem(developer, "tools:terminal")?.command,
		"hitchquill.openTerminal",
	);
	assert.equal(findSearchItem(items, "git:scm"), undefined);
	assert.equal(
		findSearchItem(items, "settings:keys")?.command,
		"workbench.action.openGlobalKeybindings",
	);
	// No Admin screen for someone who is not an admin.
	assert.equal(findSearchItem(items, "screen:admin"), undefined);
	assert.ok(
		findSearchItem(searchItems({ admin: true, chats: [] }), "screen:admin"),
	);
	assert.deepEqual(
		items.filter((item) => item.group === "Chats").map((item) => item.label),
		["Newer", "Older"],
	);
	assert.equal(findSearchItem(items, "chat:b")?.description, "5 min ago");
	assert.deepEqual(findSearchItem(items, "chat:b"), {
		id: "chat:b",
		label: "Newer",
		description: "5 min ago",
		group: "Chats",
		command: "hitchquill.openSession",
		arg: "b",
	});
	assert.equal(
		findSearchItem(items, "screen:scheduled")?.command,
		"hitchquill.shell.navigate",
	);
	assert.equal(findSearchItem(items, "library:skills")?.arg, "skills");
	assert.equal(
		findSearchItem(items, "files")?.command,
		"workbench.action.quickOpen",
	);
	assert.equal(findSearchItem(items, { id: "files" }), undefined);
	// Every command it runs is one the extension or the editor has.
	const manifest = JSON.parse(extension("package.json"));
	const contributed = new Set(
		manifest.contributes.commands.map((command) => command.command),
	);
	for (const item of searchItems({ admin: true, chats: [] }))
		if (item.command.startsWith("hitchquill."))
			assert.ok(
				contributed.has(item.command) ||
					item.command === "hitchquill.shell.navigate",
				item.command,
			);
	assert.match(extension("src/shell.ts"), /searchItems\(/);
	assert.match(
		extension("src/extension.ts"),
		/registerShell\(\s*extensionContext,\s*edition,\s*async/,
	);
});

test("the developer view keeps every tool in the app layout, and can go back to the editor", async () => {
	const { chatActions } = await import("../extension/src/shellLogic.ts");
	const developer = chatActions(false).map((item) => item.command);
	const business = chatActions(true).map((item) => item.command);
	// Developers get the branch, changes, review, terminal and window tools
	// the editor title bar used to hold; the business view does not.
	for (const command of [
		"hitchquill.switchChatBranch",
		"hitchquill.openChatChanges",
		"hitchquill.openReview",
		"hitchquill.openTerminal",
		"hitchquill.openAgentsWorkspace",
		"hitchquill.forkCurrentChat",
	]) {
		assert.ok(developer.includes(command), command);
		assert.ok(!business.includes(command), command);
	}
	assert.ok(business.includes("hitchquill.exportCurrentChat"));
	assert.ok(business.includes("hitchquill.deleteCurrentChat"));
	const read = (path) =>
		readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
	const service = read("src/editionService.ts");
	// The app layout follows its own preference, not the edition; the business
	// view always uses it, and its harness setting stays business-only.
	assert.match(service, /get appLayout\(\): boolean/);
	assert.match(
		service,
		/BUSINESS_ONLY_SETTINGS = new Set\(\["hitchquill\.harness\.default"\]\)/,
	);
	assert.match(service, /hitchquill\.useClassicLayout/);
	const manifest = JSON.parse(read("package.json"));
	const palette = manifest.contributes.menus.commandPalette;
	assert.ok(
		palette.some(
			(item) =>
				item.command === "hitchquill.useClassicLayout" &&
				/hitchquill\.appLayout/.test(item.when),
		),
	);
	// The chat's actions open from its own header in the app layout.
	assert.match(read("src/chat.ts"), /id="thread-actions"/);
	assert.match(read("media/chat.js"), /type: "chatActions"/);
	// …as a dropdown under the ⋯, and only rows from the list run.
	assert.match(read("media/chat.js"), /data\.type === "chatActionsMenu"/);
	assert.match(
		read("src/chat.ts"),
		/message\.type === "runChatAction"[\s\S]*?chatActions\(isBusiness\(\)\)\.find\(/,
	);
	// Cloud task output opens in the developer view's app layout.
	assert.match(read("src/cloudTaskView.ts"), /if \(isBusiness\(\)\) return;/);
});

test("back and forward step through screens and chats like a browser", () => {
	const history = new ShellHistory(3);
	assert.equal(history.canBack, false);
	const chat = {};
	history.visit({ route: "headquarters" });
	history.visit({ route: "workspace", tab: chat, label: "New chat" });
	// The chat named itself: still the same place.
	history.visit({ route: "workspace", tab: chat, label: "Fix login" });
	assert.equal(history.canBack, true);
	assert.deepEqual(history.back(), { route: "headquarters" });
	assert.equal(history.canForward, true);
	assert.equal(history.forward()?.tab, chat);
	history.back();
	// A new place drops what was ahead.
	history.visit({ route: "library" });
	assert.equal(history.canForward, false);
	history.visit({ route: "scheduled" });
	history.visit({ route: "orchestrations" });
	// Only the last three are kept.
	assert.equal(history.back()?.route, "scheduled");
	assert.equal(history.back()?.route, "library");
	assert.equal(history.canBack, false);
});

test("a closed chat drops out of the history and its neighbours merge", () => {
	const history = new ShellHistory();
	const chat = { route: "workspace", viewType: "chat", label: "Gone" };
	history.visit({ route: "library" });
	history.visit(chat);
	history.visit({ route: "library" });
	history.visit({ route: "headquarters" });
	history.forget(chat);
	assert.equal(history.current?.route, "headquarters");
	assert.equal(history.back()?.route, "library");
	assert.equal(history.canBack, false);
});

test("the footer speaks up only when the agent or the sign-in needs you", () => {
	assert.equal(
		footerConnection({
			status: "connected",
			workAccount: true,
			signedIn: true,
		}),
		undefined,
	);
	assert.equal(
		footerConnection({
			status: "connected",
			workAccount: false,
			signedIn: false,
		}),
		undefined,
	);
	assert.match(
		footerConnection({
			status: "reconnecting",
			workAccount: true,
			signedIn: true,
		}).text,
		/Reconnecting/,
	);
	const stopped = footerConnection({
		status: "disconnected",
		workAccount: false,
		signedIn: false,
	});
	assert.equal(stopped.command, "hitchquill.restartDaemon");
	const signIn = footerConnection({
		status: "connected",
		workAccount: true,
		signedIn: false,
	});
	assert.equal(signIn.command, "hitchquill.signInArtifacts");
});

test("a signed-out work account is offered Sign in, not Sign out", () => {
	const items = accountItems({
		canSwitchView: false,
		workAccount: true,
		signedIn: false,
	});
	assert.equal(items.at(-1).id, "signin");
	assert.equal(
		items.some((item) => item.id === "signout"),
		false,
	);
});

test("the top bar has back and forward, and Windows folds its menus into one button", () => {
	const bar = vendor("browser/parts/titlebar/hitchquillShell.ts");
	assert.match(bar, /hitchquill\.shell\.back/);
	assert.match(bar, /hitchquill\.shell\.forward/);
	assert.match(bar, /CanBack = 'hitchquill\.shell\.canBack'/);
	const menubar = vendor("browser/parts/titlebar/menubarControl.ts");
	assert.match(
		menubar,
		/workbench\.hitchquill\.shell'\) === true && this\.currentMenubarVisibility/,
	);
	const css = vendor("browser/parts/titlebar/media/hitchquillShell.css");
	assert.match(css, /:not\(\.menubar\)/);
	const manifest = JSON.parse(extension("package.json"));
	assert.equal(
		manifest.contributes.configurationDefaults[
			"terminal.integrated.initialHint"
		],
		false,
	);
	const keys = manifest.contributes.keybindings.map((key) => key.command);
	assert.ok(keys.includes("hitchquill.shell.back"));
	assert.ok(keys.includes("hitchquill.shell.forward"));
});

test("the chat's ⋯ comes and goes with the app shell without a reload", () => {
	assert.match(
		extension("src/chat.ts"),
		/type: "shellChanged", on: shellOn\(\)/,
	);
	assert.match(extension("media/chat.js"), /data\.type === "shellChanged"/);
});

test("Open recent is the app's own menu everywhere it is offered", async () => {
	const { recentFolders } = await import("../extension/src/shellLogic.ts");
	const rows = recentFolders(
		[
			"/Users/ada/src/api/",
			"/Users/ada/src/api",
			"/Users/ada/src/web",
			"/opt/tools",
		],
		{ current: "/Users/ada/src/web", home: "/Users/ada" },
	);
	assert.deepEqual(
		rows.map((row) => [row.label, row.description]),
		[
			["api", "~/src/api"],
			["tools", "/opt/tools"],
		],
	);
	for (const file of [
		"src/shell.ts",
		"src/shellLogic.ts",
		"src/businessHomeLogic.ts",
	])
		assert.doesNotMatch(
			extension(file).replace(/catch \{[\s\S]*?openRecent"\);/, ""),
			/command: "workbench\.action\.openRecent"|"workbench\.action\.openRecent"\]/,
		);
	assert.match(
		extension("src/shell.ts"),
		/this\.workspace\.command = "hitchquill\.shell\.openRecent"/,
	);
});

test("Back from a settings page or a file returns to the screen behind it", () => {
	const shell = extension("src/shell.ts");
	assert.match(shell, /current\.tab !== front && findTab\(current\)/);
	assert.match(shell, /endsWith\("hitchquill\.dialog"\)/);
});

test("business ⌘K lists only the Library sections and tools that view has", () => {
	const ids = (options) =>
		searchItems({ admin: false, chats: [], ...options }).map((item) => item.id);
	const business = ids({ developer: false, server: false });
	assert.ok(business.includes("library:connectors"));
	for (const id of [
		"library:agents",
		"library:signins",
		"library:feedback",
		"tools:cloud",
		"tools:unattended",
	])
		assert.ok(!business.includes(id), id);
	const developer = ids({ developer: true, server: true });
	assert.ok(!developer.includes("library:connectors"));
	for (const id of [
		"library:agents",
		"library:signins",
		"library:feedback",
		"tools:cloud",
	])
		assert.ok(developer.includes(id), id);
});

test("the orchestration map page has everything the full orchestration tab has", () => {
	const parts = extension("media/orchestration-ui.mjs");
	const view = extension("media/library.js");
	// One set of parts, drawn on both: the overview (progress, cost, forecast,
	// full prompt), "Needs you", the summary, the orchestrator and the step.
	assert.match(parts, /export function orchestrationMapParts\(pickedId\)/);
	for (const part of ["overview", "needs", "summary", "parent", "step"])
		assert.match(parts, new RegExp(`\\n\\t\\t${part}: `), part);
	assert.match(parts, /selectedPanel\(pickedChild, w\)/);
	assert.match(parts, /needsYouSection\(/);
	assert.match(parts, /summarySection\(children, state, w\)/);
	assert.match(parts, /stepWaves\(children, planned, data\.plannedSteps\)/);
	assert.match(view, /parts\.overview, parts\.needs, parts\.summary/);
	assert.match(view, /orch\.step = "parent"/);
	assert.match(view, /from "\.\/orchestration-ui\.mjs"/);
	// The full tab is the same module.
	assert.match(
		extension("media/orchestration.js"),
		/from "\.\/orchestration-ui\.mjs"/,
	);
	// Its buttons post the full tab's messages, routed the same way.
	assert.match(
		view,
		/act\("orchestrationMessage", \{ id: orchestrationOpen, message \}\)/,
	);
	const panel = extension("src/library.ts");
	assert.match(
		panel,
		/case "orchestrationMessage":[\s\S]*?deps\.orchestrations\?\.message\?\.\(/,
	);
	assert.match(panel, /href="\$\{media\("orchestration\.css"\)\}"/);
	assert.match(
		panel,
		/watch\(deps\.orchestrations\?\.onDidChange, "orchestrations"\)/,
	);
	const host = extension("src/orchestrationView.ts");
	assert.match(host, /export function routeOrchestrationMessage\(/);
	assert.match(host, /routeOrchestrationMessage\(\s*folderId,/);
	const chat = extension("src/multiChat.ts");
	assert.match(
		chat,
		/orchestrationPageMessage\(id: string, message: OrchestrationMessage\)[\s\S]*?routeOrchestrationMessage\(/,
	);
	assert.match(chat, /full: item as OrchestrationData/);
	assert.match(chat, /this\.orchestrationsChanged\.fire\(\)/);
	// The tab's page rules stay off the Library's page.
	assert.doesNotMatch(extension("media/orchestration.css"), /^(body|main) \{/m);
	assert.match(extension("media/orchestration-page.css"), /^body \{/m);
});
