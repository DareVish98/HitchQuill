/**
 * Gives each folder's daemon the MCP servers the person configured: the
 * user's own ~/.hitchquill/mcp.json and the folder's .cursor/mcp.json and
 * .vscode/mcp.json. A daemon knows only the servers it is told about; in
 * HitchQuill Code the editor extension told it, and without this the app's
 * daemons had none (every connector stayed on "Connecting…" and no chat had
 * its tools).
 *
 * The daemon's own list is the truth: a server it does not have, or has from
 * a different configuration, is registered; one that came from these files
 * and is gone from them is removed. A file that cannot be read leaves its
 * servers as they are (a typo is not someone removing a server). Sign-ins for
 * these servers are handed over separately (connector-auth.ts).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { mcpConfigPath } from "./library-server.js";

export type McpFileEntry = {
	url?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
	tokenHeader?: string;
	[key: string]: unknown;
};

type Scope = "user" | "workspace";

/** The daemon calls this needs. */
export type McpSyncClient = {
	listMcp(): Promise<Array<Record<string, unknown>>>;
	registerMcp(params: Record<string, unknown>): Promise<unknown>;
	removeMcp(params: { id: string }): Promise<unknown>;
	setMcpState(params: {
		id: string;
		action: "reconnect" | "auth-required";
	}): Promise<unknown>;
};

/** The files a folder's servers come from, the user's own first. */
export function mcpFiles(
	folder: string,
	home: string,
	userConfig = mcpConfigPath(),
): Array<{ path: string; scope: Scope }> {
	const files: Array<{ path: string; scope: Scope }> = [
		{ path: userConfig, scope: "user" },
	];
	if (resolve(folder) !== resolve(home))
		for (const relative of [".cursor/mcp.json", ".vscode/mcp.json"])
			files.push({ path: join(folder, relative), scope: "workspace" });
	return files;
}

export function signatureOf(
	server: McpFileEntry,
	path: string,
	scope: Scope,
): string {
	return createHash("sha256")
		.update(JSON.stringify({ server, path, scope }))
		.digest("hex");
}

/** The registration the daemon takes for one configured server. */
export function registration(
	id: string,
	server: McpFileEntry,
	path: string,
	scope: Scope,
): Record<string, unknown> {
	const url = typeof server.url === "string" ? server.url : undefined;
	const transport = url
		? {
				type: url.replace(/\/$/, "").endsWith("/sse")
					? "sse"
					: "streamable-http",
				url,
			}
		: typeof server.command === "string"
			? {
					type: "stdio",
					command: server.command,
					args: Array.isArray(server.args) ? server.args : [],
				}
			: undefined;
	if (!transport) throw new Error("server needs a url or command");
	const remote = transport.type !== "stdio";
	return {
		id,
		configSignature: signatureOf(server, path, scope),
		transport,
		allowedTools: [],
		// Servers in the user's own file were added by them; a repository's
		// are trusted like the repository itself (the app works only in
		// folders the person chose).
		autoDiscoverTools: true,
		allowedCapabilities: ["tools"],
		environmentKeys: Object.keys(server.env ?? {}),
		...(server.headers ? { headers: server.headers } : {}),
		...(remote ? { oauthTokenRef: id } : {}),
		...(remote && server.tokenHeader
			? { tokenHeader: server.tokenHeader }
			: {}),
		enabled: true,
		scope,
		trusted: true,
		configPath: path,
		agentIds: [],
	};
}

async function readServers(
	path: string,
): Promise<Record<string, McpFileEntry> | "missing" | "unreadable"> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return "missing";
	}
	try {
		const parsed = JSON.parse(text) as { mcpServers?: unknown };
		const servers = parsed?.mcpServers;
		return servers && typeof servers === "object" && !Array.isArray(servers)
			? (servers as Record<string, McpFileEntry>)
			: {};
	} catch {
		return "unreadable";
	}
}

/** Brings one daemon's servers in line with the files. Says what it did. */
export async function syncMcpServers(
	client: McpSyncClient,
	folder: string,
	home: string,
	log: (message: string) => void = () => {},
	/** The person's own MCP settings, where this host keeps them. */
	userConfig?: string,
): Promise<{
	registered: string[];
	removed: string[];
	failed: string[];
	reconnected: string[];
}> {
	const files = mcpFiles(folder, home, userConfig);
	const desired = new Map<
		string,
		{ server: McpFileEntry; path: string; scope: Scope }
	>();
	const unreadable = new Set<string>();
	const known = new Set(files.map((file) => file.path));
	for (const { path, scope } of files) {
		const servers = await readServers(path);
		if (servers === "missing") continue;
		if (servers === "unreadable") {
			unreadable.add(path);
			log(`Could not read ${path}; its servers stay as they were.`);
			continue;
		}
		// A repository's file wins over the user's for the same name, as in
		// HitchQuill Code (later files override earlier ones).
		for (const [id, server] of Object.entries(servers))
			if (server && typeof server === "object")
				desired.set(id, { server, path, scope });
	}
	const listed = (await client.listMcp()) as Array<{
		id?: string;
		enabled?: boolean;
		health?: { state?: string };
		provenance?: { path?: string; configSignature?: string };
	}>;
	const have = new Map(
		listed
			.filter((server) => typeof server.id === "string")
			.map((server) => [server.id as string, server]),
	);
	const registered: string[] = [];
	const removed: string[] = [];
	const failed: string[] = [];
	const reconnected: string[] = [];
	for (const [id, server] of have) {
		const from = server.provenance?.path;
		// Only servers these files gave it: others were added another way.
		if (!from || !known.has(from) || desired.has(id) || unreadable.has(from))
			continue;
		try {
			await client.removeMcp({ id });
			removed.push(id);
		} catch (error) {
			log(`Could not remove ${id}: ${String(error)}`);
		}
	}
	// All at once: registering waits for each server to connect, so one slow
	// server must not hold the others up.
	await Promise.all(
		[...desired].map(async ([id, { server, path, scope }]) => {
			const signature = signatureOf(server, path, scope);
			const existing = have.get(id);
			if (existing?.provenance?.configSignature === signature) {
				// Kept from before, but dropped (the last window closed): the
				// daemon does not try again on its own, so ask it to.
				if (
					existing.enabled !== false &&
					existing.health?.state === "disconnected"
				)
					try {
						await client.setMcpState({ id, action: "reconnect" });
						reconnected.push(id);
					} catch (error) {
						// Refused for want of a sign-in: say so, so the row offers
						// one (a reconnect that throws leaves it "disconnected").
						if (/returned 40[13]\b/.test(String(error)))
							await client
								.setMcpState({ id, action: "auth-required" })
								.catch(() => undefined);
						else log(`Could not reconnect ${id}: ${String(error)}`);
					}
				return;
			}
			try {
				await client.registerMcp(registration(id, server, path, scope));
				registered.push(id);
			} catch (error) {
				failed.push(id);
				log(`${id} from ${path}: ${String(error)}`);
			}
		}),
	);
	return { registered, removed, failed, reconnected };
}
