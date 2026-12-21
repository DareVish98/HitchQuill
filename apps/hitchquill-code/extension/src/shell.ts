import * as vscode from "vscode";
import { serverConfigured } from "./artifacts";
import { showMenuPick } from "./dialogs";
import { isBusiness } from "./edition";
import type { EditionService } from "./editionService";
import { loginGateDisabled } from "./loginState";
import {
	type AccountMenu,
	accountItems,
	FULL_WIDTH,
	findAccountItem,
	findSearchItem,
	footerConnection,
	footerWorkspace,
	initials,
	parseRoute,
	recentFolders,
	routeForViewType,
	routeTarget,
	type SearchItem,
	ShellHistory,
	type ShellPlace,
	type ShellRoute,
	searchItems,
	workspaceChat,
} from "./shellLogic";
import { shellOn } from "./windows";
import {
	closeWorkspaceEmpty,
	showWorkspaceEmpty,
	WORKSPACE_EMPTY_VIEW,
} from "./workspaceEmpty";

/** Context keys the editor's top bar reads (vendor titlebar/hitchquillShell.ts). */
const CONTEXT = {
	route: "hitchquill.shell.route",
	admin: "hitchquill.shell.admin",
	initials: "hitchquill.shell.initials",
	canBack: "hitchquill.shell.canBack",
	canForward: "hitchquill.shell.canForward",
} as const;

type ConnectionStatus = "connected" | "disconnected" | "reconnecting";

/** The agent's connection, for the footer. */
export type ShellConnection = {
	onStatus(listener: (status: ConnectionStatus) => void): vscode.Disposable;
};

const setContext = (key: string, value: unknown) =>
	vscode.commands.executeCommand("setContext", key, value);

/**
 * The business view's app shell: the screens in the top bar, the account menu
 * and the footer. The bar is the editor's own; this decides what each screen
 * opens and tells the bar which one is showing.
 */
type ChatSummary = Parameters<typeof searchItems>[0]["chats"][number];

/** A chat's editor tab, and the Board (the orchestrations workspace). */
const CHAT_PANEL_TYPE = "hitchquill.chatPanel";
/** How long a closed chat keeps the Workspace on screen. */
const KEEP_WORKSPACE_MS = 1500;
const BOARD_TYPE = "hitchquill.agentsWorkspace";

