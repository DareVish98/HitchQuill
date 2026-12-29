/**
 * The business view's app shell, without the editor: which screens there are,
 * what each one opens, which screen an open tab belongs to, and what the
 * account menu offers. The top bar itself is drawn by the editor
 * (vendor titlebar/hitchquillShell.ts) from the context keys this sets.
 */

export const SHELL_ROUTES = [
	"headquarters",
	"workspace",
	"orchestrations",
	"scheduled",
	"library",
	"admin",
] as const;
export type ShellRoute = (typeof SHELL_ROUTES)[number];

export function parseRoute(value: unknown): ShellRoute | undefined {
	return typeof value === "string" &&
		(SHELL_ROUTES as readonly string[]).includes(value)
		? (value as ShellRoute)
		: undefined;
}

/** What a screen opens: one editor command, with its argument. */
export type ShellTarget = {
	command: string;
	arg?: string;
	/** Commands run after it, in order, to finish laying out the screen. */
	after?: string[];
};

/**
 * Where each screen goes today. The screens are the surfaces HitchQuill already
 * has; Headquarters has a screen of its own, and Orchestrations opens the Grid's
 * orchestration list.
 */
export function routeTarget(route: ShellRoute): ShellTarget {
	const target = screenTarget(route);
	// Only the Workspace keeps the chat list and Review beside it; every other
	// screen is a full-width page, as in the design.
	return route === "workspace"
		? target
		: { ...target, after: [...(target.after ?? []), ...FULL_WIDTH] };
}

/** Hides the side bars around a full-width screen. */
export const FULL_WIDTH = [
	"workbench.action.closeSidebar",
	"workbench.action.closeAuxiliaryBar",
];

function screenTarget(route: ShellRoute): ShellTarget {
	switch (route) {
		case "headquarters":
			return { command: "hitchquill.headquarters.open" };
		case "workspace":
			// Three panes: chats on the left, the chat in the middle, and Review
			// (Made for you in the business view) on the right; focus ends on the chats.
			// The middle is the newest chat, or "Open a chat" when there is none.
			return {
				command: "hitchquill.shell.workspace",
				after: [
					"workbench.view.extension.hitchquillReview",
					"workbench.view.extension.hitchquill",
				],
			};
		case "orchestrations":
			// Its own page: every orchestration, how far along, and what it needs.
			return { command: "hitchquill.openOrchestrations" };
		case "scheduled":
			return { command: "hitchquill.openScheduled" };
		case "library":
			return { command: "hitchquill.openLibrary" };
		case "admin":
			// A screen of the app, signed in as the person.
			return { command: "hitchquill.shell.admin" };
	}
}

/** The admin pages on the HitchQuill server, and the filter that finds an open one. */
export function adminPage(server: string): { url: string; reuse: string } {
	const base = server.replace(/\/+$/, "");
	// `in=app` drops the page's own top bar: the app's is the way between screens.
	return { url: `${base}/admin?in=app`, reuse: `${base}/admin*` };
}

/** The screen a tab belongs to, from its webview type; undefined leaves the route as it is. */
export function routeForViewType(
	viewType: string | undefined,
	librarySection?: string,
): ShellRoute | undefined {
	if (!viewType) return undefined;
	// Webview tabs report their type with the editor's own prefix.
	const type = viewType.replace(/^mainThreadWebview-/, "");
	if (type === "hitchquill.headquarters" || type === "hitchquill.businessHome")
		return "headquarters";
	// Mini HQ sits in a small window of its own: it never changes the screen.
	if (type === "hitchquill.miniHeadquarters") return undefined;
	if (type === "hitchquill.library")
		return librarySection === "scheduled" ? "scheduled" : "library";
	if (
		type === "hitchquill.orchestration" ||
		type === "hitchquill.orchestrationsScreen"
	)
		return "orchestrations";
	if (type === "hitchquill.scheduledScreen") return "scheduled";
	if (type === "hitchquill.adminScreen") return "admin";
	if (type.startsWith("hitchquill.")) return "workspace";
	return undefined;
}

/** The chat the Workspace shows in the middle: the newest one of the person's
 * own (not a step or a side chat); undefined shows "Open a chat". */
