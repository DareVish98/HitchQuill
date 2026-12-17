import * as vscode from "vscode";
import { AgentsTree } from "./agents";
import { CanvasManager } from "./canvas";
import { DiffManager } from "./diffs";
import { DraftChatStore, draftChatsFile } from "./draftStore";
import { MultiChatManager } from "./multiChat";
import { type DaemonClient, DaemonClientPool } from "./rpc";
import { appSecrets } from "./secretFile";
import { SessionTree } from "./sessions";
import { TaskTree } from "./tasks";

/**
 * Everything a single repo needs to get HitchQuill Code's full experience
 * (MultiChatManager's tiled chat UI, canvas, sub-agent tree, diffs,
 * sessions) -- one bundle per mounted repo root.
 *
 * This only matters in the Agents window, which is the one place multiple
 * repos can be open (mounted as workspace folders) at once. A normal
 * single-repo HitchQuill Code window only ever constructs one of these, at
 * `extension.ts` activation, exactly as it did before this file existed.
 */
export type RepoWorkspaceBundle = {
	repoRoot: string;
	daemon: DaemonClient;
	tasks: TaskTree;
	diffs: DiffManager;
	sessions: SessionTree;
	agents: AgentsTree;
	chat: MultiChatManager;
	canvas: CanvasManager;
	dispose(): void;
};

/**
 * Ensures `repoRoot` is mounted as a workspace folder in this window.
 * Additive only: never removes or reorders existing folders, and is a
 * no-op if the folder is already present (matched by file-system path, not
 * object identity, since `vscode.workspace.workspaceFolders` entries are
 * recreated on every mutation).
 */
export async function ensureRepoFolderMounted(repoRoot: string): Promise<void> {
	const existing = vscode.workspace.workspaceFolders ?? [];
	const already = existing.some(
		(folder) => folder.uri.scheme === "file" && folder.uri.fsPath === repoRoot,
	);
	if (already) return;
	const uri = vscode.Uri.file(repoRoot);
	const ok = vscode.workspace.updateWorkspaceFolders(existing.length, 0, {
		uri,
		name: uri.fsPath.split(/[\\/]/).pop(),
	});
	if (!ok) {
		throw new Error(`Could not add ${repoRoot} to this window's workspace`);
	}
	// updateWorkspaceFolders() resolves once the request is queued, not once
	// vscode.workspace.workspaceFolders actually reflects it -- wait for the
	// change event (with a short timeout as a safety net for hosts that,
	// against the documented contract, don't fire it for some reason) so
	// callers can rely on the folder being visible immediately afterward.
	await new Promise<void>((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			listener.dispose();
			resolve();
		};
		const listener = vscode.workspace.onDidChangeWorkspaceFolders(finish);
		setTimeout(finish, 2_000);
	});
}

/**
 * Lazily builds and caches one `RepoWorkspaceBundle` per repo root. Only
 * constructed/used by the Agents window (see `extension.ts`); a regular
 * window never creates one of these, so its single-repo behavior is
 * unaffected.
 */
/** What a real `IChatModel` resource (from `HitchQuillSessionsProvider`, core) maps back to for request routing. See `nativeChat.ts#ResolveDaemonForRequest`. */
export interface IChatResourceTarget {
	readonly repoRoot: string;
	readonly daemonSessionId: string;
}

export class RepoWorkspaceRegistry implements vscode.Disposable {
	private readonly bundles = new Map<string, RepoWorkspaceBundle>();
	/** Bundles being built, so concurrent callers for one repo share one. */
	private readonly building = new Map<string, Promise<RepoWorkspaceBundle>>();
	/** Repos whose folder is mounted and whose canvas commands are registered. */
	private readonly mounted = new Set<string>();
	readonly pool: DaemonClientPool;

	/**
	 * Maps a real chat-model resource (`IChatModel.sessionResource.toString()`)
	 * to the repo root + daemon session id it belongs to. Populated by
	 * `HitchQuillSessionsProvider` (core, `vs/sessions`) via the
	 * `RegisterChatResource` bridge command (`hitchquillSessionsBridge.ts`) the
	 * moment it creates a real chat model for a HitchQuill session -- this is how
	 * `nativeChat.ts`'s generalized participant handler figures out which
	 * repo's daemon (and which existing daemon session) a request against
	 * that resource belongs to.
	 */
	private readonly chatResourceIndex = new Map<string, IChatResourceTarget>();

