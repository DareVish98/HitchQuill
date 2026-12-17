import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DeterministicFakeProvider,
	mcpToolArguments,
} from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Internals = {
	mcp: unknown;
	mcpToolContext(): Array<{ content: string; reason: string }>;
	describeMcpTool(serverId: string, name: string): unknown;
	requireMcpArguments(request: {
		id: string;
		tool: "mcpTool";
		serverId: string;
		name: string;
		arguments: Record<string, unknown>;
	}): void;
};

async function serverWithTools(): Promise<Internals> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-deferred-mcp-"));
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	) as unknown as Internals;
	const tools = [
		{
			name: "search_docs",
			description: "Search the documentation for a phrase and return matches",
			inputSchema: {
				type: "object",
				properties: { query: { type: "string" } },
				required: ["query"],
			},
		},
		{ name: "get_page", description: "Fetch one page by id" },
	];
	server.mcp = {
		list: () => [
			{
				id: "docs",
				enabled: true,
				connected: true,
				provenance: { trust: "trusted" },
				health: { state: "connected" },
			},
		],
		get: () => ({ health: () => ({ tools }) }),
	};
	return server;
}

describe("deferred MCP tool schemas", () => {
	it("lists tool names only, sorted, so the prompt stays small and byte-stable", async () => {
		const server = await serverWithTools();
		const [item] = server.mcpToolContext();
		expect(item?.reason).toBe("mcp-tool-catalog");
		expect(item?.content).toContain("- docs: get_page, search_docs");
		expect(item?.content).not.toContain("Search the documentation");
		expect(item?.content).toContain("describe: true");
		expect(server.mcpToolContext()[0]?.content).toBe(item?.content);
	});

	it("describes one tool with its input schema, and rejects names that are not in the catalog", async () => {
		const server = await serverWithTools();
		expect(server.describeMcpTool("docs", "search_docs")).toMatchObject({
			server: "docs",
			name: "search_docs",
			description: expect.stringContaining("Search the documentation"),
			inputSchema: { required: ["query"] },
		});
		expect(() => server.describeMcpTool("docs", "invented")).toThrow(
			/no tool named invented/,
		);
	});
});

describe("arguments of an MCP tool call", () => {
	it("are found in the object, in a JSON string, or beside the name", () => {
		const want = { channel_id: "C1", message: "hi" };
		expect(
			mcpToolArguments({ server_id: "s", name: "n", arguments: want }),
		).toEqual(want);
		expect(
			mcpToolArguments({
				server_id: "s",
				name: "n",
				arguments: JSON.stringify(want),
			}),
		).toEqual(want);
		expect(mcpToolArguments({ server_id: "s", name: "n", ...want })).toEqual(
			want,
		);
		// What the model put in `arguments` wins over a stray top-level copy.
		expect(
			mcpToolArguments({
				server_id: "s",
				name: "n",
				message: "old",
				arguments: { message: "new" },
			}),
		).toEqual({ message: "new" });
		expect(mcpToolArguments({ server_id: "s", name: "n" })).toEqual({});
		expect(
			mcpToolArguments({ server_id: "s", name: "n", arguments: "not json" }),
		).toEqual({});
		expect(
			mcpToolArguments({ server_id: "s", name: "n", describe: true }),
		).toEqual({});
	});

	it("go back to the model when a required one is missing, naming it and how to pass it", async () => {
		const server = await serverWithTools();
		const call = (args: Record<string, unknown>) =>
			server.requireMcpArguments({
				id: "r",
				tool: "mcpTool",
				serverId: "docs",
				name: "search_docs",
				arguments: args,
			});
		expect(() => call({})).toThrow(/without query.*"arguments"/);
		expect(() => call({ query: "x" })).not.toThrow();
		// A tool that lists no required parameters is never refused.
		expect(() =>
			server.requireMcpArguments({
				id: "r",
				tool: "mcpTool",
				serverId: "docs",
				name: "get_page",
				arguments: {},
			}),
		).not.toThrow();
	});
});
