import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

const [manifestText, extension, library, view, styles, canvasHost, canvasView] =
	await Promise.all([
		read("package.json"),
		read("src/extension.ts"),
		read("src/library.ts"),
		read("media/library.js"),
		read("media/library.css"),
		read("src/canvas.ts"),
		read("media/canvas/view.js"),
	]);
const manifest = JSON.parse(manifestText);
const contributes = manifest.contributes;
const commands = new Set(contributes.commands.map(({ command }) => command));

test("activity bar: HitchQuill (Chats) and Library; Review in the secondary side bar", () => {
	assert.deepEqual(
		contributes.viewsContainers.activitybar.map(({ id, title }) => [id, title]),
		[
			["hitchquill", "HitchQuill"],
			["hitchquillGrid", "Grid"],
			["hitchquillLibrary", "Library"],
		],
	);
	assert.deepEqual(
		contributes.viewsContainers.secondarySidebar.map(({ id, title }) => [
			id,
			title,
		]),
		[["hitchquillReview", "Review"]],
	);
	assert.deepEqual(Object.keys(contributes.views), [
		"hitchquill",
		"hitchquillGrid",
		"hitchquillLibrary",
		"hitchquillReview",
	]);
	// The Grid entry opens the Grid window (the vendor runs the command
	// instead of showing this container); its view only holds a fallback.
	assert.deepEqual(
		contributes.views.hitchquillGrid.map(({ id }) => id),
		["hitchquill.gridLauncher"],
	);
	const [chats] = contributes.views.hitchquill;
	assert.equal(chats.id, "hitchquill.chat");
	assert.equal(chats.type, "webview");
	assert.equal(chats.name, "Chats");
	const [review] = contributes.views.hitchquillReview;
	assert.equal(review.id, "hitchquill.review");
	assert.equal(review.type, "webview");
	// The grid editor replaced the Monitor Board container.
	assert.doesNotMatch(manifestText, /hitchquillMonitor|"hitchquill\.monitor"/);
	// The Library icon opens its window; Work and the Approval Inbox views are
	// gone (the Library's Activity tab covers approvals, tasks and processes).
	assert.deepEqual(
		contributes.views.hitchquillLibrary.map(({ id }) => id),
		["hitchquill.librarySections"],
	);
	assert.equal(contributes.views.hitchquillLibrary[0].name, "Library");
	assert.doesNotMatch(
		manifestText,
		/"hitchquill\.work"|"hitchquill\.approvals"/,
	);
	assert.doesNotMatch(manifestText, /hitchquillTools/);
	assert.match(
		extension,
		/registerWebviewViewProvider\(ReviewView\.viewType, review/,
	);
	assert.match(
		extension,
		/registerTreeDataProvider\(\s*"hitchquill\.librarySections",\s*new LibrarySectionsTree\(edition\)/,
	);
	// The former per-tool trees stay folded into the Library editor.
	assert.doesNotMatch(
		extension,
		/createTreeView\("hitchquill\.(?:sessions|usage|canvases|mcps)"|registerTreeDataProvider\("hitchquill\.(?:tasks|agents|skills|terminals)"/,
	);
});

test("the Library sidebar lists every Library tab and opens the editor at it", async () => {
	const sectionsSource = await read("src/librarySections.ts");
	const tabList = library.slice(
		library.indexOf("export const LIBRARY_TABS = ["),
		library.indexOf("] as const;"),
	);
	const tabs = [...tabList.matchAll(/"(\w+)",/g)].map(([, tab]) => tab);
	assert.deepEqual(tabs, [
		"agents",
		"skills",
		"connectors",
		"canvases",
		"orchestrations",
		"memory",
		"usage",
		"activity",
		"scheduled",
		"signins",
		"history",
		"notifications",
		"feedback",
	]);
	assert.deepEqual(
		[...sectionsSource.matchAll(/tab: "(\w+)"/g)].map(([, tab]) => tab),
		tabs,
	);
	for (const label of [
		"Agents",
		"Skills",
		"Connectors",
		"Canvases & artifacts",
		"Usage",
		"Activity",
		"Scheduled",
		"History",
		"Notifications",
	])
		assert.match(sectionsSource, new RegExp(`label: "${label}"`));
	assert.match(
		sectionsSource,
		/command: "hitchquill\.openLibrary"[\s\S]*?arguments: \[section\.tab\]/,
	);
	assert.ok(
		contributes.menus["view/title"].some(
			(entry) =>
				entry.command === "hitchquill.openLibrary" &&
				entry.when === "view == hitchquill.librarySections",
		),
	);
	assert.ok(
		!contributes.menus["view/title"].some(
			(entry) =>
				entry.command === "hitchquill.openLibrary" &&
				entry.when === "view == hitchquill.chat",
		),
		"Chat Navigator keeps Open Library in its More menu, not its title bar",
	);
});

test("every menu and keybinding still points at a contributed command and live view", () => {
	const liveViews = new Set(
		Object.values(contributes.views).flatMap((views) =>
			views.map(({ id }) => id),
		),
	);
	for (const [menu, entries] of Object.entries(contributes.menus)) {
		for (const entry of entries) {
			if (entry.submenu) {
				assert.ok(
					contributes.submenus.some(({ id }) => id === entry.submenu),
					`${menu}: ${entry.submenu}`,
				);
				continue;
			}
			assert.ok(commands.has(entry.command), `${menu}: ${entry.command}`);
			for (const [, view] of (entry.when ?? "").matchAll(
				/view == (hitchquill\.[\w.]+)/g,
			))
				assert.ok(liveViews.has(view), `${menu}: ${entry.command} → ${view}`);
		}
	}
	for (const binding of contributes.keybindings)
		assert.ok(commands.has(binding.command), binding.command);
	const pane = contributes.keybindings.find(
		(binding) => binding.command === "hitchquill.toggleAgentPane",
	);
	assert.equal(pane.mac, "cmd+alt+b");
	assert.deepEqual(
		contributes.viewsWelcome.map(({ view }) => view),
		["hitchquill.gridLauncher"],
	);
	assert.match(
		contributes.viewsWelcome[0].contents,
		/\(command:hitchquill\.openAgentsWorkspace\)/,
	);
});

test("Library is a restorable singleton with deep-linkable tabs", () => {
	assert.ok(commands.has("hitchquill.openLibrary"));
	assert.match(
		extension,
		/command\("hitchquill\.openLibrary", \(tab\) => library\.open\(tab\)\)/,
	);
	assert.match(
		extension,
		/command\("hitchquill\.openUsage", \(\) => library\.open\("usage"\)\)/,
	);
	assert.match(
		extension,
		/registerWebviewPanelSerializer\(\s*LibraryPanel\.viewType,\s*library,?\s*\)/,
	);
	assert.match(library, /static readonly viewType = "hitchquill\.library"/);
	assert.match(library, /deserializeWebviewPanel/);
	// Library opens in a window of its own; reopening focuses it.
	assert.match(library, /if \(this\.panel\) \{\s*await this\.focusWindow\(\);/);
	assert.match(
		library,
		/libraryWindow\(this\.viewType\)[\s\S]*this\.windowSpec\(\)/,
	);
	for (const tab of [
		"agents",
		"skills",
		"connectors",
		"canvases",
		"usage",
		"activity",
		"history",
	]) {
		assert.match(library, new RegExp(`"${tab}",`));
		assert.match(view, new RegExp(`id: "${tab}"`));
	}
	assert.match(view, /vscode\.setState\(\{\s*tab: state\.tab/);
	assert.match(library, /media\("tokens\.css"\)[\s\S]*media\("library\.css"\)/);
	assert.doesNotMatch(library, /unsafe-inline|unsafe-eval/);
});

test("Library keeps every former sidebar tree action reachable", () => {
	const routes = {
		startAgent: /deps\.agents\.start\(id\)/,
		manageCustomAgents: /deps\.agents\.manageCustomAgents\(id\)/,
		cancelAgent: /deps\.agents\.cancel\(id\)/,
		openSkill: /deps\.skills\.open\(id\)/,
		toggleSkill: /deps\.skills\.toggleEnabled\(id, message\.enabled\)/,
		trustSkill: /deps\.skills\.reviewTrust\(id\)/,
		createSkill: /deps\.skills\.create\(\)/,
		addMcp: /"hitchquill\.manageMcp", "__add__"/,
		openCanvas: /"hitchquill\.openCanvas"/,
		approve: /deps\.approvals\.decide/,
		reviewTask: /"hitchquill\.reviewWorktreeIntegration", \{ id \}/,
		attachProcess: /"hitchquill\.attachAgentTerminal"/,
		restartProcess: /"hitchquill\.restartAgentTerminal"/,
		interruptProcess: /"hitchquill\.interruptAgentTerminal"/,
		closeProcess: /"hitchquill\.closeAgentTerminal"/,
		createProcess: /"hitchquill\.createAgentTerminal"/,
		shareTerminal: /"hitchquill\.shareUserTerminal"/,
		renameConversation: /"hitchquill\.renameSession"/,
		forkConversation: /"hitchquill\.forkSession"/,
		resumeConversation: /"hitchquill\.resumeSession"/,
		exportConversation: /"hitchquill\.exportSession"/,
		deleteConversation: /"hitchquill\.deleteSession"/,
		moveConversationToRoot: /"hitchquill\.removeChatFromFolder"/,
		newFolder: /"hitchquill\.createChatFolder"/,
		renameFolder: /"hitchquill\.renameChatFolder"/,
		deleteFolder: /"hitchquill\.deleteChatFolder"/,
		moveConversation: /moveChatSession\(repoRoot, id, target\)/,
		usageNode: /deps\.usage\.runNodeCommand\(id\)/,
	};
	for (const [action, route] of Object.entries(routes)) {
		assert.match(library, new RegExp(`case "${action}"`), action);
		assert.match(library, route, action);
		assert.match(
			view,
			new RegExp(`act\\("${action}"`),
			`${action} has a button`,
		);
	}
	// Skill rows show description, source root, and a real switch.
	assert.match(view, /role: "switch"/);
	assert.match(view, /skill\.alsoInClaude/);
	assert.match(library, /export function skillSource/);
});

test("Library follows the shared web interface rules", () => {
	assert.doesNotMatch(view, /innerHTML|insertAdjacentHTML/);
	assert.doesNotMatch(
		styles,
		/transition: all|outline: none;\n\}\n\.lib-search-input:focus/,
	);
	assert.match(styles, /prefers-reduced-motion/);
	assert.match(styles, /content-visibility: auto/);
	assert.match(view, /aria-live/);
	assert.match(view, /"aria-expanded"/);
	assert.match(view, /role: "tablist"/);
	assert.match(view, /ArrowRight/);
	assert.match(view, /Intl\.NumberFormat\("en-US", \{\s*style: "currency"/);
	assert.match(styles, /font-variant-numeric: tabular-nums/);
	assert.doesNotMatch(`${view}${library}`, /\.\.\.["`<]/);
	// Destructive artifact actions confirm in a modal on the host.
	assert.match(library, /"Take Down Page"/);
	assert.match(library, /modal: true/);
});

test("artifact publishing is feature-checked and the server URL is a setting", async () => {
	const artifacts = await read("src/artifacts.ts");
	const setting =
		contributes.configuration.properties["hitchquill.artifacts.serverUrl"];
	// Empty: HitchQuill on its own, with no server (local-only.test.mjs).
	assert.equal(setting.default, "");
	assert.match(artifacts, /getConfiguration\("hitchquill\.artifacts"\)/);
	assert.match(artifacts, /export function artifactServerUrl/);
	assert.match(artifacts, /typeof direct\[name\] === "function"/);
	assert.match(artifacts, /isHttpsUrl\(result\.url\)/);
	assert.match(library, /artifactsSupported\(deps\.daemon\)/);
	assert.match(library, /vscode\.env\.openExternal/);
	assert.match(library, /vscode\.env\.clipboard\.writeText/);
});

test("canvas Publish is host chrome with an inline confirm, never guest-reachable", () => {
	assert.match(canvasHost, /id="publish" class="t-btn t-primary"/);
	assert.match(
		canvasHost,
		/id="publish-visibility"><option value="private" selected>/,
	);
	assert.match(
		canvasHost,
		/message\.type === "publish" && \/\\\.html\?\$\/i\.test\(path\)/,
	);
	// The webview message handler only runs after the nonce check.
	assert.match(
		canvasHost,
		/if \(message\?\.nonce !== attached\.nonce\) return;/,
	);
	// Republish reuses the same artifact so the link stays stable.
	assert.match(canvasHost, /artifactId: attached\.artifact\?\.id/);
	// Open and Copy use the server-returned URL, not anything the view sends.
	assert.match(canvasHost, /const url = attached\.artifact\.url;/);
	assert.match(canvasHost, /Only files inside this workspace can be published/);
	assert.match(
		canvasView,
		/message\.nonce === expectedNonce &&\s*\[\s*"publishState"/,
	);
	assert.match(canvasView, /type: "publish",\s*nonce: expectedNonce/);
	assert.match(canvasView, /frame\.setAttribute\("sandbox", "allow-scripts"\)/);
	assert.doesNotMatch(canvasHost, /form-action 'self'|allow-same-origin/);
});

test("artifact sign-in is wired from setting to daemon to secure storage", async () => {
	const rpc = await read("src/rpc.ts");
	assert.match(rpc, /HITCHQUILL_ARTIFACT_SERVER_URL: artifactServerUrl\(\)/);
	assert.match(rpc, /onArtifactCredentialUpdated\(/);
	assert.match(rpc, /artifactCredentials\.credentialUpdated\(this, update\)/);
	assert.match(rpc, /artifactCredentials\.targetReady\(this\)/);
	const broker = await read("src/credentialBroker.ts");
	assert.match(broker, /setNow\(CredentialKey\.artifactServerToken/);
	assert.match(
		extension,
		/affectsConfiguration\("hitchquill\.artifacts\.serverUrl"\)/,
	);
	assert.match(extension, /configureArtifacts\(\{ serverUrl \}\)/);
	const titles = Object.fromEntries(
		contributes.commands.map(({ command, title }) => [command, title]),
	);
	// Daemon publish errors name this exact title.
	assert.equal(
		titles["hitchquill.signInArtifacts"],
		"Sign in to HitchQuill Artifacts",
	);
	assert.equal(
		titles["hitchquill.signOutArtifacts"],
		"Sign out of HitchQuill Artifacts",
	);
	assert.match(extension, /client\.signInArtifacts\(\)/);
	assert.match(extension, /vscode\.env\.openExternal\(target\)/);
	assert.match(view, /act\("signInArtifacts"\)/);
	assert.match(library, /run\("hitchquill\.signInArtifacts"\)/);
	assert.doesNotMatch(
		`${rpc}${extension}`,
		/writeFile[^\n]*artifactServerToken/,
	);
});

test("Usage tab: ranges, cost or tokens, cost killers and audit columns", () => {
	// Range and measure toggles, remembered per viewer.
	for (const range of ['"24h"', '"7d"', '"30d"', '"90d"'])
		assert.match(view, new RegExp(`\\[${range}, "`), range);
	assert.match(view, /\["cost", "Cost"\],\s*\["tokens", "Tokens"\]/);
	for (const field of [
		"usageRange",
		"usageMetric",
		"usageBreakdown",
		"usageKillers",
	])
		assert.match(view, new RegExp(`${field}: state\\.${field}`), field);
	assert.match(view, /role: "radiogroup"/);
	// Overview: totals, cost by type, breakdown by model or day.
	for (const label of [
		"Processed tokens",
		"Cached input",
		"Uncached input",
		"Output",
		"Cache savings",
		"Cost by type",
		"Breakdown",
		"Greatest cost killers",
	])
		assert.match(view, new RegExp(`"${label}"`), label);
	for (const type of ["input", "cacheRead", "cacheWrite", "output", "other"])
		assert.match(styles, new RegExp(`\\[data-type="${type}"\\]`), type);
	// Cost killers rank prompts, turns and calls, each with a way to act.
	assert.match(
		view,
		/\["prompts", "Prompts"\],\s*\["turns", "Turns"\],\s*\["calls", "Calls"\]/,
	);
	assert.match(view, /act\("openSession", \{ sessionId: item\.sessionId \}\)/);
	assert.match(view, /act\("usageNode", \{ id: item\.auditNodeId \}\)/);
	assert.match(view, /text: item\.reason/);
	assert.match(library, /case "openSession":/);
	// The audit tree keeps its drill-down and gains cache columns.
	assert.match(view, /function treeColumns\(metrics\)/);
	assert.match(view, /"Cache read"[\s\S]*"Cache write"[\s\S]*"Cache hit"/);
	// Series colours are tokens, with light-theme steps and a forced-colors path.
	assert.match(styles, /--lib-series-1: #3987e5/);
	assert.match(
		styles,
		/body\.vscode-light \.library \{\s*--lib-series-1: #2a78d6/,
	);
	assert.match(styles, /@media \(forced-colors: active\)/);
});

test("every Library tab has a toolbar entry, so selecting it can't fail to render", async () => {
	const script = await read("media/library.js");
	const tabs = [
		...script
			.slice(script.indexOf("const TABS = ["), script.indexOf("// Business"))
			.matchAll(/id: "(\w+)"/g),
	].map((match) => match[1]);
	const actions = script.slice(
		script.indexOf("function tabActions"),
		script.indexOf("function renderShell"),
	);
	for (const tab of tabs)
		assert.match(actions, new RegExp(`\\b${tab}:\\s`), `${tab} toolbar`);
});

test("pick dialogs strip quick-pick icon markup instead of drawing it", async () => {
	const dialogs = await read("src/dialogs.ts");
	assert.match(dialogs, /function withoutIcons/);
	assert.match(dialogs, /label: withoutIcons\(/);
});

test("dialogs a Library action opens come up beside the Library, not behind it in the main window", async () => {
	const dialogs = await read("src/dialogs.ts");
	assert.match(dialogs, /export function inOwnWindow/);
	assert.match(dialogs, /showInWindow\(\{ \.\.\.DIALOG_WINDOW, title \}/);
	assert.match(library, /inOwnWindow\(\s*\(\) => this\.act\(message\),/);
	// Plugins are not a connector: no button for them in the Connectors toolbar.
	const view = await read("media/library.js");
	assert.doesNotMatch(view, /act\("managePlugins"\)/);
});

test("a popped-out chat and the Grid also open their dialogs in a window of their own", async () => {
	const chat = await read("src/chat.ts");
	const multi = await read("src/multiChat.ts");
	assert.match(chat, /inOwnWindow\(\(\) => this\.receive\(message\), \{/);
	assert.match(multi, /controller\.inOwnWindow = windowed/);
	assert.match(multi, /this\.workspaceInOwnWindow = windowed/);
	assert.match(
		multi,
		/inOwnWindow\(\(\) => this\.receiveWorkspaceMessage\(message\), \{/,
	);
});

test("'Filed in <folder>' goes away by itself; a question that needs an answer stays", async () => {
	const chat = await read("media/chat.js");
	assert.match(chat, /const FILED_NOTICE_MS = 12_000/);
	assert.match(chat, /filedNoticeTimer = setTimeout\(close, ms\)/);
	// Only the unanswered suggestion carries the auto-file question.
	const start = chat.indexOf("function renderFolderSuggestion");
	const filed = chat.slice(start, chat.indexOf("return;", start));
	assert.doesNotMatch(filed, /Auto-file high-confidence/);
});

test("the bundled daemon gets room to grow its heap", async () => {
	const rpc = await read("src/rpc.ts");
	assert.match(rpc, /"--max-old-space-size=8192", bundledDaemon/);
});

test("a failing connector explains itself in a sentence, with the raw error behind Technical details", async () => {
	const { plainMcpError, isTimeoutError } = await import(
		"../extension/media/connector-ui.mjs"
	);
	assert.equal(
		plainMcpError("MCP request timed out").summary,
		"The server didn't answer within 30 seconds.",
	);
	assert.equal(isTimeoutError("MCP request timed out"), true);
	assert.equal(isTimeoutError("returned 401"), false);
	assert.match(plainMcpError("returned 401").summary, /rejected/);
	// Anything unknown still gets a sentence.
	assert.ok(plainMcpError("weird").summary.length > 10);
	assert.ok(plainMcpError(undefined).summary.length > 10);
	assert.match(view, /plainMcpError\(raw, \{/);
	// A server never signed in to refuses its first try with the same 401: it
	// is not "your saved sign-in" that was rejected.
	assert.match(
		plainMcpError("returned 401", { neverSignedIn: true }).summary,
		/Sign in to connect/,
	);
	assert.match(
		plainMcpError("returned 401", { neverSignedIn: false }).summary,
		/rejected/,
	);
	assert.match(
		plainMcpError("ECONNREFUSED", { neverSignedIn: true }).summary,
		/couldn't reach/,
	);
	assert.match(
		view,
		/neverSignedIn:[\s\S]{0,160}!server\.health\?\.lastConnectedAt/,
	);
	assert.match(view, /text: "Technical details"/);
	assert.match(view, /"aria-expanded": open \? "true" : "false"/);
	// The chip keeps the existing wording.
	for (const label of [
		"Not responding",
		"Session expired",
		"Sign-in needed",
		"Connected",
	])
		assert.match(view, new RegExp(`"${label}"`));
});

test("diagnostics text carries the status and error but no query string", async () => {
	const { diagnosticsText, safeAddress } = await import(
		"../extension/media/connector-ui.mjs"
	);
	assert.equal(
		safeAddress("https://x.example/mcp?key=secret"),
		"https://x.example/mcp",
	);
	const text = diagnosticsText(
		{
			id: "jira",
			state: "error",
			url: "https://x.example/mcp?key=secret",
			tools: ["a"],
			health: { lastError: "MCP request timed out" },
		},
		undefined,
		{ text: "Not responding" },
	);
	assert.match(text, /Connector: jira/);
	assert.match(text, /Status: Not responding/);
	assert.match(text, /Error: MCP request timed out/);
	assert.doesNotMatch(text, /secret/);
});

test("Retry and sign-in answer at once: local connecting state, spinner, Cancel, no invented attempt count", async () => {
	const { serverSignature, elapsedText } = await import(
		"../extension/media/connector-ui.mjs"
	);
	// The local state is set before the host is asked.
	const start = view.slice(view.indexOf("function startConnecting"));
	assert.ok(
		start.indexOf("connecting.set(server.id") <
			start.indexOf('act("manageMcp"'),
	);
	assert.match(view, /chip: "Connecting…", button: "Connecting"/);
	assert.match(view, /class: "lib-spinner", "aria-hidden": "true"/);
	assert.match(view, /text: "Cancel"/);
	// Cancel only clears local state; the host's late answer is ignored.
	assert.match(view, /stopConnecting\(server\.id\);\s*renderPanel\(\)/);
	assert.match(view, /opId && entry\.opId !== opId/);
	// The next server-state update, or the host's answer, ends it.
	assert.match(view, /reconcileConnecting\(message\.data\)/);
	assert.match(view, /message\.type === "mcpActionDone"/);
	assert.match(library, /type: "mcpActionDone"/);
	// Elapsed seconds only: the daemon's attempt count is not in the data.
	assert.doesNotMatch(view, /Attempt \d|Attempt \$\{|of 3/);
	assert.equal(elapsedText("reconnect", 0, 12_400), "Trying for 12s");
	assert.match(elapsedText("signin", 0, 5000), /5s/);
	const server = { state: "error", health: { lastError: "x" } };
	assert.equal(serverSignature(server), serverSignature({ ...server }));
	assert.notEqual(
		serverSignature(server),
		serverSignature({ state: "connected", health: {} }),
	);
	// The spinner stops spinning for people who ask for less motion.
	assert.match(
		styles,
		/prefers-reduced-motion: reduce\)[\s\S]*?\.lib-spinner \{\s*animation: none/,
	);
});

test("connected connector rows get Re-authenticate (or Change token) and a menu of host-supported actions", async () => {
	assert.match(view, /button\("Re-authenticate", signInNow/);
	assert.match(view, /Re-authenticate \$\{server\.id\} in your browser/);
	assert.match(view, /button\("Change token"/);
	const menu = view.slice(
		view.indexOf("`More actions for ${server.id}`,\n\t\t\t\t\t\t["),
	);
	for (const label of [
		"Reconnect",
		"Re-authenticate",
		"Restart server",
		"Copy diagnostics",
	])
		assert.ok(menu.slice(0, 1200).includes(`label: "${label}"`), label);
	// Every action the page asks the host for is one the host allows.
	const allowed = library.slice(
		library.indexOf("const MCP_ACTIONS"),
		library.indexOf("]);", library.indexOf("const MCP_ACTIONS")),
	);
	for (const action of ["Reconnect", "Restart", "Sign in with browser"])
		assert.ok(allowed.includes(`"${action}"`), action);
	assert.match(view, /startConnecting\(server, "restart", "Restart"\)/);
	assert.match(library, /case "copyDiagnostics"/);
	// The menu closes on Escape and on a click outside, and is keyboard-operable.
	assert.match(view, /event\.key === "Escape"/);
	assert.match(
		view,
		/addEventListener\("pointerdown"|document\.addEventListener\(\s*"pointerdown"/,
	);
	assert.match(view, /"aria-haspopup": "menu"/);
});

test("the Connectors tab opens with an attention banner only when something needs attention", async () => {
	// The banner is built from the failing rows and is null when there are none.
	assert.match(view, /parts\.push\(attentionBanner\(data\)\)/);
	assert.match(view, /if \(!items\.length\) return null;/);
	assert.match(view, /need\$\{|"needs" : "need"/);
	assert.match(view, /plural\(items\.length, "connector"\)/);
	assert.match(view, /Retry connecting to \$\{first\.name\}/);
	const { attentionPhrase } = await import(
		"../extension/media/connector-ui.mjs"
	);
	assert.equal(attentionPhrase("Not responding"), "isn't responding");
	assert.equal(
		attentionPhrase("Session expired"),
		"needs you to sign in again",
	);
	assert.match(styles, /\.lib-attn-banner \{/);
});
