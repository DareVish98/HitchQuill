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
		path.join(root, "apps/hitchquill-code/extension/src/jiraEdit.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { JiraSession, jiraSaveSteps, parentKeyFrom, parseJiraChanges } =
	await import(
		`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
	);

/** A tool server that answers like the Atlassian one: { data: ... } in text. */
function fakeDaemon(handlers) {
	const calls = [];
	return {
		calls,
		listMcp: async () => [
			{ id: "catalog-atlassian", enabled: true, connected: true },
		],
		callMcpTool: async ({ name, arguments: args }) => {
			calls.push({ name, args });
			const handler = handlers[name === "executeRead" ? args.name : name];
			if (!handler) throw new Error(`unexpected ${name}`);
			return {
				content: [
					{ type: "text", text: JSON.stringify({ data: handler(args) }) },
				],
			};
		},
	};
}

test("a save sends the fields in one edit, then the status and sprint in one move", () => {
	const steps = jiraSaveSteps("PROJ-1", {
		title: "New title",
		description: "Body",
		assignee: "acct-1",
		priorityId: "10001",
		parentKey: "PROJ-5",
		storyPoints: 8,
		transitionId: "471",
		sprint: 4021,
	});
	assert.equal(steps.length, 2);
	assert.equal(steps[0].tool, "editJiraIssue");
	assert.deepEqual(steps[0].arguments, {
		issueIdOrKey: "PROJ-1",
		fields: {
			summary: "New title",
			description: "Body",
			assignee: { accountId: "acct-1" },
			priority: { id: "10001" },
			parent: { key: "PROJ-5" },
		},
		additional_fields: { "Story Points": 8 },
	});
	assert.deepEqual(steps[1], {
		tool: "transitionJiraIssue",
		arguments: {
			issueIdOrKey: "PROJ-1",
			transitionId: "471",
			sprintId: 4021,
		},
		did: ["status", "sprint"],
	});
});

test("clearing sends null, and the backlog is its own move", () => {
	const [edit, move] = jiraSaveSteps("A-1", {
		assignee: null,
		parentKey: null,
		storyPoints: null,
		sprint: "backlog",
	});
	assert.deepEqual(edit.arguments.fields, { assignee: null, parent: null });
	assert.deepEqual(edit.arguments.additional_fields, { "Story Points": null });
	assert.deepEqual(move.arguments, {
		issueIdOrKey: "A-1",
		assignToBacklog: true,
	});
	assert.deepEqual(jiraSaveSteps("A-1", {}), []);
});

test("only valid changes get through", () => {
	assert.equal(parseJiraChanges(null), undefined);
	assert.equal(parseJiraChanges({}), undefined);
	assert.equal(parseJiraChanges({ title: "  " }), undefined);
	assert.equal(parseJiraChanges({ storyPoints: -1 }), undefined);
	assert.equal(parseJiraChanges({ parentKey: "nope" }), undefined);
	assert.equal(parseJiraChanges({ priorityId: "P1" }), undefined);
	assert.equal(parseJiraChanges({ sprint: "later" }), undefined);
	assert.deepEqual(
		parseJiraChanges({ title: " Hi ", sprint: 5, parentKey: null, extra: 1 }),
		{ title: "Hi", sprint: 5, parentKey: null },
	);
});

test("a typed ticket number stands for a key in the ticket's project", () => {
	assert.equal(parentKeyFrom("proj-18", "PROJ"), "PROJ-18");
	assert.equal(parentKeyFrom("18", "PROJ"), "PROJ-18");
	assert.equal(parentKeyFrom("sched", "PROJ"), undefined);
	assert.equal(parentKeyFrom("18", undefined), undefined);
});

test("the editor reads the ticket, its moves (one per status) and priorities", async () => {
	const daemon = fakeDaemon({
		getAccessibleAtlassianResources: () => ({
			resources: [{ cloudId: "cloud-1", url: "https://x.atlassian.net" }],
		}),
		getJiraIssue: () => ({
			key: "PROJ-1968",
			fields: {
				summary: "Title",
				description: "Body",
				status: {
					name: "In Progress",
					statusCategory: { key: "indeterminate" },
				},
				issuetype: { id: "10012" },
				project: { key: "PROJ" },
				priority: { id: "10006", name: "Not Prioritized" },
				assignee: { accountId: "a1", displayName: "Jane" },
				parent: { key: "PROJ-5", fields: { summary: "Epic" } },
				customFields: {
					"Story Points": { id: "customfield_10100", value: 13 },
					Sprint: { value: [{ id: 9, name: "Sprint 9", state: "active" }] },
				},
			},
		}),
		listJiraIssueTransitions: () => ({
			transitions: [
				{
					id: "711",
					name: "In Review (prompt)",
					hasScreen: true,
					to: { name: "In Review" },
				},
				{
					id: "471",
					name: "In Review",
					hasScreen: false,
					to: { name: "In Review" },
				},
				{
					id: "531",
					name: "Open",
					to: { name: "Open", statusCategory: { key: "new" } },
				},
			],
		}),
		getJiraIssueTypeMetaWithFields: () => ({
			fields: [
				{
					fieldId: "priority",
					allowedValues: [
						{ id: "10000", name: "P0" },
						{ id: "10006", name: "Not Prioritized" },
					],
				},
			],
		}),
	});
	const session = await JiraSession.open(daemon);
	const ticket = await session.load("PROJ-1968");
	assert.equal(ticket.storyPoints, 13);
	assert.deepEqual(ticket.sprint, { id: 9, name: "Sprint 9" });
	assert.deepEqual(ticket.parent, { key: "PROJ-5", title: "Epic" });
	assert.deepEqual(ticket.assignee, { accountId: "a1", name: "Jane" });
	assert.deepEqual(
		ticket.transitions.map((move) => move.id),
		["471", "531"],
	);
	assert.equal(ticket.priorities.length, 2);
	assert.equal(ticket.url, "https://x.atlassian.net/browse/PROJ-1968");
});

test("a tool error is said, not swallowed", async () => {
	const daemon = fakeDaemon({
		getAccessibleAtlassianResources: () => ({ resources: [{ cloudId: "c" }] }),
	});
	daemon.callMcpTool = async ({ name }) =>
		name === "getAccessibleAtlassianResources"
			? {
					content: [
						{ type: "text", text: '{"data":{"resources":[{"cloudId":"c"}]}}' },
					],
				}
			: {
					isError: true,
					content: [{ type: "text", text: "Field 'parent' cannot be set." }],
				};
	const session = await JiraSession.open(daemon);
	await assert.rejects(
		session.run({ tool: "editJiraIssue", arguments: {}, did: [] }),
		/cannot be set/,
	);
});

const lookup = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/jiraLookup.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const { fetchJiraTicket } = await import(
	`data:text/javascript;base64,${Buffer.from(lookup.outputFiles[0].text).toString("base64")}`
);

test("a server list that fails says why, instead of claiming no server", async () => {
	const daemon = {
		listMcp: async () => {
			throw new Error("daemon connection closed");
		},
		callMcpTool: async () => {
			throw new Error("not called");
		},
	};
	const read = await fetchJiraTicket(daemon, "PROJ-1968");
	assert.match(read.error, /daemon connection closed/);
	assert.doesNotMatch(read.error, /No enabled tool server/);
});

test("with no Atlassian server, the message names the servers listed", async () => {
	const daemon = {
		listMcp: async () => [{ id: "catalog-slack", enabled: true }],
		callMcpTool: async () => {
			throw new Error("not called");
		},
	};
	const read = await fetchJiraTicket(daemon, "PROJ-1968");
	assert.match(read.error, /catalog-slack/);
});
