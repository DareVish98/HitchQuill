import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { isBusiness } from "./edition";
import { trackPanel } from "./uiViews";

/** What the orchestration tab needs, as built by `orchestrationSummaries`. */
export type OrchestrationData = {
	id: string;
	title: string;
	objective: string;
	parentSessionId?: string;
	parentStatus?: string;
	parentPreview?: string;
	parentReport?: string;
	parentModel?: string;
	childModels?: { mode?: string; model?: string };
	/** Steps the plan named; the ones not created yet show as planned. */
	plannedSteps?: Array<{ title: string; after?: string[] }>;
	/** Merge requests the orchestration's chats made or named. */
	mergeRequests?: Array<{ url: string; iid?: number | string; label?: string }>;
	/** When the orchestrator's chat was created. */
	startedAt?: string;
	/** The spend limit the person set, in dollars. */
	budgetUsd?: number;
	/** Set once it was stopped, by the person or at its spend limit. */
	stopped?: {
		outcome?: string;
		reason?: string;
		finished?: boolean;
	};
	/** What it has cost so far: the orchestrator, each step, and the total. */
	cost?: {
		total: { spentUsd: number; approximate?: boolean };
		parent: { spentUsd: number; calls: number; cacheHitRate?: number };
		checkIns: number;
		children: Array<{ id: string; cost: { spentUsd: number } }>;
	};
	parent?: Record<string, unknown>;
	children: Array<Record<string, unknown>>;
};

export type StepAction = "accept" | "continue" | "nudge" | "restart" | "retry";
const STEP_ACTIONS = new Set<string>([
	"accept",
	"continue",
	"nudge",
	"restart",
	"retry",
]);

export type OrchestrationViewActions = {
	openChat(sessionId: string): void;
	openOnGrid(folderId: string): void;
	/** The person asked to stop this orchestration. */
	stop(folderId: string): void;
	tellParent(folderId: string, sessionId: string, text: string): void;
	/** A step that stopped partial or blocked: count it as done, or send it back. */
	stepAction(folderId: string, sessionId: string, action: StepAction): void;
	/** Opens a new chat to carry on what a step left undone. */
	followUp(folderId: string, sessionId: string): void;
	/** Keeps the orchestration's plan to start another one from. */
	saveTemplate(folderId: string): void;
	/** The person answered a question a chat of this orchestration asked. */
	answer(
		sessionId: string,
		runId: string,
		requestId: string,
		answer: string,
	): void;
	/** The person allowed or denied an approval a chat of this orchestration needs. */
	decide(
		sessionId: string,
		runId: string,
		requestId: string,
		approved: boolean,
	): void;
	/** This orchestration's tab became the active one: Review follows it. */
	follow?(folderId: string): void;
	/** Its tab closed. */
	closed?(folderId: string): void;
};

/** What an orchestration's page posts: the full tab and the app's
 * Orchestrations page send the same messages. */
export type OrchestrationMessage = {
	type?: string;
	sessionId?: string;
	text?: string;
	runId?: string;
	requestId?: string;
	answer?: string;
	approved?: boolean;
	action?: string;
	url?: string;
};

/** Routes one message from an orchestration's page to what it asks for. */
export function routeOrchestrationMessage(
	folderId: string,
	message: OrchestrationMessage,
	actions: OrchestrationViewActions,
	parentSessionId: string | undefined,
): void {
	if (!message || typeof message !== "object") return;
	if (message.type === "openChat" && message.sessionId)
		actions.openChat(message.sessionId);
	else if (message.type === "openParent") {
		if (parentSessionId) actions.openChat(parentSessionId);
	} else if (message.type === "openOnGrid") actions.openOnGrid(folderId);
	else if (message.type === "stop") actions.stop(folderId);
	else if (
		message.type === "answer" &&
		message.sessionId &&
		message.runId &&
		message.requestId &&
		typeof message.answer === "string"
	)
		actions.answer(
			message.sessionId,
			message.runId,
			message.requestId,
			message.answer,
		);
	else if (
		message.type === "decide" &&
		message.sessionId &&
		message.runId &&
		message.requestId &&
		typeof message.approved === "boolean"
	)
		actions.decide(
			message.sessionId,
			message.runId,
			message.requestId,
			message.approved,
		);
	else if (
		message.type === "step" &&
		message.sessionId &&
		message.action &&
		STEP_ACTIONS.has(message.action)
	)
		actions.stepAction(
			folderId,
			message.sessionId,
			message.action as StepAction,
		);
	else if (message.type === "followUp" && message.sessionId)
		actions.followUp(folderId, message.sessionId);
	else if (message.type === "saveTemplate") actions.saveTemplate(folderId);
	else if (
		message.type === "openLink" &&
		typeof message.url === "string" &&
		/^https:\/\//.test(message.url)
	)
		void vscode.env.openExternal(vscode.Uri.parse(message.url));
	else if (
		message.type === "tell" &&
		message.sessionId &&
		typeof message.text === "string" &&
		message.text.trim()
	)
		actions.tellParent(folderId, message.sessionId, message.text);
}

