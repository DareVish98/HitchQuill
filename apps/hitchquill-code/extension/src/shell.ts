import * as vscode from "vscode";
import { artifactServerUrl } from "./artifacts";
import { showMenuPick } from "./dialogs";
import { isBusiness } from "./edition";
import type { EditionService } from "./editionService";
import { loginGateDisabled } from "./loginState";
import {
	type AccountMenu,
	accountItems,
	adminPage,
	findAccountItem,
	findSearchItem,
	footerWorkspace,
	initials,
	parseRoute,
	routeForViewType,
	routeTarget,
	type SearchItem,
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
} as const;

const setContext = (key: string, value: unknown) =>
	vscode.commands.executeCommand("setContext", key, value);

/**
 * The business view's app shell: the screens in the top bar, the account menu
 * and the footer. The bar is the editor's own; this decides what each screen
 * opens and tells the bar which one is showing.
 */
type ChatSummary = Parameters<typeof searchItems>[0]["chats"][number];

export function registerShell(
	context: vscode.ExtensionContext,
	edition: EditionService,
	/** The newest chats for ⌘K; a failure just leaves them out. */
	recentChats: () => Promise<readonly ChatSummary[]> = async () => [],
): void {
	let route: ShellRoute = "workspace";
	const show = (next: ShellRoute) => {
		route = next;
		void setContext(CONTEXT.route, next);
	};

	const identity = () => {
		void setContext(CONTEXT.admin, edition.isAdmin);
		void setContext(CONTEXT.initials, initials(edition.displayName));
		footer.update();
	};

	// The tab in front says which screen is showing.
	const follow = () => {
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		const next = routeForViewType(
			input instanceof vscode.TabInputWebview ? input.viewType : undefined,
		);
		if (!next) return;
		// A chat in front: the empty Workspace page has done its job.
		if (
			next === "workspace" &&
			input instanceof vscode.TabInputWebview &&
			!input.viewType.endsWith(WORKSPACE_EMPTY_VIEW)
		)
			closeWorkspaceEmpty();
		// The Board opened from the Orchestrations page is still that screen.
		if (next === "workspace" && route === "orchestrations") return;
		show(next);
	};

	const footer = new ShellFooter(edition);
	const menuItems = () =>
		accountItems({
			developer: !isBusiness(),
			canSwitchView: edition.canSwitchView,
			workAccount: !loginGateDisabled(),
			...(edition.displayName ? { name: edition.displayName } : {}),
		});

	context.subscriptions.push(
		footer,
		vscode.commands.registerCommand(
			"hitchquill.shell.navigate",
			async (value: unknown) => {
				const next = parseRoute(value);
				if (!next) return;
				if (next === "admin" && !edition.isAdmin) return;
				show(next);
				const target = routeTarget(next);
				await vscode.commands.executeCommand(
					target.command,
					...(target.arg === undefined ? [] : [target.arg]),
				);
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
			const id = workspaceChat(await recentChats().catch(() => []));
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
				chats,
				openEditors: openEditors().map(({ id, label, description }) => ({
					id,
					label,
					...(description ? { description } : {}),
				})),
				now: Date.now(),
			});
			// The editor's own floating picker: a quick jump keeps the chat in view.
			const picked = await showMenuPick(withSeparators(items), {
				title: "Search",
				placeHolder: "Search chats, screens, Library and commands",
				matchOnDescription: true,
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
			const page = adminPage(artifactServerUrl());
			try {
				await vscode.commands.executeCommand("workbench.action.browser.open", {
					url: page.url,
					reuseUrlFilter: page.reuse,
				});
			} catch {
				await vscode.env.openExternal(vscode.Uri.parse(page.url, true));
			}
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
		vscode.window.tabGroups.onDidChangeTabGroups(follow),
		vscode.window.tabGroups.onDidChangeTabs(follow),
		edition.onDidChange(identity),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("workbench.hitchquill.shell"))
				footer.update();
		}),
	);
	show(route);
	identity();
	follow();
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
	let closing: ReturnType<typeof setTimeout> | undefined;
	context.subscriptions.push(
		{ dispose: () => clearTimeout(startup) },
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
	private readonly folders: vscode.Disposable;

	constructor(private readonly edition: EditionService) {
		// Left: the folder this window works in; a click opens another.
		this.workspace = vscode.window.createStatusBarItem(
			"hitchquill.footer.workspace",
			vscode.StatusBarAlignment.Left,
			100,
		);
		this.workspace.name = "HitchQuill: footer workspace";
		this.workspace.command = "workbench.action.openRecent";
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
			this.workspace.hide();
			this.view.hide();
			this.usage.hide();
			this.terminal.hide();
			return;
		}
		const folder = footerWorkspace(vscode.workspace.name);
		this.workspace.text = `$(folder) ${folder.label}`;
		this.workspace.tooltip = folder.tooltip;
		this.workspace.show();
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
		if (isBusiness()) this.terminal.hide();
		else this.terminal.show();
	}

	dispose(): void {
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
