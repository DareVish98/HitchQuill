import * as vscode from "vscode";
import type { DaemonClient } from "./rpc";

export type McpSummary = {
	id: string;
	enabled?: boolean;
	connected?: boolean;
	health?: {
		state?: string;
		lastError?: string;
		tools?: Array<{ name?: string; description?: string }>;
	};
	provenance?: { scope?: string; path?: string };
};

export class McpsTree
	implements vscode.TreeDataProvider<McpTreeItem>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;
	private servers: McpSummary[] = [];
	private snapshot = "";
	private readonly timer: NodeJS.Timeout;

	constructor(private readonly daemon: DaemonClient) {
		this.timer = setInterval(() => void this.refresh(), 15_000);
		this.timer.unref();
		void this.refresh();
	}

	async refresh(): Promise<void> {
		if (!this.daemon.running) return;
		try {
			const servers = (await this.daemon.listMcp()) as McpSummary[];
			const snapshot = JSON.stringify(servers);
			if (snapshot === this.snapshot) return;
			this.servers = servers;
			this.snapshot = snapshot;
			this.changed.fire(undefined);
		} catch {
			// Retain the last known state while the daemon reconnects.
		}
	}

	/** Sorted servers with a resolved display state, for the Library webview. */
	list(): Array<McpSummary & { state: string; tools: string[] }> {
		return this.servers
			.slice()
			.sort((a, b) => a.id.localeCompare(b.id))
			.map((server) => {
				const state = mcpState(server);
				const healthy = state === "connected" || state === "healthy";
				return {
					...server,
					state,
					tools: (healthy ? (server.health?.tools ?? []) : [])
						.map((tool) => tool.name)
						.filter((name): name is string => typeof name === "string")
						.sort((a, b) => a.localeCompare(b)),
				};
			});
	}

	getTreeItem(item: McpTreeItem): vscode.TreeItem {
		return item;
	}

	getChildren(parent?: McpTreeItem): McpTreeItem[] {
		if (parent?.server) {
			const healthy =
				parent.server.connected || parent.server.health?.state === "healthy";
			const tools = (healthy ? (parent.server.health?.tools ?? []) : [])
				.filter((tool) => typeof tool.name === "string")
				.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
				.map((tool) => {
					const item = new McpTreeItem(tool.name ?? "Tool");
					item.iconPath = new vscode.ThemeIcon("tools");
					item.tooltip = tool.description || tool.name;
					return item;
				});
			const manage = new McpTreeItem("Edit and manage server…");
			manage.iconPath = new vscode.ThemeIcon("settings-gear");
			manage.command = {
				command: "hitchquill.manageMcp",
				title: "Manage MCP server",
				arguments: [parent.server.id],
			};
			return [...tools, manage];
		}
		const configure = new vscode.TreeItem("Add MCP server");
		configure.iconPath = new vscode.ThemeIcon("add");
		configure.command = {
			command: "hitchquill.manageMcp",
			title: "Add MCP server",
			arguments: ["__add__"],
		};
		return [
			configure,
			...this.servers
				.sort((a, b) => a.id.localeCompare(b.id))
				.map((server) => {
					const state = mcpState(server);
					const healthy = state === "connected" || state === "healthy";
					const item = new McpTreeItem(
						server.id,
						vscode.TreeItemCollapsibleState.Collapsed,
					);
					item.server = server;
					item.description = `${state} · ${server.provenance?.scope ?? "workspace"}`;
					item.tooltip =
						[server.provenance?.path, server.health?.lastError]
							.filter(Boolean)
							.join("\n") || server.id;
					item.iconPath = new vscode.ThemeIcon(
						healthy ? "plug" : state === "auth-required" ? "key" : "warning",
					);
					return item;
				}),
		];
	}

	dispose(): void {
		clearInterval(this.timer);
		this.changed.dispose();
	}
}

function mcpState(server: McpSummary): string {
	return server.enabled === false
		? "disabled"
		: (server.health?.state ??
				(server.connected ? "connected" : "disconnected"));
}

class McpTreeItem extends vscode.TreeItem {
	server?: McpSummary;
}
