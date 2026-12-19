import type { Session } from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	type ChatFolder,
	moveChatFolder,
	moveChatSession,
	readChatFolders,
} from "./chatFolders";
import { showInputBox } from "./dialogs";
import type { DaemonClient } from "./rpc";

export type SessionNode = {
	session: Session;
	children: SessionNode[];
};

export type ChatFolderNode = {
	folder: ChatFolder;
	children: ChatTreeNode[];
};

export type ChatTreeNode = SessionNode | ChatFolderNode;

export type ConversationSnapshot = {
	kind: "folder" | "session";
	id: string;
	title: string;
	updatedAt?: string;
	messages?: number;
	model?: string;
	mode?: string;
	sideChat?: boolean;
	fork?: boolean;
	interrupted?: boolean;
	children: ConversationSnapshot[];
};

export function isChatFolderNode(node: ChatTreeNode): node is ChatFolderNode {
	return "folder" in node;
}

export class SessionTree implements vscode.TreeDataProvider<ChatTreeNode> {
	private readonly changed = new vscode.EventEmitter<
		ChatTreeNode | undefined
	>();
	readonly onDidChangeTreeData = this.changed.event;
	private sessions: Session[] = [];
	private roots: ChatTreeNode[] = [];
	private snapshot = "";
	private query = "";
	private readonly hiddenSessionIds = new Set<string>();

	constructor(private readonly daemon: DaemonClient) {}

	get repoRoot(): string | undefined {
		return this.daemon.workspaceRoot;
	}

	refreshFolders(): void {
		this.rebuild();
	}

	private rebuild(): void {
		const visible = this.sessions.filter(
			(session) => !this.hiddenSessionIds.has(session.id),
		);
		const forest = sessionForest(visible);
		const root = this.repoRoot;
		if (!root) {
			this.roots = forest;
			this.changed.fire(undefined);
			return;
		}
		const layout = readChatFolders(root);
		const folders = new Map(
			layout.folders.map((folder) => [
				folder.id,
				{ folder, children: [] as ChatTreeNode[] },
			]),
		);
		this.roots = [];
		for (const node of folders.values()) {
			const parent = node.folder.parentId
				? folders.get(node.folder.parentId)
				: undefined;
			// Corrupt cycles are displayed at the root rather than recursed into.
			let ancestor = parent;
			const seen = new Set<string>([node.folder.id]);
			while (ancestor && !seen.has(ancestor.folder.id)) {
				seen.add(ancestor.folder.id);
				ancestor = ancestor.folder.parentId
					? folders.get(ancestor.folder.parentId)
					: undefined;
			}
			(ancestor ? this.roots : (parent?.children ?? this.roots)).push(node);
		}
		const place = (nodes: SessionNode[]): SessionNode[] =>
			nodes.filter((node) => {
				node.children = place(node.children);
				const folder = folders.get(layout.membership[node.session.id]);
				if (!folder) return true;
				folder.children.push(node);
				return false;
			});
		this.roots.push(...place(forest));
		this.changed.fire(undefined);
	}

	async refresh(): Promise<void> {
		try {
			const sessions = (
				this.query
					? await this.daemon.searchSessions(this.query)
					: // The tree needs titles, status and a count, never transcripts:
						// every chat in full was over 32 MB, which the daemon refuses to
						// send after building it, stalling every other request meanwhile.
						await this.daemon.listSessions({ messageTail: 1 })
			).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
			const snapshot = JSON.stringify(
				sessions.map((session) => [
					session.id,
					session.title,
					session.updatedAt,
					session.parentSessionId,
					session.sideChat,
					session.activeMode,
					session.activeModel,
					session.messageCount ?? session.messages.length,
					session.runs.at(-1)?.status,
					session.runs.some((run) => run.status === "interrupted"),
				]),
			);
			if (snapshot === this.snapshot) return;
			this.sessions = sessions;
			this.snapshot = snapshot;
			this.rebuild();
		} catch {
			// Keep the last good tree across transient daemon reconnects.
		}
	}

	hide(sessionIds: Iterable<string>): void {
		for (const id of sessionIds) this.hiddenSessionIds.add(id);
		this.rebuild();
	}