	/**
	 * The last mode (Ask/Plan/Agent/Debug) `HitchQuillSessionsProvider`'s mode
	 * picker set for a given daemon session id -- keyed by session id
	 * (unlike the model setting, mode is per-session, not a single global
	 * value; see `SetMode`'s doc in `hitchquillSessionsBridge.ts`). Read by
	 * `nativeChat.ts`'s participant handler when it builds the actual
	 * prompt request, since `vscode.ChatRequest` has no channel of its own
	 * for this the way it does for `request.model`.
	 */
	private readonly sessionModeIndex = new Map<string, string>();

	setSessionMode(sessionId: string, modeId: string): void {
		this.sessionModeIndex.set(sessionId, modeId);
	}

	getSessionMode(sessionId: string): string | undefined {
		return this.sessionModeIndex.get(sessionId);
	}

	/** Same per-session storage shape as {@link sessionModeIndex}, for reasoning effort. */
	private readonly sessionEffortIndex = new Map<string, string>();

	setSessionEffort(sessionId: string, effort: string): void {
		this.sessionEffortIndex.set(sessionId, effort);
	}

	getSessionEffort(sessionId: string): string | undefined {
		return this.sessionEffortIndex.get(sessionId);
	}

	/** Same per-session storage shape as {@link sessionModeIndex}, for permission mode. */
	private readonly sessionPermissionModeIndex = new Map<string, string>();

	setSessionPermissionMode(sessionId: string, mode: string): void {
		this.sessionPermissionModeIndex.set(sessionId, mode);
	}

	getSessionPermissionMode(sessionId: string): string | undefined {
		return this.sessionPermissionModeIndex.get(sessionId);
	}

	private readonly sessionMultitaskIndex = new Map<string, boolean>();

	setSessionMultitask(sessionId: string, enabled: boolean): void {
		this.sessionMultitaskIndex.set(sessionId, enabled);
	}

	getSessionMultitask(sessionId: string): boolean | undefined {
		return this.sessionMultitaskIndex.get(sessionId);
	}

	/**
	 * The repo root a chat resource was most recently registered for (see
	 * `registerChatResource` below) -- i.e. whichever repo's session the user
	 * most recently opened. The Agents window has no single "current" repo
	 * the way a normal window's one workspace folder is; this is the best
	 * available proxy for "which repo's daemon should the language-model
	 * provider (`languageModelProvider.ts`) list models from," since that
	 * provider is registered once per extension host, not once per repo.
	 */
	private _lastActiveRepoRoot: string | undefined;

	get lastActiveRepoRoot(): string | undefined {
		return this._lastActiveRepoRoot;
	}

	constructor(
		private readonly extensionContext: vscode.ExtensionContext,
		private readonly output: vscode.OutputChannel,
		onDaemonCreated?: (client: DaemonClient, repoRoot: string) => void,
	) {
		this.pool = new DaemonClientPool(output, extensionContext, onDaemonCreated);
	}

	/**
	 * The same secret-storage-backed draft store a regular window's webview
	 * chat uses (`multiChat.ts`'s `MultiChatManager`), so the native Agents
	 * window picker (`hitchquillSessionsBridge.ts`'s `SetMode`/`SetEffort`/
	 * `SetPermissionMode` handlers) can read/write a session's mode/effort/
	 * permission-mode through the *same* storage a regular window's chat
	 * persists them to -- `vscode.SecretStorage` is shared across every
	 * window on the machine (see `DraftChatStore`'s own doc), so this is
	 * enough for the two windows to agree on these fields for the same
	 * daemon session, without needing a live push channel between them.
	 * `workspaceRoot` is left `undefined`: this only ever looks drafts up by
	 * their bound session id (`findBySessionId`/`updateBySessionId`), never
	 * by `list()`'s per-workspace filter, so there is no repo to scope it to.
	 */
	get draftStore(): DraftChatStore {
		if (!this._draftStore) {
			this._draftStore = new DraftChatStore(
				appSecrets(this.extensionContext),
				undefined,
				draftChatsFile(this.extensionContext),
			);
		}
		return this._draftStore;
	}
	private _draftStore: DraftChatStore | undefined;

	has(repoRoot: string): boolean {
		return this.bundles.has(repoRoot);
	}

	registerChatResource(resource: string, target: IChatResourceTarget): void {
		this.chatResourceIndex.set(resource, target);
		this._lastActiveRepoRoot = target.repoRoot;
	}

