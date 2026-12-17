import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/jiraTickets.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	createdJiraTickets,
	jiraTicketFromIssue,
	jiraTicketsInPrompt,
	jiraTicketsInTranscript,
	jsonFromToolResult,
	workedOnJiraKeys,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

test("a bare key counts only when the message is about a ticket", () => {
	assert.deepEqual(
		jiraTicketsInPrompt("we are implementing this jira ticket PROJ-1856"),
		[{ key: "PROJ-1856" }],
	);
	assert.deepEqual(jiraTicketsInPrompt("use UTF-8 and SHA-256 here"), []);
	assert.deepEqual(jiraTicketsInPrompt("the ticket uses SHA-256"), []);
	assert.deepEqual(jiraTicketsInPrompt("PROJ-1856 is next"), []);
});

test("a ticket link is always a ticket", () => {
	assert.deepEqual(
		jiraTicketsInPrompt("see https://example.atlassian.net/browse/PROJ-12."),
		[{ key: "PROJ-12", url: "https://example.atlassian.net/browse/PROJ-12" }],
	);
});

test("Jira tool calls name their ticket", () => {
	assert.deepEqual(
		workedOnJiraKeys("mcpTool", {
			name: "getJiraIssue",
			arguments: { issueIdOrKey: "PROJ-7" },
		}),
		[{ key: "PROJ-7" }],
	);
	assert.deepEqual(
		workedOnJiraKeys("mcpTool", { name: "searchJiraIssuesUsingJql" }),
		[],
	);
});

test("a created ticket is found in the result", () => {
	const result = {
		content: [{ type: "text", text: '{"id":"1","key":"PROJ-99"}' }],
	};
	assert.deepEqual(
		createdJiraTickets("mcpTool", { name: "createJiraIssue" }, result),
		[{ key: "PROJ-99" }],
	);
	assert.deepEqual(
		createdJiraTickets("mcpTool", { name: "getJiraIssue" }, result),
		[],
	);
	assert.deepEqual(
		createdJiraTickets(
			"run",
			{ command: "acli", args: ["jira", "workitem", "create"] },
			"Work item PROJ-100 created",
		),
		[{ key: "PROJ-100" }],
	);
});

test("a saved transcript's tickets are found", () => {
	const refs = jiraTicketsInTranscript([
		{ role: "user", content: "implement jira ticket PROJ-1" },
		{
			role: "assistant",
			toolRequest: {
				id: "a",
				tool: "mcpTool",
				arguments: { name: "createJiraIssue", arguments: {} },
			},
		},
		{ role: "tool", toolCallId: "a", content: '{"key":"PROJ-2"}' },
	]);
	assert.deepEqual(
		refs.map((ref) => ref.key),
		["PROJ-1", "PROJ-2"],
	);
});

test("an issue becomes a glance: title, status, type, assignee, sprint", () => {
	const issue = {
		self: "https://example.atlassian.net/rest/api/3/issue/10001",
		fields: {
			summary: "Link Vector Traces to Beacon Search Traces",
			status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
			issuetype: { name: "Story" },
			assignee: { displayName: "Jane Doe" },
			customfield_10020: [
				{ id: 1, name: "Sprint 41", state: "closed", boardId: 3 },
				{ id: 2, name: "Sprint 42", state: "active", boardId: 3 },
			],
			description: {
				type: "doc",
				content: [
					{ type: "paragraph", content: [{ type: "text", text: "Do it." }] },
				],
			},
		},
	};
	assert.deepEqual(jiraTicketFromIssue(issue, "PROJ-1856"), {
		title: "Link Vector Traces to Beacon Search Traces",
		status: "In Progress",
		statusCategory: "inprogress",
		type: "Story",
		assignee: "Jane Doe",
		sprint: "Sprint 42",
		description: "Do it.",
		url: "https://example.atlassian.net/browse/PROJ-1856",
		read: true,
	});
});

test("no assignee means unassigned, and a non-issue is not read", () => {
	const ticket = jiraTicketFromIssue(
		{ fields: { summary: "x", assignee: null, status: { name: "To Do" } } },
		"A-1",
	);
	assert.equal(ticket.assignee, null);
	assert.equal(jiraTicketFromIssue({ nope: 1 }, "A-1"), undefined);
});

test("tool results parse from text content or structured content", () => {
	assert.deepEqual(
		jsonFromToolResult({ content: [{ type: "text", text: '{"a":1}' }] }),
		{ a: 1 },
	);
	assert.deepEqual(jsonFromToolResult({ structuredContent: { b: 2 } }), {
		b: 2,
	});
});

test("the Atlassian server's wrapped issue is read, with its web link", () => {
	const result = {
		content: [
			{
				type: "text",
				text: JSON.stringify({
					issues: {
						nodes: [
							{
								key: "PROJ-1968",
								webUrl: "https://example.atlassian.net/browse/PROJ-1968",
								fields: {
									summary: "CSV export for reports",
									description: "Plain text description.",
									status: {
										name: "In Progress",
										statusCategory: { key: "indeterminate" },
									},
									issuetype: { name: "Non-Customer Story" },
									assignee: { displayName: "Jane Doe" },
									customFields: {
										Sprint: {
											id: "customfield_10020",
											value: [{ id: 9, name: "Sprint 9", state: "active" }],
										},
										Tier: { id: "customfield_10069", value: { value: "3" } },
									},
								},
							},
						],
					},
				}),
			},
		],
	};
	const ticket = jiraTicketFromIssue(jsonFromToolResult(result), "PROJ-1968");
	assert.equal(ticket.title, "CSV export for reports");
	assert.equal(ticket.type, "Non-Customer Story");
	assert.equal(ticket.assignee, "Jane Doe");
	assert.equal(ticket.sprint, "Sprint 9");
	assert.equal(ticket.statusCategory, "inprogress");
	assert.equal(ticket.url, "https://example.atlassian.net/browse/PROJ-1968");
});

test("the tool server's { data: ticket } answer is read", () => {
	const answer = {
		content: [
			{
				type: "text",
				text: JSON.stringify({
					data: {
						key: "PROJ-1968",
						fields: {
							summary: "CSV export for reports",
							status: {
								name: "In Progress",
								statusCategory: { key: "indeterminate" },
							},
							issuetype: { name: "Non-Customer Story" },
							assignee: { displayName: "Jane Doe" },
						},
					},
				}),
			},
		],
	};
	const ticket = jiraTicketFromIssue(jsonFromToolResult(answer), "PROJ-1968");
	assert.equal(ticket.title, "CSV export for reports");
	assert.equal(ticket.assignee, "Jane Doe");
	assert.equal(ticket.type, "Non-Customer Story");
});
