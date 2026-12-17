import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { AgentEvent } from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	artifactPublishingSupported,
	artifactsSupported,
	isHttpsUrl,
	listArtifacts,
	type PublishedArtifact,
	publishArtifact,
	visibilityLabel,
} from "./artifacts";
import { openFileInHitchQuillBrowser } from "./browserOpen";
import { exportCanvasHtml } from "./canvasExport";
import type { RepoWorkspaceRegistry } from "./repoWorkspaces";
import type { DaemonClient } from "./rpc";
import { trackPanel } from "./uiViews";

type CanvasPanel = {
	path: string;
	repoRoot: string | undefined;
	panel: vscode.WebviewPanel;
	nonce: string;
	generation: number;
	ready: boolean;
	acknowledgedGeneration: number;
	retryTimer: ReturnType<typeof setTimeout> | undefined;
	disposed: boolean;
	/** The artifact this canvas was last published as; republishing keeps its link. */
	artifact: { id: string; url: string } | undefined;
	publishing: boolean;
};

export class CanvasManager {
	private readonly panels = new Map<string, CanvasPanel>();

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly daemon: DaemonClient,
		private readonly repoWorkspaces?: RepoWorkspaceRegistry,
		private readonly defaultRepoRoot?: string,
	) {}

	/**
	 * The Agents window can have several repos' daemons running at once,
	 * so a canvas opened from its "Open Canvas" button (see
	 * `hitchquillSessionsProvider.ts`'s `hitchquill.openCanvas` command button)
	 * passes its own `repoRoot` as a second argument -- resolved the same
	 * way `languageModelProvider.ts`'s `targetDaemon()` does. The regular
	 * window's single-daemon call site, and each cross-repo bundle's own
	 * already-repo-scoped `CanvasManager` (`repoWorkspaces.ts`), never pass
	 * one, so they keep using their own bound `daemon` exactly as before.
	 */
	private targetDaemon(repoRoot: string | undefined): DaemonClient {
		return repoRoot && this.repoWorkspaces
			? this.repoWorkspaces.pool.get(repoRoot)
			: this.daemon;
	}

	register(context: vscode.ExtensionContext): void {
		context.subscriptions.push(
			vscode.commands.registerCommand(
				"hitchquill.openCanvas",
				(path?: string, repoRoot?: string) => {
					if (typeof path === "string" && path.length > 0) {
						void this.open(path, repoRoot);
					}
				},
			),
			vscode.window.registerWebviewPanelSerializer("hitchquill.canvas", {
				deserializeWebviewPanel: async (panel, rawState) => {
					// `state` is whatever the webview last passed to its own
					// acquireVsCodeApi().setState() -- view.js only started
					// doing that once render() began including `path` (see
					// below), so a panel serialized before that, or one that
					// never received a render, restores with `state`
					// undefined entirely, not just `state.path`. Accessing
					// `.path` directly on that crashed deserializeWebviewPanel
					// outright ("Cannot read properties of undefined") instead
					// of falling through to the empty-path dispose below.
					const state = rawState as
						| { path?: string; repoRoot?: string }
						| undefined;
					const path = String(state?.path ?? "");
					if (!path) {
						panel.dispose();
						return;
					}
					const attached = this.attachPanel(path, state?.repoRoot, panel);
					await this.render(attached);
				},
			}),
		);
	}

	onAgentEvent(event: AgentEvent): void {
		if (event.type !== "canvas") return;
		if (event.action === "opened") return;
		void this.open(event.path);
	}

	async open(path: string, repoRoot?: string): Promise<void> {
		// A page the agent made is a web page: it opens in HitchQuill's browser, in
		// one tab that reloads each time the agent changes it. A TSX canvas is
		// first turned into the same self-contained page that publishing makes
		// (it has no other link to this window than the Publish bar, which the
		// Library tab still offers). Anything that cannot be shown there, and an
		// editor with no browser, keep the canvas view.
		const absolute = this.absolutePath(path, repoRoot);
		if (absolute && /\.(html?|svg)$/i.test(path)) {
			if (await openFileInHitchQuillBrowser(absolute)) return;
		} else if (absolute && /\.tsx?$/i.test(path)) {
			try {
				const page = await exportCanvasHtml(
					this.extensionUri.fsPath,
					absolute,
					this.titleFor(path),
				);
				if (await openFileInHitchQuillBrowser(page)) return;
			} catch {
				/* the page could not be made: show the canvas as before */
			}
		}
		const key = this.panelKey(path, repoRoot);
		const existing = this.panels.get(key);
		if (existing) {
			existing.panel.reveal();
			await this.render(existing);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			"hitchquill.canvas",
			this.titleFor(path),
			vscode.ViewColumn.Beside,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: this.resourceRoots(),
			},
		);
		const attached = this.attachPanel(path, repoRoot, panel);
		await this.render(attached);
	}

	private resourceRoots(): vscode.Uri[] {
		// Roots must be folders. A single file listed here is never served, so
		// the page lost the theme and showed browser-default buttons.
		return [vscode.Uri.joinPath(this.extensionUri, "media")];
	}

	/** Different repos can have the same relative canvas path, so the panel map is keyed on both. */
	private panelKey(path: string, repoRoot: string | undefined): string {
		return repoRoot ? `${repoRoot}:${path}` : path;
	}

	private attachPanel(
		path: string,
		repoRoot: string | undefined,
		panel: vscode.WebviewPanel,
	): CanvasPanel {
		trackPanel(panel, "canvas");
		const attached: CanvasPanel = {
			path,
			repoRoot,
			panel,
			nonce: randomUUID().replaceAll("-", ""),
			generation: 0,
			ready: false,
			acknowledgedGeneration: 0,
			retryTimer: undefined,
			disposed: false,
			artifact: undefined,
			publishing: false,
		};
		const key = this.panelKey(path, repoRoot);
		this.panels.set(key, attached);
		const messages = panel.webview.onDidReceiveMessage((message) => {
			if (message?.nonce !== attached.nonce) return;
			if (message.type === "ready") {
				if (attached.ready) return;
				attached.ready = true;
				void this.render(attached);
			} else if (
				message.type === "renderReceived" &&
				Number.isSafeInteger(message.generation) &&
				message.generation === attached.generation
			) {
				attached.acknowledgedGeneration = Math.max(
					attached.acknowledgedGeneration,
					message.generation,
				);
				if (attached.retryTimer) clearTimeout(attached.retryTimer);
				attached.retryTimer = undefined;
			} else if (message.type === "openBrowser" && /\.html?$/i.test(path)) {
				void this.openHtmlInBrowser(attached);
			} else if (message.type === "publish" && /\.html?$/i.test(path)) {
				// Only the user's own click in the trusted host UI reaches here (the
				// guest iframe cannot read the nonce), so it needs no extra approval.
				void this.publish(attached, message.title, message.visibility);
			} else if (message.type === "signInArtifacts") {
				void vscode.commands.executeCommand("hitchquill.signInArtifacts");
			} else if (
				(message.type === "openArtifact" ||
					message.type === "copyArtifactLink") &&
				attached.artifact
			) {
				// Only ever the URL the artifact server returned for this canvas.
				const url = attached.artifact.url;
				if (message.type === "openArtifact")
					void vscode.env.openExternal(vscode.Uri.parse(url));
				else
					void vscode.env.clipboard
						.writeText(url)
						.then(() =>
							this.postPublish(attached, { type: "artifactLinkCopied" }),
						);
			}
		});
		panel.onDidDispose(() => {
			attached.disposed = true;
			if (attached.retryTimer) clearTimeout(attached.retryTimer);
			messages.dispose();
			this.panels.delete(key);
		});
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: this.resourceRoots(),
		};
		panel.webview.html = this.html(panel.webview, attached.nonce);
		return attached;
	}

	private workspaceRelativePath(attached: CanvasPanel): string {
		const localPath = attached.path.startsWith("file://")
			? vscode.Uri.parse(attached.path, true).fsPath
			: attached.path;
		if (!isAbsolute(localPath)) return localPath;
		const root =
			attached.repoRoot ??
			this.defaultRepoRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const inside = root ? relative(root, localPath) : "";
		if (!root || !inside || inside.startsWith("..") || isAbsolute(inside))
			throw new Error(
				"Only files inside this workspace can be published. Move the page into the repository, then publish again.",
			);
		return inside;
	}

	private postPublish(
		attached: CanvasPanel,
		message: Record<string, unknown>,
	): void {
		if (attached.disposed) return;
		void attached.panel.webview.postMessage({
			...message,
			nonce: attached.nonce,
		});
	}

	/** Tells the view whether it can publish and, if so, any existing artifact. */
	private async sendPublishState(attached: CanvasPanel): Promise<void> {
		const daemon = this.targetDaemon(attached.repoRoot);
		const supported = artifactPublishingSupported(daemon);
		let existing: PublishedArtifact | undefined;
		if (supported && artifactsSupported(daemon)) {
			try {
				const path = this.workspaceRelativePath(attached);
				existing = (await listArtifacts(daemon)).find(
					(artifact) => artifact.path === path,
				);
			} catch {
				// Publishing still works; it just starts a new artifact.
			}
		}
		if (existing && !attached.artifact)
			attached.artifact = { id: existing.id, url: existing.url };
		this.postPublish(attached, {
			type: "publishState",
			supported,
			artifact: existing
				? {
						url: existing.url,
						title: existing.title,
						version: existing.version,
						visibility: existing.visibility,
						visibilityLabel: visibilityLabel(existing.visibility),
					}
				: undefined,
		});
	}

	private async publish(
		attached: CanvasPanel,
		rawTitle: unknown,
		rawVisibility: unknown,
	): Promise<void> {
		if (attached.publishing) return;
		const title =
			typeof rawTitle === "string" && rawTitle.trim()
				? rawTitle.trim().slice(0, 200)
				: undefined;
		const visibility = rawVisibility === "org" ? "org" : "private";
		attached.publishing = true;
		try {
			const daemon = this.targetDaemon(attached.repoRoot);
			await daemon.start();
			const result = await publishArtifact(daemon, {
				path: this.workspaceRelativePath(attached),
				title,
				visibility,
				artifactId: attached.artifact?.id,
			});
			if (!isHttpsUrl(result.url))
				throw new Error("The artifact server returned an invalid link.");
			attached.artifact = { id: result.artifactId, url: result.url };
			this.postPublish(attached, {
				type: "publishResult",
				ok: true,
				action: result.action,
				url: result.url,
				title: result.title,
				version: result.version,
				visibility: result.visibility,
				visibilityLabel: visibilityLabel(result.visibility),
				skipped: (result.skipped ?? []).slice(0, 20),
			});
		} catch (error) {
			this.postPublish(attached, {
				type: "publishResult",
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			attached.publishing = false;
		}
	}

	/** The file a canvas path names, as a full path, or undefined when it names
	 * a relative path and there is no folder to start from. */
	private absolutePath(
		path: string,
		repoRoot: string | undefined,
	): string | undefined {
		const localPath = path.startsWith("file://")
			? vscode.Uri.parse(path, true).fsPath
			: path;
		if (isAbsolute(localPath)) return localPath;
		const root =
			repoRoot ??
			this.defaultRepoRoot ??
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		return root ? resolve(root, localPath) : undefined;
	}

	private async openHtmlInBrowser(attached: CanvasPanel): Promise<void> {
		try {
			const absolute = this.absolutePath(attached.path, attached.repoRoot);
			if (!absolute) throw new Error("No workspace path for this HTML file");
			if (await openFileInHitchQuillBrowser(absolute)) return;
			const opened = await vscode.env.openExternal(vscode.Uri.file(absolute));
			if (!opened) throw new Error("The system did not open the HTML file");
		} catch (error) {
			void vscode.window.showWarningMessage(
				`Couldn't open HTML in a browser: ${String(error)}`,
			);
		}
	}

	private titleFor(path: string): string {
		const parts = path.split(/[/\\]/);
		return `Canvas: ${parts[parts.length - 1] ?? path}`;
	}

	private async render(attached: CanvasPanel): Promise<void> {
		if (!attached.ready || attached.disposed) return;
		const { path, repoRoot, nonce } = attached;
		const generation = ++attached.generation;
		if (attached.retryTimer) clearTimeout(attached.retryTimer);
		attached.retryTimer = undefined;
		try {
			const localPath = path.startsWith("file://")
				? vscode.Uri.parse(path, true).fsPath
				: path;
			// A clicked absolute path is a local preview request, not a daemon
			// workspace edit. Read it in the extension host so Documents and
			// other user-chosen folders can be opened too.
			const source = isAbsolute(localPath)
				? await readFile(localPath, "utf8")
				: (await this.targetDaemon(repoRoot).getCanvas({ path: localPath }))
						.source;
			if (attached.disposed || generation !== attached.generation) return;
			if (/\.html?$/i.test(localPath)) void this.sendPublishState(attached);
			this.sendRender(attached, {
				type: "render",
				format: /\.html?$/i.test(localPath) ? "html" : "tsx",
				path,
				repoRoot,
				source,
				nonce,
				generation,
				timeoutMs: 2_000,
			});
		} catch (error) {
			if (attached.disposed || generation !== attached.generation) return;
			this.sendRender(attached, {
				type: "render",
				path,
				source: `export default function CanvasError() { return React.createElement('pre', null, ${JSON.stringify(error instanceof Error ? error.message : String(error))}); }`,
				nonce,
				generation,
				timeoutMs: 2_000,
			});
		}
	}

	private sendRender(
		attached: CanvasPanel,
		message: Record<string, unknown> & { generation: number },
		attempt = 0,
	): void {
		if (attached.disposed || attached.generation !== message.generation) return;
		void attached.panel.webview.postMessage(message);
		// Webviews can report ready before their extension-to-webview message bridge
		// accepts a large canvas payload. Retry the same generation until the view
		// acknowledges it; duplicate deliveries are ignored by the view.
		if (attempt >= 4) return;
		attached.retryTimer = setTimeout(
			() => {
				attached.retryTimer = undefined;
				if (attached.acknowledgedGeneration < message.generation)
					this.sendRender(attached, message, attempt + 1);
			},
			400 * (attempt + 1),
		);
	}

	// TSX canvas source is compiled and executed only in a disposable dedicated
	// worker. The worker returns a bounded declarative tree which trusted host
	// code materializes using an explicit element/property allowlist. The CSP
	// retains unsafe-eval solely because Babel's worker-side generated function
	// requires it; guest code never runs in this host DOM realm. Network,
	// frames, forms and objects are explicitly denied, and the worker is killed
	// on every completion, timeout, rerender and panel unload.
	// style-src also needs 'unsafe-inline' for the trusted host renderer to
	// apply the small property/value allowlist from canvas-runtime-entry.ts.
	// Guest code cannot inject style elements, CSS text, URLs, or raw HTML.
	// Self-contained HTML canvases use a separate sandboxed blob iframe. The
	// iframe gets its own restrictive CSP and no same-origin, forms, popups, or
	// navigation capability; inline scripts can make the artifact interactive,
	// but it cannot reach the workspace, extension host, or network.
	private html(webview: vscode.Webview, canvasNonce: string): string {
		const nonce = randomUUID().replaceAll("-", "");
		const tokensUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "tokens.css"),
		);
		const styleUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "canvas", "canvas.css"),
		);
		const runtimeUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "canvas", "runtime.js"),
		);
		const viewUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "canvas", "view.js"),
		);
		const workerUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, "media", "canvas", "worker.js"),
		);
		return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; object-src 'none'; frame-src blob:; form-action 'none'; connect-src ${webview.cspSource}; worker-src blob:; style-src 'unsafe-inline' ${webview.cspSource}; script-src 'nonce-${nonce}' 'unsafe-eval' ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${tokensUri}">
