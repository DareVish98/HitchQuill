import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { trackPanel } from "./uiViews";

const VIEW_TYPE = "hitchquill.miniHeadquarters";
const PIN_KEY = "hitchquill.miniHeadquarters.pinned";
/** The window's key in the editor's dedicated-window registry. */
const WINDOW_KEY = "mini-hq";
export const MINI_SIZE = { width: 330, height: 275 } as const;

/** What Mini HQ shows: counts and a name, nothing from any chat. */
export type MiniState = {
	title: string;
	running: number;
	waiting: number;
	floors: number;
	still: boolean;
};

/**
 * Mini HQ: the tower in a small window of its own, optionally kept on top,
 * fed by the same refresh as Headquarters (no timers of its own). A click is
 * only navigation: decisions are still made on the full screen.
 */
export class MiniHeadquarters implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private state: MiniState | undefined;
	private windowId: number | undefined;
	private title = "Headquarters";

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly host: {
			expand: (decisions: boolean) => void;
			ready: () => void;
		},
	) {}

	get open(): boolean {
		return Boolean(this.panel);
	}

	private get pinned(): boolean {
		return this.context.globalState.get<boolean>(PIN_KEY) ?? true;
	}

	async show(title: string): Promise<void> {
		this.title = title;
		if (this.panel) {
			this.panel.reveal(undefined, false);
			return;
		}
		// A window of its own where the editor offers one; beside otherwise.
		const placed = await vscode.commands
			.executeCommand<{ windowId: number } | undefined>(
				"_hitchquill.openEditorInWindow",
				{
					key: WINDOW_KEY,
					title: `Mini HQ · ${title}`,
					persist: "global",
					small: true,
					pinned: this.pinned,
					bounds: MINI_SIZE,
				},
			)
			.then(
				(result) => result,
				() => undefined,
			);
		this.windowId = placed?.windowId;
		// Created into the new window's active group, then moved there by view
		// type in case it landed elsewhere (as the Grid and Library windows do).
		const panel = vscode.window.createWebviewPanel(
			VIEW_TYPE,
			"Mini HQ",
			placed
				? vscode.ViewColumn.Active
				: { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
			},
		);
		this.panel = panel;
		trackPanel(panel, "headquarters", () => "Mini HQ");
		panel.iconPath = vscode.Uri.joinPath(
			this.context.extensionUri,
			"media",
			"icon.svg",
		);
		panel.webview.html = this.html(panel.webview);
		panel.webview.onDidReceiveMessage((message: Record<string, unknown>) => {
			switch (message.type) {
				case "ready":
					this.post();
					this.host.ready();
					return;
				case "expand":
					this.host.expand(false);
					return;
				case "decisions":
					this.host.expand(true);
					return;
				case "pin":
					void this.pin(!this.pinned);
					return;
			}
		});
		panel.onDidDispose(() => {
			this.panel = undefined;
			this.windowId = undefined;
		});
		if (placed) {
			await vscode.commands
				.executeCommand("_hitchquill.openEditorInWindow", {
					key: WINDOW_KEY,
					title: `Mini HQ · ${title}`,
					persist: "global",
					small: true,
					pinned: this.pinned,
					bounds: MINI_SIZE,
					viewType: VIEW_TYPE,
					preserveFocus: true,
				})
				.then(undefined, () => undefined);
			// The companion floats beside the work: focus stays in the main window.
			await vscode.commands
				.executeCommand("_hitchquill.focusWindow", { key: "main" })
				.then(undefined, () => undefined);
		}
	}

	private async pin(on: boolean): Promise<void> {
		await this.context.globalState.update(PIN_KEY, on);
		if (this.windowId !== undefined)
			await vscode.commands
				.executeCommand("_agentsVoice.setWindowAlwaysOnTop", on, this.windowId)
				.then(undefined, () => undefined);
		this.post();
	}

	retitle(title: string | undefined): void {
		if (title) this.title = title;
		if (this.panel)
			void vscode.commands
				.executeCommand("_hitchquill.openEditorInWindow", {
					key: WINDOW_KEY,
					title: `Mini HQ · ${this.title}`,
					preserveFocus: true,
				})
				.then(undefined, () => undefined);
	}

	/** New counts from Headquarters' refresh; nothing is sent when unchanged. */
	update(state: MiniState): void {
		const same = JSON.stringify(state) === JSON.stringify(this.state);
		this.state = state;
		if (!same) this.post();
	}

	private post(): void {
		if (!this.panel || !this.state) return;
		void this.panel.webview.postMessage({
			type: "mini",
			...this.state,
			pinned: this.pinned,
			// Only a window of its own can be kept on top.
			canPin: this.windowId !== undefined,
		});
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (name: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.context.extensionUri, "media", name),
			);
		return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<link rel="stylesheet" href="${media("tokens.css")}">
<link rel="stylesheet" href="${media("headquarters/mini.css")}">
<title>Mini HQ</title></head>
<body><main id="mini" aria-label="Mini HQ"></main>
<script type="module" nonce="${nonce}" src="${media("headquarters/mini.js")}"></script>
</body></html>`;
	}

	/** Closes the little window (after signing out: nothing of the city stays up). */
	close(): void {
		this.panel?.dispose();
	}

	dispose(): void {
		this.panel?.dispose();
	}
}
