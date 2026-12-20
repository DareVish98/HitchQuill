/**
 * The Home: what it offers in the business and developer views. Plain data
 * and pure functions (no editor imports) so they can be tested on their own.
 * The same list is drawn by the editor's empty screen (vendor
 * editorGroupHome.ts, which mirrors it; a test keeps the two in step) and by
 * the Home tab the Menu button opens.
 */

export type HomeIcon =
	| "plus"
	| "sparkle"
	| "chat"
	| "canvas"
	| "plug"
	| "skill"
	| "chart"
	| "gear"
	| "external"
	| "edit"
	| "question"
	| "copy"
	| "swap"
	| "terminal"
	| "folder"
	| "agent"
	| "clock"
	| "library"
	| "memory";

export type HomeItem = {
	id: string;
	label: string;
	description: string;
	icon: HomeIcon;
	command: string;
	arg?: string;
	/** Extra words the search also matches. */
	keywords?: string;
	/** A count drawn beside the label, such as suggestions waiting. */
	badge?: number;
};

export type HomeEdition = "business" | "developer";

export type HomeSection = {
	id: "work" | "yours" | "help" | "library";
	title: string;
	/** Tiles with a description, or small links. */
	style: "tiles" | "links";
	items: HomeItem[];
};

/** The first-run introduction, drawn as a dismissible card above the list. */
export type HomeIntro = {
	paragraphs: string[];
	/** Offered only when there are connectors to choose from. */
	connectors: boolean;
};

export type HomeModel = {
	/** Present until the person has dismissed it. */
	intro?: HomeIntro;
	primary: HomeItem;
	sections: HomeSection[];
	/** Only offered to people who may switch views. */
	switchView?: HomeItem;
};

export const INTRO_PARAGRAPHS = {
	about:
		"HitchQuill is an assistant that works on your computer. Ask it to read and summarise documents, draft and edit writing, analyse spreadsheets and data, or look things up, and it shows you each step as it goes.",
	connectors:
		"Connectors give it access to your team's tools. You can switch each one on or off at any time.",
	model:
		"HitchQuill picks the best model for each request automatically, so there is nothing to choose.",
};

/** What the introduction says; the connectors line only when they exist. */
export function homeIntro(hasConnectors: boolean): HomeIntro {
	return {
		paragraphs: [
			INTRO_PARAGRAPHS.about,
			...(hasConnectors ? [INTRO_PARAGRAPHS.connectors] : []),
			INTRO_PARAGRAPHS.model,
		],
		connectors: hasConnectors,
	};
}

/** The actions on the introduction card. */
export const INTRO_ACTIONS = ["connectors", "sample", "dismiss"] as const;
export type IntroAction = (typeof INTRO_ACTIONS)[number];

export function isIntroAction(value: unknown): value is IntroAction {
	return INTRO_ACTIONS.includes(value as IntroAction);
}

export function homeModel(
	canSwitchView: boolean,
	edition: HomeEdition = "business",
	options: { memoryPending?: number } = {},
): HomeModel {
	const memory = memoryItem(options.memoryPending ?? 0);
	return edition === "developer"
		? developerModel(canSwitchView, memory)
		: businessModel(canSwitchView, memory);
}

/** Memory is in both views: the rules a person wrote and, when the
 * organisation allows it, what HitchQuill suggests remembering. */
function memoryItem(pending: number): HomeItem {
	return {
		id: "memory",
		label: "Memory",
		description: "What HitchQuill remembers about you",
		icon: "memory",
		command: "hitchquill.openLibrary",
		arg: "memory",
		keywords: "remember rules preferences suggestions learned",
		...(pending > 0 ? { badge: pending } : {}),
	};
}

function developerModel(canSwitchView: boolean, memory: HomeItem): HomeModel {
	const library = (
		id: string,
		label: string,
		description: string,
		icon: HomeIcon,
		keywords?: string,
	): HomeItem => ({
		id,
		label,
		description,
		icon,
		command: "hitchquill.openLibrary",
		arg: id,
		keywords,
	});
	return {
		primary: {
			id: "new-chat",
			label: "New chat",
			description: "Ask HitchQuill to change, explain or investigate",
			icon: "plus",
			command: "hitchquill.newChat",
			keywords: "start conversation ask agent",
		},
		sections: [
			{
				id: "work",
				title: "Your work",
				style: "tiles",
				items: [
					{
						id: "chats",
						label: "Chats",
						description: "All your conversations",
						icon: "chat",
						command: "workbench.view.extension.hitchquill",
						keywords: "conversations history",
					},
					{
						id: "review",
						label: "Review",
						description: "Changes, files and merge requests",
						icon: "sparkle",
						command: "hitchquill.openReview",
						keywords: "diff changes files terminal made for you",
					},
					{
						id: "open-folder",
						label: "Open folder",
						description: "Work in another repository",
						icon: "folder",
						command: "workbench.action.files.openFolder",
						keywords: "repo project workspace",
					},
					{
						id: "open-recent",
						label: "Open recent",
						description: "Jump back into a project",
						icon: "clock",
						command: "hitchquill.shell.openRecent",
						keywords: "repo project workspace",
					},
				],
			},
			{
				id: "library",
				title: "Library",
				style: "tiles",
				items: [
					library("agents", "Agents", "Custom and running agents", "agent"),
					library("skills", "Skills", "Reusable ways of working", "skill"),
					memory,
					library(
						"connectors",
						"Connectors",
						"MCP servers and tools HitchQuill can use",
						"plug",
						"mcp connectors integrations servers",
					),
					library(
						"canvases",
						"Canvases",
						"Pages and artifacts you made",
						"canvas",
						"artifacts pages decks",
					),
					library(
						"usage",
						"Usage",
						"Cost, cache and tokens",
						"chart",
						"spend limits",
					),
					library(
						"activity",
						"Activity",
						"Approvals, tasks and chat health",
						"library",
						"processes tasks health restart",
					),
					library("history", "History", "Past conversations", "clock"),
				],
			},
			{
				id: "help",
				title: "Help and settings",
				style: "links",
				items: [
					{
						id: "settings",
						label: "Settings",
						description: "Change how HitchQuill works",
						icon: "gear",
						command: "hitchquill.openSettings",
						keywords: "preferences options",
					},
					{
						id: "theme-colours",
						label: "Theme colours",
						description: "Pick the accent colour and the grey",
						icon: "sparkle",
						command: "hitchquill.chooseThemeColours",
						keywords:
							"appearance colour color accent grey gray dark light theme",
					},
					{
						id: "commands",
						label: "Show all commands",
						description: "The command palette",
						icon: "terminal",
						command: "workbench.action.showCommands",
						keywords: "palette",
					},
					{
						id: "feedback",
						label: "Send feedback",
						description: "Tell us what to improve",
						icon: "edit",
						command: "hitchquill.sendFeedback",
						keywords: "bug problem idea",
					},
					{
						id: "support",
						label: "Copy details for support",
						description: "Copies what support needs",
						icon: "copy",
						command: "hitchquill.copySupportDetails",
						keywords: "help diagnostics",
					},
				],
			},
		],
		...(canSwitchView
			? {
					switchView: {
						id: "business-view",
						label: "Switch to the business view",
						description: "Chat-first, without the editor",
						icon: "chat" as const,
						command: "hitchquill.switchToBusinessView",
						keywords: "business simple chat",
					},
				}
			: {}),
	};
}

