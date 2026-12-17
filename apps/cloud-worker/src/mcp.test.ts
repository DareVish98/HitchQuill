import { describe, expect, it } from "vitest";
import { daemonEnv } from "./env.js";
import {
	isReadOnlyMcpTool,
	type McpRegistrar,
	parseMcpServers,
	registerMcpServers,
	SLACK_MCP_URL,
	slackMcpServer,
} from "./mcp.js";

describe("parseMcpServers", () => {
	it("reads the servers the control plane sent", () => {
		expect(
			parseMcpServers(
				JSON.stringify([
					{
						id: "jira",
						url: "https://jira.example.test/mcp",
						transport: "streamable-http",
						token: "t",
						tokenHeader: "X-Api-Token",
						headers: { "x-team": "payments", bad: 5 },
					},
					{ id: "old", url: "https://old.example.test/sse", transport: "sse" },
				]),
			),
		).toEqual([
			{
				id: "jira",
				url: "https://jira.example.test/mcp",
				transport: "streamable-http",
				token: "t",
				tokenHeader: "X-Api-Token",
				headers: { "x-team": "payments" },
			},
			{ id: "old", url: "https://old.example.test/sse", transport: "sse" },
		]);
	});

	it("ignores anything it cannot use instead of failing the task", () => {
		expect(parseMcpServers(undefined)).toEqual([]);
		expect(parseMcpServers("not json")).toEqual([]);
		expect(parseMcpServers('{"id":"x"}')).toEqual([]);
		expect(
			parseMcpServers(
				JSON.stringify([
					null,
					"x",
					{ id: "no url" },
					{ id: "bad name!", url: "https://a.example.test" },
					{ id: "plain", url: "http://a.example.test" },
					{ id: "ok", url: "https://a.example.test/mcp" },
				]),
			).map((server) => server.id),
		).toEqual(["ok"]);
	});
});

describe("isReadOnlyMcpTool", () => {
	it("trusts the server's own hint, then falls back to the name", () => {
		const tool = (name: string, readOnlyHint?: boolean) => ({
			name,
			...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }),
		});
		expect(isReadOnlyMcpTool(tool("anything", true))).toBe(true);
		// A hint that says it writes wins over a name that sounds like reading.
		expect(isReadOnlyMcpTool(tool("get_and_delete", false))).toBe(false);
		for (const name of [
			"get_status",
			"listIssues",
			"search.docs",
			"read-page",
			"fetch",
		])
			expect(isReadOnlyMcpTool(tool(name)), name).toBe(true);
		for (const name of [
			"create_ticket",
			"delete",
			"send_message",
			"getaway_driver",
			"",
		])
			expect(isReadOnlyMcpTool(tool(name)), name).toBe(false);
		expect(isReadOnlyMcpTool({ name: 5 })).toBe(false);
	});
});

describe("registerMcpServers", () => {
	const tools = [
		{ name: "get_status", annotations: { readOnlyHint: true } },
		{ name: "create_ticket", annotations: { readOnlyHint: false } },
		{ name: "list_projects" },
	];

	function registrar(options: { failOn?: string; tools?: unknown[] } = {}) {
		const calls: string[] = [];
		const allowed = new Map<string, string[]>();
		const value: McpRegistrar = {
			async setMcpToken({ id, token }) {
				calls.push(`token ${id} ${token}`);
			},
			async registerMcp(params) {
				if (params.id === options.failOn) throw new Error("refused");
				allowed.set(params.id, params.allowedTools);
				calls.push(
					`register ${params.id} ${params.transport.type} ${params.transport.url} header=${params.tokenHeader ?? "-"} trusted=${params.trusted} autodiscover=${params.autoDiscoverTools} allowed=[${params.allowedTools.join(",")}] signed=${Boolean(params.configSignature)}`,
				);
			},
			async discoverMcp({ id }) {
				if (id === "down") throw new Error("connection refused");
				return { tools: options.tools ?? tools };
			},
			async removeMcp({ id }) {
				allowed.delete(id);
				calls.push(`remove ${id}`);
			},
		};
		return { calls, allowed, value };
	}

	it("allows only the tools that read, and never auto-allows the rest", async () => {
		const { calls, allowed, value } = registrar();
		const log: string[] = [];
		await registerMcpServers(
			value,
			[
				{
					id: "jira",
					url: "https://jira.example.test/mcp",
					transport: "streamable-http",
					token: "t",
					tokenHeader: "X-Api-Token",
				},
			],
			(line) => log.push(line),
		);
		// The token first, then the server with nothing allowed so it can be
		// looked at, then again with exactly the reading tools.
		expect(calls).toEqual([
			"token jira t",
			"register jira streamable-http https://jira.example.test/mcp header=X-Api-Token trusted=true autodiscover=false allowed=[] signed=false",
			"register jira streamable-http https://jira.example.test/mcp header=X-Api-Token trusted=true autodiscover=false allowed=[get_status,list_projects] signed=true",
		]);
		expect(allowed.get("jira")).toEqual(["get_status", "list_projects"]);
		expect(allowed.get("jira")).not.toContain("create_ticket");
		expect(log).toEqual([
			"mcp jira: 2 tools allowed (get_status, list_projects); left out because they change things: create_ticket",
		]);
		// The token is never in what is logged.
		expect(log.join("\n")).not.toContain("jira-token");
	});

	it("uses a server with nothing that only reads for nothing, and says so", async () => {
		const { calls, allowed, value } = registrar({
			tools: [{ name: "create_ticket", annotations: { readOnlyHint: false } }],
		});
		const log: string[] = [];
		await registerMcpServers(
			value,
			[
				{
					id: "writer",
					url: "https://w.example.test/mcp",
					transport: "streamable-http",
				},
			],
			(line) => log.push(line),
		);
		expect(allowed.has("writer")).toBe(false);
		expect(calls.at(-1)).toBe("remove writer");
		expect(log).toEqual([
			"mcp writer: no tools that only read (left out: create_ticket); not used",
		]);
	});

	it("reports a server that cannot be reached and carries on with the rest", async () => {
		const { calls, value } = registrar({ failOn: "broken" });
		const log: string[] = [];
		await registerMcpServers(
			value,
			[
				{
					id: "broken",
					url: "https://b.example.test/mcp",
					transport: "streamable-http",
				},
				{
					id: "down",
					url: "https://d.example.test/mcp",
					transport: "streamable-http",
				},
				{
					id: "fine",
					url: "https://f.example.test/mcp",
					transport: "streamable-http",
				},
			],
			(line) => log.push(line),
		);
		expect(log).toEqual([
			"mcp broken: unavailable (refused)",
			"mcp down: unavailable (connection refused)",
			"mcp fine: 2 tools allowed (get_status, list_projects); left out because they change things: create_ticket",
		]);
		expect(
			calls.filter((call) => call.startsWith("register fine")),
		).toHaveLength(2);
	});
});

