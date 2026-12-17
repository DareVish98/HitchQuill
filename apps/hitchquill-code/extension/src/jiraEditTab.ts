import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
	type JiraEditable,
	JiraSession,
	jiraSaveSteps,
	parseJiraChanges,
} from "./jiraEdit";
import { jiraTicketSaved } from "./jiraEvents";
import type { JiraDaemon } from "./jiraLookup";
import { trackPanel } from "./uiViews";

type Tab = {
	panel: vscode.WebviewPanel;
	url?: string;
	session?: Promise<JiraSession>;
	ticket?: JiraEditable;
};

function problem(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

/**
 * "Edit Jira ticket": one editor tab per ticket, opened from the pencil on a
 * ticket in Review. The page edits the fields people change most; this side
 * reads the options, answers the typeahead, and sends the saves through the
 * connected Atlassian server.
 */
export class JiraEditTabs implements vscode.Disposable {
	static readonly viewType = "hitchquill.jiraEdit";
	private readonly tabs = new Map<string, Tab>();

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly daemon: JiraDaemon,
		private readonly output?: vscode.OutputChannel,
	) {}

	show(key: string, url?: string): void {
		const existing = this.tabs.get(key);
		if (existing) {
			existing.panel.reveal(
				existing.panel.viewColumn ?? vscode.ViewColumn.Active,
			);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			JiraEditTabs.viewType,
			`Jira · ${key}`,
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
			},
		);
		trackPanel(panel, "jira");
		const tab: Tab = { panel, url };
		this.tabs.set(key, tab);
		panel.webview.html = this.html(panel.webview, key);
		panel.onDidDispose(() => this.tabs.delete(key));
		panel.webview.onDidReceiveMessage((message: Record<string, unknown>) =>
			this.onMessage(key, tab, message),
		);
	}

	private post(tab: Tab, message: Record<string, unknown>): void {
		void tab.panel.webview.postMessage(message);
	}

	private session(tab: Tab): Promise<JiraSession> {
		tab.session ??= JiraSession.open(this.daemon, tab.url).catch(
			(error: unknown) => {
				// A failed connection must not stick: the next try starts over.
				tab.session = undefined;
				throw error;
			},
		);
		return tab.session;
	}

	private async load(key: string, tab: Tab): Promise<void> {
		this.post(tab, { type: "loading" });
		try {
			const session = await this.session(tab);
			const ticket = await session.load(key);
			tab.ticket = ticket;
			tab.url = ticket.url ?? tab.url;
			tab.panel.title = `Jira · ${key}`;
			this.post(tab, { type: "ticket", ticket });
			// Sprints take a few calls, so they follow the page rather than hold it.
			void session.sprints(ticket.projectKey).then(
				(sprints) => this.post(tab, { type: "sprints", sprints }),
				(error: unknown) =>
					this.post(tab, {
						type: "sprints",
						sprints: [],
						error: problem(error),
					}),
			);
		} catch (error) {
			this.output?.appendLine(`[jira] couldn't load ${key}: ${problem(error)}`);
			this.post(tab, { type: "loadError", message: problem(error) });
		}
	}

	private async save(key: string, tab: Tab, raw: unknown): Promise<void> {
		const changes = parseJiraChanges(raw);
		if (!changes) {
			this.post(tab, {
				type: "saveError",
				message: "There was nothing valid to save.",
			});
			return;
		}
		const done: string[] = [];
		let failure: string | undefined;
		try {
			const session = await this.session(tab);
			for (const step of jiraSaveSteps(key, changes)) {
				await session.run(step);
				done.push(...step.did);
			}
		} catch (error) {
			failure = problem(error);
			this.output?.appendLine(`[jira] couldn't save ${key}: ${failure}`);
		}
		// What was saved shows in the chats right away, even after a partial save.
		if (done.length) jiraTicketSaved.fire(key);
		try {
			const ticket = await (await this.session(tab)).load(key);
			tab.ticket = ticket;
			this.post(tab, { type: "saved", did: done, error: failure, ticket });
		} catch (error) {
			this.post(tab, {
				type: "saved",
				did: done,
				error: failure ?? problem(error),
			});
		}
	}

	private async search(
		key: string,
		tab: Tab,
		message: Record<string, unknown>,
	): Promise<void> {
		const id = typeof message.id === "number" ? message.id : 0;
		const q = typeof message.q === "string" ? message.q.slice(0, 100) : "";
		try {
			const session = await this.session(tab);
			const items =
				message.kind === "assignee"
					? await session.assignees(key, q)
					: await session.parents(key, tab.ticket?.projectKey, q);
			this.post(tab, { type: "results", id, items });
		} catch (error) {
			this.post(tab, {
				type: "results",
				id,
				items: [],
				error: problem(error),
			});
		}
	}

	private onMessage(
		key: string,
		tab: Tab,
		message: Record<string, unknown>,
	): void {
		switch (message.type) {
			case "ready":
			case "reload":
				void this.load(key, tab);
				return;
			case "save":
				void this.save(key, tab, message.changes);
				return;
			case "search":
				void this.search(key, tab, message);
				return;
			case "openInJira":
				if (tab.url && /^https:\/\//.test(tab.url))
					void vscode.env.openExternal(vscode.Uri.parse(tab.url));
				return;
		}
	}

	dispose(): void {
		for (const tab of [...this.tabs.values()]) tab.panel.dispose();
		this.tabs.clear();
	}

	private html(webview: vscode.Webview, key: string): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (file: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.extensionUri, "media", file),
			);
		return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("jira-edit.css")}"><title>Jira ${key}</title></head>
<body><main id="jira" aria-live="polite"><p class="je-note">Reading ${key}…</p></main>
<script nonce="${nonce}" type="module" src="${media("jira-edit.js")}"></script></body></html>`;
	}
}
