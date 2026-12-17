import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { AgentEvent } from "./rpc";
import {
	type AppViewHost,
	answerAppView,
	answerChatList,
	type OpenKind,
	type ReadOptions,
	type SnapshotReply,
	type UiViewKind,
	type ViewInfo,
} from "./uiViewsCore";

/** How long a page gets to answer, and how often the request is repeated until
 * it does (a page that is still loading drops a message sent too early). */
const SNAPSHOT_WAIT_MS = 8_000;
const SNAPSHOT_RETRY_MS = 700;

type Entry = {
	id: string;
	kind: UiViewKind;
	title: () => string;
	visible: () => boolean;
	detail?: () => string | undefined;
	webview: vscode.Webview;
};

type Openers = {
	/** Opens the Review panel on a tab (ids as the panel names them). */
	reviewTab?(tab: string | undefined): Promise<void>;
};

/**
 * Every HitchQuill webview that is open, so the agent's `app_view` tool can list
 * them and read what they show. Each place that creates a webview registers it
 * here (see `trackPanel` and `trackView`); a test fails when a file that creates
 * one does not.
 */
export class UiViews implements AppViewHost {
	private readonly entries = new Map<string, Entry>();
	private readonly waiting = new Map<string, (reply: SnapshotReply) => void>();
	private openers: Openers = {};
	private counter = 0;

	setOpeners(openers: Openers): void {
		this.openers = openers;
	}

	register(entry: Omit<Entry, "id">): { dispose(): void } {
		const id = `${entry.kind}-${++this.counter}`;
		this.entries.set(id, { ...entry, id });
		// A page's answer comes back as an ordinary webview message. This listens
		// beside the page's own handler; neither disturbs the other.
		const listener = entry.webview.onDidReceiveMessage(
			(message: { type?: unknown; reqId?: unknown }) => {
				if (
					message?.type !== "hitchquillUiSnapshot" ||
					typeof message.reqId !== "string"
				)
					return;
				this.waiting.get(message.reqId)?.(message as SnapshotReply);
			},
		);
		// A plain disposable, so a test with a stand-in editor API can register too.
		return {
			dispose: () => {
				listener.dispose();
				this.entries.delete(id);
			},
		};
	}

	views(): ViewInfo[] {
		return [...this.entries.values()].map((entry) => {
			const detail = entry.detail?.();
			return {
				id: entry.id,
				kind: entry.kind,
				title: entry.title(),
				visible: entry.visible(),
				...(detail ? { detail } : {}),
			};
		});
	}

	async snapshot(
		id: string,
		options: ReadOptions,
	): Promise<SnapshotReply | undefined> {
		const entry = this.entries.get(id);
		if (!entry) return undefined;
		const reqId = randomUUID();
		return new Promise<SnapshotReply | undefined>((resolve) => {
			const send = () =>
				void entry.webview.postMessage({
					type: "hitchquillUiSnapshot",
					reqId,
					...(options.query ? { query: options.query } : {}),
					...(options.maxChars ? { maxChars: options.maxChars } : {}),
					...(options.offset ? { offset: options.offset } : {}),
				});
			const finish = (reply: SnapshotReply | undefined) => {
				clearInterval(retry);
				clearTimeout(giveUp);
				this.waiting.delete(reqId);
				resolve(reply);
			};
			this.waiting.set(reqId, finish);
			const retry = setInterval(send, SNAPSHOT_RETRY_MS);
			const giveUp = setTimeout(() => finish(undefined), SNAPSHOT_WAIT_MS);
			send();
		});
	}

	/** Brings a view from the fixed list to the front. Navigation only. */
	async open(kind: OpenKind, tab?: string): Promise<void> {
		switch (kind) {
			case "usage":
				await vscode.commands.executeCommand("hitchquill.openUsage");
				break;
			case "library":
				await vscode.commands.executeCommand("hitchquill.openLibrary", tab);
				break;
			case "review":
				if (tab && this.openers.reviewTab) await this.openers.reviewTab(tab);
				else await vscode.commands.executeCommand("hitchquill.openReview");
				break;
			case "cloud":
				if (this.openers.reviewTab) await this.openers.reviewTab("cloud");
				else await vscode.commands.executeCommand("hitchquill.cloudTask.show");
				break;
			case "home":
				await vscode.commands.executeCommand("hitchquill.openDashboard");
				break;
			case "settings":
				await vscode.commands.executeCommand("hitchquill.openSettings");
				break;
		}
		// Give the page a moment to appear before the model reads it.
		await new Promise((resolve) => setTimeout(resolve, 600));
	}
}

/** The one registry. Every place that creates a webview registers with it. */
export const uiViews = new UiViews();

/** Registers an editor-tab webview and forgets it when it closes. */
export function trackPanel(
	panel: vscode.WebviewPanel,
	kind: UiViewKind,
	detail?: () => string | undefined,
): void {
	const registration = uiViews.register({
		kind,
		title: () => panel.title,
		visible: () => panel.visible,
		...(detail ? { detail } : {}),
		webview: panel.webview,
	});
	panel.onDidDispose(() => registration.dispose());
}

/** Registers a sidebar or panel webview view and forgets it when it goes. */
export function trackView(
	view: vscode.WebviewView,
	kind: UiViewKind,
	detail?: () => string | undefined,
): void {
	const registration = uiViews.register({
		kind,
		title: () => view.title ?? kind,
		visible: () => view.visible,
		...(detail ? { detail } : {}),
		webview: view.webview,
	});
	view.onDidDispose(() => registration.dispose());
}

/** Answers the agent's `app_view_request` events. */
export function answerAppViewRequests(daemon: {
	onUpdate(
		listener: (sessionId: string, runId: string, event: AgentEvent) => void,
	): vscode.Disposable;
	answerAppView(
		sessionId: string,
		runId: string,
		requestId: string,
		text: string,
	): Promise<void>;
}): vscode.Disposable {
	return daemon.onUpdate((sessionId, runId, event) => {
		if (event.type === "app_chat_request") {
			void answerChatList(
				(command, ...args) => vscode.commands.executeCommand(command, ...args),
				{
					op: event.op,
					chatId: event.chatId,
					...(event.folder ? { folder: event.folder } : {}),
				},
			).then((text) =>
				daemon
					.answerAppView(sessionId, runId, event.requestId, text)
					.catch(() => undefined),
			);
			return;
		}
		if (event.type !== "app_view_request") return;
		void answerAppView(uiViews, {
			action: event.action,
			...(event.view ? { view: event.view } : {}),
			...(event.tab ? { tab: event.tab } : {}),
			...(event.query ? { query: event.query } : {}),
			...(event.maxChars !== undefined ? { maxChars: event.maxChars } : {}),
			...(event.offset !== undefined ? { offset: event.offset } : {}),
		})
			.catch(
				(error: unknown) =>
					`Could not look at the app: ${error instanceof Error ? error.message : String(error)}`,
			)
			.then((text) =>
				daemon.answerAppView(
					sessionId,
					runId,
					event.requestId,
					text.slice(0, 60_000),
				),
			)
			.catch(() => undefined);
	});
}