export function registerShell(
	context: vscode.ExtensionContext,
	edition: EditionService,
	/** The newest chats for ⌘K; a failure just leaves them out. */
	recentChats: () => Promise<readonly ChatSummary[]> = async () => [],
	connection?: ShellConnection,
): void {
	let route: ShellRoute = "workspace";
	// When the Workspace last gave way to another screen: closing a chat
	// brings the next tab forward a moment before the close is reported.
	let leftWorkspaceAt = 0;
	const show = (next: ShellRoute) => {
		if (route === "workspace" && next !== "workspace")
			leftWorkspaceAt = Date.now();
		route = next;
		void setContext(CONTEXT.route, next);
	};

	// Back and forward: every screen and chat brought to the front.
	const history = new ShellHistory();
	let moving = false;
	const navState = () => {
		const front = vscode.window.tabGroups.activeTabGroup.activeTab;
		const away = Boolean(
			front && history.current?.tab && history.current.tab !== front,
		);
		void setContext(CONTEXT.canBack, history.canBack || away);
		void setContext(CONTEXT.canForward, history.canForward);
	};
	const visit = (tab: vscode.Tab | undefined, at: ShellRoute) => {
		if (moving) return;
		const input = tab?.input;
		// A form asked for an answer: a moment, not a place to come back to.
		if (
			input instanceof vscode.TabInputWebview &&
			input.viewType.endsWith("hitchquill.dialog")
		)
			return;
		const current = history.current;
		// The same tab with a new title (a chat named itself): the same place.
		if (tab && current?.tab === tab) {
			current.label = tab.label;
			return;
		}
		history.visit({
			route: at,
			...(tab
				? {
						tab,
						label: tab.label,
						...(input instanceof vscode.TabInputWebview
							? { viewType: input.viewType }
							: {}),
					}
				: {}),
		});
		navState();
	};
	const findTab = (place: ShellPlace) => {
		for (const group of vscode.window.tabGroups.all) {
			const tabs = group.tabs;
			let index = place.tab ? tabs.indexOf(place.tab as vscode.Tab) : -1;
			if (index < 0 && place.viewType)
				index = tabs.findIndex(
					(tab) =>
						tab.input instanceof vscode.TabInputWebview &&
						tab.input.viewType === place.viewType &&
						tab.label === place.label,
				);
			if (index >= 0) return { group, index };
		}
		return undefined;
	};
	// The panes around a screen: the Workspace keeps its chats and Review,
	// every other screen is full width.
	const layoutFor = async (at: ShellRoute) => {
		const layout =
			at === "workspace"
				? [
						"workbench.view.extension.hitchquill",
						"workbench.view.extension.hitchquillReview",
						"workbench.action.focusActiveEditorGroup",
					]
				: FULL_WIDTH;
		for (const command of layout) await vscode.commands.executeCommand(command);
	};
	const go = async (place: ShellPlace | undefined) => {
		if (!place) return;
		navState();
		moving = true;
		try {
			const found = place.viewType || place.tab ? findTab(place) : undefined;
			show(place.route);
			if (found) {
				if (found.group !== vscode.window.tabGroups.activeTabGroup)
					await vscode.commands.executeCommand(
						"workbench.action.focusFirstEditorGroup",
					);
				await vscode.commands.executeCommand(
					"workbench.action.openEditorAtIndex",
					found.index,
				);
				await layoutFor(place.route);
			} else {
				// Closed since: the screen itself, as its tab would open it.
				if (place.viewType || place.tab) history.forget(place);
				await vscode.commands.executeCommand(
					"hitchquill.shell.navigate",
					place.route,
				);
			}
		} finally {
			setTimeout(() => {
				moving = false;
				navState();
			}, 250);
		}
	};

	const identity = () => {
		void setContext(CONTEXT.admin, edition.isAdmin);
		void setContext(CONTEXT.initials, initials(edition.displayName));
		footer.update();
	};

	// The chat the Workspace last showed, to come back to.
	let lastChat: { label: string; viewType: string } | undefined;
	const lastChatIndex = () => {
		if (!lastChat) return -1;
		const tabs = vscode.window.tabGroups.activeTabGroup.tabs;
		return tabs.findIndex(
			(tab) =>
				tab.label === lastChat?.label &&
				tab.input instanceof vscode.TabInputWebview &&
				tab.input.viewType === lastChat.viewType,
		);
	};

	// An open chat tab (any), for the Workspace to come back to.
	const isChatTab = (tab: vscode.Tab) =>
		tab.input instanceof vscode.TabInputWebview &&
		tab.input.viewType.endsWith(CHAT_PANEL_TYPE);
	const openChatIndex = () =>
		vscode.window.tabGroups.activeTabGroup.tabs.findIndex(isChatTab);
	// Closing a chat keeps the Workspace on screen: the editor brings forward
	// whichever tab was used last (often another screen), which must not take
	// over the top bar, and the closed chat must not open again by itself.
	let keepWorkspaceUntil = 0;
	let recheck: ReturnType<typeof setTimeout> | undefined;
	let closedChats = false;
	const noteClosed = (event: vscode.TabChangeEvent) => {
		const chats = event.closed.filter(isChatTab);
		if (
			!chats.length ||
			(route !== "workspace" && Date.now() - leftWorkspaceAt > 500)
		)
			return;
		closedChats = true;
		if (chats.some((tab) => tab.label === lastChat?.label))
			lastChat = undefined;
		keepWorkspaceUntil = Date.now() + KEEP_WORKSPACE_MS;
		void vscode.commands.executeCommand("hitchquill.shell.workspace");
		// Once the wait is over, the tab in front says the screen again: a
		// screen left in front (Headquarters opening as the app starts) must
		// not keep "Workspace" and its tab strip over it.
		clearTimeout(recheck);
		recheck = setTimeout(follow, KEEP_WORKSPACE_MS + 50);
	};

	// The tab in front says which screen is showing.
	const follow = () => {
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		const next = routeForViewType(
			input instanceof vscode.TabInputWebview ? input.viewType : undefined,
		);
		// A chat just closed: the screen the editor brought forward stays
		// behind the Workspace, which shows the next chat or "Open a chat".
		if (next && next !== "workspace" && Date.now() < keepWorkspaceUntil) return;
		if (!next) {
			// A file or settings page in front: Back returns to the screen.
			navState();
			return;
		}
		const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
		// A chat in front: the empty Workspace page has done its job.
		if (
			next === "workspace" &&
			input instanceof vscode.TabInputWebview &&
			!input.viewType.endsWith(WORKSPACE_EMPTY_VIEW)
		)
			closeWorkspaceEmpty();
		// The Board opened from the Orchestrations page is still that screen;
		// a chat in front is the Workspace.
		if (
			next === "workspace" &&
			route === "orchestrations" &&
			input instanceof vscode.TabInputWebview &&
			input.viewType.endsWith(BOARD_TYPE)
		) {
			visit(tab, route);
			return;
		}
		if (
			next === "workspace" &&
			tab &&
			input instanceof vscode.TabInputWebview &&
			!input.viewType.endsWith(WORKSPACE_EMPTY_VIEW)
		)
			lastChat = { label: tab.label, viewType: input.viewType };
		show(next);
		visit(tab, next);
	};

	// When the tab in front closes, the event can still name it as active and
	// no second event says which tab took its place: the top bar then kept
	// "Workspace" over the Scheduled screen. Look again once the editor has
	// settled.
	let settle: ReturnType<typeof setTimeout> | undefined;
	const followSoon = () => {
		follow();
		if (settle) clearTimeout(settle);
		settle = setTimeout(() => {
			settle = undefined;
			follow();
		}, 60);
	};

	const footer = new ShellFooter(edition, connection);
	const menuItems = () =>
		accountItems({
			developer: !isBusiness(),
			canSwitchView: edition.canSwitchView,
			workAccount: !loginGateDisabled(),
			signedIn: Boolean(edition.displayName),
			...(edition.displayName ? { name: edition.displayName } : {}),
		});

	context.subscriptions.push(
		{ dispose: () => clearTimeout(recheck) },
		footer,
		vscode.commands.registerCommand(
			"hitchquill.shell.navigate",
			async (value: unknown) => {
				const next = parseRoute(value);
				if (!next) return;
				if (next === "admin" && !edition.isAdmin) return;
				show(next);
				const target = routeTarget(next);
				const open = () =>
					vscode.commands.executeCommand(
						target.command,
						...(target.arg === undefined ? [] : [target.arg]),
					);
				if (next !== "workspace") {
					// A full-width screen: the side bars go at once, without
					// waiting for the screen to load what it shows.
					await Promise.all([
						open(),
						...(target.after ?? []).map((command) =>
							vscode.commands.executeCommand(command),
						),
					]);
					return;
				}
				await open();
				for (const command of target.after ?? [])
					await vscode.commands.executeCommand(command);
			},
		),
		// The Workspace's middle: the chat in front stays; otherwise the newest
		// chat, or "Open a chat" when there is none. With no tab strip, the
		// screen left in front would otherwise show here.
		vscode.commands.registerCommand("hitchquill.shell.workspace", async () => {
			const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
			const type =
				input instanceof vscode.TabInputWebview ? input.viewType : undefined;
			if (
				type &&
				!type.endsWith(WORKSPACE_EMPTY_VIEW) &&
				routeForViewType(type) === "workspace"
			)
				return;
			// Back to the chat that was in front, already open: no wait for the
			// list of chats.
			const last = lastChatIndex();
			const index = last >= 0 ? last : openChatIndex();
			if (index >= 0) {
				await vscode.commands.executeCommand(
					"workbench.action.openEditorAtIndex",
					index,
				);
				return;
			}
			// Every chat closed by hand: the Workspace waits for the next one
			// rather than opening a chat again by itself.
			if (closedChats) {
				showWorkspaceEmpty(context);
				return;
			}
			const id = workspaceChat(await recentChats().catch(() => []));
			// Another screen was chosen while the chats were read: no chat
			// opens over it.
			if (route !== "workspace") return;
			if (id) {
				closeWorkspaceEmpty();
				await vscode.commands.executeCommand("hitchquill.openSession", id);
			} else showWorkspaceEmpty(context);
		}),
		// ⌘K in the shell: jump to a screen, a chat or a Library section, or on
		// to the editor's own file and command search.
		vscode.commands.registerCommand("hitchquill.shell.search", async () => {
			const chats = await recentChats().catch(() => []);
			const items = searchItems({
				admin: edition.isAdmin,
				developer: !isBusiness(),
				server: serverConfigured(),
				chats,
				openEditors: openEditors().map(({ id, label, description }) => ({
					id,
					label,
					...(description ? { description } : {}),
				})),
				now: Date.now(),
			});
			// A menu over the window with its search box: the chat stays in view.
			const picked = await showMenuPick(withSeparators(items), {
				placeHolder: "Search chats, screens, Library and commands",
				matchOnDescription: true,
				search: true,
			});
			const item = findSearchItem(items, picked?.id);
			if (!item) return;
			await vscode.commands.executeCommand(
				item.command,
				...(item.arg === undefined ? [] : [item.arg]),
			);
		}),
		// Admin opens in the editor's own browser, a real browser tab whose
		// sign-in sticks (a webview frame cannot carry the server's cookie). An
		// editor without one opens the system browser instead.
		vscode.commands.registerCommand("hitchquill.shell.admin", async () => {
			if (!edition.isAdmin) return;
			// A screen of the app, with the person's own sign-in: no browser.
			await vscode.commands.executeCommand("hitchquill.openAdmin");
		}),
		// A file, diff or settings page open behind the screens, brought to the front.
		vscode.commands.registerCommand(
			"hitchquill.shell.showEditor",
			async (id: unknown) => {
				const editor = openEditors().find((item) => item.id === id);
				if (editor) await editor.show();
			},
		),
		// The profile menu under the account button (drawn by the top bar,
		// vendor titlebar/hitchquillShell.ts): what it shows, and running a row.
		vscode.commands.registerCommand(
			"hitchquill.shell.accountMenu",
			(): AccountMenu => {
				const name = edition.displayName;
				const email = edition.email;
				const workAccount = !loginGateDisabled();
				return {
					...(name ? { name } : {}),
					...(email && email !== name ? { email } : {}),
					initials: initials(name),
					status: name
						? workAccount
							? "Signed in with Azure AD"
							: "Signed in"
						: workAccount
							? "Not signed in"
							: "Working on this computer",
					view: isBusiness() ? "business" : "developer",
					version: String(context.extension.packageJSON.version ?? ""),
					items: menuItems(),
				};
			},
		),
		vscode.commands.registerCommand(
			"hitchquill.shell.accountRun",
			async (id: unknown) => {
				// Only rows from our own list run.
				const item = findAccountItem(menuItems(), id);
				if (!item) return;
				await vscode.commands.executeCommand(
					item.command,
					...(item.arg === undefined ? [] : [item.arg]),
				);
			},
		),
		// The same rows from the command palette, where there is no top bar.
		vscode.commands.registerCommand("hitchquill.shell.account", async () => {
			const items = menuItems();
			const picked = await showMenuPick(
				items.map((item) => ({
					label: item.label,
					...(item.description ? { description: item.description } : {}),
					id: item.id,
				})),
				{ title: "Account", placeHolder: "Preferences and profile" },
			);
			const item = findAccountItem(items, picked?.id);
			if (!item) return;
			await vscode.commands.executeCommand(
				item.command,
				...(item.arg === undefined ? [] : [item.arg]),
			);
		}),
		// The view switch and a new launch put the panes back for the screen showing.
		vscode.commands.registerCommand("hitchquill.shell.layout", () =>
			layoutFor(route),
		),
		// Open recent as the app's own menu, not the editor's list at the top.
		vscode.commands.registerCommand("hitchquill.shell.openRecent", async () => {
			let paths: string[] = [];
			try {
				const recent = await vscode.commands.executeCommand<{
					workspaces?: Array<{ folderUri?: vscode.Uri }>;
				}>("_workbench.getRecentlyOpened");
				paths = (recent?.workspaces ?? [])
					.map((entry) => entry.folderUri)
					.filter((uri): uri is vscode.Uri => uri?.scheme === "file")
					.map((uri) => uri.fsPath);
			} catch {
				await vscode.commands.executeCommand("workbench.action.openRecent");
				return;
			}
			const folders = recentFolders(paths, {
				current: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
				home: process.env.HOME ?? process.env.USERPROFILE,
			});
			const picked = await showMenuPick<vscode.QuickPickItem & { id?: string }>(
				[
					{ label: "$(folder-opened) Open folder…", id: "browse" },
					...(folders.length
						? [
								{
									label: "Recent",
									kind: vscode.QuickPickItemKind.Separator,
								},
								...folders.map((folder) => ({
									label: `$(folder) ${folder.label}`,
									description: folder.description,
									id: folder.path,
								})),
							]
						: []),
				],
				{ title: "Open a folder", placeHolder: "This window switches to it" },
			);
			if (!picked?.id) return;
			if (picked.id === "browse") {
				await vscode.commands.executeCommand(
					"workbench.action.files.openFolder",
				);
				return;
			}
			await vscode.commands.executeCommand(
				"vscode.openFolder",
				vscode.Uri.file(picked.id),
			);
		}),
		vscode.commands.registerCommand("hitchquill.shell.back", () => {
			// Settings, a file or a diff in front: back is the screen behind it.
			const front = vscode.window.tabGroups.activeTabGroup.activeTab;
			const current = history.current;
			if (front && current && current.tab !== front && findTab(current))
				return go(current);
			return go(history.back());
		}),
		vscode.commands.registerCommand("hitchquill.shell.forward", () =>
			go(history.forward()),
		),
		vscode.window.tabGroups.onDidChangeTabGroups(followSoon),
		vscode.window.tabGroups.onDidChangeTabs((event) => {
			noteClosed(event);
			followSoon();
		}),
		edition.onDidChange(identity),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("workbench.hitchquill.shell"))
				footer.update();
		}),
	);
	show(route);
	identity();
	follow();
	navState();
	// With no tab strip, an app with nothing open would show the editor's own
	// empty screen: start on the Workspace instead, and go back to it whenever
	// the last screen closes.
	const nothingOpen = () =>
		vscode.window.tabGroups.all.every((group) => group.tabs.length === 0);
	const toWorkspace = () => {
		if (!shellOn() || !nothingOpen()) return;
		void vscode.commands.executeCommand(
			"hitchquill.shell.navigate",
			"workspace",
		);
	};
	const startup = setTimeout(toWorkspace, 800);
	// The editor can bring its saved tabs back after the first look, without
	// reporting a change: the top bar then kept "Workspace" and its tab strip
	// over Headquarters. Look again once the window has settled, and whenever
	// it comes back to the front.
	const settled = [800, 2500, 6000].map((ms) => setTimeout(follow, ms));
	let closing: ReturnType<typeof setTimeout> | undefined;
	context.subscriptions.push(
		{ dispose: () => clearTimeout(startup) },
		{ dispose: () => settled.forEach(clearTimeout) },
		vscode.window.onDidChangeWindowState((state) => {
			if (state.focused) follow();
		}),
		{ dispose: () => clearTimeout(closing) },
		vscode.window.tabGroups.onDidChangeTabs((event) => {
			if (!event.closed.length) return;
			clearTimeout(closing);
			closing = setTimeout(toWorkspace, 300);
		}),
	);
}

