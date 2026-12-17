// Plays the extension host for the Jira editor: answers "ready" with a ticket
// and the typeahead with suggestions.
const ticket = {
	key: "PROJ-1968",
	url: "https://example.atlassian.net/browse/PROJ-1968",
	projectKey: "PROJ",
	title: "CSV export for every report page",
	description:
		"Only the sales report can be exported today, so people copy tables by hand from every other report.\n\nScope:\n\n* Export button on the shared report table: visible columns, all filtered rows.\n* Large exports stream from the API in pages instead of reading what is loaded.\n* API: format=csv on /reports, capped at 250,000 rows.\n* All behind the flag report_csv_export.\n\nDesign: docs/design/report-export.md.",
	assignee: { accountId: "a1", name: "Jane Doe" },
	storyPoints: 13,
	sprint: { id: 4021, name: "PROJ Sprint 12" },
	status: { name: "In Progress", category: "indeterminate" },
	priority: { id: "10006", name: "Not Prioritized" },
	parent: {
		key: "PROJ-18",
		title: "Search API v3 native capability migration",
	},
	transitions: [
		{ id: "531", to: "Open", category: "new" },
		{ id: "771", to: "Design", category: "indeterminate" },
		{ id: "471", to: "In Review", category: "indeterminate" },
		{ id: "481", to: "QA", category: "indeterminate" },
		{ id: "651", to: "Done", category: "done" },
		{ id: "451", to: "Blocked", category: "new" },
		{ id: "311", to: "Cancelled", category: "done" },
	],
	priorities: [
		{ id: "10000", name: "P0" },
		{ id: "10001", name: "P1" },
		{ id: "10002", name: "P2" },
		{ id: "10003", name: "P3" },
		{ id: "10006", name: "Not Prioritized" },
	],
};
const epics = [
	{
		id: "PROJ-1676",
		label: "Scheduled tasks and delivery",
		sub: "PROJ-1676 · In Progress",
	},
	{
		id: "PROJ-5",
		label: "Platform reliability",
		sub: "PROJ-5 · In Progress",
	},
	{
		id: "PROJ-18",
		label: "Search API v3 native capability migration",
		sub: "PROJ-18 · In Progress",
	},
	{ id: "PROJ-1679", label: "Public API v2", sub: "PROJ-1679 · Open" },
	{
		id: "PROJ-1789",
		label: "Shared evaluation datasets",
		sub: "PROJ-1789 · In Progress",
	},
];
const people = [
	{ id: "a1", label: "Jane Doe", sub: "jane.doe@example.com" },
	{ id: "a2", label: "Alex Rivera", sub: "alex.rivera@example.com" },
	{ id: "a3", label: "Sam Okafor", sub: "sam.okafor@example.com" },
];
function handle(message) {
	if (message.type === "ready") {
		window.hitchquillPreview.emit({ type: "ticket", ticket });
		setTimeout(
			() =>
				window.hitchquillPreview.emit({
					type: "sprints",
					sprints: [
						{ id: 4011, name: "PROJ Backlog", state: "active" },
						{ id: 4021, name: "PROJ Sprint 12", state: "active" },
						{ id: 4022, name: "PROJ Sprint 13", state: "future" },
					],
				}),
			150,
		);
	} else if (message.type === "search") {
		const q = String(message.q ?? "").toLowerCase();
		const pool = message.kind === "assignee" ? people : epics;
		window.hitchquillPreview.emit({
			type: "results",
			id: message.id,
			items: pool.filter(
				(item) =>
					!q ||
					item.label.toLowerCase().includes(q) ||
					item.id.toLowerCase().includes(q),
			),
		});
	} else if (message.type === "save") {
		window.hitchquillPreview.emit({
			type: "saved",
			did: Object.keys(message.changes),
			ticket,
		});
	}
}
window.addEventListener("hitchquill-preview-post", (event) =>
	handle(event.detail),
);
// The page announces itself before this script loads: answer that too.
for (const message of window.hitchquillPreview.sent) handle(message);
