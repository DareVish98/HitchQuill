import * as vscode from "vscode";
import { showModalInformation } from "./dialogs";
import type { DaemonClient } from "./rpc";

export type AgentTerminal = {
	id: string;
	title?: string;
	status?: string;
	command?: string;
	args?: string[];
	owner?: "agent" | "user";
};

export class AgentTerminalTree
	implements vscode.TreeDataProvider<AgentTerminal>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<
		AgentTerminal | undefined
	>();
	readonly onDidChangeTreeData = this.changed.event;
	private terminals: AgentTerminal[] = [];
	private timer?: NodeJS.Timeout;

	constructor(private readonly daemon: DaemonClient) {
		this.timer = setInterval(() => void this.refresh(), 2_000);
		this.timer.unref();
	}

	async refresh(): Promise<void> {
		this.terminals = (await this.daemon.listTerminals()) as AgentTerminal[];
		this.changed.fire(undefined);
		void vscode.commands.executeCommand(
			"setContext",
			"hitchquill.hasAgentTerminals",
			this.terminals.length > 0,
		);
	}

	getTreeItem(terminal: AgentTerminal): vscode.TreeItem {
		const item = new vscode.TreeItem(
			terminal.title ?? terminal.command ?? terminal.id,
			vscode.TreeItemCollapsibleState.None,
		);
		item.id = terminal.id;
		item.description = `${terminal.owner === "user" ? "user-shared" : "agent-owned"} · ${terminal.status ?? "unknown"}`;
		item.contextValue = `${terminal.owner === "user" ? "hitchquillSharedTerminal" : "hitchquillAgentTerminal"}.${terminal.status ?? "unknown"}`;
		item.iconPath = new vscode.ThemeIcon(
			terminal.status === "running" ? "terminal" : "terminal-view-icon",
		);
		item.command = {
			command: "hitchquill.attachAgentTerminal",
			title: "Attach",
			arguments: [terminal],
		};
		return item;
	}

	getChildren(): AgentTerminal[] {
		return this.terminals;
	}

	/** Current processes for the Library webview. */
	list(): AgentTerminal[] {
		return this.terminals;
	}

	find(id: string): AgentTerminal | undefined {
		return this.terminals.find((terminal) => terminal.id === id);
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.changed.dispose();
	}
}

export function openUserTerminal(): vscode.Terminal {
	const existing = vscode.window.terminals.find(
		(terminal) => terminal.name === "HitchQuill",
	);
	const terminal =
		existing ??
		vscode.window.createTerminal({
			name: "HitchQuill",
			cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
			isTransient: false,
		});
	terminal.show();
	return terminal;
}

export async function showAgentTerminalSnapshot(
	daemon: DaemonClient,
	terminal: AgentTerminal,
): Promise<void> {
	const snapshot = (await daemon.snapshotTerminal(terminal.id)) as {
		output?: Array<{ sequence: number; stream: string; data: string }>;
		status?: string;
		ports?: Array<{ port: number; url: string }>;
	};
	const channel = vscode.window.createOutputChannel(
		`HitchQuill Process · ${terminal.title ?? terminal.id}`,
	);
	for (const chunk of [...(snapshot.output ?? [])].sort(
		(a, b) => a.sequence - b.sequence,
	)) {
		channel.append(chunk.data);
	}
	channel.appendLine(
		`\n[${snapshot.status ?? "unknown"} · ${terminal.owner === "user" ? "explicitly user-shared" : "agent-owned"} · ${terminal.id}]`,
	);
	for (const port of snapshot.ports ?? [])
		channel.appendLine(`[discovered port ${port.port}] ${port.url}`);
	channel.show(true);
	const firstPort = snapshot.ports?.[0];
	if (firstPort) {
		const choice = await showModalInformation(
			`Agent terminal discovered local server ${firstPort.url}. Open it?`,
			{
				modal: true,
				detail:
					"Only loopback HTTP(S) addresses discovered in agent-owned terminal output can be opened.",
			},
			"Open local server",
		);
		if (choice === "Open local server") {
			const url = new URL(firstPort.url);
			if (
				!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
				!["http:", "https:"].includes(url.protocol)
			)
				throw new Error("terminal port URL is not a safe loopback address");
			await vscode.env.openExternal(vscode.Uri.parse(url.toString()));
		}
	}
}
