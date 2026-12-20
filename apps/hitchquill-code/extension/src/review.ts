import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { serverConfigured } from "./artifacts";
import type { ReviewScope, ReviewSnapshot } from "./chat";
import {
	type CloudAction,
	type CloudView,
	parseCloudAction,
} from "./cloudTasks";
import { isBusiness } from "./edition";
import { trackView } from "./uiViews";

/** What the Review panel shows for one chat. The chat editor produces it
 * (`ChatView.reviewSnapshot()`); a grid tile without an open chat editor gets
 * a host-built one with the same shape. */
export type { ReviewScope, ReviewSnapshot };
export type ReviewState = ReviewSnapshot["state"];

/** Everything the Review panel can ask of the chat it follows. */
export type ReviewAction =
	| { type: "openDiff"; path: string }
	| { type: "openFile"; path: string }
	| { type: "scope"; scope: ReviewScope }
	| { type: "openProcess"; id: string }
	/** The Changes tab's Background boxes: sub-agents and background processes. */
	| { type: "stopWorker"; id: string; kind: "agent" | "process" }
	| { type: "stopAllWorkers"; kind?: "agent" | "process" }
	| { type: "dismissWorker"; id: string }
	| { type: "dismissFinishedWorkers"; kind?: "agent" | "process" }
	| { type: "messageWorker"; id: string; text: string }
	| { type: "openWorker"; id: string; kind: "agent" | "process" }
	/** Open a merge request's pipeline as a native list over the whole window. */
	| { type: "ciExpand"; url: string }
	/** Retry a failed job, or play a manual one, from the pipeline card. */
	| {
			type: "ciJob";
			host: string;
			/** A project path, or the numeric id of a downstream pipeline's project. */
			project: string;
			jobId: number;
			op: "retry" | "play";
	  }
	| { type: "openDeliverable"; id: string }
	| { type: "revealDeliverable"; id: string }
	| { type: "publishDeliverable"; id: string }
	| { type: "copyDeliverableLink"; id: string }
	| { type: "openDeliverableLink"; id: string }
	/** Delete a row: its file to the Trash, and its published page only when asked. */
	| { type: "deleteDeliverable"; id: string; page?: "keep" | "takedown" }
	| { type: "openChat" }
	/** The Changes tab's "Review changes": the full, merge-request style page. */
	| { type: "openChangesTab" }
	/** The identity header: focus the chat's editor, or its tile on the grid. */
	| { type: "focusChat" }
	/** The Browser tab: open an address, or a server the chat started. */
	| { type: "openBrowser"; url?: string }
	/** Take a server off the Browser tab's list (it is not stopped). */
	| { type: "removeServer"; url: string }
	/** The pencil on a Jira ticket: open it in an editor tab. */
	| { type: "editJiraTicket"; key: string; url?: string }
	/** Take a merge request off the Changes tab (the merge request is untouched). */
	| { type: "removeMergeRequest"; url: string };

const SCOPES: ReviewScope[] = ["last turn", "this chat", "working tree"];

/** Editor tabs Review follows: chat editors and the grid. Kept as literals
 * (not imported from multiChat) so this module stays free of that cycle. */
const REVIEW_SOURCE_VIEW_TYPES = [
	"hitchquill.chatPanel",
	"hitchquill.agentsWorkspace",
	"hitchquill.orchestration",
];

