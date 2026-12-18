import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
	cleanActKind,
	cleanLogRequest,
	cleanModelId,
} from "./cloudTaskMessages";
import type { CloudAction, CloudTaskRow, CloudView } from "./cloudTasks";
import { isBusiness } from "./edition";
import { trackPanel } from "./uiViews";

/** What the tab needs from the cloud tasks service. */
export interface CloudTaskTabSource {
	/** `include`: that task's row even when the Cloud tab leaves it out. */
	view(include?: string): CloudView;
	/** A task's log as the server gives it; the server checks the owner. */
	readLog(
		taskId: string,
		options: {
			after?: number;
			limit?: number;
			tail?: boolean;
			q?: string;
			stream?: "activity" | "pod";
		},
	): Promise<unknown>;
	act(action: CloudAction): Promise<void>;
	readonly onDidChange: vscode.Event<void>;
}

/** The title of a tab: the task's objective, short. */
function tabTitle(row: CloudTaskRow | undefined): string {
	const text = row?.title?.trim() || "Cloud task";
	return `Cloud · ${text.length > 28 ? `${text.slice(0, 27)}…` : text}`;
}

/** What the page is sent of a task: the row without the Review panel's own
 * log and activity state (the tab reads its own). */
function pageTask(row: CloudTaskRow): Omit<CloudTaskRow, "log" | "activity"> & {
	activity: Array<{ at: string; text: string }>;
} {
	const { log: _log, activity, ...rest } = row;
	return { ...rest, activity: activity.slice(-1) };
}

/**
 * "View progress & output": one editor tab per cloud task with everything it
 * did in detail (a timeline of its steps with what each printed, and the pod's
 * own output), live while the task runs. The Review panel keeps its compact
 * list; this is the roomy view, the way a sub-agent's card opens out.
 *
 * The tab is bound to one task and never names another: what the page may ask
 * is a log read, or one of a few words (open the merge request or branch,
 * cancel, answer an approval), all checked in cloudTaskMessages.ts.
 */