function businessModel(canSwitchView: boolean, memory: HomeItem): HomeModel {
	return {
		primary: {
			id: "new-chat",
			label: "New chat",
			description: "Ask for something to get done",
			icon: "plus",
			command: "hitchquill.newChat",
			keywords: "start conversation ask",
		},
		sections: [
			{
				id: "work",
				title: "Your work",
				style: "tiles",
				items: [
					{
						id: "made-for-you",
						label: "Made for you",
						description: "Things HitchQuill prepared",
						icon: "sparkle",
						command: "hitchquill.openReview",
						keywords: "review results files",
					},
					{
						id: "chats",
						label: "Chats",
						description: "All your conversations",
						icon: "chat",
						command: "workbench.view.extension.hitchquill",
						keywords: "conversations history",
					},
					{
						id: "canvases",
						label: "Canvases",
						description: "Pages and decks you made",
						icon: "canvas",
						command: "hitchquill.openLibrary",
						arg: "canvases",
						keywords: "pages decks slides documents",
					},
				],
			},
			{
				id: "yours",
				title: "Make it yours",
				style: "tiles",
				items: [
					{
						id: "connectors",
						label: "Connectors",
						description: "Your team's tools, on or off",
						icon: "plug",
						command: "hitchquill.openLibrary",
						arg: "connectors",
						keywords: "jira slack drive integrations mcp",
					},
					{
						id: "skills",
						label: "Skills",
						description: "Reusable ways of working",
						icon: "skill",
						command: "hitchquill.openLibrary",
						arg: "skills",
					},
					memory,
					{
						id: "usage",
						label: "Usage",
						description: "What you've used so far",
						icon: "chart",
						command: "hitchquill.openLibrary",
						arg: "usage",
						keywords: "cost spend limits",
					},
				],
			},
			{
				id: "help",
				title: "Help and account",
				style: "links",
				items: [
					{
						id: "settings",
						label: "Settings",
						description: "Change how HitchQuill works",
						icon: "gear",
						command: "hitchquill.openSettings",
						keywords: "preferences options",
					},
					{
						id: "theme-colours",
						label: "Theme colours",
						description: "Pick the accent colour and the grey",
						icon: "sparkle",
						command: "hitchquill.chooseThemeColours",
						keywords:
							"appearance colour color accent grey gray dark light theme",
					},
					{
						id: "dashboard",
						label: "Dashboard",
						description: "Opens in your browser",
						icon: "external",
						command: "hitchquill.openDashboard",
						keywords: "web usage",
					},
					{
						id: "feedback",
						label: "Send feedback",
						description: "Tell us what to improve",
						icon: "edit",
						command: "hitchquill.sendFeedback",
						keywords: "bug problem idea",
					},
					{
						id: "support",
						label: "Copy details for support",
						description: "Copies what support needs",
						icon: "copy",
						command: "hitchquill.copySupportDetails",
						keywords: "help diagnostics",
					},
					{
						id: "reconcile",
						label: "Check my usage",
						description: "Compare with the dashboard",
						icon: "swap",
						command: "hitchquill.reconcileUsage",
						keywords: "dashboard numbers reconcile",
					},
				],
			},
		],
		...(canSwitchView
			? {
					switchView: {
						id: "developer-view",
						label: "Switch to the developer view",
						description: "Editor, terminal and source control",
						icon: "terminal" as const,
						command: "hitchquill.switchToDeveloperView",
						keywords: "developer code editor",
					},
				}
			: {}),
	};
}

/** Every item in the model, in the order they appear. */
export function allHomeItems(model: HomeModel): HomeItem[] {
	return [
		model.primary,
		...model.sections.flatMap((section) => section.items),
		...(model.switchView ? [model.switchView] : []),
	];
}

/** Finds an item by id (used to run what the page asked for, and nothing else). */
export function findHomeItem(
	model: HomeModel,
	id: unknown,
): HomeItem | undefined {
	return typeof id === "string"
		? allHomeItems(model).find((item) => item.id === id)
		: undefined;
}