/**
 * Files, diffs and other editors that are not one of the app's screens. With
 * no tab strip there is no other way back to them, so ⌘K lists them.
 */
function openEditors(): Array<{
	id: string;
	label: string;
	description?: string;
	show(): Thenable<unknown>;
}> {
	const list: ReturnType<typeof openEditors> = [];
	for (const group of vscode.window.tabGroups.all)
		group.tabs.forEach((tab, index) => {
			const id = `${group.viewColumn}:${index}`;
			const input = tab.input;
			const where = (uri: vscode.Uri) =>
				vscode.workspace.asRelativePath(uri, false);
			if (input instanceof vscode.TabInputText)
				list.push({
					id,
					label: tab.label,
					description: where(input.uri),
					show: () =>
						vscode.window.showTextDocument(input.uri, {
							viewColumn: group.viewColumn,
						}),
				});
			else if (input instanceof vscode.TabInputTextDiff)
				list.push({
					id,
					label: tab.label,
					description: `Changes · ${where(input.modified)}`,
					show: () =>
						vscode.commands.executeCommand(
							"vscode.diff",
							input.original,
							input.modified,
							tab.label,
							{ viewColumn: group.viewColumn },
						),
				});
			else if (
				input instanceof vscode.TabInputCustom ||
				input instanceof vscode.TabInputNotebook
			)
				list.push({
					id,
					label: tab.label,
					description: where(input.uri),
					show: () =>
						vscode.commands.executeCommand("vscode.open", input.uri, {
							viewColumn: group.viewColumn,
						}),
				});
		});
	return list;
}

