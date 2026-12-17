import { join, relative, sep } from "node:path";
import * as vscode from "vscode";
import { discoverCandidateRepoRoots } from "./crossRepoSessions";

export type CanvasNode = CanvasRepoNode | CanvasFolderNode | CanvasFileNode;
interface CanvasRepoNode {
	kind: "repo";
	label: string;
	repoRoot: string;
	children: CanvasNode[];
}
interface CanvasFolderNode {
	kind: "folder";
	label: string;
	repoRoot: string;
	relativePath: string;
	children: CanvasNode[];
}
interface CanvasFileNode {
	kind: "canvas";
	label: string;
	repoRoot: string;
	path: string;
}
interface MutableFolder {
	label: string;
	relativePath: string;
	folders: Map<string, MutableFolder>;
	files: CanvasFileNode[];
}

/** Cross-repo canvas browser used by the normal HitchQuill activity-bar view. */
export class CanvasesTree
	implements vscode.TreeDataProvider<CanvasNode>, vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<CanvasNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private roots: CanvasRepoNode[] = [];
	private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
	private refreshTimer: NodeJS.Timeout | undefined;
	private refreshInFlight: Promise<void> | undefined;

	constructor(private readonly output: vscode.LogOutputChannel) {
		void this.refresh();
	}

	refresh(): Promise<void> {
		if (!this.refreshInFlight) {
			this.refreshInFlight = this.load().finally(() => {
				this.refreshInFlight = undefined;
			});
		}
		return this.refreshInFlight;
	}

	private async load(): Promise<void> {
		try {
			const repoRoots = await discoverCandidateRepoRoots();
			this.syncWatchers(repoRoots);
			const repos = await Promise.all(
				repoRoots.map(async (repoRoot): Promise<CanvasRepoNode | undefined> => {
					const files = await vscode.workspace.findFiles(
						new vscode.RelativePattern(repoRoot, "**/*.canvas.{tsx,html,htm}"),
						"**/{node_modules,.git,.hitchquill/worktrees}/**",
					);
					if (files.length === 0) return undefined;
					const tree = createFolder("", "");
					for (const uri of files) addCanvas(tree, repoRoot, uri.fsPath);
					return {
						kind: "repo",
						label: repoRoot.split(/[\\/]/).pop() || repoRoot,
						repoRoot,
						children: materialize(tree, repoRoot),
					};
				}),
			);
			this.roots = repos
				.filter((repo): repo is CanvasRepoNode => Boolean(repo))
				.sort((a, b) => a.label.localeCompare(b.label));
			this.changed.fire(undefined);
			void vscode.commands.executeCommand(
				"setContext",
				"hitchquill.hasCanvases",
				this.roots.length > 0,
			);
		} catch (error) {
			this.output.warn(`[canvases] refresh failed: ${String(error)}`);
		}
	}

	private syncWatchers(repoRoots: string[]): void {
		const current = new Set(repoRoots);
		for (const [repoRoot, watcher] of this.watchers) {
			if (!current.has(repoRoot)) {
				watcher.dispose();
				this.watchers.delete(repoRoot);
			}
		}
		for (const repoRoot of repoRoots) {
			if (this.watchers.has(repoRoot)) continue;
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(repoRoot, "**/*.canvas.{tsx,html,htm}"),
			);
			const schedule = () => {
				if (this.refreshTimer) clearTimeout(this.refreshTimer);
				this.refreshTimer = setTimeout(() => void this.refresh(), 100);
			};
			watcher.onDidCreate(schedule);
			watcher.onDidChange(schedule);
			watcher.onDidDelete(schedule);
			this.watchers.set(repoRoot, watcher);
		}
	}

	/** Repo → folder → canvas forest (plain data) for the Library webview. */
	snapshot(): CanvasNode[] {
		return this.roots;
	}

	getTreeItem(node: CanvasNode): vscode.TreeItem {
		if (node.kind === "repo") {
			const item = new vscode.TreeItem(
				node.label,
				vscode.TreeItemCollapsibleState.Expanded,
			);
			item.description = node.repoRoot;
			item.tooltip = node.repoRoot;
			item.iconPath = new vscode.ThemeIcon("repo");
			return item;
		}
		if (node.kind === "folder") {
			const item = new vscode.TreeItem(
				node.label,
				vscode.TreeItemCollapsibleState.Collapsed,
			);
			item.tooltip = node.relativePath;
			item.iconPath = vscode.ThemeIcon.Folder;
			return item;
		}
		const item = new vscode.TreeItem(
			node.label,
			vscode.TreeItemCollapsibleState.None,
		);
		item.tooltip = join(node.repoRoot, node.path);
		item.description = node.path;
		item.iconPath = new vscode.ThemeIcon("dashboard");
		item.command = {
			command: "hitchquill.openCanvas",
			title: "Open Canvas",
			arguments: [node.path, node.repoRoot],
		};
		return item;
	}

	getChildren(node?: CanvasNode): CanvasNode[] {
		return node ? (node.kind === "canvas" ? [] : node.children) : this.roots;
	}

	dispose(): void {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		for (const watcher of this.watchers.values()) watcher.dispose();
		this.watchers.clear();
		this.changed.dispose();
	}
}

function createFolder(label: string, relativePath: string): MutableFolder {
	return { label, relativePath, folders: new Map(), files: [] };
}

function addCanvas(root: MutableFolder, repoRoot: string, path: string): void {
	const relativePath = relative(repoRoot, path);
	const parts = relativePath.split(sep);
	const fileName = parts.pop() ?? relativePath;
	let folder = root;
	let folderPath = "";
	for (const part of parts) {
		folderPath = folderPath ? `${folderPath}${sep}${part}` : part;
		let child = folder.folders.get(part);
		if (!child) {
			child = createFolder(part, folderPath);
			folder.folders.set(part, child);
		}
		folder = child;
	}
	folder.files.push({
		kind: "canvas",
		label: fileName.replace(/\.canvas\.(?:tsx|html?)$/i, ""),
		repoRoot,
		path: relativePath,
	});
}

function materialize(folder: MutableFolder, repoRoot: string): CanvasNode[] {
	const folders: CanvasFolderNode[] = [...folder.folders.values()]
		.sort((a, b) => a.label.localeCompare(b.label))
		.map((child) => ({
			kind: "folder",
			label: child.label,
			repoRoot,
			relativePath: child.relativePath,
			children: materialize(child, repoRoot),
		}));
	return [
		...folders,
		...folder.files.sort((a, b) => a.label.localeCompare(b.label)),
	];
}
