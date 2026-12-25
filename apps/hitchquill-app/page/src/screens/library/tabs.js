// The Library's section ids, and the words that lead to them.

/** The Library's sections, as the shell names them (src/library.ts). */
export const LIBRARY_TABS = [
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
	// This app's own section (slack.js), drawn beside the shared page's.
	"slack",
	"scheduledSettings",
	"orchestrationSettings",
	"feedback",
];

const ALIASES = {
	agent: "agents",
	subagents: "agents",
	skill: "skills",
	mcp: "connectors",
	mcps: "connectors",
	connector: "connectors",
	catalog: "connectors",
	canvas: "canvases",
	artifacts: "canvases",
	memories: "memory",
	learned: "memory",
	remember: "memory",
	spend: "usage",
	tasks: "activity",
	processes: "activity",
	terminals: "activity",
	approvals: "activity",
	conversations: "history",
	sessions: "history",
	chats: "history",
	notification: "notifications",
	alerts: "notifications",
	"my-feedback": "feedback",
	replies: "feedback",
	"sign-ins": "signins",
	signin: "signins",
	// The shell's Library has no settings page of its own (the editor's
	// settings hold the rest); its settings section is Notifications.
	settings: "notifications",
	preferences: "notifications",
};

/** A section id from a link or the search, or undefined. @param {unknown} value */
export function normalTab(value) {
	if (typeof value !== "string") return undefined;
	const key = value.trim().toLowerCase();
	// Some ids are camelCase (scheduledSettings): match them whatever the case.
	const tab = LIBRARY_TABS.find((id) => id.toLowerCase() === key);
	if (tab) return tab;
	return Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined;
}
