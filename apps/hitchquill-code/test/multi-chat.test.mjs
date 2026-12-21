import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	agentStatusCounts,
	buildBalancedTile,
	collectTileIds,
	insertTileLeaf,
	keyboardTargetIndex,
	moveTileLeaf,
	moveTileToEdge,
	normalizeLayoutPresets,
	normalizeWorkspaceState,
	pruneTile,
	removeTileLeaf,
	resizePair,
	routeAgentEvent,
} from "../extension/media/multi-chat-ui.mjs";

test("agent events update only their bound session", () => {
	const original = [
		{ id: "one", title: "API", status: "running", preview: "A" },
		{ id: "two", title: "Tests", status: "waiting", preview: "B" },
	];
	const result = routeAgentEvent(original, {
		sessionId: "one",
		status: "completed",
		event: { type: "text", text: " result" },
	});

	assert.deepEqual(result[0], {
		id: "one",
		title: "API",
		status: "completed",
		preview: "A result",
	});
	assert.equal(result[1], original[1]);
	assert.equal(original[0].status, "running");
});

test("approval and failure state remain scoped to originating agent", () => {
	const agents = [
		{ id: "one", status: "running", preview: "" },
		{ id: "two", status: "running", preview: "" },
	];
	const waiting = routeAgentEvent(agents, {
		sessionId: "two",
		status: "waiting",
		event: { type: "approval_request", reason: "Allow tests?" },
	});

	assert.equal(waiting[0].status, "running");
	assert.equal(waiting[1].status, "waiting");
	assert.equal(waiting[1].preview, "Allow tests?");
	assert.deepEqual(agentStatusCounts(waiting), {
		running: 1,
		waiting: 1,
		failed: 0,
		completed: 0,
		idle: 0,
	});
});

test("clarification status remains needs input until answered", async () => {
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		host,
		/event\.type === "clarification_request"\) status = "needs_input"/,
	);
	assert.match(
		host,
		/event\.type === "clarification_answer"\) status = "running"/,
	);
	assert.match(
		host,
		/previous\?\.status !== "needs_input" \|\| previous\.runId !== runId/,
	);
});

test("workspace restore validates layout and visible session ids", () => {
	assert.deepEqual(
		normalizeWorkspaceState(
			{ sessionIds: ["two", "missing", "two", "one"], layout: "grid" },
			["one", "two"],
		),
		{ sessionIds: ["two", "one"], layout: "grid" },
	);
	assert.deepEqual(
		normalizeWorkspaceState(
			{
				sessionIds: ["one", "two"],
				layout: "two",
				maximizedId: "two",
			},
			["one", "two"],
		),
		{ sessionIds: ["one", "two"], layout: "two", maximizedId: "two" },
	);
	assert.deepEqual(
		normalizeWorkspaceState({ sessionIds: ["one"], layout: "unsafe-layout" }, [
			"one",
		]),
		{ sessionIds: ["one"], layout: "auto" },
	);
});

test("saved monitor layouts are validated against the current project", () => {
	const presets = normalizeLayoutPresets(
		[
			{
				id: "review",
				name: " Review focus ",
				draftIds: ["one", "missing", "one"],
				tile: buildBalancedTile(["one", "missing"]),
			},
			{ id: "review", name: "Duplicate", draftIds: ["two"] },
			{ id: "", name: "Invalid", draftIds: ["one"] },
		],
		["one", "two"],
	);
	assert.equal(presets.length, 1);
	assert.equal(presets[0].name, "Review focus");
	assert.deepEqual(presets[0].draftIds, ["one"]);
	assert.deepEqual(collectTileIds(presets[0].tile), ["one"]);
});

test("monitor keyboard navigation and resizing stay bounded", () => {
	assert.equal(keyboardTargetIndex(2, 6, "ArrowDown", 3), 5);
	assert.equal(keyboardTargetIndex(2, 6, "ArrowUp", 3), 0);
	assert.equal(keyboardTargetIndex(0, 6, "End", 3), 5);
	assert.equal(keyboardTargetIndex(5, 6, "ArrowRight", 3), 5);
	assert.deepEqual(resizePair(0.5, 0.5, 0.2), [0.7, 0.30000000000000004]);
	assert.deepEqual(resizePair(0.1, 0.9, -0.5), [0.08, 0.92]);
});

