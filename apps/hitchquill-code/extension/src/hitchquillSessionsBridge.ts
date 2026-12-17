import { randomUUID } from "node:crypto";
import { existsSync, watch as watchFs } from "node:fs";
import { join, relative } from "node:path";
import type { Session } from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	discoverCandidateRepoRoots,
	readSessionsFile,
} from "./crossRepoSessions";
import { DATABRICKS_SIGN_IN_ERROR } from "./databricksSignInPrompt";
import type { DraftChatState } from "./draftStore";
import { gitReadOnly } from "./gitReadOnly";
import {
	AUTO_MODEL_ID,
	configuredChatModel,
	setConfiguredChatModel,
} from "./modelConfiguration";
import type { RepoWorkspaceRegistry } from "./repoWorkspaces";

const SESSION_LIST_PAGE_SIZE = 100;

function hasCurrentSessionStore(repoRoot: string): boolean {
	return existsSync(join(repoRoot, ".hitchquill", "sessions", "index.json"));
}

/**
 * Command ids shared with the core `HitchQuillSessionsProvider`
 * (`vendor/code-oss/src/vs/sessions/contrib/providers/hitchquill/common/hitchquillSessionsBridge.ts`).
 * Duplicated here (rather than imported) because the extension host and
 * `vs/sessions` core code are separate TypeScript projects that cannot
 * import each other's sources -- these string literals ARE the contract, so
 * keep the two files in sync by hand if you add/rename a command.
 */
enum CoreCommand {
	NotifySessionsChanged = "hitchquill.sessions.internal.notifySessionsChanged",
	PushUpdate = "hitchquill.sessions.internal.pushUpdate",
}
enum ExtensionCommand {
	List = "hitchquill.sessions.internal.list",
	GetHistory = "hitchquill.sessions.internal.getHistory",
	DiscoverRepos = "hitchquill.sessions.internal.discoverRepos",
	CreateSession = "hitchquill.sessions.internal.createSession",
	SendRequest = "hitchquill.sessions.internal.sendRequest",
	CancelRequest = "hitchquill.sessions.internal.cancelRequest",
	DeleteSession = "hitchquill.sessions.internal.deleteSession",
	RenameSession = "hitchquill.sessions.internal.renameSession",
	GetCurrentBranch = "hitchquill.sessions.internal.getCurrentBranch",
	RegisterChatResource = "hitchquill.sessions.internal.registerChatResource",
	ListModels = "hitchquill.sessions.internal.listModels",
	SetModel = "hitchquill.sessions.internal.setModel",
	SignInWithDatabricks = "hitchquill.sessions.internal.signInWithDatabricks",
	ListCanvases = "hitchquill.sessions.internal.listCanvases",
	SetMode = "hitchquill.sessions.internal.setMode",
	SetEffort = "hitchquill.sessions.internal.setEffort",
	GetContextUsage = "hitchquill.sessions.internal.getContextUsage",
	SetPermissionMode = "hitchquill.sessions.internal.setPermissionMode",
	SetMultitask = "hitchquill.sessions.internal.setMultitask",
	GetMultitask = "hitchquill.sessions.internal.getMultitask",
	OpenFullChat = "hitchquill.sessions.internal.openFullChat",
}

/** Kept in sync by hand with the identically-named type in the core-side copy of this file -- see that copy's doc. */
interface IHitchQuillContextUsage {
	percent: number;
	willCompact: boolean;
}

/** Kept in sync by hand with the identically-named type in the core-side copy of this file -- see that copy's doc. */
interface IHitchQuillCanvasSummary {
	path: string;
}

/** Kept in sync by hand with the identically-named type in the core-side copy of this file -- see that copy's doc. */
interface IHitchQuillModelSummary {
	id: string;
	displayName?: string;
	ownedBy?: string;
	supportsTools?: boolean;
	supportsReasoningEffort?: boolean;
	reasoningEffortLevels?: string[];
	supportsImageInput?: boolean;
}

/** Kept in sync by hand with the identically-named type in the core-side copy of this file -- see that copy's doc. */
interface IHitchQuillModelListResult {
	models: IHitchQuillModelSummary[];
	selectedModelId?: string;
	error?: {
		message: string;
		needsDatabricksSignIn: boolean;
	};
}