export class CloudTaskTabs implements vscode.Disposable {
	static readonly viewType = "hitchquill.cloudTaskDetail";
	private readonly tabs = new Map<
		string,
		{
			panel: vscode.WebviewPanel;
			ready: boolean;
			listener: vscode.Disposable;
			timer?: ReturnType<typeof setTimeout>;
		}
	>();

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly source: CloudTaskTabSource,
	) {}

	/** Opens the task's tab, or brings it forward. */
	show(taskId: string): void {
		// Cloud tasks are a developer feature.
		if (isBusiness()) return;
		const existing = this.tabs.get(taskId);
		if (existing) {
			existing.panel.reveal(
				existing.panel.viewColumn ?? vscode.ViewColumn.Active,
			);
			this.post(taskId);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			CloudTaskTabs.viewType,
			tabTitle(this.row(taskId)),
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
			},
		);
		const tab = {
			panel,
			ready: false,
			listener: this.source.onDidChange(() => this.schedule(taskId)),
		} as {
			panel: vscode.WebviewPanel;
			ready: boolean;
			listener: vscode.Disposable;
			timer?: ReturnType<typeof setTimeout>;
		};
		this.tabs.set(taskId, tab);
		trackPanel(panel, "cloud-task");
		panel.webview.html = this.html(panel.webview);
		panel.onDidDispose(() => {
			tab.listener.dispose();
			if (tab.timer) clearTimeout(tab.timer);
			this.tabs.delete(taskId);
		});
		panel.webview.onDidReceiveMessage((message: unknown) => {
			const type = (message as { type?: unknown } | undefined)?.type;
			if (type === "ready") {
				tab.ready = true;
				this.post(taskId);
			} else if (type === "readLog") void this.readLog(taskId, tab, message);
			else if (type === "act") void this.act(taskId, message);
		});
	}

	private row(taskId: string): CloudTaskRow | undefined {
		return this.source.view(taskId).tasks.find((task) => task.id === taskId);
	}

	/** The task's state to the page, a moment after the last change. */
	private schedule(taskId: string): void {
		const tab = this.tabs.get(taskId);
		if (!tab || tab.timer) return;
		tab.timer = setTimeout(() => {
			tab.timer = undefined;
			this.post(taskId);
		}, 80);
	}

	private post(taskId: string): void {
		const tab = this.tabs.get(taskId);
		if (!tab?.ready) return;
		const view = this.source.view(taskId);
		const row = view.tasks.find((task) => task.id === taskId);
		tab.panel.title = tabTitle(row);
		void tab.panel.webview.postMessage({
			type: "task",
			task: row ? pageTask(row) : null,
			models: view.models ?? [],
		});
	}

	/** A read of this task's log for the page. The task is the tab's own. */
	private async readLog(
		taskId: string,
		tab: { panel: vscode.WebviewPanel },
		message: unknown,
	): Promise<void> {
		const request = cleanLogRequest(message);
		if (!request) return;
		const reply = (body: Record<string, unknown>) =>
			void tab.panel.webview.postMessage({
				reqId: request.reqId,
				stream: request.stream,
				...body,
			});
		try {
			const page = (await this.source.readLog(taskId, {
				stream: request.stream,
				...(request.after !== undefined ? { after: request.after } : {}),
				...(request.limit !== undefined ? { limit: request.limit } : {}),
				...(request.tail ? { tail: true } : {}),
				...(request.q ? { q: request.q } : {}),
			})) as Record<string, unknown>;
			if (Array.isArray(page.matches))
				reply({
					type: "logMatches",
					matches: page.matches,
					truncated: page.truncated === true,
				});
			else
				reply({
					type: "logPage",
					chunks: Array.isArray(page.chunks) ? page.chunks : [],
					next: typeof page.next === "number" ? page.next : 0,
					first: typeof page.first === "number" ? page.first : 0,
					truncated: page.truncated === true,
				});
		} catch (error) {
			reply({
				type: "logError",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** One of the few things the page may do with its task. */
	private async act(taskId: string, message: unknown): Promise<void> {
		const kind = cleanActKind(message);
		if (!kind) return;
		const row = this.row(taskId);
		if (!row) return;
		if (kind === "openMergeRequest")
			await this.source.act({ type: "cloudOpenMergeRequest", id: taskId });
		else if (kind === "openBranch")
			await this.source.act({ type: "cloudOpenBranch", id: taskId });
		else if (kind === "cancel")
			await this.source.act({ type: "cloudCancel", id: taskId });
		else if (kind === "openResults")
			await this.source.act({ type: "cloudOpenResults", id: taskId });
		else if (kind === "terminal")
			await this.source.act({ type: "cloudTerminal", id: taskId });
		else if (kind === "copyBranch")
			await this.source.act({ type: "cloudCopyBranch", id: taskId });
		else if (kind === "model") {
			// Only a model the person may pick, and only for a task still running.
			const modelId = cleanModelId(message);
			const allowed = this.source.view(taskId).models ?? [];
			if (
				modelId &&
				row.live &&
				modelId !== row.model &&
				allowed.some((model) => model.id === modelId)
			)
				await this.source.act({ type: "cloudModel", id: taskId, modelId });
		}
		else if (row.approval)
			// The request answered is the one the task is waiting on now, from the
			// service's own state, never one the page names.
			await this.source.act({
				type: "cloudApprove",
				id: taskId,
				requestId: row.approval.requestId,
				decision: kind === "deny" ? "deny" : "approve",
				...(kind === "always" ? { always: true } : {}),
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
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("cloud-task.css")}"><title>Cloud task</title></head>
<body><main id="app" aria-live="off"><p class="ct-quiet">Loading…</p></main>
<script nonce="${nonce}" type="module" src="${media("cloud-task.js")}"></script></body></html>`;
	}
}