export function workspaceChat(
	chats: ReadonlyArray<{
		id: string;
		updatedAt: string;
		parentSessionId?: string;
		sideChat?: boolean;
	}>,
): string | undefined {
	return [...chats]
		.filter((chat) => !chat.sideChat && !chat.parentSessionId)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.id;
}

/** Up to two initials for the account button: "Ada Lovelace" → "AL", "ada@x.org" → "A". */
export function initials(name: string | undefined): string {
	if (!name) return "";
	const local = name.includes("@") ? (name.split("@")[0] ?? "") : name;
	const words = local
		.split(/[\s._-]+/)
		.map((word) => word.trim())
		.filter(Boolean);
	if (!words.length) return "";
	const letters = name.includes("@")
		? [words[0]?.[0]]
		: [words[0]?.[0], words.length > 1 ? words[words.length - 1]?.[0] : ""];
	return letters.join("").toUpperCase();
}

export type AccountItem = {
	id: string;
	label: string;
	description?: string;
	command: string;
	arg?: string;
	/** Rows of one section sit together, with a line between sections. */
	section: "settings" | "accounts" | "usage" | "help" | "view" | "session";
	/** Drawn as a warning: sign out. */
	danger?: true;
};

/** What the profile menu under the account button shows. */
export type AccountMenu = {
	name?: string;
	email?: string;
	initials: string;
	/** A line under the name: how this person is signed in. */
	status: string;
	view: "business" | "developer";
	version?: string;
	items: AccountItem[];
};

/**
 * The profile menu: settings, accounts, usage, help, the view, then sign out.
 * The developer view is only for those who may switch.
 */
export function accountItems(options: {
	canSwitchView: boolean;
	name?: string;
	/** The developer view (business is the default when unsaid). */
	developer?: boolean;
	/** The work-account sign-in is required (it is what Sign out ends). */
	workAccount?: boolean;
	/** Signed in: without it a work account is offered Sign in, not Sign out. */
	signedIn?: boolean;
}): AccountItem[] {
	const items: AccountItem[] = [
		{
			id: "settings",
			label: "Preferences",
			command: "hitchquill.openSettings",
			section: "settings",
		},
		{
			id: "theme",
			label: "Theme colours",
			command: "hitchquill.chooseThemeColours",
			section: "settings",
		},
		{
			id: "keys",
			label: "Keyboard shortcuts",
			command: "workbench.action.openGlobalKeybindings",
			section: "settings",
		},
		{
			id: "provider",
			label: "Model provider",
			description: "Databricks or another provider",
			command: "hitchquill.setupProvider",
			section: "accounts",
		},
		{
			id: "signins",
			label: "Connected accounts",
			command: "hitchquill.openLibrary",
			arg: "signins",
			section: "accounts",
		},
		{
			id: "usage",
			label: "Usage",
			command: "hitchquill.openLibrary",
			arg: "usage",
			section: "usage",
		},
		{
			id: "dashboard",
			label: "HitchQuill on the web",
			description: "Usage, artifacts and Admin in your browser",
			command: "hitchquill.openDashboard",
			section: "usage",
		},
		{
			id: "welcome",
			label: "Getting started",
			command: "hitchquill.showWelcome",
			section: "help",
		},
		{
			id: "feedback",
			label: "Send feedback",
			command: "hitchquill.sendFeedback",
			section: "help",
		},
		{
			id: "support",
			label: "Copy details for support",
			command: "hitchquill.copySupportDetails",
			section: "help",
		},
		{
			id: "hqai",
			label: "Install 'hqai' command",
			command: "hitchquill.installShellCommand",
			section: "help",
		},
		{
			id: "updates",
			label: "Check for updates",
			command: "hitchquill.checkForUpdates",
			section: "help",
		},
	];
	if (options.canSwitchView)
		items.push(
			options.developer
				? {
						id: "business",
						label: "Switch to the business view",
						description: "Plain language and fewer tools",
						command: "hitchquill.switchToBusinessView",
						section: "view",
					}
				: {
						id: "developer",
						label: "Switch to the developer view",
						description: "Files, git and the terminal",
						command: "hitchquill.switchToDeveloperView",
						section: "view",
					},
		);
	if (options.developer)
		items.push({
			id: "classic",
			label: "Use the classic editor layout",
			description: "Tabs, the activity bar and the status bar",
			command: "hitchquill.useClassicLayout",
			section: "view",
		});
	if (options.workAccount && options.signedIn === false) {
		items.push({
			id: "signin",
			label: "Sign in",
			description: "With your work account",
			command: "hitchquill.signInArtifacts",
			section: "session",
		});
		return items;
	}
	items.push({
		id: "signout",
		label: "Sign out",
		description: options.workAccount
			? "Azure AD and Databricks on this computer"
			: "Databricks and Artifacts on this computer",
		command: "hitchquill.signOut",
		section: "session",
		danger: true,
	});
	return items;
}

