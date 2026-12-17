// Which of a person's MCP servers can go with a cloud task, and which cannot.
// UI-free, so the editor and the CLI choose the same way and the reasons are
// worded in one place.

/** One server as an MCP config file (`~/.hitchquill/mcp.json`, a repository's
 * `.vscode/mcp.json` or `.cursor/mcp.json`) describes it. */
export type McpFileServer = {
	url?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
	/** The header the saved token is sent in, instead of Authorization. */
	tokenHeader?: string;
};

export type McpConfigFile = {
	scope: "user" | "workspace";
	servers: Record<string, McpFileServer>;
};

/** A server as it goes to the pod: where it is, and what it needs to be let in. */
export type CloudMcpServer = {
	id: string;
	url: string;
	transport: "streamable-http" | "sse";
	/** A token the person saved for it, sent as `tokenHeader` or as a bearer. */
	token?: string;
	tokenHeader?: string;
	headers?: Record<string, string>;
};

export type CloudMcpChoice = {
	servers: CloudMcpServer[];
	/** Servers that stay behind, and why, in words for the person. */
	skipped: Array<{ id: string; reason: string }>;
};

export const MAX_CLOUD_MCP_SERVERS = 10;

/** What this computer has saved for a server, if anything. */
export type McpSavedToken = {
	token: string;
	/** Made by a browser sign-in: it cannot be renewed from a pod. */
	oauth: boolean;
};

function isOnThisComputer(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "::1" ||
		/^127\./.test(host) ||
		host === "0.0.0.0"
	);
}

/**
 * Picks the servers that can work from a pod. A pod has no browser, no
 * keychain and none of this computer's programs, so a server qualifies only
 * when it is reached over https at an address other than this computer, and
 * needs nothing but what can be sent with it: no sign-in, a saved token, or
 * headers written in the file. Repository servers count only when the
 * repository is trusted. Later files win, as they do on this computer.
 */
export async function chooseCloudMcpServers(
	files: McpConfigFile[],
	options: {
		trusted: boolean;
		saved: (id: string, url: string) => Promise<McpSavedToken | undefined>;
		max?: number;
	},
): Promise<CloudMcpChoice> {
	const wanted = new Map<
		string,
		{ server: McpFileServer; scope: "user" | "workspace" }
	>();
	for (const file of files)
		for (const [id, server] of Object.entries(file.servers))
			wanted.set(id, { server, scope: file.scope });
	const servers: CloudMcpServer[] = [];
	const skipped: CloudMcpChoice["skipped"] = [];
	const max = options.max ?? MAX_CLOUD_MCP_SERVERS;
	for (const [id, { server, scope }] of wanted) {
		const skip = (reason: string) => skipped.push({ id, reason });
		if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
			skip("its name has characters the cloud cannot use");
			continue;
		}
		if (scope === "workspace" && !options.trusted) {
			skip("it comes from a repository you have not trusted");
			continue;
		}
		if (!server.url) {
			skip("it runs a program on your computer");
			continue;
		}
		let url: URL;
		try {
			url = new URL(server.url);
		} catch {
			skip("its address is not a valid URL");
			continue;
		}
		if (isOnThisComputer(url.hostname)) {
			skip("it is on your computer");
			continue;
		}
		if (url.protocol !== "https:") {
			skip("it is not reached over https");
			continue;
		}
		if (url.username || url.password) {
			skip("its address has a login in it");
			continue;
		}
		const saved = await options.saved(id, server.url);
		if (saved?.oauth) {
			skip("it signs in with a browser");
			continue;
		}
		if (servers.length >= max) {
			skip(`only ${max} servers go with a task`);
			continue;
		}
		const headers = server.headers && Object.keys(server.headers).length > 0;
		servers.push({
			id,
			url: server.url,
			transport: url.pathname.replace(/\/$/, "").endsWith("/sse")
				? "sse"
				: "streamable-http",
			...(saved ? { token: saved.token } : {}),
			...(saved && server.tokenHeader
				? { tokenHeader: server.tokenHeader }
				: {}),
			...(headers ? { headers: server.headers } : {}),
		});
	}
	return { servers, skipped };
}

/** One line for the person: what went with the task and what stayed. */
export function describeCloudMcp(choice: CloudMcpChoice): string {
	const parts: string[] = [];
	if (choice.servers.length > 0)
		parts.push(
			`MCP: ${choice.servers.map((server) => server.id).join(", ")} go${choice.servers.length === 1 ? "es" : ""} with it.`,
		);
	if (choice.skipped.length > 0) {
		const shown = choice.skipped
			.slice(0, 3)
			.map((item) => `${item.id} (${item.reason})`)
			.join("; ");
		parts.push(
			`Staying behind: ${shown}${choice.skipped.length > 3 ? `; and ${choice.skipped.length - 3} more` : ""}.`,
		);
	}
	return parts.join(" ");
}