/** Parses a webview message into a ReviewAction, rejecting anything else. */
export function parseReviewAction(value: unknown): ReviewAction | undefined {
	if (!value || typeof value !== "object") return undefined;
	const action = value as Record<string, unknown>;
	const path = typeof action.path === "string" ? action.path : "";
	switch (action.type) {
		case "openDiff":
		case "openFile":
			return path ? { type: action.type, path } : undefined;
		case "openChat":
		case "openChangesTab":
		case "focusChat":
			return { type: action.type };
		case "scope":
			return SCOPES.includes(action.scope as ReviewScope)
				? { type: "scope", scope: action.scope as ReviewScope }
				: undefined;
		case "openDeliverable":
		case "revealDeliverable":
		case "publishDeliverable":
		case "copyDeliverableLink":
		case "openDeliverableLink":
			return typeof action.id === "string" && action.id
				? { type: action.type, id: action.id }
				: undefined;
		case "deleteDeliverable":
			return typeof action.id === "string" && action.id
				? {
						type: "deleteDeliverable",
						id: action.id,
						page: action.page === "takedown" ? "takedown" : "keep",
					}
				: undefined;
		case "openBrowser":
			return {
				type: "openBrowser",
				...(typeof action.url === "string" && action.url
					? { url: action.url.slice(0, 2000) }
					: {}),
			};
		case "removeServer":
			return typeof action.url === "string" && action.url
				? { type: "removeServer", url: action.url.slice(0, 2000) }
				: undefined;
		case "removeMergeRequest":
			return typeof action.url === "string" && /^https?:\/\//.test(action.url)
				? { type: "removeMergeRequest", url: action.url.slice(0, 2000) }
				: undefined;
		case "editJiraTicket":
			return typeof action.key === "string" &&
				/^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(action.key)
				? {
						type: "editJiraTicket",
						key: action.key,
						...(typeof action.url === "string" &&
						/^https?:\/\//.test(action.url)
							? { url: action.url.slice(0, 2000) }
							: {}),
					}
				: undefined;
		case "ciJob":
			return typeof action.host === "string" &&
				/^[A-Za-z0-9.-]+(?::\d+)?$/.test(action.host) &&
				typeof action.project === "string" &&
				/^(?:\d+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)$/.test(
					action.project,
				) &&
				Number.isInteger(action.jobId) &&
				(action.jobId as number) > 0 &&
				(action.op === "retry" || action.op === "play")
				? {
						type: "ciJob",
						host: action.host,
						project: action.project,
						jobId: action.jobId as number,
						op: action.op,
					}
				: undefined;
		case "ciExpand":
			return typeof action.url === "string" && action.url
				? { type: "ciExpand", url: action.url.slice(0, 2000) }
				: undefined;
		case "stopWorker":
		case "openWorker":
			return typeof action.id === "string" &&
				action.id &&
				(action.kind === "agent" || action.kind === "process")
				? { type: action.type, id: action.id, kind: action.kind }
				: undefined;
		case "dismissWorker":
			return typeof action.id === "string" && action.id
				? { type: "dismissWorker", id: action.id }
				: undefined;
		case "dismissFinishedWorkers":
			return {
				type: "dismissFinishedWorkers",
				...(action.kind === "agent" || action.kind === "process"
					? { kind: action.kind }
					: {}),
			};
		case "stopAllWorkers":
			return {
				type: "stopAllWorkers",
				...(action.kind === "agent" || action.kind === "process"
					? { kind: action.kind }
					: {}),
			};
		case "messageWorker":
			return typeof action.id === "string" &&
				action.id &&
				typeof action.text === "string" &&
				action.text.trim()
				? {
						type: "messageWorker",
						id: action.id,
						text: action.text.trim().slice(0, 4000),
					}
				: undefined;
		case "openProcess":
			return typeof action.id === "string" && action.id
				? { type: "openProcess", id: action.id }
				: undefined;
		default:
			return undefined;
	}
}

/** The chat (editor or grid tile) the Review panel follows. */
export interface ReviewSource {
	/** Stable identity: draft id for an editor, tile id for a grid tile. */
	readonly key: string;
	snapshot(): ReviewSnapshot | undefined;
	act(action: ReviewAction): Promise<void>;
	readonly onDidChange?: vscode.Event<void>;
}

/** The cloud tasks the Review panel's Cloud tab shows and controls. They
 * belong to the person, not to one chat, so they come from their own place. */
export interface ReviewCloud {
	view(): CloudView;
	act(action: CloudAction): Promise<void>;
	/** The Cloud tab is on screen: follow live activity while it is. */
	setWatching(watching: boolean): void;
	readonly onDidChange: vscode.Event<void>;
}

/** The secondary-sidebar Review panel: Changes, Files, Terminal and Details
 * for the active chat editor or the focused grid tile. */
