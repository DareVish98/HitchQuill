import type { AgentEvent, PendingApprovalInfo } from "@hitchquill/protocol";
import * as vscode from "vscode";
import type { DaemonClient } from "./rpc";

export type ApprovalInboxItem = PendingApprovalInfo;

/** A workspace-wide projection of every live approval, including child runs. */
export class ApprovalInbox
	implements vscode.TreeDataProvider<ApprovalInboxItem>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<
		ApprovalInboxItem | undefined
	>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly items = new Map<string, ApprovalInboxItem>();

	constructor(private readonly daemon: DaemonClient) {}

	async refresh(): Promise<void> {
		const result = await this.daemon.listApprovals();
		this.items.clear();
		for (const item of result.items) this.items.set(key(item), item);
		this.publish();
	}

	onUpdate(sessionId: string, runId: string, event: AgentEvent): void {
		if (event.type === "approval_request") {
			this.items.set(`${runId}\0${event.requestId}`, {
				requestId: event.requestId,
				sessionId,
				runId,
				parentRunId: event.parentRunId,
				effect: event.effect,
				...(event.subject ? { subject: event.subject } : {}),
				reason: event.reason,
				command: event.command,
				args: event.args,
				permissionMode: event.permissionMode,
				permissionSource: event.permissionSource,
				createdAt: event.createdAt ?? new Date().toISOString(),
			});
			this.publish();
		} else if (event.type === "approval") {
			this.items.delete(`${runId}\0${event.requestId}`);
			this.publish();
		} else if (event.type === "done" || event.type === "error") {
			for (const [itemKey, item] of this.items) {
				if (item.runId === runId) this.items.delete(itemKey);
			}
			this.publish();
		}
	}

	getTreeItem(item: ApprovalInboxItem): vscode.TreeItem {
		const command = item.command
			? `${item.command} ${(item.args ?? []).join(" ")}`.trim()
			: item.reason;
		const treeItem = new vscode.TreeItem(
			`${item.effect}: ${command}`,
			vscode.TreeItemCollapsibleState.None,
		);
		treeItem.description = `${item.permissionSource} ${displayMode(item.permissionMode)} · ${shortId(item.runId)}`;
		treeItem.tooltip = new vscode.MarkdownString(
			[
				`**${item.effect} approval**`,
				`Thread: \`${item.sessionId}\``,
				`Run: \`${item.runId}\``,
				item.parentRunId ? `Parent run: \`${item.parentRunId}\`` : undefined,
				`Permission: ${displayMode(item.permissionMode)} (${item.permissionSource})`,
				item.reason,
			]
				.filter(Boolean)
				.join("\n\n"),
		);
		treeItem.contextValue = "hitchquillApproval.pending";
		treeItem.iconPath = new vscode.ThemeIcon("shield");
		treeItem.command = {
			command: "hitchquill.openSession",
			title: "Open originating thread",
			arguments: [item.sessionId],
		};
		return treeItem;
	}

	/** Oldest-first pending approvals for the Library webview. */
	list(): ApprovalInboxItem[] {
		return this.getChildren();
	}

	find(runId: string, requestId: string): ApprovalInboxItem | undefined {
		return this.items.get(key({ runId, requestId }));
	}

	getChildren(): ApprovalInboxItem[] {
		return [...this.items.values()].sort((left, right) =>
			left.createdAt.localeCompare(right.createdAt),
		);
	}

	async decide(item: ApprovalInboxItem, approved: boolean): Promise<void> {
		await this.daemon.decideApproval(
			item.sessionId,
			item.runId,
			item.requestId,
			approved,
			approved ? "this-time" : "deny",
		);
		this.items.delete(key(item));
		this.publish();
	}

	dispose(): void {
		this.changed.dispose();
	}

	private publish(): void {
		void vscode.commands.executeCommand(
			"setContext",
			"hitchquill.pendingApprovalCount",
			this.items.size,
		);
		this.changed.fire(undefined);
	}
}

function key(item: Pick<PendingApprovalInfo, "runId" | "requestId">): string {
	return `${item.runId}\0${item.requestId}`;
}

function shortId(value: string): string {
	return value.length > 12 ? `${value.slice(0, 8)}…` : value;
}

function displayMode(mode: PendingApprovalInfo["permissionMode"]): string {
	if (mode === "auto") return "Review each action";
	if (mode === "acceptEdits") return "Auto-review / sandbox";
	if (mode === "bypass") return "Unrestricted";
	return {
		review: "Review each action",
		sandbox: "Auto-review / sandbox",
		allowlist: "Allowlist",
		unrestricted: "Unrestricted",
	}[mode];
}