/** Finds an account item by id, so only items from our own list ever run. */
export function findAccountItem(
	items: AccountItem[],
	id: unknown,
): AccountItem | undefined {
	return items.find((item) => item.id === id);
}

/** One row of ⌘K: a screen, a chat, a Library section or a way into the editor's own search. */
export type SearchItem = {
	id: string;
	label: string;
	description?: string;
	group:
		| "Go to"
		| "Open"
		| "Chats"
		| "Library"
		| "Tools"
		| "Git"
		| "Settings"
		| "More";
	command: string;
	arg?: string;
};

const SEARCH_SCREENS: ReadonlyArray<readonly [ShellRoute, string, string]> = [
	["headquarters", "Headquarters", "What needs you and what is working"],
	["workspace", "Workspace", "Your chats"],
	["orchestrations", "Orchestrations", "Work across several agents"],
	["scheduled", "Scheduled", "Recurring work"],
	["library", "Library", "Skills, connectors, canvases and more"],
	["admin", "Admin", "Usage and policy for everyone"],
];

const SEARCH_LIBRARY: ReadonlyArray<readonly [string, string]> = [
	["history", "Chats"],
	["connectors", "Connectors"],
	["skills", "Skills"],
	["canvases", "Canvases & artifacts"],
	["activity", "Activity"],
	["memory", "Memory"],
	["usage", "Usage"],
	["agents", "Agents"],
	["signins", "Sign-ins"],
	["notifications", "Notifications"],
	["feedback", "My feedback"],
];

type Command = readonly [string, string, string, string?];

/** Tools a person may need without the editor's bars: [id, label, command, about]. */
const SEARCH_TOOLS: readonly Command[] = [
	[
		"cloud",
		"Cloud tasks",
		"hitchquill.cloudTask.show",
		"What runs in the cloud",
	],
	[
		"unattended",
		"Unattended runs",
		"hitchquill.unattendedStatus",
		"Keep-awake and long runs",
	],
	["reopen", "Reopen closed chat", "hitchquill.reopenClosedChat"],
	["attach", "Attach files or folders…", "hitchquill.attachResources"],
	["canvas", "Open a canvas", "hitchquill.openCanvas"],
];

/** The developer view's tools: the terminal, files and git. */
const SEARCH_DEVELOPER: readonly Command[] = [
	["terminal", "Open terminal", "hitchquill.openTerminal"],
	["explorer", "Files", "workbench.view.explorer", "The folder's files"],
	["agents-manage", "Manage custom agents", "hitchquill.manageCustomAgents"],
	["mcp", "Manage MCP servers", "hitchquill.manageMcp"],
];

const SEARCH_GIT: readonly Command[] = [
	["scm", "Source control", "workbench.view.scm", "Changes, commit and stage"],
	["git-status", "Git status", "hitchquill.gitWorkspaceStatus"],
	["branch-new", "Create branch…", "hitchquill.createGitBranch"],
	["branch-switch", "Switch branch…", "hitchquill.switchGitBranch"],
	["worktree", "Open isolated worktree…", "hitchquill.openIsolatedWorktree"],
	["push", "Push reviewed branch", "hitchquill.pushReviewedBranch"],
	["rebase", "Rebase and push", "hitchquill.rebaseAndPushBranch"],
];