<link rel="stylesheet" href="${styleUri}">
<title>HitchQuill Canvas</title></head>
<body data-canvas-nonce="${canvasNonce}" data-canvas-worker="${workerUri}">
<div id="status" role="status">Loading canvas preview…</div>
<div id="html-actions" hidden><div class="html-left"><span class="html-note">Preview only. Pages that load outside resources (a CDN) look right in your browser.</span><div id="publish-status" class="publish-status" role="status" aria-live="polite" hidden><span id="publish-message"></span><code id="publish-url" class="publish-url" hidden></code></div></div><div class="html-buttons"><button id="open-browser" class="t-btn t-ghost" type="button">Open in browser</button><button id="publish-open" class="t-btn t-ghost" type="button" hidden>Open published page</button><button id="publish-copy" class="t-btn t-ghost" type="button" hidden>Copy link</button><button id="publish-signin" class="t-btn t-primary" type="button" hidden>Sign in</button><button id="publish" class="t-btn t-primary" type="button" hidden aria-expanded="false" aria-controls="publish-sheet">Publish</button></div></div>
<div id="publish-sheet" class="publish-sheet" role="group" aria-labelledby="publish-heading" hidden>
<p id="publish-heading" class="publish-heading">Publish this page</p>
<label class="publish-field"><span>Title</span><input id="publish-title" type="text" maxlength="200" autocomplete="off" spellcheck="false"></label>
<label class="publish-field"><span>Visibility</span><select id="publish-visibility"><option value="private" selected>Private: only you until you share the link</option><option value="org">Organization: anyone in your organization with the link</option></select></label>
<div class="publish-buttons"><button id="publish-confirm" class="t-btn t-primary" type="button">Publish</button><button id="publish-cancel" class="t-btn t-ghost" type="button">Cancel</button></div>
</div>
<div id="root" aria-live="polite"></div>
<script nonce="${nonce}" src="${runtimeUri}"></script>
<script nonce="${nonce}" src="${viewUri}"></script>
</body></html>`;
	}
}
