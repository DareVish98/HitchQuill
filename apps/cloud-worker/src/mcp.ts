import { createHash } from "node:crypto";

/** An MCP server the task's agent may use (see the control plane's
 * `mcpServers`): where it is and what lets the agent in. */
export type TaskMcpServer = {
	id: string;
	url: string;
	transport: "streamable-http" | "sse";
	token?: string;
	tokenHeader?: string;
	headers?: Record<string, string>;
	/** Tool names allowed besides the ones that only read. Exact names: a server
	 * whose reading tools are not named like lookups lists them here. */
	allowTools?: string[];
};

/** Where Slack's own MCP server is. A Slack sign-in made for cloud tasks is
 * only ever used here. */
export const SLACK_MCP_URL = "https://mcp.slack.com/mcp";
export const SLACK_MCP_ID = "slack";

/** What the agent may use of Slack: the tools that read, and the ones that
 * send or react (a reaction is seen by others, as a message is), only when the
 * person approved this task to post. Anything else (lists,
 * drafts) stays out, as it does for every unattended server. */
export const SLACK_READ_TOOLS = [
	"slack_read_channel",
	"slack_read_thread",
	"slack_read_user_profile",
	"slack_read_list",
	"slack_read_list_comments",
	"slack_get_reactions",
];
export const SLACK_POST_TOOLS = [
	"slack_send_message",
	"slack_schedule_message",
	"slack_add_reaction",
	"slack_add_list_comment",
	"slack_update_list_comment",
];

export function slackMcpServer(input: {
	token: string;
	mayPost: boolean;
}): TaskMcpServer {
	return {
		id: SLACK_MCP_ID,
		url: SLACK_MCP_URL,
		transport: "streamable-http",
		token: input.token,
		allowTools: input.mayPost
			? [...SLACK_READ_TOOLS, ...SLACK_POST_TOOLS]
			: [...SLACK_READ_TOOLS],
	};
}

/** The few daemon calls registering a server needs. */
export interface McpRegistrar {
	registerMcp(params: {
		id: string;
		configSignature?: string;
		transport: { type: "streamable-http" | "sse"; url: string };
		allowedTools: string[];
		autoDiscoverTools: boolean;
		allowedCapabilities: Array<"tools">;
		environmentKeys: string[];
		headers?: Record<string, string>;
		oauthTokenRef?: string;
		tokenHeader?: string;
		enabled: boolean;
		scope: "user";
		trusted: boolean;
		agentIds: string[];
	}): Promise<unknown>;
	setMcpToken(params: { id: string; token: string }): Promise<unknown>;
	discoverMcp(params: { id: string }): Promise<Record<string, unknown>>;
	removeMcp(params: { id: string }): Promise<unknown>;
}

type DiscoveredTool = {
	name?: unknown;
	annotations?: { readOnlyHint?: unknown } | null;
};

/** Whether a tool only reads. The server's own `readOnlyHint` decides when it
 * gives one; otherwise a name that starts like a lookup does. The same rule
 * the daemon applies on a person's computer. */
export function isReadOnlyMcpTool(tool: DiscoveredTool): boolean {
	if (typeof tool.name !== "string" || !tool.name) return false;
	if (tool.annotations?.readOnlyHint === true) return true;
	if (tool.annotations?.readOnlyHint === false) return false;
	return /^(get|list|search|read|fetch|find|query|view|describe|show|lookup)(?:[_\-.A-Z]|$)/.test(
		tool.name,
	);
}

/** Servers from the Secret's `mcp` file. Anything malformed is ignored: a bad
 * server must not stop the task. */
export function parseMcpServers(raw: string | undefined): TaskMcpServer[] {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const servers: TaskMcpServer[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== "object") continue;
		const value = item as Record<string, unknown>;
		const text = (name: string) =>
			typeof value[name] === "string" && value[name]
				? String(value[name])
				: undefined;
		const id = text("id");
		const url = text("url");
		const transport = value.transport === "sse" ? "sse" : "streamable-http";
		if (!id || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) continue;
		if (!url?.startsWith("https://")) continue;
		const headers =
			value.headers && typeof value.headers === "object"
				? Object.fromEntries(
						Object.entries(value.headers as Record<string, unknown>).filter(
							(entry): entry is [string, string] =>
								typeof entry[1] === "string",
						),
					)
				: undefined;
		servers.push({
			id,
			url,
			transport,
			...(text("token") ? { token: text("token") as string } : {}),
			...(text("tokenHeader")
				? { tokenHeader: text("tokenHeader") as string }
				: {}),
			...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
		});
	}
	return servers;
}

/**
 * Registers the servers with the daemon so the agent has their tools from its
 * first turn, but allows only the tools that read.
 *
 * In a pod nobody is there to approve a call, and the daemon lets every tool
 * of a registered server run in the pod's "accept edits" mode. So a tool that
 * changes something (creates a ticket, sends a message, deletes) is not
 * allowed at all: the person chose these servers for what they can look up,
 * not to let an unattended agent act through them. A server that cannot be
 * reached is reported and left out; it never stops the task.
 */
export async function registerMcpServers(
	registrar: McpRegistrar,
	servers: readonly TaskMcpServer[],
	log: (line: string) => void,
): Promise<void> {
	for (const server of servers) {
		try {
			if (server.token)
				await registrar.setMcpToken({ id: server.id, token: server.token });
			const registration = (allowedTools: string[], configSignature?: string) =>
				registrar.registerMcp({
					id: server.id,
					...(configSignature ? { configSignature } : {}),
					transport: { type: server.transport, url: server.url },
					allowedTools,
					// Never "allow everything the server has".
					autoDiscoverTools: false,
					allowedCapabilities: ["tools"],
					environmentKeys: [],
					...(server.headers ? { headers: server.headers } : {}),
					// The daemon looks a saved token up by this reference.
					oauthTokenRef: server.id,
					...(server.tokenHeader ? { tokenHeader: server.tokenHeader } : {}),
					enabled: true,
					scope: "user",
					trusted: true,
					agentIds: [],
				});
			// First with nothing allowed, to see what the server has.
			await registration([]);
			const found = await registrar.discoverMcp({ id: server.id });
			const tools = (
				Array.isArray(found.tools) ? found.tools : []
			) as DiscoveredTool[];
			const permitted = (tool: DiscoveredTool) =>
				isReadOnlyMcpTool(tool) ||
				(typeof tool.name === "string" &&
					Boolean(server.allowTools?.includes(tool.name)));
			const reads = tools.filter(permitted).map((tool) => String(tool.name));
			const others = tools
				.filter((tool) => !permitted(tool))
				.map((tool) => String(tool.name))
				.filter(Boolean);
			if (reads.length === 0) {
				await registrar.removeMcp({ id: server.id });
				log(
					`mcp ${server.id}: no tools that only read${others.length ? ` (left out: ${others.join(", ")})` : ""}; not used`,
				);
				continue;
			}
			// Then again with exactly the reading tools allowed: a new
			// signature makes the daemon replace the first registration.
			await registration(
				reads,
				createHash("sha256")
					.update(`${server.id}\0${reads.join("\0")}`)
					.digest("hex"),
			);
			await registrar.discoverMcp({ id: server.id });
			log(
				`mcp ${server.id}: ${reads.length} tool${reads.length === 1 ? "" : "s"} allowed (${reads.join(", ")})${others.length ? `; left out because they change things: ${others.join(", ")}` : ""}`,
			);
		} catch (error) {
			log(
				`mcp ${server.id}: unavailable (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
}