const SEARCH_SETTINGS: readonly Command[] = [
	[
		"settings",
		"Preferences",
		"hitchquill.openSettings",
		"Models, approvals and notifications",
	],
	[
		"provider",
		"Provider setup",
		"hitchquill.setupProvider",
		"Databricks or another provider",
	],
	["keys", "Keyboard shortcuts", "workbench.action.openGlobalKeybindings"],
	["advanced", "Advanced settings", "workbench.action.openSettings"],
	["dashboard", "Usage dashboard", "hitchquill.openDashboard"],
	[
		"reconcile",
		"Check my usage against the dashboard",
		"hitchquill.reconcileUsage",
	],
	["support", "Copy details for support", "hitchquill.copySupportDetails"],
	[
		"hqai",
		"Install 'hqai' command",
		"hitchquill.installShellCommand",
		"Run HitchQuill in a terminal",
	],
	["welcome", "Getting started", "hitchquill.showWelcome"],
	["folder", "Open folder…", "workbench.action.files.openFolder"],
	["recent", "Open recent…", "hitchquill.shell.openRecent"],
	["updates", "Check for updates", "hitchquill.checkForUpdates"],
];

const rows = (
	list: readonly Command[],
	group: SearchItem["group"],
): SearchItem[] =>
	list.map(([id, label, command, description]) => ({
		id: `${group.toLowerCase()}:${id}`,
		label,
		...(description ? { description } : {}),
		group,
		command,
	}));

/**
 * What ⌘K lists in the shell: the screens, a new chat, the newest chats,
 * the Library's sections, then files and commands through the editor's own
 * pickers. Admin only for admins; side chats and sub-chats stay with their parent.
 */
export function searchItems(options: {
	admin: boolean;
	/** The developer view: the terminal, files and git too. */
	developer?: boolean;
	/** A team server is set up (Sign-ins and My feedback need one). */
	server?: boolean;
	/** Files, diffs and settings open behind the screens (there are no tabs). */
	openEditors?: ReadonlyArray<{
		id: string;
		label: string;
		description?: string;
	}>;
	chats: ReadonlyArray<{
		id: string;
		title: string;
		updatedAt: string;
		parentSessionId?: string;
		sideChat?: boolean;
	}>;
	now?: number;
	limit?: number;
}): SearchItem[] {
	const screens: SearchItem[] = SEARCH_SCREENS.filter(
		([route]) => route !== "admin" || options.admin,
	).map(([route, label, description]) => ({
		id: `screen:${route}`,
		label,
		description,
		group: "Go to",
		command: "hitchquill.shell.navigate",
		arg: route,
	}));
	screens.push({
		id: "new-chat",
		label: "New chat",
		group: "Go to",
		command: "hitchquill.newChat",
	});
	const chats: SearchItem[] = [...options.chats]
		.filter((chat) => !chat.sideChat && !chat.parentSessionId)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
		.slice(0, options.limit ?? 30)
		.map((chat) => ({
			id: `chat:${chat.id}`,
			label: chat.title.trim() || "Untitled chat",
			...(options.now === undefined
				? {}
				: { description: relativeTime(chat.updatedAt, options.now) }),
			group: "Chats",
			command: "hitchquill.openSession",
			arg: chat.id,
		}));
	// Only the sections this person's Library has (media/library.js): the
	// developer view manages connectors as MCP servers, the business view has
	// no Agents or Sign-ins, and without a team server there is no feedback.
	const hasSection = (tab: string) =>
		options.developer
			? tab !== "connectors"
			: tab !== "agents" && tab !== "signins";
	const library: SearchItem[] = SEARCH_LIBRARY.filter(
		([tab]) =>
			hasSection(tab) &&
			(options.server !== false || (tab !== "signins" && tab !== "feedback")),
	).map(([tab, label]) => ({
		id: `library:${tab}`,
		label,
		description: "Library",
		group: "Library",
		command: "hitchquill.openLibrary",
		arg: tab,
	}));
	const open: SearchItem[] = (options.openEditors ?? []).map((editor) => ({
		id: `open:${editor.id}`,
		label: editor.label,
		...(editor.description ? { description: editor.description } : {}),
		group: "Open",
		command: "hitchquill.shell.showEditor",
		arg: editor.id,
	}));
	if (open.length)
		open.push({
			id: "open:close",
			label: "Close the open editor",
			group: "Open",
			command: "workbench.action.closeActiveEditor",
		});
	// Cloud tasks and unattended runs are developer tools.
	const tools = [
		...rows(
			options.developer
				? SEARCH_TOOLS
				: SEARCH_TOOLS.filter(([id]) => id !== "cloud" && id !== "unattended"),
			"Tools",
		),
		...(options.developer ? rows(SEARCH_DEVELOPER, "Tools") : []),
	];
	const git = options.developer ? rows(SEARCH_GIT, "Git") : [];
	const settings = rows(
		options.developer
			? [
					...SEARCH_SETTINGS,
					[
						"classic",
						"Use the classic editor layout",
						"hitchquill.useClassicLayout",
					],
				]
			: SEARCH_SETTINGS,
		"Settings",
	);
	const more: SearchItem[] = [
		{
			id: "files",
			label: "Search files…",
			group: "More",
			command: "workbench.action.quickOpen",
		},
		{
			id: "commands",
			label: "Run a command…",
			group: "More",
			command: "workbench.action.showCommands",
		},
	];
	return [
		...screens,
		...open,
		...chats,
		...library,
		...tools,
		...git,
		...settings,
		...more,
	];
}

