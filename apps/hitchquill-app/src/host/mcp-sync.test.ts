import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registration, signatureOf, syncMcpServers } from "./mcp-sync.js";

let home: string;
let state: string;
const saved = process.env.HITCHQUILL_STATE_HOME;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "hq-mcp-home-"));
	state = await mkdtemp(join(tmpdir(), "hq-mcp-state-"));
	process.env.HITCHQUILL_STATE_HOME = state;
	await mkdir(join(state, ".hitchquill"), { recursive: true });
});
afterEach(() => {
	if (saved === undefined) delete process.env.HITCHQUILL_STATE_HOME;
	else process.env.HITCHQUILL_STATE_HOME = saved;
});

/** A daemon that keeps what it is told, as the real one does. */
function daemon(initial: Array<Record<string, unknown>> = []) {
	const servers = new Map<string, Record<string, unknown>>(
		initial.map((server) => [server.id as string, server]),
	);
	const calls: string[] = [];
	const refuse = new Set<string>();
	return {
		calls,
		refuse,
		servers,
		async listMcp() {
			return [...servers.values()];
		},
		async registerMcp(params: Record<string, unknown>) {
			calls.push(`register ${params.id}`);
			servers.set(params.id as string, {
				id: params.id,
				provenance: {
					path: params.configPath,
					configSignature: params.configSignature,
				},
			});
			return { registered: true };
		},
		async setMcpState({
			id,
			action,
		}: {
			id: string;
			action: "reconnect" | "auth-required";
		}) {
			calls.push(`${action} ${id}`);
			if (action === "reconnect" && refuse.has(id))
				throw new Error("MCP HTTP returned 401 [sent: no credential]");
			const server = servers.get(id);
			if (server) server.health = { state: "auth-required" };
			return {};
		},
		async removeMcp({ id }: { id: string }) {
			calls.push(`remove ${id}`);
			servers.delete(id);
			return {};
		},
	};
}

const userFile = () => join(state, ".hitchquill", "mcp.json");

describe("syncMcpServers", () => {
	it("gives a daemon the user's servers, once", async () => {
		await writeFile(
			userFile(),
			JSON.stringify({
				mcpServers: {
					jira: { url: "https://mcp.example.com/v2/mcp" },
					local: { command: "node", args: ["server.js"] },
				},
			}),
		);
		const client = daemon();
		const first = await syncMcpServers(client, home, home);
		expect(first.registered.sort()).toEqual(["jira", "local"]);
		const again = await syncMcpServers(client, home, home);
		expect(again.registered).toEqual([]);
		expect(client.calls).toHaveLength(2);
	});

	it("registers a changed server again and removes one taken out", async () => {
		await writeFile(
			userFile(),
			JSON.stringify({
				mcpServers: {
					a: { url: "https://a.example/mcp" },
					b: { url: "https://b.example/mcp" },
				},
			}),
		);
		const client = daemon([
			{ id: "other", provenance: { path: "/elsewhere.json" } },
		]);
		await syncMcpServers(client, home, home);
		await writeFile(
			userFile(),
			JSON.stringify({
				mcpServers: { a: { url: "https://a.example/v2/mcp" } },
			}),
		);
		const result = await syncMcpServers(client, home, home);
		expect(result).toEqual({
			registered: ["a"],
			removed: ["b"],
			failed: [],
			reconnected: [],
		});
		expect(client.servers.has("other")).toBe(true);
	});

	it("reconnects a kept server that dropped when the last window closed", async () => {
		await writeFile(
			userFile(),
			JSON.stringify({ mcpServers: { a: { url: "https://a.example/mcp" } } }),
		);
		const client = daemon();
		await syncMcpServers(client, home, home);
		(client.servers.get("a") as Record<string, unknown>).health = {
			state: "disconnected",
		};
		const result = await syncMcpServers(client, home, home);
		expect(result.reconnected).toEqual(["a"]);
		expect(client.calls).toEqual(["register a", "reconnect a"]);
		const again = await syncMcpServers(client, home, home);
		expect(again.reconnected).toEqual([]);
	});

	it("marks a dropped server that wants a sign-in as needing one", async () => {
		await writeFile(
			userFile(),
			JSON.stringify({ mcpServers: { a: { url: "https://a.example/mcp" } } }),
		);
		const client = daemon();
		await syncMcpServers(client, home, home);
		(client.servers.get("a") as Record<string, unknown>).health = {
			state: "disconnected",
		};
		client.refuse.add("a");
		await syncMcpServers(client, home, home);
		expect(client.calls).toEqual([
			"register a",
			"reconnect a",
			"auth-required a",
		]);
	});

	it("leaves the servers alone while their file is broken", async () => {
		await writeFile(
			userFile(),
			JSON.stringify({ mcpServers: { a: { url: "https://a.example/mcp" } } }),
		);
		const client = daemon();
		await syncMcpServers(client, home, home);
		await writeFile(userFile(), "{ not json");
		const result = await syncMcpServers(client, home, home);
		expect(result.removed).toEqual([]);
		expect(client.servers.has("a")).toBe(true);
	});

	it("adds a repository's own servers to that folder's daemon", async () => {
		const repo = await mkdtemp(join(tmpdir(), "hq-mcp-repo-"));
		await mkdir(join(repo, ".vscode"));
		await writeFile(
			join(repo, ".vscode", "mcp.json"),
			JSON.stringify({
				mcpServers: { repoTool: { url: "https://r.example/sse" } },
			}),
		);
		const client = daemon();
		await syncMcpServers(client, repo, home);
		expect(client.calls).toEqual(["register repoTool"]);
		const personal = daemon();
		await syncMcpServers(personal, home, home);
		expect(personal.calls).toEqual([]);
	});
});

describe("registration", () => {
	it("picks the transport and signs the configuration", () => {
		const server = { url: "https://x.example/sse", tokenHeader: "X-Api-Token" };
		const params = registration("x", server, "/p/mcp.json", "user");
		expect(params.transport).toEqual({
			type: "sse",
			url: "https://x.example/sse",
		});
		expect(params.oauthTokenRef).toBe("x");
		expect(params.tokenHeader).toBe("X-Api-Token");
		expect(params.configSignature).toBe(
			signatureOf(server, "/p/mcp.json", "user"),
		);
		expect(() => registration("y", {}, "/p", "user")).toThrow("url or command");
	});
});