/**
 * The footer: which view this is (a click switches, for those who may) and
 * usage. Its entries are named "HitchQuill: footer …" so the editor keeps them
 * in the business view's status bar, where nothing else shows.
 */
class ShellFooter implements vscode.Disposable {
	private readonly workspace: vscode.StatusBarItem;
	private readonly view: vscode.StatusBarItem;
	private readonly usage: vscode.StatusBarItem;
	private readonly terminal: vscode.StatusBarItem;
	private readonly connectionItem: vscode.StatusBarItem;
	private readonly folders: vscode.Disposable;
	private readonly statusListener: vscode.Disposable | undefined;
	private status: ConnectionStatus;

	constructor(
		private readonly edition: EditionService,
		connection?: ShellConnection,
	) {
		// Right: the agent's connection and the sign-in, only when something is wrong.
		this.connectionItem = vscode.window.createStatusBarItem(
			"hitchquill.footer.connection",
			vscode.StatusBarAlignment.Right,
			21,
		);
		this.connectionItem.name = "HitchQuill: footer connection";
		// Quiet while the agent starts: only a dropped connection is news.
		this.status = "connected";
		this.statusListener = connection?.onStatus((status) => {
			this.status = status;
			this.update();
		});
		// Left: the folder this window works in; a click opens another.
		this.workspace = vscode.window.createStatusBarItem(
			"hitchquill.footer.workspace",
			vscode.StatusBarAlignment.Left,
			100,
		);
		this.workspace.name = "HitchQuill: footer workspace";
		this.workspace.command = "hitchquill.shell.openRecent";
		// The developer view's terminal, one click away (there is no panel bar).
		this.terminal = vscode.window.createStatusBarItem(
			"hitchquill.footer.terminal",
			vscode.StatusBarAlignment.Left,
			99,
		);
		this.terminal.name = "HitchQuill: footer terminal";
		this.terminal.text = "$(terminal) Terminal";
		this.terminal.tooltip = "Open the terminal";
		this.terminal.command = "workbench.action.terminal.toggleTerminal";
		this.folders = vscode.workspace.onDidChangeWorkspaceFolders(() =>
			this.update(),
		);
		this.view = vscode.window.createStatusBarItem(
			"hitchquill.footer.view",
			vscode.StatusBarAlignment.Right,
			20,
		);
		this.view.name = "HitchQuill: footer view";
		this.usage = vscode.window.createStatusBarItem(
			"hitchquill.footer.usage",
			vscode.StatusBarAlignment.Right,
			19,
		);
		this.usage.name = "HitchQuill: footer usage";
		this.usage.text = "Usage";
		this.usage.tooltip = "What you have used this month";
		this.usage.command = {
			title: "Usage",
			command: "hitchquill.openLibrary",
			arguments: ["usage"],
		};
	}

