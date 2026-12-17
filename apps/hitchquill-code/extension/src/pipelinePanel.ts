import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { MergeRequestCi } from "./mergeRequestLinks";
import { parseReviewAction } from "./review";
import { trackPanel } from "./uiViews";

/** What the pipeline tab shows: one merge request's pipeline. */
export type PipelineViewState = {
	label: string;
	title?: string;
	host: string;
	project: string;
	url: string;
	ci?: MergeRequestCi;
};

type CiJobAction = Extract<
	NonNullable<ReturnType<typeof parseReviewAction>>,
	{ type: "ciJob" }
>;

const open = new Map<string, vscode.WebviewPanel>();

/**
 * The full pipeline as an editor tab, drawn the way GitLab draws it. The
 * Review panel's card cannot leave the panel, so this is where a long pipeline
 * is read. It follows the pipeline while it is open, and Retry and Play on its
 * jobs call `run`.
 */
export function openPipelinePanel(
	extensionUri: vscode.Uri,
	key: string,
	read: () => PipelineViewState | undefined,
	run: (action: CiJobAction) => Promise<void>,
): void {
	const existing = open.get(key);
	if (existing) {
		existing.reveal(undefined, false);
		return;
	}
	const initial = read();
	if (!initial) return;
	const mediaRoot = vscode.Uri.joinPath(extensionUri, "media");
	const panel = vscode.window.createWebviewPanel(
		"hitchquill.pipeline",
		`Pipeline · ${initial.label}`,
		{ viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
		{ enableScripts: true, localResourceRoots: [mediaRoot] },
	);
	open.set(key, panel);
	trackPanel(panel, "pipeline");
	const webview = panel.webview;
	const nonce = randomUUID().replaceAll("-", "");
	const media = (file: string) =>
		webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, file));
	webview.html = `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("review.css")}"><link rel="stylesheet" href="${media("pipeline.css")}"><title>Pipeline</title></head>
<body><main id="pipeline" aria-label="Pipeline" aria-live="polite"></main>
<script type="module" nonce="${nonce}" src="${media("pipeline.js")}"></script></body></html>`;
	let last = "";
	const post = () => {
		const state = read();
		const text = JSON.stringify(state ?? null);
		if (text === last) return;
		last = text;
		void webview.postMessage({ type: "pipeline", state });
	};
	const timer = setInterval(post, 2_000);
	webview.onDidReceiveMessage(async (message: unknown) => {
		const type = (message as { type?: unknown } | undefined)?.type;
		if (type === "ready") {
			last = "";
			post();
			return;
		}
		if (type !== "action") return;
		const action = parseReviewAction((message as { action?: unknown }).action);
		if (action?.type !== "ciJob") return;
		await run(action);
		post();
	});
	panel.onDidDispose(() => {
		clearInterval(timer);
		open.delete(key);
	});
}