export function findSearchItem(
	items: readonly SearchItem[],
	id: unknown,
): SearchItem | undefined {
	return typeof id === "string"
		? items.find((item) => item.id === id)
		: undefined;
}

function relativeTime(iso: string, now: number): string {
	const then = Date.parse(iso);
	if (!Number.isFinite(then)) return "";
	const minutes = Math.max(0, Math.round((now - then) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	return days === 1 ? "yesterday" : `${days} days ago`;
}

/** The footer's workspace entry: the window's folder (or workspace) name. */
export function footerWorkspace(
	name: string | undefined,
): { label: string; tooltip: string } | null {
	const clean = name?.replace(/\s*\(Workspace\)$/, "").trim();
	return clean
		? {
				label: clean,
				tooltip: `Files and the terminal open in ${clean}. Each chat keeps its own project. Click to open another folder.`,
			}
		: null;
}

/** A chat's actions in the app layout, which has no editor title bar: the same
 * commands the title bar offers, in its order. The developer view also gets
 * its branch, changes, review, terminal and window tools. */
export function chatActions(
	business: boolean,
): Array<{ label: string; command: string }> {
	const all: Array<{ label: string; command: string; developer?: true }> = [
		{ label: "Search in chat", command: "hitchquill.searchInChat" },
		{
			label: "Switch branch…",
			command: "hitchquill.switchChatBranch",
			developer: true,
		},
		{
			label: "Open all changes",
			command: "hitchquill.openChatChanges",
			developer: true,
		},
		{ label: "Open review", command: "hitchquill.openReview", developer: true },
		{
			label: "Open terminal",
			command: "hitchquill.openTerminal",
			developer: true,
		},
		{ label: "Open folder…", command: "hitchquill.openChatFolder" },
		{
			label: "Open grid",
			command: "hitchquill.openAgentsWorkspace",
			developer: true,
		},
		{ label: "Open in new window", command: "hitchquill.openChatInNewWindow" },
		{
			label: "Fork chat",
			command: "hitchquill.forkCurrentChat",
			developer: true,
		},
		{
			label: "Duplicate chat view",
			command: "hitchquill.duplicateChat",
			developer: true,
		},
		{ label: "Rename chat", command: "hitchquill.renameCurrentChat" },
		{ label: "Remember selection…", command: "hitchquill.rememberInChat" },
		{ label: "Memory", command: "hitchquill.openMemory" },
		{ label: "Export chat", command: "hitchquill.exportCurrentChat" },
		{
			label: "Copy chat details for support",
			command: "hitchquill.copyChatSupportDetails",
		},
		{ label: "Delete this chat", command: "hitchquill.deleteCurrentChat" },
	];
	return all
		.filter((item) => !business || !item.developer)
		.map(({ label, command }) => ({ label, command }));
}

/** A place the back and forward buttons return to: a screen, and the tab in
 * front (a chat, a page) when there was one. */
export type ShellPlace = {
	route: ShellRoute;
	viewType?: string;
	label?: string;
	/** The tab itself while it is open: a chat keeps its place when its title changes. */
	tab?: object;
};

const samePlace = (a: ShellPlace, b: ShellPlace) =>
	a.route === b.route &&
	(a.tab && b.tab
		? a.tab === b.tab
		: a.viewType === b.viewType && a.label === b.label);

/**
 * Back and forward between screens and chats, like a browser: a new place
 * drops what was ahead, the same place twice is one entry, and the list
 * keeps the last fifty.
 */
export class ShellHistory {
	private places: ShellPlace[] = [];
	private at = -1;
	private readonly limit: number;

	constructor(limit = 50) {
		this.limit = limit;
	}

	get canBack(): boolean {
		return this.at > 0;
	}

	get canForward(): boolean {
		return this.at < this.places.length - 1;
	}

	get current(): ShellPlace | undefined {
		return this.places[this.at];
	}

	visit(place: ShellPlace): void {
		const current = this.current;
		if (current && samePlace(current, place)) return;
		this.places = this.places.slice(0, this.at + 1);
		this.places.push(place);
		if (this.places.length > this.limit)
			this.places.splice(0, this.places.length - this.limit);
		this.at = this.places.length - 1;
	}

	back(): ShellPlace | undefined {
		if (!this.canBack) return undefined;
		this.at--;
		return this.current;
	}

	forward(): ShellPlace | undefined {
		if (!this.canForward) return undefined;
		this.at++;
		return this.current;
	}

	/** A place that can no longer be opened (its chat was deleted). */
	forget(place: ShellPlace): void {
		const current = this.current;
		let at = this.at;
		const kept: ShellPlace[] = [];
		this.places.forEach((item, index) => {
			const drop =
				samePlace(item, place) ||
				// Neighbours that are now the same place are one entry.
				(kept.length > 0 && samePlace(kept[kept.length - 1], item));
			if (drop) {
				if (index <= this.at) at--;
				return;
			}
			kept.push(item);
		});
		this.places = kept;
		const still = current ? kept.findIndex((item) => item === current) : -1;
		this.at = still >= 0 ? still : Math.max(0, Math.min(at, kept.length - 1));
		if (!kept.length) this.at = -1;
	}
}

/** What the footer says about the connection to the agent and the sign-in. */
export type FooterConnection = {
	text: string;
	tooltip: string;
	command?: string;
	warning?: true;
};

export function footerConnection(options: {
	status: "connected" | "disconnected" | "reconnecting";
	workAccount: boolean;
	signedIn: boolean;
}): FooterConnection | undefined {
	if (options.status === "reconnecting")
		return {
			text: "$(sync~spin) Reconnecting",
			tooltip: "Reconnecting to the agent. Chats carry on once it is back.",
		};
	if (options.status === "disconnected")
		return {
			text: "$(debug-disconnect) Agent stopped",
			tooltip: "The agent is not running. Click to start it again.",
			command: "hitchquill.restartDaemon",
			warning: true,
		};
	if (options.workAccount && !options.signedIn)
		return {
			text: "$(account) Sign in",
			tooltip: "Sign in with your work account",
			command: "hitchquill.signInArtifacts",
			warning: true,
		};
	return undefined;
}

/** One row of the Open recent menu: a folder this app worked in. */
export type RecentFolder = { path: string; label: string; description: string };

/** The folders to offer under Open recent: newest first, no repeats, the one
 * this window works in left out, home shortened to ~. */
export function recentFolders(
	paths: readonly string[],
	options: { current?: string; home?: string; limit?: number } = {},
): RecentFolder[] {
	const seen = new Set<string>();
	const rows: RecentFolder[] = [];
	for (const raw of paths) {
		const path = raw.replace(/[\\/]+$/, "") || raw;
		if (!path || seen.has(path) || path === options.current) continue;
		seen.add(path);
		const parts = path.split(/[\\/]/).filter(Boolean);
		const label = parts.at(-1) ?? path;
		const home = options.home?.replace(/[\\/]+$/, "");
		const shown =
			home &&
			(path === home ||
				path.startsWith(`${home}/`) ||
				path.startsWith(`${home}\\`))
				? `~${path.slice(home.length)}`
				: path;
		rows.push({ path, label, description: shown });
		if (rows.length >= (options.limit ?? 15)) break;
	}
	return rows;
}