	update(): void {
		if (!shellOn()) {
			this.connectionItem.hide();
			this.workspace.hide();
			this.view.hide();
			this.usage.hide();
			this.terminal.hide();
			return;
		}
		// Each chat picks its own project, so a window with no folder says
		// nothing here rather than "No folder".
		const folder = footerWorkspace(vscode.workspace.name);
		if (folder) {
			this.workspace.text = `$(folder) ${folder.label}`;
			this.workspace.tooltip = folder.tooltip;
			this.workspace.show();
		} else this.workspace.hide();
		if (!isBusiness()) {
			// The developer view: every tool, in the app's screens.
			this.view.text = "Developer view";
			this.view.tooltip =
				"Switch to the business view: plain language and fewer tools";
			this.view.command = "hitchquill.switchToBusinessView";
		} else if (this.edition.canSwitchView) {
			this.view.text = "Business view";
			this.view.tooltip = "Switch to the developer view: every tool";
			this.view.command = "hitchquill.switchToDeveloperView";
		} else {
			this.view.text = "Business view";
			this.view.tooltip = "Your account uses the business view";
			this.view.command = undefined;
		}
		this.view.show();
		this.usage.show();
		const connection = footerConnection({
			status: this.status,
			workAccount: !loginGateDisabled(),
			signedIn: Boolean(this.edition.displayName),
		});
		if (connection) {
			this.connectionItem.text = connection.text;
			this.connectionItem.tooltip = connection.tooltip;
			this.connectionItem.command = connection.command;
			this.connectionItem.backgroundColor = connection.warning
				? new vscode.ThemeColor("statusBarItem.warningBackground")
				: undefined;
			this.connectionItem.show();
		} else this.connectionItem.hide();
		if (isBusiness()) this.terminal.hide();
		else this.terminal.show();
	}

	dispose(): void {
		this.statusListener?.dispose();
		this.connectionItem.dispose();
		this.folders.dispose();
		this.workspace.dispose();
		this.view.dispose();
		this.usage.dispose();
		this.terminal.dispose();
	}
}

/** The picker's rows with a heading before each group. */
function withSeparators(
	items: readonly SearchItem[],
): Array<vscode.QuickPickItem & { id?: string }> {
	const rows: Array<vscode.QuickPickItem & { id?: string }> = [];
	let group: string | undefined;
	for (const item of items) {
		if (item.group !== group) {
			group = item.group;
			rows.push({ label: group, kind: vscode.QuickPickItemKind.Separator });
		}
		rows.push({
			label: item.label,
			...(item.description ? { description: item.description } : {}),
			id: item.id,
		});
	}
	return rows;
}
