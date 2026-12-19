import * as vscode from "vscode";
import { serverConfigured } from "./artifacts";
import { isBusiness, onEditionChanged } from "./edition";
import { onPendingMemoryChanged, pendingMemoryCount } from "./learnedMemory";
import type { LibraryTab } from "./library";

/** One Library editor tab, listed in the Library sidebar container. */
export type LibrarySection = {
	/** The Library tab it opens; absent for an entry that runs its own command. */
	tab?: LibraryTab;
	label: string;
	description: string;
	icon: string;
	/** Runs this command instead of opening a Library tab. */
	command?: string;
};

/** The sidebar entries, in the Library editor's tab order. */
export const LIBRARY_SECTIONS: readonly LibrarySection[] = [
	{
		tab: "agents",
		label: "Agents",
		description: "Custom agents and sub-agents",
		icon: "hubot",
	},
	{
		tab: "skills",
		label: "Skills",
		description: "Installed and workspace skills",
		icon: "lightbulb",
	},
	{
		tab: "connectors",
		label: "Connectors",
		description: "Tools your team and you have connected",
		icon: "extensions",
	},
	{
		tab: "canvases",
		label: "Canvases & artifacts",
		description: "Canvases and published pages",
		icon: "preview",
	},
	{
		tab: "orchestrations",
		label: "Orchestrations",
		description: "Work handed across several agents",
		icon: "type-hierarchy",
	},
	{
		tab: "memory",
		label: "Memory",
		description: "What HitchQuill remembers about you",
		icon: "bookmark",
	},
	{
		tab: "usage",
		label: "Usage",
		description: "Tokens and spend",
		icon: "graph",
	},
	{
		tab: "activity",
		label: "Activity",
		description: "Agent tasks, processes and approvals",
		icon: "pulse",
	},
	{
		tab: "scheduled",
		label: "Scheduled",
		description: "Tasks that run on a schedule",
		icon: "clock",
	},
	{
		tab: "signins",
		label: "Sign-ins",
		description: "Logins your cloud tasks use for you",
		icon: "key",
	},
	{
		tab: "history",
		label: "History",
		description: "Saved conversations",
		icon: "history",
	},
	{
		tab: "notifications",
		label: "Notifications",
		description: "When and how HitchQuill tells you",
		icon: "bell",
	},
	{
		tab: "feedback",
		label: "My feedback",
		description: "Send feedback and see the replies",
		icon: "comment-discussion",
	},
];

/** The business rail: what a person needs besides chats, which the chat navigator lists. */
const BUSINESS_SECTIONS: readonly LibrarySection[] = (
	[
		["connectors", "Connectors", "Switch tools on or off", "extensions"],
		["skills", "Skills", "Things HitchQuill knows how to do", "lightbulb"],
		["canvases", "Canvases", "Pages and documents HitchQuill made", "preview"],
		["memory", "Memory", "What HitchQuill remembers", "bookmark"],
		["usage", "Usage", "What you have used", "graph"],
		["notifications", "Notifications", "When HitchQuill tells you", "bell"],
	] as const
).map(([tab, label, description, icon]) => ({ tab, label, description, icon }));

/** A web page, not a Library tab, so it carries its own command. */
const DASHBOARD_SECTION: LibrarySection = {
	label: "Dashboard",
	description: "Opens in your browser",
	icon: "link-external",
	command: "hitchquill.openDashboard",
};

/** Last of all, in both views, and only while someone is signed in. */
const SIGN_OUT_SECTION: LibrarySection = {
	label: "Sign out",
	description: "Sign out of HitchQuill on this computer",
	icon: "sign-out",
	command: "hitchquill.signOut",
};

/** What the tree needs to know about being signed in. */
export type SignInState = {
	readonly signedIn: boolean;
	readonly onSignInChanged: vscode.Event<void>;
};

/** Tabs that only mean something with a HitchQuill server (cloud sign-ins,
 * feedback). Without one they are left out. */
export const SERVER_ONLY_TABS: ReadonlySet<LibraryTab> = new Set<LibraryTab>([
	"signins",
	"feedback",
]);

/** The last Library section, in the business rail as well. */
const FEEDBACK_SECTION = LIBRARY_SECTIONS[
	LIBRARY_SECTIONS.length - 1
] as LibrarySection;

/** The "Library" sidebar view: each row opens the Library editor at that tab. */
export class LibrarySectionsTree
	implements vscode.TreeDataProvider<LibrarySection>
{
	private readonly changed = new vscode.EventEmitter<undefined>();
	readonly onDidChangeTreeData = this.changed.event;

	constructor(private readonly signIn?: SignInState) {
		onEditionChanged(() => this.changed.fire(undefined));
		signIn?.onSignInChanged(() => this.changed.fire(undefined));
		onPendingMemoryChanged(() => this.changed.fire(undefined));
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("hitchquill.artifacts.serverUrl"))
				this.changed.fire(undefined);
		});
	}

	getChildren(): LibrarySection[] {
		const all = isBusiness()
			? [...BUSINESS_SECTIONS, DASHBOARD_SECTION, FEEDBACK_SECTION]
			: [...LIBRARY_SECTIONS];
		const sections = serverConfigured()
			? all
			: all.filter(
					(section) =>
						section !== DASHBOARD_SECTION &&
						!(section.tab && SERVER_ONLY_TABS.has(section.tab)),
				);
		return this.signIn?.signedIn ? [...sections, SIGN_OUT_SECTION] : sections;
	}

	getTreeItem(section: LibrarySection): vscode.TreeItem {
		const item = new vscode.TreeItem(section.label);
		item.id = section.command
			? `library.${section.command}`
			: `library.${section.tab}`;
		const waiting = section.tab === "memory" ? pendingMemoryCount() : 0;
		item.description = waiting
			? `${waiting} waiting for you`
			: section.description;
		item.tooltip = section.command
			? `${section.label}: ${section.description}`
			: `Open ${section.label} in the Library`;
		item.iconPath = new vscode.ThemeIcon(section.icon);
		item.accessibilityInformation = {
			label: section.command
				? `${section.label}: ${section.description}.`
				: `${section.label}: ${section.description}. Opens the Library.`,
		};
		item.command = section.command
			? { command: section.command, title: `Open ${section.label}` }
			: {
					command: "hitchquill.openLibrary",
					title: `Open ${section.label}`,
					arguments: [section.tab],
				};
		return item;
	}
}