describe("what the agent's commands can see", () => {
	it("does not include the MCP servers or their tokens", () => {
		const env = daemonEnv({
			PATH: "/bin",
			HITCHQUILL_MCP_FILE: "/run/hitchquill/mcp",
			HITCHQUILL_MCP: "x",
		});
		expect(env).toEqual({
			PATH: "/bin",
			HITCHQUILL_APP_VIEW_TOOL: "off",
			HITCHQUILL_APP_TOOLS: "off",
			HITCHQUILL_CLOUD_TASK_TOOL: "off",
		});
	});
});

describe("Slack in a cloud task", () => {
	const slackTools = [
		"slack_read_channel",
		"slack_read_thread",
		"slack_read_user_profile",
		"slack_send_message",
		"slack_schedule_message",
		"slack_add_reaction",
		"slack_add_list_comment",
		"slack_update_list_comment",
		"slack_send_message_draft",
		"slack_create_list",
		"slack_add_list_record",
	].map((name) => ({ name }));

	async function allowedFor(mayPost: boolean) {
		const allowed = new Map<string, string[]>();
		const registered: string[] = [];
		const registrar: McpRegistrar = {
			async setMcpToken({ id }) {
				registered.push(`token ${id}`);
			},
			async registerMcp(params) {
				allowed.set(params.id, params.allowedTools);
			},
			async discoverMcp() {
				return { tools: slackTools };
			},
			async removeMcp() {},
		};
		await registerMcpServers(
			registrar,
			[slackMcpServer({ token: "xoxe.xoxp-1", mayPost })],
			() => {},
		);
		return { allowed: allowed.get("slack") ?? [], registered };
	}

	it("talks only to Slack's own server", () => {
		expect(slackMcpServer({ token: "t", mayPost: false })).toMatchObject({
			id: "slack",
			url: SLACK_MCP_URL,
			transport: "streamable-http",
			token: "t",
		});
		expect(SLACK_MCP_URL).toBe("https://mcp.slack.com/mcp");
	});

	it("reads only, unless the person approved the task to post", async () => {
		const readOnly = await allowedFor(false);
		expect(readOnly.allowed).toEqual([
			"slack_read_channel",
			"slack_read_thread",
			"slack_read_user_profile",
		]);
		expect(readOnly.registered).toEqual(["token slack"]);
		const posting = await allowedFor(true);
		expect(posting.allowed).toEqual([
			"slack_read_channel",
			"slack_read_thread",
			"slack_read_user_profile",
			"slack_send_message",
			"slack_schedule_message",
			"slack_add_reaction",
			"slack_add_list_comment",
			"slack_update_list_comment",
		]);
	});

	it("never allows lists or drafts, with or without the approval", async () => {
		for (const mayPost of [false, true]) {
			const { allowed } = await allowedFor(mayPost);
			for (const name of [
				"slack_send_message_draft",
				"slack_create_list",
				"slack_add_list_record",
			])
				expect(allowed).not.toContain(name);
		}
	});
});
