import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { EditionService } from "./editionService";
import {
	type ApprovalInput,
	bornTimes,
	type FolderInput,
	findApproval,
	headquartersModel,
	placeSites,
	type RunInput,
	type SiteInput,
} from "./headquartersLogic";
import type { DaemonClient } from "./rpc";
import { trackPanel } from "./uiViews";

const VIEW_TYPE = "hitchquill.headquarters";
const PLAIN = "hitchquill.headquarters.plain";
const STILL_KEY = "hitchquill.headquarters.still";
const VIEW_KEY = "hitchquill.headquarters.view";
const PLOTS_KEY = "hitchquill.headquarters.plots";
const SEEN_KEY = "hitchquill.headquarters.seen";
const VISIT_KEY = "hitchquill.headquarters.lastVisit";
/** How long a look counts as a visit before the away summary starts again. */
const VISIT_GAP = 30 * 60_000;

/** A building, and the command its click runs (never one the page names). */
export type HeadquartersSite = SiteInput & {
	open: { command: string; args?: unknown[] };
};

type Daemon = Pick<
	DaemonClient,
	| "listApprovals"
	| "listSessionSummaries"
	| "listRuns"
	| "decideApproval"
	| "onUpdate"
>;

/**
 * The Headquarters screen: what needs you (with Approve and Deny), what is
 * working, recent chats and activity, and the building that grows with your
 * finished work. Levels count this person's finished chats in their own
 * history, so they follow the person, not the folder that is open.
 */
