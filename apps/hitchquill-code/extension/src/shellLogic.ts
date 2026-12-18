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
export type ShellTarget = { command: string; arg?: string };

/**
 * Where each screen goes today. The screens are the surfaces HitchQuill already
 * has; Headquarters has a screen of its own, and Orchestrations opens the Grid's
 * orchestration list.
 */
export function routeTarget(route: ShellRoute): ShellTarget {
	switch (route) {
		case "headquarters":
			return { command: "hitchquill.headquarters.open" };
		case "workspace":
			return { command: "workbench.view.extension.hitchquill" };
		case "orchestrations":
			// The Grid's orchestration list: every orchestration and its steps.
			return { command: "hitchquill.openOrchestrations" };
		case "scheduled":
			return { command: "hitchquill.openLibrary", arg: "scheduled" };
		case "library":
			return { command: "hitchquill.openLibrary" };
		case "admin":
			return { command: "hitchquill.openDashboard" };
	}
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
	if (type === "hitchquill.library")
		return librarySection === "scheduled" ? "scheduled" : "library";
	if (type === "hitchquill.orchestration") return "orchestrations";
	if (type.startsWith("hitchquill.")) return "workspace";
	return undefined;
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
};

/** The account menu: preferences first, the developer view only for those who may switch. */
export function accountItems(options: {
	canSwitchView: boolean;
	name?: string;
}): AccountItem[] {
	const items: AccountItem[] = [
		{
			id: "settings",
			label: "Preferences",
			description: "Models, approvals and notifications",
			command: "hitchquill.openSettings",
		},
		{
			id: "theme",
			label: "Theme colours",
			description: "Accent and grey",
			command: "hitchquill.chooseThemeColours",
		},
		{
			id: "usage",
			label: "Usage",
			command: "hitchquill.openLibrary",
			arg: "usage",
		},
		{
			id: "feedback",
			label: "Send feedback",
			command: "hitchquill.sendFeedback",
		},
	];
	if (options.canSwitchView)
		items.push({
			id: "developer",
			label: "Switch to the developer view",
			description: "The full editor: files, git and terminal",
			command: "hitchquill.switchToDeveloperView",
		});
	items.push({
		id: "signout",
		label: "Sign out",
		...(options.name ? { description: options.name } : {}),
		command: "hitchquill.signOut",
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