interface IHitchQuillSessionSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	isRunning: boolean;
}

/**
 * Kept in sync by hand with the identically-named type in
 * `vendor/code-oss/src/vs/sessions/contrib/providers/hitchquill/common/hitchquillSessionsBridge.ts`
 * (see that file's copy for why this is duplicated rather than imported).
 * Mirrors the daemon's real `Message["toolRequest"]` (`@hitchquill/protocol`)
 * closely enough for core to render structured tool-call cards, without
 * that core-side file depending on this package's exact zod schema.
 */
interface IHitchQuillSessionToolRequest {
	id: string;
	/** Passed through as the daemon names it. Not a list of every tool: each new
	 * tool (browser, screen...) made this mapping a type error until the list
	 * was updated, and nothing here depends on which tool it is. */
	tool: string;
	arguments: Record<string, unknown>;
}

interface IHitchQuillSessionMessage {
	id: string;
	role: "user" | "assistant" | "system" | "tool";
	content: string;
	createdAt: string;
	toolCallId?: string;
	runId?: string;
	toolRequest?: IHitchQuillSessionToolRequest;
	metadata?: Record<string, unknown>;
}

// Statuses that mean "still doing something on this run" -- as opposed to
// a genuinely finished one (completed/cancelled/failed/interrupted).
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
	"queued",
	"running",
	"waiting_approval",
	"waiting_input",
]);

function toSummary(session: Session): IHitchQuillSessionSummary {
	return {
		id: session.id,
		title: session.title,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		// `session.runs[].status` (SessionRun in @hitchquill/protocol) already
		// carries exactly this -- the daemon persists a run's status
		// transitions (including into "running") as they happen, so reading
		// it back here (from either the on-disk store or a live
		// `listSessions()`/`getSession()` call) reflects the real state,
		// including a turn some *other* window's daemon subprocess started
		// against the same on-disk session store. This used to be
		// unconditionally `false` on the theory that no such flag existed on
		// this shape -- it does, this just wasn't reading it -- which meant
		// HitchQuillSessionsProvider's poll (`_refreshRepo`) clobbered a
		// genuinely in-progress session's status back to "Completed" within
		// one polling interval, killing the tab/session-list spinner.
		isRunning: session.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status)),
	};
}

function toMessages(session: Session): IHitchQuillSessionMessage[] {
	return session.messages.map((message) => ({
		id: message.id,
		role: message.role,
		content: message.content,
		createdAt: message.createdAt,
		// Carried through (rather than dropped) so core's `HitchQuillSessionsProvider`
		// can render tool calls as structured response parts instead of flat
		// markdown text -- see that file's `toSerializableChatRequests`.
		...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
		...(message.runId ? { runId: message.runId } : {}),
		...(message.toolRequest ? { toolRequest: message.toolRequest } : {}),
		...(message.metadata ? { metadata: message.metadata } : {}),
	}));
}

/**
 * Registers the command-based bridge that backs core's `HitchQuillSessionsProvider`
 * (see that file's header for the full rationale). This is the *primary*
 * Sessions-sidebar/New-Session integration point; `crossRepoSessions.ts`'s
 * `vscode.chat.*` registration is left in place (harmless, and still used by
 * nothing else) rather than removed, since untangling it isn't required to
 * fix the wrong-integration-point bug and this bridge deliberately reuses
 * its repo-discovery and on-disk-read helpers instead of duplicating them.
 */