export class HeadquartersScreen implements vscode.Disposable {
	private panel: vscode.WebviewPanel | undefined;
	private approvals: ApprovalInput[] = [];
	/** The last visit this showing of the screen reports changes since. */
	private away: number | undefined;
	/** Whether the screen was on view at the last refresh. */
	private shown = false;
	private sites: HeadquartersSite[] = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly daemon: Daemon,
		private readonly edition: EditionService,
		/** Scheduled tasks, orchestrations, cloud tasks and running agents. */
		private readonly listSites: () => Promise<
			HeadquartersSite[]
		> = async () => [],
		/** The person's chat folders, for the tower's offices. */
		private readonly listFolders: () => {
			folders: FolderInput[];
			membership: Record<string, string>;
		} = () => ({ folders: [], membership: {} }),
	) {
		// The count on the Headquarters tab stays current with the screen closed.
		this.disposables.push(
			daemon.onUpdate(() => this.soon()),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(PLAIN)) void this.refresh();
			}),
		);
		// Times ("5 min ago") move on while the screen is open.
		const poll = setInterval(() => {
			if (this.panel?.visible) void this.refresh();
		}, 20_000);
		poll.unref?.();
		this.disposables.push({ dispose: () => clearInterval(poll) });
		void this.refresh();
	}

	show(): void {
		if (this.panel) {
			this.panel.reveal(undefined, false);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			VIEW_TYPE,
			"Headquarters",
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: false },
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
			},
		);
		this.panel = panel;
		trackPanel(panel, "headquarters");
		panel.iconPath = vscode.Uri.joinPath(
			this.context.extensionUri,
			"media",
			"icon.svg",
		);
		panel.webview.html = this.html(panel.webview);
		const listeners: vscode.Disposable[] = [];
		panel.webview.onDidReceiveMessage(
			(message: Record<string, unknown>) =>
				void this.receive(message).catch((error) =>
					vscode.window.showErrorMessage(
						`Headquarters: ${error instanceof Error ? error.message : String(error)}`,
					),
				),
			undefined,
			listeners,
		);
		panel.onDidChangeViewState(() => void this.refresh(), undefined, listeners);
		panel.onDidDispose(
			() => {
				this.panel = undefined;
				this.shown = false;
				for (const listener of listeners) listener.dispose();
			},
			undefined,
			listeners,
		);
	}

	private async receive(message: Record<string, unknown>): Promise<void> {
		switch (message.type) {
			case "ready":
				await this.refresh();
				return;
			case "decide": {
				const approval = findApproval(this.approvals, message.requestId);
				if (!approval) {
					await this.refresh();
					return;
				}
				await this.daemon.decideApproval(
					approval.sessionId,
					approval.runId,
					approval.requestId,
					message.approve === true,
				);
				await this.refresh();
				return;
			}
			case "open":
				if (typeof message.sessionId === "string" && message.sessionId)
					await vscode.commands.executeCommand(
						"hitchquill.openSession",
						message.sessionId,
					);
				return;
			case "building": {
				// Only a building this screen listed, with the command it was given.
				const site = this.sites.find((item) => item.id === message.id);
				if (site)
					await vscode.commands.executeCommand(
						site.open.command,
						...(site.open.args ?? []),
					);
				return;
			}
			case "create": {
				// Only the creations this screen offers, each through its own flow.
				const command = {
					chat: "hitchquill.newChat",
					schedule: "hitchquill.openScheduled",
					orchestration: "hitchquill.newOrchestration",
					agent: "hitchquill.openLibrary",
				}[String(message.kind)];
				if (command)
					await vscode.commands.executeCommand(
						command,
						...(message.kind === "agent" ? ["agents"] : []),
					);
				return;
			}
			case "dismissAway":
				this.away = undefined;
				await this.context.globalState.update(VISIT_KEY, Date.now());
				await this.refresh();
				return;
			case "orchestrations":
				await vscode.commands.executeCommand(
					"hitchquill.shell.navigate",
					"orchestrations",
				);
				return;
			case "newChat":
				await vscode.commands.executeCommand("hitchquill.newChat");
				return;
			case "workspace":
				await vscode.commands.executeCommand(
					"hitchquill.shell.navigate",
					"workspace",
				);
				return;
			case "activity":
				await vscode.commands.executeCommand(
					"hitchquill.openLibrary",
					"activity",
				);
				return;
			case "plain":
				await vscode.workspace
					.getConfiguration()
					.update(
						PLAIN,
						message.value === true,
						vscode.ConfigurationTarget.Global,
					);
				return;
			case "still":
				await this.context.globalState.update(
					STILL_KEY,
					message.value === true,
				);
				await this.refresh();
				return;
			case "view":
				if (message.value === "outside" || message.value === "inside") {
					await this.context.globalState.update(VIEW_KEY, message.value);
					await this.refresh();
				}
				return;
		}
	}

	/** Several updates in a row (a busy run) refresh once. */
	private soon(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.refresh();
		}, 600);
	}

	async refresh(): Promise<void> {
		const [approvals, chats, runs, failed] = await Promise.allSettled([
			this.daemon.listApprovals(),
			this.daemon.listSessionSummaries({ limit: 500 }),
			this.daemon.listRuns({ status: "completed", limit: 1000 }),
			this.daemon.listRuns({ status: "failed", limit: 200 }),
		]);
		this.approvals =
			approvals.status === "fulfilled" ? approvals.value.items : [];
		void vscode.commands.executeCommand(
			"setContext",
			"hitchquill.shell.attention",
			this.approvals.length,
		);
		if (!this.panel) return;
		this.sites = await Promise.resolve()
			.then(() => this.listSites())
			.catch(() => []);
		const now = Date.now();
		const placed = placeSites(
			this.sites,
			this.context.globalState.get<Record<string, number>>(PLOTS_KEY) ?? {},
		);
		void this.context.globalState.update(PLOTS_KEY, placed.plots);
		// A building the city has not seen before gets its crane.
		const seen = bornTimes(
			this.sites.map((site) => site.id),
			this.context.globalState.get<Record<string, number>>(SEEN_KEY),
			now,
		);
		void this.context.globalState.update(SEEN_KEY, seen);
		// Changes since the last visit: fixed for as long as this panel shows,
		// and a new visit starts once the screen has been away a while.
		const visible = this.panel.visible;
		if (visible && !this.shown) {
			const last = this.context.globalState.get<number>(VISIT_KEY);
			this.away = last && now - last > VISIT_GAP ? last : undefined;
		}
		this.shown = visible;
		if (visible) void this.context.globalState.update(VISIT_KEY, now);
		let layout: ReturnType<typeof this.listFolders> = {
			folders: [],
			membership: {},
		};
		try {
			layout = this.listFolders();
		} catch {
			// No folders file yet: every chat is unfiled.
		}
		const model = headquartersModel({
			sites: placed.sites.map(({ open: _open, ...site }) => ({
				...site,
				...(seen[site.id] ? { born: seen[site.id] } : {}),
			})),
			folders: layout.folders,
			membership: layout.membership,
			failedAt:
				failed.status === "fulfilled"
					? failed.value.map((run) => run.completedAt ?? run.updatedAt)
					: [],
			...(this.away !== undefined ? { lastVisit: this.away } : {}),
			approvals: this.approvals,
			chats: chats.status === "fulfilled" ? chats.value : [],
			runs:
				runs.status === "fulfilled"
					? runs.value.map(
							(run): RunInput => ({
								threadId: run.identity.threadId,
								kind: run.identity.kind,
								...(run.completedAt ? { completedAt: run.completedAt } : {}),
								updatedAt: run.updatedAt,
							}),
						)
					: [],
			now,
			...(this.edition.displayName ? { name: this.edition.displayName } : {}),
		});
		await this.panel.webview.postMessage({
			type: "model",
			model,
			offline: approvals.status === "rejected" && chats.status === "rejected",
			plain: vscode.workspace.getConfiguration().get<boolean>(PLAIN) === true,
			still: this.context.globalState.get<boolean>(STILL_KEY) === true,
			view: this.context.globalState.get<string>(VIEW_KEY) ?? "outside",
			workspace: vscode.workspace.name?.replace(/\s*\(Workspace\)$/, ""),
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
<link rel="stylesheet" href="${media("headquarters/hq.css")}">
<title>Headquarters</title></head>
<body><main id="app" class="hq" aria-busy="true" aria-label="Headquarters"></main>
<script type="module" nonce="${nonce}" src="${media("headquarters/hq.js")}"></script>
</body></html>`;
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		for (const disposable of this.disposables) disposable.dispose();
		this.panel?.dispose();
	}
}