	/** Whether the chat was made from another one (a fork or a side chat). */
	hasParent(sessionId: string): boolean {
		return Boolean(
			this.sessions.find((session) => session.id === sessionId)
				?.parentSessionId,
		);
	}

	descendantIds(sessionId: string): string[] {
		const ids = new Set([sessionId]);
		for (let previous = -1; previous !== ids.size; ) {
			previous = ids.size;
			for (const session of this.sessions)
				if (session.parentSessionId && ids.has(session.parentSessionId))
					ids.add(session.id);
		}
		return [...ids];
	}

	unhide(sessionIds: Iterable<string>): void {
		for (const id of sessionIds) this.hiddenSessionIds.delete(id);
		this.rebuild();
	}

	async search(): Promise<void> {
		const query = await showInputBox({
			title: "Search HitchQuill conversations",
			prompt: "Search titles and transcript content",
			value: this.query,
		});
		if (query === undefined) return;
		this.query = query.trim();
		await this.refresh();
	}

	/** Search from the Library History tab's own search box. */
	async setQuery(query: string): Promise<void> {
		this.query = query.trim();
		await this.refresh();
	}

	get currentQuery(): string {
		return this.query;
	}

	/** Folder/conversation forest as plain data for the Library webview. */
	forest(): ConversationSnapshot[] {
		const visit = (node: ChatTreeNode): ConversationSnapshot => {
			if (isChatFolderNode(node))
				return {
					kind: "folder",
					id: node.folder.id,
					title: node.folder.name,
					children: node.children.map(visit),
				};
			const { session } = node;
			return {
				kind: "session",
				id: session.id,
				title: session.title.trim() || "New conversation",
				updatedAt: session.updatedAt,
				messages: session.messageCount ?? session.messages.length,
				model: session.activeModel,
				mode: session.activeMode,
				sideChat: Boolean(session.sideChat),
				fork: Boolean(session.parentSessionId),
				interrupted: session.runs.some((run) => run.status === "interrupted"),
				children: node.children.map(visit),
			};
		};
		return this.roots.map(visit);
	}

	async clearSearch(): Promise<void> {
		this.query = "";
		await this.refresh();
	}

	getTreeItem(node: ChatTreeNode): vscode.TreeItem {
		if (isChatFolderNode(node)) {
			const item = new vscode.TreeItem(
				node.folder.name,
				vscode.TreeItemCollapsibleState.Collapsed,
			);
			item.id = `folder:${node.folder.id}`;
			item.contextValue = "hitchquillChatFolder";
			item.iconPath = new vscode.ThemeIcon("folder");
			return item;
		}
		const { session } = node;
		const label = session.title.trim() || "New conversation";
		const item = new vscode.TreeItem(
			label.length > 64 ? `${label.slice(0, 61)}…` : label,
			node.children.length
				? vscode.TreeItemCollapsibleState.Collapsed
				: vscode.TreeItemCollapsibleState.None,
		);
		// A stable id lets the editor correlate this item across the
		// full-tree invalidation `refresh()` fires on every change, which
		// selection/reveal depends on -- without it, `TreeView.reveal()`
		// can't find a matching node once any refresh has happened since
		// the tree was last read.
		item.id = session.id;
		item.description = [
			session.sideChat ? "side chat" : undefined,
			session.parentSessionId ? "fork" : undefined,
			session.activeMode,
			session.activeModel,
			relativeTime(session.updatedAt),
		]
			.filter(Boolean)
			.join(" · ");
		item.tooltip = new vscode.MarkdownString(
			[
				`**${session.title || "New conversation"}**`,
				`${session.messageCount ?? session.messages.length} messages`,
				session.parentSessionId
					? `Child of \`${session.parentSessionId}\``
					: "Root conversation",
				session.activeModel ? `Model: \`${session.activeModel}\`` : undefined,
				session.activeMode ? `Mode: ${session.activeMode}` : undefined,
				`Updated ${new Date(session.updatedAt).toLocaleString()}`,
			]
				.filter(Boolean)
				.join("  \n"),
		);
		item.iconPath = new vscode.ThemeIcon(
			session.runs.some((run) => run.status === "interrupted")
				? "warning"
				: session.sideChat
					? "comment"
					: session.parentSessionId
						? "git-branch"
						: "comment-discussion",
		);
		item.command = {
			command: "hitchquill.openSession",
			title: "Open HitchQuill Conversation",
			arguments: [session.id],
		};
		item.contextValue = [
			"hitchquillSession",
			session.parentSessionId ? "Child" : "Root",
			session.sideChat ? "SideChat" : "",
			session.runs.some((run) => run.status === "interrupted")
				? "Interrupted"
				: "",
		].join("");
		return item;
	}

