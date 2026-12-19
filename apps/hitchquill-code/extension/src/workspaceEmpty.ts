import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { trackPanel } from "./uiViews";

/** The Workspace with no chat to show, as in the design: "Open a chat". */
export const WORKSPACE_EMPTY_VIEW = "hitchquill.workspaceEmpty";

let panel: vscode.WebviewPanel | undefined;

/** Shows the empty Workspace; New chat starts one and closes this page. */
export function showWorkspaceEmpty(context: vscode.ExtensionContext): void {
	if (panel) {
		panel.reveal(vscode.ViewColumn.One);
		return;
	}
	const media = vscode.Uri.joinPath(context.extensionUri, "media");
	panel = vscode.window.createWebviewPanel(
		WORKSPACE_EMPTY_VIEW,
		"Workspace",
		vscode.ViewColumn.One,
		{ enableScripts: true, localResourceRoots: [media] },
	);
	panel.iconPath = vscode.Uri.joinPath(media, "icon.svg");
	trackPanel(panel, "home");
	const webview = panel.webview;
	const nonce = randomBytes(16).toString("base64");
	const uri = (name: string) =>
		webview.asWebviewUri(vscode.Uri.joinPath(media, name));
	webview.html = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${uri("tokens.css")}">
<link rel="stylesheet" href="${uri("workspace-empty.css")}">
<title>Workspace</title></head>
<body><main class="ws-empty" aria-label="Workspace">
<h1>Open a chat</h1>
<p>Choose a conversation or start a new one.</p>
<button type="button" class="ws-new" id="new"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>New chat</button>
</main>
<script nonce="${nonce}">const vscode=acquireVsCodeApi();document.getElementById("new").addEventListener("click",()=>vscode.postMessage({type:"new"}));</script>
</body></html>`;
	webview.onDidReceiveMessage(async (message) => {
		if (message?.type !== "new") return;
		await vscode.commands.executeCommand("hitchquill.newChat");
		panel?.dispose();
	});
	panel.onDidDispose(() => {
		panel = undefined;
	});
}

/** Closes the empty Workspace once a chat is there to show. */
export function closeWorkspaceEmpty(): void {
	panel?.dispose();
}