test("native panel host supports simultaneous panels and serialization", async () => {
	const [host, extension, chatClient] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/package.json", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	]);
	const manifest = JSON.parse(extension);
	assert.equal(
		manifest.contributes.configurationDefaults[
			"workbench.secondarySideBar.defaultVisibility"
		],
		"visibleInWorkspace",
	);
	const commands = new Set(
		manifest.contributes.commands.map((entry) => entry.command),
	);

	assert.match(host, /new Map<vscode\.WebviewPanel, ChatView>/);
	assert.match(host, /open: Boolean\(this\.panelFor\(draft\.id\)\),/);
	assert.match(host, /open: Boolean\(this\.panelFor\(session\.id\)\),/);
	assert.doesNotMatch(
		host,
		/open: Boolean\(this\.panelFor\((?:draft|session)\.id\)\) \|\| inWorkspace/,
	);
	assert.match(host, /createWebviewPanel/);
	assert.match(host, /registerWebviewPanelSerializer|deserializeWebviewPanel/);
	assert.match(host, /panel\.viewType === MultiChatManager\.workspaceType/);
	assert.match(host, /retainContextWhenHidden: true/);
	assert.match(host, /controller\.onUpdate\(sessionId, runId, event\)/);
	assert.match(chatClient, /sessionId: document\.body\.dataset\.sessionId/);
	for (const command of [
		"hitchquill.openChatToSide",
		"hitchquill.splitChatRight",
		"hitchquill.splitChatDown",
		"hitchquill.newChatGrid",
		"hitchquill.duplicateChat",
		"hitchquill.forkCurrentChat",
		"hitchquill.pinChat",
		"hitchquill.renameCurrentChat",
		"hitchquill.closeChat",
		"hitchquill.reopenClosedChat",
		"hitchquill.openAgentsWorkspace",
	]) {
		assert.ok(commands.has(command), `missing ${command}`);
	}
});