	getChildren(node?: ChatTreeNode): ChatTreeNode[] {
		return node?.children ?? this.roots;
	}

	getParent(node: ChatTreeNode): ChatTreeNode | undefined {
		if (isChatFolderNode(node)) return this.findFolder(node.folder.parentId);
		const folderId = this.repoRoot
			? readChatFolders(this.repoRoot).membership[node.session.id]
			: undefined;
		if (folderId) return this.findFolder(folderId);
		const parentId = node.session.parentSessionId;
		if (!parentId) return undefined;
		return findNode(this.roots, parentId);
	}

	findNode(sessionId: string): SessionNode | undefined {
		return findNode(this.roots, sessionId);
	}

	findFolder(folderId?: string): ChatFolderNode | undefined {
		if (!folderId) return undefined;
		const visit = (nodes: ChatTreeNode[]): ChatFolderNode | undefined => {
			for (const node of nodes) {
				if (isChatFolderNode(node)) {
					if (node.folder.id === folderId) return node;
					const nested = visit(node.children);
					if (nested) return nested;
				}
			}
			return undefined;
		};
		return visit(this.roots);
	}
}

function findNode(
	nodes: ChatTreeNode[],
	sessionId: string,
): SessionNode | undefined {
	for (const node of nodes) {
		if (!isChatFolderNode(node) && node.session.id === sessionId) return node;
		const found = findNode(node.children, sessionId);
		if (found) return found;
	}
	return undefined;
}

export function sessionForest(sessions: Session[]): SessionNode[] {
	const nodes = new Map(
		sessions.map((session) => [session.id, { session, children: [] }]),
	);
	const roots: SessionNode[] = [];
	for (const node of nodes.values()) {
		const parent = node.session.parentSessionId
			? nodes.get(node.session.parentSessionId)
			: undefined;
		(parent?.children ?? roots).push(node);
	}
	const sort = (items: SessionNode[]) => {
		items.sort((left, right) =>
			right.session.updatedAt.localeCompare(left.session.updatedAt),
		);
		for (const item of items) sort(item.children);
	};
	sort(roots);
	return roots;
}

function relativeTime(timestamp: string): string {
	const elapsed = Date.now() - new Date(timestamp).getTime();
	if (elapsed < 60_000) return "now";
	if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
	if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
	return `${Math.floor(elapsed / 86_400_000)}d`;
}

/** Explicit folder membership can separate a fork from its parent chat. */
export class SessionTreeDragAndDrop
	implements vscode.TreeDragAndDropController<ChatTreeNode>
{
	readonly dragMimeTypes = ["application/vnd.hitchquill.chat-tree"];
	readonly dropMimeTypes = this.dragMimeTypes;

	constructor(private readonly tree: SessionTree) {}

	async handleDrag(
		source: readonly ChatTreeNode[],
		dataTransfer: vscode.DataTransfer,
	): Promise<void> {
		dataTransfer.set(
			this.dragMimeTypes[0],
			new vscode.DataTransferItem(
				source.map((node) =>
					isChatFolderNode(node)
						? { kind: "folder", id: node.folder.id }
						: { kind: "session", id: node.session.id },
				),
			),
		);
	}

	async handleDrop(
		target: ChatTreeNode | undefined,
		dataTransfer: vscode.DataTransfer,
	): Promise<void> {
		const repoRoot = this.tree.repoRoot;
		if (!repoRoot || (target && !isChatFolderNode(target))) return;
		const entries = dataTransfer.get(this.dragMimeTypes[0])?.value as
			| Array<{ kind: string; id: string }>
			| undefined;
		if (!Array.isArray(entries)) return;
		for (const entry of entries) {
			try {
				if (entry.kind === "folder")
					moveChatFolder(repoRoot, entry.id, target?.folder.id);
				else if (entry.kind === "session")
					moveChatSession(repoRoot, entry.id, target?.folder.id);
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Cannot move chat: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		this.tree.refreshFolders();
	}
}