export function registerHitchQuillSessionsBridge(
	output: vscode.OutputChannel,
	repoWorkspaces: RepoWorkspaceRegistry,
	onSessionsChanged?: (repoRoot: string) => void | Promise<void>,
): vscode.Disposable {
	const pool = repoWorkspaces.pool;
	const disposables: vscode.Disposable[] = [];

	// Maps a daemon session id back to the repo root it belongs to, so an
	// update event (keyed only by session id, since that's all the daemon
	// protocol carries) can be forwarded to core with the repo root
	// `HitchQuillSessionsProvider` needs to reconstruct the session's resource.
	const sessionRepoIndex = new Map<string, string>();
	// Repo roots whose daemon client we've already attached an `onUpdate`
	// listener to (attaching is safe pre-daemon-start; `DaemonClient` queues
	// nothing but registers a listener set, see `rpc.ts`).
	const listenedRepoRoots = new Set<string>();

	function ensureUpdateListenerAttached(repoRoot: string): void {
		if (listenedRepoRoots.has(repoRoot)) return;
		listenedRepoRoots.add(repoRoot);
		const client = pool.get(repoRoot);
		disposables.push(
			client.onUpdate((sessionId, _runId, event) => {
				sessionRepoIndex.set(sessionId, repoRoot);
				let payload:
					| { type: "started" }
					| { type: "text"; text: string }
					| { type: "error"; message: string; cancelled?: boolean }
					| {
							type: "done";
							usage?: { inputTokens: number; outputTokens: number };
					  }
					| undefined;
				if (event.type === "tool_request") payload = { type: "started" };
				else if (event.type === "text")
					payload = { type: "text", text: event.text };
				else if (event.type === "error")
					payload = {
						type: "error",
						message: event.message,
						cancelled: event.cancelled,
					};
				else if (event.type === "done")
					payload = { type: "done", usage: event.usage };
				if (!payload) return;
				void vscode.commands.executeCommand(
					CoreCommand.PushUpdate,
					repoRoot,
					sessionId,
					payload,
				);
			}),
		);
	}

	// Repo roots whose on-disk `.hitchquill/sessions.json` we're already
	// watching. `NotifySessionsChanged` above only reaches *this* window's
	// `HitchQuillSessionsProvider` -- it's a same-extension-host command
	// (`vscode.commands.executeCommand` never crosses windows). The regular
	// HitchQuill Code window and the Agents window are separate top-level
	// windows with entirely separate extension host processes and even
	// separate daemon subprocesses (each `DaemonClient` spawns its own, see
	// `rpc.ts`'s `VsCodeDaemonTransport.start`), so a session deleted/
	// created/renamed in one window has no in-memory path to the other's
	// provider at all. The one thing both windows' daemons actually share is
	// this file, so watch it and re-fire the same same-window notification
	// the direct mutation handlers below already use, whenever it changes
	// out from under us.
	const watchedSessionsFileRepoRoots = new Set<string>();

	function ensureSessionsFileWatcherAttached(repoRoot: string): void {
		if (watchedSessionsFileRepoRoots.has(repoRoot)) return;
		const hitchquillDir = join(repoRoot, ".hitchquill");
		// Don't mark as attached yet if there's nothing to watch -- a repo
		// with no sessions yet has no `.hitchquill` directory at all, and this
		// should retry on a later `List` call once one exists (e.g. the
		// other window creates the first session), rather than giving up
		// permanently on the first miss.
		if (!existsSync(hitchquillDir)) return;
		watchedSessionsFileRepoRoots.add(repoRoot);
		try {
			let debounceHandle: ReturnType<typeof setTimeout> | undefined;
			const watcher = watchFs(
				hitchquillDir,
				{ recursive: true },
				(_eventType, filename) => {
					if (
						!filename ||
						(!filename.endsWith("sessions.json") &&
							!filename.includes("sessions/"))
					)
						return;
					clearTimeout(debounceHandle);
					debounceHandle = setTimeout(() => {
						void vscode.commands.executeCommand(
							CoreCommand.NotifySessionsChanged,
							repoRoot,
						);
						void onSessionsChanged?.(repoRoot);
					}, 300);
				},
			);
			disposables.push(
				new vscode.Disposable(() => {
					clearTimeout(debounceHandle);
					watcher.close();
				}),
			);
		} catch (error) {
			output.appendLine(
				`[hitchquillSessionsBridge] failed to watch .hitchquill for ${repoRoot}: ${String(error)}`,
			);
		}
	}

	disposables.push(
		vscode.commands.registerCommand(
			ExtensionCommand.DiscoverRepos,
			async () => {
				const roots = await discoverCandidateRepoRoots();
				return roots.map((repoRoot) => ({ repoRoot }));
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.List,
			async (
				repoRoot: string,
			): Promise<IHitchQuillSessionSummary[] | undefined> => {
				ensureUpdateListenerAttached(repoRoot);
				ensureSessionsFileWatcherAttached(repoRoot);
				// sessions.json is the pre-migration store. Some installations keep
				// a large legacy copy alongside the current encrypted per-session
				// store; reading it here both stalls startup and shows stale chats.
				const onDisk = hasCurrentSessionStore(repoRoot)
					? undefined
					: await readSessionsFile(repoRoot);
				if (onDisk && onDisk !== "encrypted") {
					for (const session of onDisk)
						sessionRepoIndex.set(session.id, repoRoot);
					return onDisk.map(toSummary);
				}
				// The daemon decrypts only the small manifest, never each full
				// transcript. Page so repos with over 100 chats remain complete.
				try {
					const client = pool.get(repoRoot);
					await client.start();
					const summaries: IHitchQuillSessionSummary[] = [];
					for (;;) {
						const page = await client.listSessionSummaries({
							offset: summaries.length,
							limit: SESSION_LIST_PAGE_SIZE,
						});
						summaries.push(...page);
						if (page.length < SESSION_LIST_PAGE_SIZE) break;
					}
					for (const session of summaries)
						sessionRepoIndex.set(session.id, repoRoot);
					return summaries;
				} catch (error) {
					output.appendLine(
						`[hitchquillSessionsBridge] list failed for ${repoRoot}: ${String(error)}`,
					);
					// Unknown, not empty: an empty list makes the Agents window drop
					// every chat in this repo, and with them their pins and saved
					// editor layouts, while the daemon is merely restarting.
					return undefined;
				}
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.GetHistory,
			async (
				repoRoot: string,
				sessionId: string,
			): Promise<IHitchQuillSessionMessage[] | undefined> => {
				const onDisk = hasCurrentSessionStore(repoRoot)
					? undefined
					: await readSessionsFile(repoRoot);
				const fromDisk =
					onDisk && onDisk !== "encrypted"
						? onDisk.find((s) => s.id === sessionId)
						: undefined;
				if (fromDisk) return toMessages(fromDisk);
				try {
					const client = pool.get(repoRoot);
					await client.start();
					const session = await client.getSession(sessionId);
					return session ? toMessages(session) : undefined;
				} catch (error) {
					output.appendLine(
						`[hitchquillSessionsBridge] getHistory failed for ${repoRoot}/${sessionId}: ${String(error)}`,
					);
					return undefined;
				}
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.CreateSession,
			async (repoRoot: string): Promise<string> => {
				// The daemon has no separate "create empty session" call -- a fresh
				// session id only becomes real on the daemon's side the moment a
				// prompt is sent for it (see `MultiChatManager`'s own `randomUUID()`
				// use for the same reason). Generating it here, ahead of the first
				// `sendRequest`, lets core show the draft immediately.
				ensureUpdateListenerAttached(repoRoot);
				const sessionId = randomUUID();
				sessionRepoIndex.set(sessionId, repoRoot);
				return sessionId;
			},
		),

		// No longer called by core's `HitchQuillSessionsProvider#sendRequest`,
		// which now dispatches through `IChatService.sendRequest` against the
		// session's real chat model (so the request flows through the
		// `hitchquill.local` participant like any other chat request, see
		// `nativeChat.ts`) instead of invoking the daemon directly here.
		// Left registered -- harmless, and removing it isn't required to fix
		// the "sessions render blank" bug this bridge command predates.
		vscode.commands.registerCommand(
			ExtensionCommand.SendRequest,
			async (
				repoRoot: string,
				sessionId: string,
				prompt: string,
			): Promise<{ ok: boolean; error?: string }> => {
				ensureUpdateListenerAttached(repoRoot);
				sessionRepoIndex.set(sessionId, repoRoot);
				const client = pool.get(repoRoot);
				try {
					await client.start();
				} catch (error) {
					return {
						ok: false,
						error: `Failed to start daemon: ${String(error)}`,
					};
				}
				return new Promise((resolve) => {
					let settled = false;
					const finish = (result: { ok: boolean; error?: string }) => {
						if (settled) return;
						settled = true;
						updateListener.dispose();
						resolve(result);
					};
					const updateListener = client.onUpdate(
						(updatedSessionId, _runId, event) => {
							if (updatedSessionId !== sessionId) return;
							if (event.type === "error")
								finish({ ok: false, error: event.message });
							else if (event.type === "done") finish({ ok: true });
						},
					);
					client.prompt(sessionId, prompt, []).catch((error) => {
						finish({
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						});
					});
				});
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.CancelRequest,
			async (repoRoot: string, sessionId: string): Promise<void> => {
				await pool.get(repoRoot).cancel(sessionId);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.DeleteSession,
			async (repoRoot: string, sessionId: string): Promise<void> => {
				const client = pool.get(repoRoot);
				await client.start();
				await client.deleteSession(sessionId);
				sessionRepoIndex.delete(sessionId);
				void vscode.commands.executeCommand(
					CoreCommand.NotifySessionsChanged,
					repoRoot,
				);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.RenameSession,
			async (
				repoRoot: string,
				sessionId: string,
				title: string,
			): Promise<void> => {
				const client = pool.get(repoRoot);
				await client.start();
				await client.renameSession(sessionId, title);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.GetCurrentBranch,
			async (repoRoot: string): Promise<string | undefined> => {
				try {
					const { stdout } = await gitReadOnly(
						["rev-parse", "--abbrev-ref", "HEAD"],
						{ cwd: repoRoot },
					);
					return stdout.trim() || undefined;
				} catch {
					return undefined;
				}
			},
		),

		// Called by core's `HitchQuillSessionsProvider` the moment it creates the
		// real `IChatModel` backing a HitchQuill session (see that file's
		// `HitchQuillSession` class), so `nativeChat.ts`'s participant handler can
		// later resolve a request against that model's resource back to the
		// right repo's daemon and the right existing daemon session id.
		vscode.commands.registerCommand(
			ExtensionCommand.RegisterChatResource,
			(repoRoot: string, sessionId: string, chatResourceUri: string): void => {
				repoWorkspaces.registerChatResource(chatResourceUri, {
					repoRoot,
					daemonSessionId: sessionId,
				});
				// This is the first time the Agents window's native picker
				// has seen this session -- if a regular window's webview
				// chat is (or was) already bound to it, seed the picker's
				// mode/effort/permission-mode from that chat's last values
				// instead of silently defaulting to Ask/none/auto, so
				// opening an existing chat here doesn't look like it reset
				// them. Only seeds what the in-memory index doesn't already
				// have (e.g. a page reload of this same window, where the
				// index is empty but a more recent native-picker choice may
				// exist only in `draftStore` from *this* window's own
				// earlier write-through -- that's still correct to prefer).
				if (
					repoWorkspaces.getSessionMode(sessionId) === undefined ||
					repoWorkspaces.getSessionEffort(sessionId) === undefined ||
					repoWorkspaces.getSessionPermissionMode(sessionId) === undefined
				) {
					void repoWorkspaces.draftStore
						.findBySessionIdInWorkspace(sessionId, repoRoot)
						.then((draft) => {
							if (!draft) return;
							if (
								draft.mode &&
								repoWorkspaces.getSessionMode(sessionId) === undefined
							) {
								repoWorkspaces.setSessionMode(sessionId, draft.mode);
							}
							if (
								draft.effort &&
								repoWorkspaces.getSessionEffort(sessionId) === undefined
							) {
								repoWorkspaces.setSessionEffort(sessionId, draft.effort);
							}
							if (
								draft.permissionMode &&
								repoWorkspaces.getSessionPermissionMode(sessionId) === undefined
							) {
								repoWorkspaces.setSessionPermissionMode(
									sessionId,
									draft.permissionMode,
								);
							}
						});
				}
			},
		),

		// Real model discovery for the Agents window's picker, backed by the
		// exact same `daemon.listModels()` RPC the regular window's own
		// composer/command-palette pickers use (`chat.ts`'s `requestModels`,
		// `extension.ts`'s `hitchquill.selectModel`) -- not a separate source of
		// truth. `needsDatabricksSignIn` mirrors the same textual detection
		// `chat.js`'s webview does on the same error strings, since there's
		// no structured "auth expired" signal from the daemon to check
		// instead.
		vscode.commands.registerCommand(
			ExtensionCommand.ListModels,
			async (repoRoot: string): Promise<IHitchQuillModelListResult> => {
				const client = pool.get(repoRoot);
				try {
					await client.start();
					const models = await client.listModels();
					return {
						models: models.map((model) => ({
							id: model.id,
							displayName: model.displayName,
							ownedBy: model.ownedBy,
							supportsTools: model.supportsTools,
							supportsReasoningEffort: model.supportsReasoningEffort,
							reasoningEffortLevels: model.reasoningEffortLevels,
							supportsImageInput: model.supportsImageInput,
						})),
						selectedModelId: configuredChatModel() || undefined,
					};
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					output.appendLine(
						`[hitchquillSessionsBridge] listModels failed for ${repoRoot}: ${message}`,
					);
					return {
						models: [],
						error: {
							message,
							needsDatabricksSignIn: DATABRICKS_SIGN_IN_ERROR.test(message),
						},
					};
				}
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.SetModel,
			async (modelId: string): Promise<void> => {
				await setConfiguredChatModel(modelId || AUTO_MODEL_ID);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.SignInWithDatabricks,
			async (): Promise<void> => {
				await vscode.commands.executeCommand("hitchquill.signInWithDatabricks");
			},
		),

		// Each of these three also writes through to `draftStore` (a no-op
		// if no regular-window webview chat is bound to this session id) so
		// a mode/effort/permission-mode change made from the Agents
		// window's native picker is visible the next time that same
		// session is opened in a regular window's chat -- see
		// `RepoWorkspaceRegistry#draftStore`'s doc for why writing through
		// `vscode.SecretStorage` is enough for that, without a live push
		// channel between the two windows.
		vscode.commands.registerCommand(
			ExtensionCommand.SetMode,
			(repoRoot: string, sessionId: string, modeId: string): void => {
				repoWorkspaces.setSessionMode(sessionId, modeId);
				void repoWorkspaces.draftStore.updateBySessionIdInWorkspace(
					sessionId,
					repoRoot,
					{
						mode: modeId as DraftChatState["mode"],
					},
				);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.SetEffort,
			(repoRoot: string, sessionId: string, effort: string): void => {
				repoWorkspaces.setSessionEffort(sessionId, effort);
				void repoWorkspaces.draftStore.updateBySessionIdInWorkspace(
					sessionId,
					repoRoot,
					{
						effort: effort as DraftChatState["effort"],
					},
				);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.SetPermissionMode,
			(repoRoot: string, sessionId: string, mode: string): void => {
				repoWorkspaces.setSessionPermissionMode(sessionId, mode);
				void repoWorkspaces.draftStore.updateBySessionIdInWorkspace(
					sessionId,
					repoRoot,
					{
						permissionMode: mode as DraftChatState["permissionMode"],
					},
				);
			},
		),

		// Multitask is gone: a message sent while a run works is always handed
		// to that run. These two stay registered so an Agents window that still
		// calls them keeps working; the setting does nothing.
		vscode.commands.registerCommand(ExtensionCommand.SetMultitask, (): void => {
			// Ignored.
		}),

		vscode.commands.registerCommand(
			ExtensionCommand.GetMultitask,
			(): boolean => false,
		),

		vscode.commands.registerCommand(
			ExtensionCommand.OpenFullChat,
			async (repoRoot: string, sessionId: string): Promise<void> => {
				const bundle = await repoWorkspaces.getOrCreate(repoRoot);
				await bundle.chat.openSession(sessionId);
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.GetContextUsage,
			async (
				repoRoot: string,
				sessionId: string,
			): Promise<IHitchQuillContextUsage | undefined> => {
				try {
					const usage = await pool.get(repoRoot).getContextUsage(sessionId);
					return {
						percent: Math.round(usage.percent),
						willCompact: usage.willCompact,
					};
				} catch {
					return undefined;
				}
			},
		),

		vscode.commands.registerCommand(
			ExtensionCommand.ListCanvases,
			async (repoRoot: string): Promise<IHitchQuillCanvasSummary[]> => {
				const found = await vscode.workspace.findFiles(
					new vscode.RelativePattern(
						vscode.Uri.file(repoRoot),
						"**/*.canvas.{tsx,html,htm}",
					),
					"**/{node_modules,.git,.hitchquill/worktrees}/**",
				);
				return found
					.map((uri) => ({ path: relative(repoRoot, uri.fsPath) }))
					.sort((a, b) => a.path.localeCompare(b.path));
			},
		),
	);

	return vscode.Disposable.from(...disposables);
}