/**
 * One editor tab per orchestration: the parent, each child with its status and
 * model, and the latest report. It is a view over data the Chats list already
 * has, so it never talks to the daemon itself; it asks the host to open chats.
 */
export class OrchestrationViews implements vscode.Disposable {
	private readonly panels = new Map<string, vscode.WebviewPanel>();
	private latest = new Map<string, OrchestrationData>();

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly actions: OrchestrationViewActions,
	) {}

	open(folderId: string, data: OrchestrationData | undefined): void {
		if (data) this.latest.set(folderId, data);
		const existing = this.panels.get(folderId);
		if (existing) {
			existing.reveal(existing.viewColumn ?? vscode.ViewColumn.Active);
			this.post(folderId);
			return;
		}
		const title = this.latest.get(folderId)?.title ?? "Orchestration";
		const panel = vscode.window.createWebviewPanel(
			"hitchquill.orchestration",
			`Orchestration · ${shorten(title, 28)}`,
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
			},
		);
		this.panels.set(folderId, panel);
		trackPanel(panel, "orchestration");
		panel.webview.html = this.html(panel.webview);
		panel.onDidDispose(() => {
			this.panels.delete(folderId);
			this.actions.closed?.(folderId);
		});
		panel.onDidChangeViewState((event) => {
			if (event.webviewPanel.active) this.actions.follow?.(folderId);
		});
		if (panel.active) this.actions.follow?.(folderId);
		panel.webview.onDidReceiveMessage((message: OrchestrationMessage) => {
			if (message?.type === "ready") this.post(folderId);
			else
				routeOrchestrationMessage(
					folderId,
					message,
					this.actions,
					this.latest.get(folderId)?.parentSessionId,
				);
		});
	}

	/** Whether any orchestration tab is open. */
	hasOpen(): boolean {
		return this.panels.size > 0;
	}

	/** Brings an open orchestration's tab forward. */
	reveal(folderId: string): void {
		const panel = this.panels.get(folderId);
		panel?.reveal(panel.viewColumn ?? vscode.ViewColumn.Active);
	}

	/** Fresh data from the Chats list: repaint any open orchestration. */
	update(all: OrchestrationData[]): void {
		this.latest = new Map(all.map((item) => [item.id, item]));
		for (const [folderId, panel] of this.panels) {
			const data = this.latest.get(folderId);
			if (data) panel.title = `Orchestration · ${shorten(data.title, 28)}`;
			this.post(folderId);
		}
	}

	private post(folderId: string): void {
		const panel = this.panels.get(folderId);
		if (!panel) return;
		void panel.webview.postMessage({
			type: "state",
			orchestration: this.latest.get(folderId) ?? null,
			// Business never names models, worktrees or the grid.
			business: isBusiness(),
			now: Date.now(),
		});
	}

	dispose(): void {
		for (const panel of [...this.panels.values()]) panel.dispose();
		this.panels.clear();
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
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("orchestration-page.css")}"><link rel="stylesheet" href="${media("orchestration.css")}"><title>Orchestration</title></head>
<body><main id="root" aria-live="polite"><p class="empty">Loading…</p></main>
<script type="module" nonce="${nonce}" src="${media("orchestration.js")}"></script></body></html>`;
	}
}

function shorten(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
