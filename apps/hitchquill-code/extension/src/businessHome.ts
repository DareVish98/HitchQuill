import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
	findHomeItem,
	type HomeEdition,
	homeIntro,
	homeModel,
	isIntroAction,
} from "./businessHomeLogic";
import { isBusiness, onEditionChanged } from "./edition";
import { onPendingMemoryChanged, pendingMemoryCount } from "./learnedMemory";
import { trackPanel } from "./uiViews";

type HomeSource = {
	readonly canSwitchView: boolean;
	introVisible(): boolean;
	hasConnectors(): boolean;
	dismissIntro(): Promise<void>;
	sampleChat(): Promise<void>;
	readonly onDidChange: vscode.Event<void>;
};

const VIEW_TYPE = "hitchquill.businessHome";

/** A tile or button that fails must say so, not do nothing. */
function report(error: unknown): void {
	void vscode.window.showWarningMessage(
		`HitchQuill could not do that: ${error instanceof Error ? error.message : String(error)}`,
	);
}

/** The edition the Home draws for: whatever the window is showing now. */
function homeEdition(): HomeEdition {
	return isBusiness() ? "business" : "developer";
}

/**
 * The Home as an editor tab, opened on request (the Menu button, the menu
 * shortcut, "Show the welcome"). The window's default screen when no editor
 * is open is not this tab: it is drawn natively by the editor itself
 * (vendor editorGroupHome.ts) from the same list.
 */
export class BusinessHome implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly source: HomeSource,
	) {}

	/** Keeps an open Home tab in step with the view and the intro card. */
	start(): void {
		this.disposables.push(
			{ dispose: onEditionChanged(() => this.post()) },
			onPendingMemoryChanged(() => this.post()),
			this.source.onDidChange(() => this.post()),
		);
	}

	/** Opens Home, or brings it forward if it is already open. */
	show(preserveFocus = false): void {
		if (this.panel) {
			this.panel.reveal(undefined, preserveFocus);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			VIEW_TYPE,
			"HitchQuill",
			{ viewColumn: vscode.ViewColumn.One, preserveFocus },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
			},
		);
		this.panel = panel;
		trackPanel(panel, "home");
		panel.iconPath = vscode.Uri.joinPath(
			this.context.extensionUri,
			"media",
			"icon.svg",
		);
		panel.webview.html = this.html(panel.webview);
		// This panel's own listener, released with it: the Home is opened and
		// closed many times in a session.
		const listeners: vscode.Disposable[] = [];
		panel.webview.onDidReceiveMessage(
			(message: { type?: unknown; id?: unknown; action?: unknown }) => {
				if (message?.type === "ready") this.post();
				else if (message?.type === "run")
					void this.run(message.id).catch(report);
				else if (message?.type === "intro")
					void this.intro(message.action).catch(report);
			},
			undefined,
			listeners,
		);
		panel.onDidDispose(() => {
			for (const listener of listeners) listener.dispose();
			if (this.panel === panel) this.panel = undefined;
		});
	}

	private post(): void {
		void this.panel?.webview.postMessage({
			type: "model",
			model: {
				...homeModel(this.source.canSwitchView, homeEdition(), {
					memoryPending: pendingMemoryCount(),
				}),
				...(isBusiness() && this.source.introVisible()
					? { intro: homeIntro(this.source.hasConnectors()) }
					: {}),
			},
		});
	}

	/** The introduction card's buttons. Nothing here starts a chat unless a
	 * sample was actually picked. */
	private async intro(action: unknown): Promise<void> {
		if (!isIntroAction(action)) return;
		if (action === "dismiss") return this.source.dismissIntro();
		await this.source.dismissIntro();
		if (action === "connectors")
			await vscode.commands.executeCommand(
				"hitchquill.openLibrary",
				"connectors",
			);
		else await this.source.sampleChat();
	}

	private async run(id: unknown): Promise<void> {
		// Only items in our own list run, never a command the page names.
		const item = findHomeItem(
			homeModel(this.source.canSwitchView, homeEdition(), {
				memoryPending: pendingMemoryCount(),
			}),
			id,
		);
		if (!item) return;
		await vscode.commands.executeCommand(
			item.command,
			...(item.arg ? [item.arg] : []),
		);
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
<link rel="stylesheet" href="${media("home.css")}">
<title>HitchQuill</title></head>
<body><main id="app" class="home" aria-busy="true" aria-label="HitchQuill home"></main>
<script type="module" nonce="${nonce}" src="${media("home.js")}"></script>
</body></html>`;
	}

	dispose(): void {
		for (const disposable of this.disposables) disposable.dispose();
		this.panel?.dispose();
	}
}