test("draft panels bind once and serialize concurrent first sends", async () => {
	const [chat, rpc, host] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/rpc.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
	]);
	assert.match(chat, /seenPromptRequests/);
	assert.match(chat, /promptSequence = this\.promptSequence\.then/);
	assert.match(chat, /draftStore\.bind/);
	assert.match(chat, /Stale or cross-draft HitchQuill approval rejected/);
	assert.match(rpc, /clientMessageId/);
	assert.match(host, /workbench\.action\.editorLayoutTwoByTwoGrid/);
	assert.match(host, /restoreDraftPanels/);
	const startup = await readFile(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(
		startup,
		/setTimeout\(\(\) => void chat\.restoreDraftPanels\(\)/,
	);
	assert.match(startup, /chat\.pruneDuplicateRestoredTabs\(\)/);
	assert.match(host, /matching\.length <= count/);
	assert.match(host, /tabGroups\.close\(\s*matching\.filter/);
	assert.match(host, /panel\.dispose\(\);\s*return;/);
	assert.match(host, /controller\.boundSessionId === restoredSessionId/);
	assert.match(
		host,
		/draft\.sessionId && item\.boundSessionId === draft\.sessionId/,
	);
	assert.match(host, /vscode\.window\.tabGroups\.all\.some/);
	assert.match(host, /tab\.input instanceof vscode\.TabInputWebview/);
	assert.match(chat, /return this\.sessionId \|\| this\.draft\.sessionId/);
	assert.match(
		chat,
		/await this\.daemon\.generateTitle\(\s*prompt,\s*this\.sessionId,\s*runId/,
	);
	assert.match(
		chat,
		/await this\.daemon\.renameSession\(this\.sessionId, title2\)/,
	);
});

test("native Agents chat forwards file and image references to the shared daemon prompt", async () => {
	const native = await readFile(
		new URL("../extension/src/nativeChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		native,
		/collectRequestReferences\(\s*request\.references,\s*resolveSessionReference/,
	);
	assert.match(native, /attachments\.context/);
	assert.match(native, /attachments\.images/);
	assert.match(native, /ChatReferenceBinaryData|isBinaryReference/);
});

test("reopening a chat uses direct lookup, bounded replay, and an in-memory cache", async () => {
	const [chat, host, webview, bundleScript] = await Promise.all([
		readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
		readFile(
			new URL("../../../scripts/bundle-code-extension.mjs", import.meta.url),
			"utf8",
		),
	]);
	const openSession = host.slice(
		host.indexOf("async openSession("),
		host.indexOf("async openToSide("),
	);
	assert.match(openSession, /draftStore\.get\(sessionId\)/);
	assert.match(openSession, /draftStore\.findBySessionId\(sessionId\)/);
	assert.match(openSession, /if \(!draft\) \{[\s\S]*?draftStore\.list\(/);
	assert.match(chat, /type: "historyBatch", items: batch/);
	assert.match(
		chat,
		/batch\.length >= 24 \|\| batchBytes \+ bytes > 128 \* 1024/,
	);
	assert.match(webview, /data\.type === "historyBatch"/);
	assert.match(webview, /data\.type === "olderHistory"/);
	assert.match(webview, /top < 160\) loadOlderHistory\(\)/);
	assert.match(chat, /getSessionHistoryPage/);
	assert.match(bundleScript, /await cp\(sourceMedia, targetMedia/);
	assert.match(chat, /private static readonly transcriptCaches/);
	assert.match(
		chat,
		/const session =\s*cached\?\.session \?\?\s*\(await withLoadingDeadline\(\s*this\.daemon\.getSession\(sessionId\)/,
	);
	assert.match(
		chat,
		/const subagentRuns =\s*cached\?\.subagents \?\?\s*\(\(await withLoadingDeadline\(\s*this\.daemon\.listSubagents\(\)/,
	);
	assert.match(
		host,
		/ChatView\.invalidateTranscript\(this\.daemon, sessionId\)/,
	);
	assert.match(host, /ChatView\.warmTranscript\(this\.daemon, closed\.id\)/);
});

test("startup suppresses the unsupported upstream chat setup surface", async () => {
	const [extension, launcherHost, launcherClient] = await Promise.all([
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
	]);
	assert.match(extension, /"chatSetupHidden", true/);
	assert.match(extension, /"chatSetupDisabledInWorkspace"/);
	assert.match(extension, /"workbench\.view\.extension\.hitchquill"/);
	assert.match(launcherClient, /\["new", "New chat"\]/);
	assert.match(launcherClient, /\["board", "Open grid"\]/);
	assert.doesNotMatch(launcherHost, /<details class="more-actions">/);
	// Row actions live in the right-click menu, not hover buttons.
	assert.match(launcherClient, /case "openSide":\s*if \(chat\) post\("side"/);
	assert.doesNotMatch(launcherClient, /"row-actions"/);
	// Provider and Local Mode moved from the sidebar footer to the status bar.
	assert.doesNotMatch(launcherClient, /class="foot"|id="provider"|id="local"/);
	// Status bar, right: "Databricks · Local mode"; it opens provider setup
	// and the Local Mode actions the footer used to carry.
	assert.match(
		launcherHost,
		/\$\{providerName\(configuredProfile\(\)\)\} · Local mode/,
	);
	assert.match(
		launcherHost,
		/if \(kind === "databricks"\) return "Databricks";/,
	);
	assert.match(
		launcherHost,
		/this\.providerStatus\.command = "hitchquill\.providerMenu"/,
	);
	for (const command of [
		"hitchquill.setupProvider",
		"hitchquill.enableLocalMode",
		"hitchquill.configureLocalProvider",
	])
		assert.match(
			launcherHost,
			new RegExp(`command: "${command.replace(".", "\\.")}"`),
		);
	assert.match(
		extension,
		/command\("hitchquill\.providerMenu", \(\) => chat\.showProviderMenu\(\)\)/,
	);
	assert.match(
		launcherHost,
		/event\.affectsConfiguration\("hitchquill\.provider"\)/,
	);
	// The launcher must not expose upstream chat-account setup. Extension
	// internals also contain HitchQuill's own Databricks and MCP OAuth sign-in
	// flows, which are unrelated to the launcher surface guarded here.
	const visibleSources = `${launcherHost}\n${launcherClient}`;
	assert.doesNotMatch(
		visibleSources,
		/\bsign[\s-]?in\b|continue with (?:Google|Microsoft|GitHub)/i,
	);
});

test("Chat Navigator exposes a manual daemon restart control", async () => {
	const [extension, host, client] = await Promise.all([
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
	]);
	assert.match(client, /"restartDaemon",\s*"Restart the agent"/);
	assert.match(client, /\["restartDaemon", "restartDaemon"\]/);
	assert.match(
		host,
		/message\.type === "restartDaemon"[\s\S]*?executeCommand\("hitchquill\.restartDaemon"\)/,
	);
	assert.match(
		extension,
		/command\("hitchquill\.restartDaemon", async \(\) => \{/,
	);
});

test("Chat Navigator has contextual nested folders and a distinct tree hierarchy", async () => {
	const [host, client] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
	]);
	assert.doesNotMatch(host, /id="createFolder">New Folder/);
	assert.match(host, /message\.type === "createFolder"/);
	assert.match(host, /createChatFolder\(root, name, parent\?\.id\)/);
	assert.match(
		host,
		/chatFolderNameClash\(layout\.folders, name, parent\?\.id\)/,
	);
	assert.match(host, /message\.type === "moveFolder"/);
	assert.match(host, /message\.type === "moveChatToFolder"/);
	assert.match(host, /folders: folderLayout\?\.folders/);
	assert.match(host, /activityAt: chatNavigatorActivityAt\(/);
	assert.doesNotMatch(host, /activityAt: session\.updatedAt/);
	assert.match(client, /makeDropTarget\(header, folder\.id\)/);
	assert.match(client, /makeDropTarget\(children, folder\.id\)/);
	assert.match(
		client,
		/event\.stopPropagation\(\);\s*event\.dataTransfer\.dropEffect = "move"/,
	);
	// Recent (unfiled) takes drops on its header and its rows.
	assert.match(client, /makeDropTarget\(header, undefined\)/);
	assert.match(client, /makeDropTarget\(children, undefined\)/);
	// Folders: inline create and rename (F2), delete, context menu.
	assert.match(
		client,
		/case "newSubfolder":\s*if \(folder\) createFolder\(folder\.id\)/,
	);
	assert.match(client, /type: "deleteFolder", folderId \}/);
	assert.match(client, /bindContextMenu\(header, folder\.id\)/);
	assert.match(client, /element\("div", "folder-children"\)/);
	assert.match(client, /"tree-add-folder"/);
	// Rows keep keyboard rename, delete-with-confirmation, and a context menu.
	assert.match(client, /event\.key === "F2"/);
	assert.match(client, /startEdit\(\{ kind: "renameChat", id: chatId \}\)/);
	assert.match(client, /askToDelete\(chatId\)/);
	assert.match(client, /`Delete “\$\{item\.title\}”\?`/);
	assert.match(host, /message\.type === "renameChat" && message\.sessionId/);
	assert.match(host, /this\.renameChat\(message\.sessionId, message\.title\)/);
	assert.match(client, /type: "moveChatToFolder", sessionId, folderId/);
	assert.doesNotMatch(client, /type: "chatDragStarted"/);
});

test("multi-agent surface has local CSP and accessible controls", async () => {
	const [host, workspace, styles] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/workspace.js", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../extension/media/workspace.css", import.meta.url),
			"utf8",
		),
	]);

	assert.match(host, /default-src 'none'/);
	assert.doesNotMatch(host, /unsafe-inline|unsafe-eval/);
	assert.match(host, /aria-label="Visible HitchQuill agents"/);
	assert.match(host, /role="status" aria-live="polite"/);
	assert.match(workspace, /setAttribute\("aria-label"/);
	assert.match(workspace, /`Hide \$\{item\.title\} from the grid`/);
	assert.match(workspace, /keyboardTargetIndex/);
	assert.match(workspace, /role", "separator"/);
	assert.match(workspace, /item\.kind \|\| "Run"/);
	// Saved layouts moved from the old toolbar to the tile menu and the
	// grid's editor title actions.
	assert.match(workspace, /preset-select/);
	assert.match(workspace, /command === "savePreset"/);
	assert.match(host, /async gridCommand\(command: string\)/);
	assert.match(styles, /:focus-visible/);
	assert.match(styles, /\.kind-badge/);
	assert.match(styles, /\.action-menu/);
	// Narrow groups keep the split layout: tiles hold a minimum size and
	// the grid scrolls (no media query reflows it).
	assert.match(styles, /\.tile-leaf \{[^}]*min-width: 220px;/);
	assert.match(styles, /#grid \{[^}]*overflow: auto;/);
	assert.match(styles, /\.tile-split/);
	assert.match(styles, /\.tile-resizer/);
	for (const action of [
		'"side"',
		'"splitRight"',
		'"splitDown"',
		'"dock"',
		'"restore"',
	]) {
		assert.match(workspace, new RegExp(action));
	}
});

test("the Monitor board hosts the orchestration board and Chat Navigator opens it", async () => {
	const [host, launcher, workspace, extension] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../extension/media/workspace.js", import.meta.url),
			"utf8",
		),
		readFile(new URL("../extension/src/extension.ts", import.meta.url), "utf8"),
	]);
	// The full-tab Chat Navigator ("Open main view") is retired: the Chats
	// sidebar is the navigator. A tab restored from an older session closes.
	assert.match(
		host,
		/static readonly navigatorType = "hitchquill\.navigatorPanel"/,
	);
	assert.match(
		host,
		/panel\.viewType === MultiChatManager\.navigatorType\) \{[\s\S]{0,400}?panel\.dispose\(\);\s*return;/,
	);
	assert.doesNotMatch(
		host,
		/createWebviewPanel\(\s*MultiChatManager\.navigatorType|bindNavigator|this\.navigatorPanel/,
	);
	assert.doesNotMatch(
		host,
		/launcherHtml\(panel\.webview, true\)|"main-navigator"/,
	);
	assert.match(host, /<body class="side-navigator">/);
	assert.match(
		host,
		/async openNavigator\(\): Promise<void> \{\s*await vscode\.commands\.executeCommand\("workbench\.view\.extension\.hitchquill"\);/,
	);
	assert.match(launcher, /\["openNavigator", "openNavigator"\]/);
	assert.doesNotMatch(launcher, /\["openNavigator", "Open main view"\]/);
	assert.match(extension, /MultiChatManager\.navigatorType/);
	assert.match(extension, /chat\.closeRetiredNavigatorTabs\(\)/);
	assert.match(extension, /command\("hitchquill\.focus", async \(\) => \{/);
	assert.match(extension, /await bundle\.chat\.focus\(\)/);
	// Orchestration rows open the Board on that orchestration, even before
	// the Board webview is listening.
	// The orchestration row's "Open on grid" posts
	// { type: "openOrchestrationOnGrid", folderId } through post(type, details);
	// the row itself opens the orchestration view ("openOrchestration").
	assert.match(
		launcher,
		/case "openOnGrid":\s*if \(folder\) post\("openOrchestrationOnGrid", \{ folderId: folder\.id \}\)/,
	);
	assert.match(
		launcher,
		/function post\(type, details = \{\}\) \{\s*vscode\.postMessage\(\{ type, \.\.\.details \}\);/,
	);
	assert.doesNotMatch(
		launcher,
		/isMainNavigator|renderChatDetails|chatDetails/,
	);
	assert.match(
		host,
		/message\.type === "openOrchestrationOnGrid" && message\.folderId/,
	);
	assert.match(
		host,
		/this\.workspaceReady = true;[\s\S]*?flushBoardOrchestration\(\)/,
	);
	assert.match(host, /type: "selectOrchestration", id: folderId/);
	// Opening an orchestration fills the grid: parent tile first, then its
	// children; there is no separate orchestration list any more.
	assert.match(workspace, /function openOrchestration\(id\)/);
	assert.match(
		workspace,
		/const ids = orchestrationTileIds\(orchestration, items\);[\s\S]*?tile = balancedGrid\(ids\);[\s\S]*?focusedId = ids\[0\];/,
	);
	assert.doesNotMatch(workspace, /function renderOrchestrations\(\)/);
	assert.match(workspace, /data\.type === "showOrchestrations"/);
	assert.match(workspace, /data\.type === "selectOrchestration" && data\.id/);
	// Child worktrees stay for review, never merged.
	assert.match(workspace, /type: "reviewWorktrees"/);
	assert.match(
		host,
		/executeCommand\("hitchquill\.reviewWorktreeIntegration"\)/,
	);
	assert.match(workspace, /tag\("worktree", "wt"\)/);
});

test("the Chats list builds its own chrome and the grid remembers its layout", async () => {
	const [host, launcher, workspace] = await Promise.all([
		readFile(new URL("../extension/src/multiChat.ts", import.meta.url), "utf8"),
		readFile(
			new URL("../extension/media/launcher.js", import.meta.url),
			"utf8",
		),
		readFile(
			new URL("../extension/media/workspace.js", import.meta.url),
			"utf8",
		),
	]);
	// The host page is the daemon line and the list; launcher.js builds the
	// "Chats  New ▾" header, its menu and "Search chats". No footer.
	assert.match(
		host,
		/<div id="connection" class="connection"[\s\S]*?<div class="navigator-content"><nav id="sessions"/,
	);
	assert.doesNotMatch(
		host,
		/class="foot"|placeholder="Find a chat…"|id="restartDaemon"/,
	);
	assert.match(launcher, /id="tabChats"[^>]*>Chats</);
	assert.match(launcher, /id="tabOrchestrations"[^>]*>Orchestrations</);
	assert.match(launcher, /placeholder="Search chats"/);
	assert.doesNotMatch(launcher, /\["openNavigator", "Open main view"\]/);
	assert.doesNotMatch(
		host,
		/id="chatsTab"|id="boardTab"|id="libraryTab"|class="seg" aria-label="HitchQuill views"/,
	);
	assert.doesNotMatch(
		launcher,
		/sectionHeader\("Needs you"|sectionHeader\("Running"/,
	);
	// Layout A sidebar: "Chats" + New + one menu, "Search chats", then
	// "Waiting for you" first, folders/orchestrations, and Recent for unfiled.
	assert.match(launcher, /id="tabChats"[^>]*>Chats</);
	assert.match(launcher, /id="tabOrchestrations"[^>]*>Orchestrations</);
	assert.match(launcher, /placeholder="Search chats"/);
	assert.match(
		launcher,
		/function renderWaiting\(items, now, label = "Waiting for you"\)/,
	);
	assert.match(launcher, /renderFlatGroup\("group:recent", "Recent", unfiled/);
	assert.match(
		launcher,
		/\["folder", "Folder"\],\s*\["status", "Status"\],\s*\["repo", "Repo"\]/,
	);
	assert.match(launcher, /label: `wt-\$\{index \+ 1\}`/);
	// No brand header, footer, or "daemon connected" line; only a row with
	// Retry while the daemon is down.
	assert.doesNotMatch(launcher, /"Agent daemon connected"|class="brand"/);
	assert.match(launcher, /element\("button", "t-btn", "Retry"\)/);
	// Rows say the useful thing instead of "Running · Open · Agent".
	assert.match(launcher, /function rowSentence\(item, now\)/);
	assert.doesNotMatch(
		launcher,
		/item\.status\?\.replaceAll\("_", " "\),\s*item\.open \? "Open" : ""/,
	);
	assert.match(launcher, /\["board", "board"\]/);
	assert.match(launcher, /\["library", "library"\]/);
	assert.match(host, /executeCommand\("hitchquill\.openLibrary", tab\)/);
	assert.match(
		launcher,
		/event\.metaKey \|\| event\.ctrlKey\) && event\.key\.toLowerCase\(\) === "k"/,
	);
	assert.match(host, /tokens\.css[\s\S]*?launcher\.css/);
	assert.match(host, /tokens\.css[\s\S]*?workspace\.css/);
	// The grid keeps its toolbar; Lanes and Watch tiles stay inside it.
	// The grid window has no tab strip: a slim header (grid-window.js) sits
	// above the grid and carries the editor-title actions.
	assert.match(
		host,
		/<body data-layout="grid"><header id="gridHeader" class="grid-head" hidden>[\s\S]*?<\/header><main id="grid" aria-label="Visible HitchQuill agents"><\/main>/,
	);
	assert.match(
		host,
		/<h2 id="pickerTitle">Add chats to the grid<\/h2><input id="pickerSearch"/,
	);
	assert.doesNotMatch(host, /id="boardTitle"|id="layoutLanes"|id="select"/);
	for (const command of [
		"addChats",
		"maximize",
		"balance",
		"presets",
		"savePreset",
		"refresh",
	])
		assert.match(
			host,
			/postWorkspace\(\{ type: "gridCommand", command \}\)/,
			command,
		);
	assert.match(
		host,
		/message\.type === "gridCount"[\s\S]*?gridTitle\(message\.count\)/,
	);
	assert.match(host, /message\.type === "steer"/);
	assert.match(host, /daemon\.answerClarificationWith\(/);
	// The grid is the only view: no Lanes / Watch switch, and it remembers
	// its tiles, maximised tile and focused tile.
	assert.doesNotMatch(workspace, /boardLayout|renderLanes|layoutLanes/);
	assert.match(
		workspace,
		/const state = gridLayoutState\(\s*\{ tile, maximizedId, focusedId, presets \},\s*items,\s*aliases,\s*\);/,
	);
	assert.match(
		host,
		/message\.type === "dismissFailures" && message\.ids\?\.length/,
	);
	assert.match(host, /DISMISSED_FAILURES_KEY/);
});

test("workspace routes approval, diff, test, and queue state by session", () => {
	const base = [
		{ id: "one", runId: "run-1", status: "running", queue: 0 },
		{ id: "two", runId: "run-2", status: "running", queue: 0 },
	];
	const approval = routeAgentEvent(base, {
		sessionId: "two",
		runId: "run-2",
		status: "waiting",
		event: {
			type: "approval_request",
			requestId: "approval-2",
			reason: "Run tests?",
			effect: "execute",
		},
	});
	assert.equal(approval[0], base[0]);
	assert.deepEqual(approval[1].approval, {
		requestId: "approval-2",
		runId: "run-2",
		reason: "Run tests?",
		effect: "execute",
		choices: undefined,
	});

	const queued = routeAgentEvent(approval, {
		sessionId: "one",
		runId: "run-1",
		event: {
			type: "message_queued",
			messageId: "message-1",
			prompt: "Check accessibility",
		},
	});
	assert.equal(queued[0].queue, 1);
	assert.equal(queued[0].queueItems[0].id, "message-1");
	assert.equal(queued[1], approval[1]);
});

test("tiling: insert, remove, and prune leaves", () => {
	let tile = insertTileLeaf(null, "a");
	assert.deepEqual(tile, { type: "leaf", id: "a" });

	tile = insertTileLeaf(tile, "b");
	assert.deepEqual(collectTileIds(tile).sort(), ["a", "b"]);

	tile = insertTileLeaf(tile, "a");
	assert.deepEqual(
		collectTileIds(tile).sort(),
		["a", "b"],
		"inserting a duplicate id is a no-op",
	);

	tile = insertTileLeaf(tile, "c");
	assert.deepEqual(collectTileIds(tile).sort(), ["a", "b", "c"]);

	tile = removeTileLeaf(tile, "b");
	assert.deepEqual(collectTileIds(tile).sort(), ["a", "c"]);

	const pair = removeTileLeaf(
		insertTileLeaf(insertTileLeaf(null, "a"), "b"),
		"b",
	);
	assert.equal(
		pair.type,
		"leaf",
		"a two-leaf split collapses to a single leaf once a child is removed",
	);

	assert.equal(pruneTile(tile, []), null);
	assert.equal(pruneTile(null, ["a"]), null);
});

test("tiling: moving a leaf relocates it instead of duplicating it", () => {
	const tile = insertTileLeaf(
		insertTileLeaf(insertTileLeaf(null, "a"), "b"),
		"c",
	);
	const moved = moveTileLeaf(tile, "b", "right", "a");
	assert.deepEqual(collectTileIds(moved).sort(), ["a", "b", "c"]);

	const droppedOnSelf = moveTileLeaf(tile, "a", "left", "a");
	assert.deepEqual(
		droppedOnSelf,
		tile,
		"dropping a pane onto itself is a no-op",
	);
});

test("tiling: moving a leaf to a workspace edge splits the whole layout, not just one pane", () => {
	// Two side-by-side panes ("a" | "b"); dropping "c" on the workspace's
	// bottom edge should push BOTH existing panes up into one row, with "c"
	// as a second row spanning the full width — not nest inside whichever of
	// a/b happened to be under the pointer.
	const tile = insertTileLeaf(insertTileLeaf(null, "a"), "b");
	const withThird = moveTileToEdge(tile, "c", "bottom");
	assert.equal(withThird.type, "split");
	assert.equal(withThird.dir, "col");
	assert.deepEqual(
		withThird.children[0],
		tile,
		"the entire existing layout becomes one row, untouched",
	);
	assert.deepEqual(withThird.children[1], { type: "leaf", id: "c" });
	assert.deepEqual(collectTileIds(withThird).sort(), ["a", "b", "c"]);

	const topInstead = moveTileToEdge(tile, "c", "top");
	assert.deepEqual(topInstead.children[0], { type: "leaf", id: "c" });
	assert.deepEqual(topInstead.children[1], tile);

	// Relocating an existing pane to an edge moves it rather than duplicating it.
	const relocated = moveTileToEdge(withThird, "a", "bottom");
	assert.deepEqual(collectTileIds(relocated).sort(), ["a", "b", "c"]);
});

test("tiling: a balanced tile keeps every id exactly once", () => {
	const ids = ["a", "b", "c", "d", "e"];
	const tile = buildBalancedTile(ids);
	assert.deepEqual(collectTileIds(tile).sort(), [...ids].sort());
});

test("workspace host rejects stale cross-session action identifiers", async () => {
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(host, /pending\?\.runId !== message\.runId/);
	assert.match(host, /pending\.requestId !== message\.requestId/);
	assert.match(host, /Cross-session HitchQuill queue action rejected/);
	assert.match(host, /daemon\.listSteeringQueue\(message\.sessionId\)/);
});

test("a settled grid tile shows the last exchange, scrolls it, and takes a reply", async () => {
	const { readFile } = await import("node:fs/promises");
	const client = await readFile(
		new URL("../extension/media/workspace.js", import.meta.url),
		"utf8",
	);
	const css = await readFile(
		new URL("../extension/media/workspace.css", import.meta.url),
		"utf8",
	);
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	// The host sends the last prompt and its answer, as markdown, with each tile.
	// (lastExchange lives in tileExchange.ts; tile-exchange.test.mjs tests it.)
	assert.match(host, /from "\.\/tileExchange"/);
	assert.match(host, /exchange: lastExchange\(session\)/);
	// The tile renders them: the answer as markdown, the prompt as a small bubble.
	assert.match(client, /function exchangeBody\(exchange, id\)/);
	assert.match(client, /answer\.innerHTML = renderMarkdown\(turn\.text\)/);
	assert.match(css, /\.exchange \{[^}]*overflow-y: auto;/);
	assert.match(css, /\.ex-user \{[^}]*-webkit-line-clamp: 3;/);
	assert.match(css, /\.ex-answer code \{/);
	// A tile is rebuilt on every update: the reading position survives, and a new
	// answer opens at its end (where a reply asks its question).
	assert.match(client, /const exchangeScroll = new Map\(\)/);
	assert.match(
		client,
		/wrap\.scrollTop = !seen \|\| seen\.atEnd \? wrap\.scrollHeight : seen\.top/,
	);
	// It is restored once the tile is attached and before it is painted, so an
	// update does not show the tile at the top for a frame and then jump.
	assert.match(
		client,
		/queueMicrotask\(\(\) => \(wrap\.isConnected \? place\(\) : undefined\)\)/,
	);
	// Fenced code is styled here (the chat's styles are not loaded), and its copy
	// button, whose handler lives in the chat, is hidden.
	assert.match(css, /\.ex-answer \.code-block \{/);
	assert.match(css, /\.ex-answer \.code-copy \{\s*display: none;/);
	// Every chat that is not working and not waiting on you has a reply box.
	assert.match(client, /function canReply\(item, phase\)/);
	assert.match(
		client,
		/if \(item\.draft \|\| item\.subagent\) return false;\s*return phase !== "running" && phase !== "approval" && phase !== "question";/,
	);
	assert.match(
		client,
		/else if \(canReply\(item, phase\)\) card\.append\(steerComposer\(item, "reply"\)\)/,
	);
	assert.match(client, /mode === "reply" \? "Reply…"/);
	// Unlike steering, the reply box does not hide on an unfocused tile.
	assert.doesNotMatch(css, /\.comp\.reply \{[^}]*display: none/);
});

test("a grid tile's composer attaches files, images and pasted text, and a reply sends them", async () => {
	const client = await readFile(
		new URL("../extension/media/workspace.js", import.meta.url),
		"utf8",
	);
	const css = await readFile(
		new URL("../extension/media/workspace.css", import.meta.url),
		"utf8",
	);
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	// The tile has the chat composer's ways in: the + button, paste, and a file
	// dropped on the box. A file drop is claimed by the box so the grid's own
	// chat drop handling and the browser's "open the file" never see it.
	assert.match(client, /post\("tileChooseFiles", attachKey\)/);
	assert.match(client, /input\.addEventListener\("paste"/);
	assert.match(client, /form\.addEventListener\("drop"/);
	assert.match(
		client,
		/form\.addEventListener\("dragover", \(event\) => \{\s*if \(!hasFiles\(event\)\) return;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);/,
	);
	// Files go to the host, which owns them; the tile only shows chips. A free-text
	// answer to a question takes none.
	assert.match(client, /post\("tileAttachFile", sessionId, \{/);
	assert.match(
		client,
		/const attachKey = mode === "answer" \? "" : actionSessionId\(item\)/,
	);
	assert.match(client, /data\.type === "tileAttachments" && data\.sessionId/);
	assert.match(client, /post\("tileRemoveAttachment", key, \{/);
	// Attachments alone are enough to send.
	assert.match(client, /if \(!text && !attached\) return;/);
	assert.match(
		host,
		/message\.text\.trim\(\) \|\|\s*this\.hasTileAttachments\(message\.sessionId\)/,
	);
	// The host holds them in the chat composer's own collectors.
	assert.match(
		host,
		/context: new ContextCollector\(\), images: new ImageCollector\(\)/,
	);
	for (const type of [
		"tileAttachFile",
		"tileChooseFiles",
		"tileRemoveAttachment",
	])
		assert.match(host, new RegExp(`message\\.type === "${type}"`));
	// Images attach as images and documents as documents, as in the chat; a file
	// that cannot be attached is a chip with the reason, not a silent drop.
	assert.match(host, /collectors\.images\.attachBase64\(/);
	assert.match(host, /attachDocumentBytes\(/);
	assert.match(host, /failImage\(/);
	// A reply sends them, and the chats attached to the tile by drag, as the chat
	// does: the tile used to send neither.
	const send = host.slice(
		host.indexOf("private async steerFromGrid("),
		host.indexOf("/** Grid editor title actions and keybindings. */"),
	);
	assert.match(send, /attachment\.kind === "chat"/);
	assert.match(
		send,
		/collector\.resolve\(this\.daemon, text, \{\s*skipAutomaticSearch: true/,
	);
	assert.match(send, /context,\s*session\.activeModel/);
	assert.match(send, /images\.length \? images : undefined/);
	// What was attached went with the message; the temporary collector, which
	// listens to editor changes, is disposed.
	assert.match(send, /collector\.dispose\(\)/);
	assert.match(
		send,
		/tile\.context\.dispose\(\);\s*this\.tileAttachments\.delete\(sessionId\)/,
	);
	assert.match(css, /\.attach-chip\[data-kind="failure"\] \{/);
	assert.match(css, /\.comp\.drop-files \{/);
});
