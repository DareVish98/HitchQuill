import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { ReviewScope, ReviewSnapshot } from "./chat";
import { trackPanel } from "./uiViews";

/** What the Changes tab needs from the chat it shows. A chat editor provides
 * it (the same snapshot the Review panel reads) so the tab lists the chat's own
 * changes, with the diffs the chat recorded, wherever its files live. */
export interface ChangesSource {
	/** Stable identity of the chat: one tab per chat. */
	readonly key: string;
	snapshot(): ReviewSnapshot | undefined;
	readonly onDidChange?: vscode.Event<void>;
	openFile(path: string): Promise<void>;
	openDiff(path: string): Promise<void>;
	setScope(scope: ReviewScope): void;
}

const SCOPES: ReviewScope[] = ["last turn", "this chat", "working tree"];

/**
 * "Review changes": one editor tab per chat with every changed file's diff on
 * one page (file list beside it, unified or split, collapse, mark viewed), the
 * way a merge request's diff page reads. The Review panel keeps its quick,
 * narrow view; this is the roomy one.
 */
export class ChangesTabs implements vscode.Disposable {
	static readonly viewType = "hitchquill.changes";
	private readonly tabs = new Map<
		string,
		{
			panel: vscode.WebviewPanel;
			source: ChangesSource;
			ready: boolean;
			listener?: vscode.Disposable;
			timer?: ReturnType<typeof setTimeout>;
		}
	>();

	constructor(private readonly extensionUri: vscode.Uri) {}

	/** Opens the chat's Changes tab, or brings it forward; `path` scrolls to a file. */
	show(source: ChangesSource, path?: string): void {
		const existing = this.tabs.get(source.key);
		if (existing) {
			existing.source = source;
			existing.panel.reveal(
				existing.panel.viewColumn ?? vscode.ViewColumn.Active,
			);
			this.post(source.key);
			if (path) this.focusFile(source.key, path);
			return;
		}
		const title = this.title(source);
		const panel = vscode.window.createWebviewPanel(
			ChangesTabs.viewType,
			title,
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
			},
		);
		const tab = { panel, source, ready: false } as {
			panel: vscode.WebviewPanel;
			source: ChangesSource;
			ready: boolean;
			listener?: vscode.Disposable;
			timer?: ReturnType<typeof setTimeout>;
		};
		this.tabs.set(source.key, tab);
		trackPanel(panel, "changes");
		panel.webview.html = this.html(panel.webview);
		tab.listener = source.onDidChange?.(() => this.schedule(source.key));
		panel.onDidDispose(() => {
			tab.listener?.dispose();
			if (tab.timer) clearTimeout(tab.timer);
			this.tabs.delete(source.key);
		});
		panel.webview.onDidReceiveMessage(
			(message: { type?: string; path?: unknown; scope?: unknown }) => {
				const current = this.tabs.get(source.key)?.source ?? source;
				const path = typeof message.path === "string" ? message.path : "";
				if (message.type === "ready") {
					tab.ready = true;
					this.post(source.key);
					if (path) this.focusFile(source.key, path);
				} else if (message.type === "openFile" && path)
					void current.openFile(path);
				else if (message.type === "openDiff" && path)
					void current.openDiff(path);
				else if (
					message.type === "scope" &&
					SCOPES.includes(message.scope as ReviewScope)
				)
					current.setScope(message.scope as ReviewScope);
			},
		);
		if (path) setTimeout(() => this.focusFile(source.key, path), 400);
	}

	private title(source: ChangesSource): string {
		const text = source.snapshot()?.title?.trim() || "Chat";
		return `Changes · ${text.length > 28 ? `${text.slice(0, 27)}…` : text}`;
	}

	private focusFile(key: string, path: string): void {
		void this.tabs.get(key)?.panel.webview.postMessage({ type: "focus", path });
	}

	private schedule(key: string): void {
		const tab = this.tabs.get(key);
		if (!tab || tab.timer) return;
		tab.timer = setTimeout(() => {
			tab.timer = undefined;
			this.post(key);
		}, 80);
	}

	private post(key: string): void {
		const tab = this.tabs.get(key);
		if (!tab?.ready) return;
		const snapshot = tab.source.snapshot();
		tab.panel.title = this.title(tab.source);
		void tab.panel.webview.postMessage({
			type: "changes",
			title: snapshot?.title ?? "",
			scope: snapshot?.changes.scope ?? "last turn",
			added: snapshot?.changes.added ?? 0,
			deleted: snapshot?.changes.deleted ?? 0,
			files: snapshot?.changes.files ?? [],
			branch: snapshot?.branch,
		});
	}

	dispose(): void {
		for (const tab of [...this.tabs.values()]) tab.panel.dispose();
		this.tabs.clear();
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (file: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.extensionUri, "media", file),
			);
		return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("diff-render.css")}"><link rel="stylesheet" href="${media("changes.css")}"><title>Changes</title></head>
<body><main id="changes" aria-live="polite"><p class="ch-empty">Loading…</p></main>
<script nonce="${nonce}" type="module" src="${media("changes.js")}"></script></body></html>`;
	}
}