	resolveChatResource(resource: string): IChatResourceTarget | undefined {
		return this.chatResourceIndex.get(resource);
	}

	modelsChanged(): void {
		for (const bundle of this.bundles.values()) bundle.chat.modelsChanged();
	}

	/**
	 * Returns the bundle for `repoRoot`, mounting it as a workspace folder
	 * and constructing its daemon/UI stack on first use. Safe to call
	 * repeatedly for the same repo root -- subsequent calls return the
	 * cached bundle without re-mounting or re-registering anything. Pass
	 * `{ mount: false }` to build the bundle without adding the folder.
	 */
	async getOrCreate(
		repoRoot: string,
		options: { mount?: boolean } = {},
	): Promise<RepoWorkspaceBundle> {
		const mount = options.mount !== false;
		// Two callers for one repository (a double click on a chat of another
		// repo, or the business view and a cross-repo session at once) share the
		// one bundle being built; building two would leak the loser's timers,
		// watchers and daemon listeners, and every event would be handled twice.
		let building = this.building.get(repoRoot);
		if (!building) {
			building = this.build(repoRoot, mount).finally(() => {
				this.building.delete(repoRoot);
			});
			this.building.set(repoRoot, building);
		}
		const bundle = await building;
		// A bundle first built without mounting (a chat of another repo in the
		// business view) that is now wanted mounted (Agents window, developer
		// view): mount it and give it its canvas commands now.
		if (mount && !this.mounted.has(repoRoot)) {
			await ensureRepoFolderMounted(repoRoot);
			this.mounted.add(repoRoot);
			bundle.canvas.register(this.extensionContext);
		}
		return bundle;
	}

	private async build(
		repoRoot: string,
		mount: boolean,
	): Promise<RepoWorkspaceBundle> {
		const cached = this.bundles.get(repoRoot);
		if (cached) return cached;
		// The business view reaches chats in other repositories without adding
		// those repositories to the window (that would turn a one-folder window
		// into a multi-root workspace and reload it).
		if (mount) await ensureRepoFolderMounted(repoRoot);
		// A bundle that is not mounted belongs to a chat list of another repo: it
		// must not drive the window's own context keys (the Stop button, pending
		// edits) or poll for an Agents view nobody has open.
		const own = mount ? {} : { publishContext: false };
		const daemon = this.pool.get(repoRoot);
		const tasks = new TaskTree(own);
		const diffs = new DiffManager(daemon, repoRoot, own);
		const sessions = new SessionTree(daemon);
		const agents = new AgentsTree(daemon, { ...own, poll: mount });
		const chat = new MultiChatManager(
			this.extensionContext,
			daemon,
			tasks,
			diffs,
			sessions,
			this.output,
			repoRoot,
		);
		const canvas = new CanvasManager(
			this.extensionContext.extensionUri,
			daemon,
			undefined,
			repoRoot,
		);
		// The window's own canvas manager already owns the canvas commands
		// ("hitchquill.openCanvas" and the rest); registering them again throws and
		// would stop the chat from opening. Only a mounted repo (the Agents
		// window) registers its own.
		if (mount) {
			canvas.register(this.extensionContext);
			this.mounted.add(repoRoot);
		}
		const disposables: vscode.Disposable[] = [
			daemon.onUpdate((sessionId, runId, event) => {
				chat.onUpdate(sessionId, runId, event);
				canvas.onAgentEvent(event);
				if (event.type === "done" || event.type === "error") {
					void sessions.refresh();
				}
			}),
			daemon.onStatus((status, detail) =>
				chat.onConnectionStatus(status, detail),
			),
			chat,
			agents,
			diffs,
		];
		await daemon.start().catch((error) => {
			this.output.appendLine(
				`[repoWorkspaces] daemon.start() failed for ${repoRoot}: ${String(error)}`,
			);
		});
		void Promise.all([sessions.refresh()]).catch(() => undefined);
		const bundle: RepoWorkspaceBundle = {
			repoRoot,
			daemon,
			tasks,
			diffs,
			sessions,
			agents,
			chat,
			canvas,
			dispose: () => {
				for (const disposable of disposables) disposable.dispose();
			},
		};
		this.bundles.set(repoRoot, bundle);
		return bundle;
	}

	dispose(): void {
		for (const bundle of this.bundles.values()) bundle.dispose();
		this.bundles.clear();
		this.pool.dispose();
	}
}