export class ReviewView
	implements vscode.WebviewViewProvider, vscode.Disposable
{
	static readonly viewType = "hitchquill.review";
	static readonly containerId = "hitchquillReview";
	private view?: vscode.WebviewView;
	private ready = false;
	private source?: ReviewSource;
	private following = false;
	private sourceListener?: vscode.Disposable;
	private postTimer?: ReturnType<typeof setTimeout>;
	private lastPosted = "";
	/** The person closed the panel this session: stop reopening it. */
	private dismissed = false;
	private revealing = false;
	/** No chat editor or grid is the active tab (say a code file is): the
	 * panel keeps the last chat but labels it "Last active chat". */
	private inactive = false;
	private readonly tabListeners: vscode.Disposable[];
	private cloud?: ReviewCloud;
	private cloudListener?: vscode.Disposable;
	/** The tab the webview has open, as it last said. */
	private tab = "";
	/** A tab to switch to once the webview is ready (Show in Review). */
	private pendingTab?: string;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly output?: vscode.OutputChannel,
	) {
		const update = () => this.updateInactive();
		this.tabListeners = [
			vscode.window.tabGroups.onDidChangeTabGroups(update),
			vscode.window.tabGroups.onDidChangeTabs(update),
		];
		this.updateInactive();
	}

	private updateInactive(): void {
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		// Webview tab view types carry a host prefix ("mainThreadWebview-…").
		const viewType =
			input instanceof vscode.TabInputWebview ? input.viewType : "";
		const inactive = !REVIEW_SOURCE_VIEW_TYPES.some((type) =>
			viewType.endsWith(type),
		);
		if (inactive === this.inactive) return;
		this.inactive = inactive;
		this.schedulePost();
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.ready = false;
		this.lastPosted = "";
		trackView(view, "review", () => (this.tab ? `tab ${this.tab}` : undefined));
		const mediaRoot = vscode.Uri.joinPath(this.extensionUri, "media");
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaRoot],
		};
		view.webview.html = this.html(view.webview);
		view.webview.onDidReceiveMessage((message) => void this.receive(message));
		view.onDidChangeVisibility(() => {
			this.updateWatching();
			if (view.visible) {
				this.lastPosted = "";
				this.schedulePost();
			} else if (!this.revealing && this.source) this.dismissed = true;
		});
		view.onDidDispose(() => {
			if (this.view === view) {
				this.view = undefined;
				this.ready = false;
				this.updateWatching();
			}
		});
	}

	/** Follow a chat editor (`following: false`) or a grid tile (`true`). */
	follow(source: ReviewSource | undefined, following = false): void {
		if (this.source?.key === source?.key && this.following === following) {
			this.schedulePost();
			return;
		}
		this.sourceListener?.dispose();
		this.source = source;
		this.following = following;
		this.sourceListener = source?.onDidChange?.(() => this.schedulePost());
		this.schedulePost();
	}

	/** Where the Cloud tab gets its tasks. */
	useCloud(cloud: ReviewCloud): void {
		this.cloudListener?.dispose();
		this.cloud = cloud;
		this.cloudListener = cloud.onDidChange(() => this.schedulePost());
		this.schedulePost();
	}

	/** Opens the panel on a tab (as the panel names them), without taking focus
	 * from the chat. Only for the agent's `app_view` open, and the like. */
	async openTab(tab: string | undefined): Promise<void> {
		this.dismissed = false;
		if (tab) this.pendingTab = tab;
		if (tab && this.ready) this.selectPendingTab();
		await this.open();
	}

	/** Open the panel on its Cloud tab, without taking focus from the chat. */
	async showCloud(): Promise<void> {
		this.dismissed = false;
		this.pendingTab = "cloud";
		if (this.ready) this.selectPendingTab();
		await this.reveal();
	}

	private selectPendingTab(): void {
		if (!this.pendingTab || !this.view) return;
		const tab = this.pendingTab;
		this.pendingTab = undefined;
		void this.view.webview.postMessage({ type: "selectTab", tab });
	}

	private updateWatching(): void {
		this.cloud?.setWatching(
			Boolean(this.view?.visible) && this.ready && this.tab === "cloud",
		);
	}

	get followedKey(): string | undefined {
		return this.source?.key;
	}

	/** Something about the followed chat changed (live run state, totals). */
	refresh(): void {
		this.schedulePost();
	}

	/** Show the panel without taking focus from the chat or grid. */
	async reveal(): Promise<void> {
		if (this.dismissed) return;
		if (this.view?.visible) return;
		this.revealing = true;
		try {
			if (this.view) this.view.show(true);
			else {
				// Not resolved yet: opening the view focuses it, so hand focus
				// straight back to the editor the person was in.
				await vscode.commands.executeCommand(`${ReviewView.viewType}.focus`);
				await vscode.commands.executeCommand(
					"workbench.action.focusActiveEditorGroup",
				);
			}
		} catch (error) {
			this.output?.appendLine(`[review] reveal failed: ${String(error)}`);
		} finally {
			setTimeout(() => {
				this.revealing = false;
			}, 500);
		}
	}

	/** Explicit "Open Review": always shows it, even after a close. */
	async open(): Promise<void> {
		this.dismissed = false;
		await vscode.commands.executeCommand(`${ReviewView.viewType}.focus`);
	}

	/**
	 * Opens the panel on a tab, and on one file's diff when `path` is given. The
	 * chat's "Review changes" button uses it, so it lands on the changes, not on
	 * whichever tab the panel was left on.
	 */
	async show(tab: "changes" | "files" | "plan", path?: string): Promise<void> {
		await this.open();
		// A panel opened for the first time is still loading its page.
		for (let wait = 0; wait < 40 && !this.ready; wait++)
			await new Promise((resolve) => setTimeout(resolve, 50));
		await this.view?.webview.postMessage({ type: "show", tab, path });
	}

	dispose(): void {
		this.sourceListener?.dispose();
		this.cloudListener?.dispose();
		for (const listener of this.tabListeners) listener.dispose();
		if (this.postTimer) clearTimeout(this.postTimer);
	}

	private schedulePost(): void {
		if (this.postTimer) return;
		this.postTimer = setTimeout(() => {
			this.postTimer = undefined;
			void this.post();
		}, 60);
	}

	private async post(): Promise<void> {
		if (!this.view?.visible || !this.ready) return;
		let snapshot: ReviewSnapshot | undefined;
		try {
			snapshot = this.source?.snapshot();
		} catch (error) {
			this.output?.appendLine(`[review] snapshot failed: ${String(error)}`);
		}
		const message = {
			type: "review",
			/** The business window shows only "Made for you". */
			business: isBusiness(),
			server: serverConfigured(),
			following: this.following,
			snapshot,
			inactive: this.inactive,
			/** The person's cloud tasks; none in the business window. */
			cloud: isBusiness() ? undefined : this.cloud?.view(),
			empty: this.following
				? "Focus a tile to see its changes."
				: isBusiness()
					? "Open a chat to see what it made for you."
					: "Open a chat to see its changes.",
		};
		const text = JSON.stringify(message);
		if (text === this.lastPosted) return;
		if (await this.view.webview.postMessage(message)) this.lastPosted = text;
	}

	private async receive(message: unknown): Promise<void> {
		const data = message as { type?: string; action?: unknown; tab?: unknown };
		if (data?.type === "ready") {
			this.ready = true;
			this.lastPosted = "";
			this.selectPendingTab();
			this.schedulePost();
			return;
		}
		if (data?.type === "tab") {
			this.tab = typeof data.tab === "string" ? data.tab : "";
			this.updateWatching();
			return;
		}
		if (data?.type !== "action") return;
		const cloudAction = parseCloudAction(data.action);
		if (cloudAction) {
			try {
				await this.cloud?.act(cloudAction);
			} catch (error) {
				this.output?.appendLine(
					`[review] cloud action failed: ${String(error)}`,
				);
			}
			this.schedulePost();
			return;
		}
		const action = parseReviewAction(data.action);
		if (!action || !this.source) return;
		try {
			await this.source.act(action);
		} catch (error) {
			void vscode.window.showErrorMessage(
				`HitchQuill couldn't do that from Review: ${error instanceof Error ? error.message : String(error)}. Try it from the chat instead.`,
			);
		}
		this.schedulePost();
	}

	private html(webview: vscode.Webview): string {
		const nonce = randomUUID().replaceAll("-", "");
		const media = (file: string) =>
			webview.asWebviewUri(
				vscode.Uri.joinPath(this.extensionUri, "media", file),
			);
		return `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${media("tokens.css")}"><link rel="stylesheet" href="${media("diff-render.css")}"><link rel="stylesheet" href="${media("review.css")}"><title>Review</title></head>
<body><main id="review" aria-label="Review" aria-live="polite"></main>
<script type="module" nonce="${nonce}" src="${media("review.js")}"></script></body></html>`;
	}
}
