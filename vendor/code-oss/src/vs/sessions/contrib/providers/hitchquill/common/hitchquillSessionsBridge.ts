/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Command-based bridge surface between core's {@link HitchQuillSessionsProvider}
 * (`vs/sessions`, cannot import extension TypeScript) and the HitchQuill Code
 * extension host, which owns the actual per-repo daemon connections
 * (`apps/hitchquill-code/extension/src/rpc.ts`, `repoWorkspaces.ts`).
 *
 * Both directions go over the *same* shared command registry that already
 * bridges `_workbench.getRecentlyOpened` (core → extension host, used by
 * `crossRepoSessions.ts`) and countless `vscode.commands.registerCommand`
 * contributions (extension → core, whenever a workbench command invokes
 * one). Core registers a handful of commands via `CommandsRegistry` that the
 * extension calls for "push" notifications (session list changed, a
 * streaming update arrived); the extension registers commands via
 * `vscode.commands.registerCommand` that core calls via `ICommandService`
 * for "pull" operations (list, get history, send a request). No new IPC
 * channel or extension-host protocol surface is introduced — see
 * `HITCHQUILL_SESSIONS_PROVIDER.md` for why this was chosen over the
 * `IExtHostContext`/`MainThread*` proxy pattern used for built-in features.
 */

/** Extension → core (core-registered, called by the extension). */
export const enum HitchQuillSessionsBridgeCoreCommand {
	/**
	 * Called whenever the extension's view of a repo's session list changes
	 * (new/renamed/deleted session, or the underlying `.hitchquill/sessions.json`
	 * changed on disk). Args: `[repoRoot: string]`. Core re-fetches via
	 * {@link HitchQuillSessionsBridgeExtensionCommand.List} rather than the
	 * extension pushing the full payload, so there is one shape for "list
	 * changed" regardless of what triggered it.
	 */
	NotifySessionsChanged = 'hitchquill.sessions.internal.notifySessionsChanged',
	/**
	 * Called for every {@link IHitchQuillSessionUpdateEvent} the daemon emits for
	 * an in-flight `sendRequest`. Args: `[repoRoot: string, sessionId: string,
	 * event: IHitchQuillSessionUpdateEvent]`.
	 */
	PushUpdate = 'hitchquill.sessions.internal.pushUpdate',
}

/** Core → extension (extension-registered, called by core). */
export const enum HitchQuillSessionsBridgeExtensionCommand {
	/** `(repoRoot: string) => Promise<IHitchQuillSessionSummary[]>` */
	List = 'hitchquill.sessions.internal.list',
	/** `(repoRoot: string, sessionId: string) => Promise<IHitchQuillSessionMessage[] | undefined>` */
	GetHistory = 'hitchquill.sessions.internal.getHistory',
	/**
	 * Discover repo roots with a `.hitchquill` directory from recently-opened
	 * workspaces (mirrors `crossRepoSessions.ts#discoverCandidateRepoRoots`).
	 * `() => Promise<IHitchQuillRepoCandidate[]>`
	 */
	DiscoverRepos = 'hitchquill.sessions.internal.discoverRepos',
	/**
	 * Creates a new (empty, untitled) session in the given repo's daemon.
	 * `(repoRoot: string) => Promise<string>` (the new session id)
	 */
	CreateSession = 'hitchquill.sessions.internal.createSession',
	/**
	 * Sends a prompt to a session. Resolves once the turn completes (success
	 * or failure); incremental text arrives via
	 * {@link HitchQuillSessionsBridgeCoreCommand.PushUpdate} in the meantime.
	 * `(repoRoot: string, sessionId: string, prompt: string) => Promise<{ ok: true } | { ok: false; error: string }>`
	 */
	SendRequest = 'hitchquill.sessions.internal.sendRequest',
	/** `(repoRoot: string, sessionId: string) => Promise<void>` */
	CancelRequest = 'hitchquill.sessions.internal.cancelRequest',
	/** `(repoRoot: string, sessionId: string) => Promise<void>` */
	DeleteSession = 'hitchquill.sessions.internal.deleteSession',
	/** `(repoRoot: string, sessionId: string, title: string) => Promise<void>` */
	RenameSession = 'hitchquill.sessions.internal.renameSession',
	/**
	 * Current git branch for a repo root, for the New Session workspace
	 * summary. `(repoRoot: string) => Promise<string | undefined>`
	 */
	GetCurrentBranch = 'hitchquill.sessions.internal.getCurrentBranch',
	/**
	 * Tells the extension host which real `IChatModel` resource (see
	 * `HitchQuillSession#chatResource` in `../browser/hitchquillSessionsProvider.ts`)
	 * backs a given daemon session, so `nativeChat.ts`'s chat participant
	 * handler can later resolve a request sent to that resource back to the
	 * right per-repo daemon and the right existing daemon session id to
	 * continue. Called once, right after the provider creates (or restores)
	 * a session's backing chat model.
	 * `(repoRoot: string, sessionId: string, chatResourceUri: string) => void`
	 */
	RegisterChatResource = 'hitchquill.sessions.internal.registerChatResource',
	/**
	 * The repo's available models, from the same `daemon.listModels()` RPC
	 * the regular HitchQuill Code window's own model picker uses (see
	 * `apps/hitchquill-code/extension/src/chat.ts`'s `requestModels` handler and
	 * `rpc.ts`'s `DaemonClient#listModels`) -- rather than core inventing a
	 * separate source of truth for what the daemon can actually serve.
	 * `(repoRoot: string) => Promise<IHitchQuillModelListResult>`
	 */
	ListModels = 'hitchquill.sessions.internal.listModels',
	/**
	 * Writes the user's chosen model back to the same setting
	 * (`hitchquill.model`/`hitchquill.modelSelection`, via `modelConfiguration.ts`)
	 * the regular window's own picker writes, so a model picked from either
	 * window applies to both. `(modelId: string) => Promise<void>`
	 */
	SetModel = 'hitchquill.sessions.internal.setModel',
	/**
	 * Runs the same flow as the command palette's "HitchQuill: Sign in with
	 * Databricks" (`DatabricksSignInHandler#authenticateWithDatabricks`) --
	 * exposed so core can offer it as a follow-up to a
	 * {@link IHitchQuillModelListResult.error}'s `needsDatabricksSignIn`, the
	 * same as the regular window's own model list surfacing that error
	 * textually and pointing the user at that command. `() => Promise<void>`
	 */
	SignInWithDatabricks = 'hitchquill.sessions.internal.signInWithDatabricks',
	/**
	 * Lists every `*.canvas.tsx` file anywhere in a repo -- canvases are
	 * plain files under the workspace root (see `packages/core/src/media.ts`'s
	 * `saveCanvas`/`updateCanvas`, which just write them there directly), not
	 * tracked in any daemon-side registry, so this is a workspace file search,
	 * not a daemon RPC. Backs `hitchquillCanvasesAction.ts`'s "Canvases" sidebar
	 * item. `(repoRoot: string) => Promise<IHitchQuillCanvasSummary[]>`
	 */
	ListCanvases = 'hitchquill.sessions.internal.listCanvases',
	/**
	 * Persists the mode (Ask/Plan/Agent/Debug) a specific daemon session
	 * should use for its next prompt. Unlike `SetModel` this is per-session,
	 * not a single global setting -- `nativeChat.ts`'s participant handler
	 * looks it up by `daemonSessionId` when it builds the actual request
	 * (`vscode.ChatRequest` has no channel of its own for this, unlike
	 * `request.model`). `(repoRoot: string, sessionId: string, modeId: string) => Promise<void>`
	 */
	SetMode = 'hitchquill.sessions.internal.setMode',
	/**
	 * Persists the reasoning-effort level ("none"/"low"/"medium"/"high") a
	 * specific daemon session should use for its next prompt -- same
	 * per-session storage shape as {@link SetMode}.
	 * `(repoRoot: string, sessionId: string, effort: string) => Promise<void>`
	 */
	SetEffort = 'hitchquill.sessions.internal.setEffort',
	/**
	 * The daemon's own context-usage figure for a session (`context/limits/get`,
	 * already computed by `resolveContextLimits`/`contextUsage` in
	 * `apps/agent-daemon/src/context-limits.ts` -- the same one the regular
	 * window's context-usage meter reads), so the Agents window's context
	 * indicator (`hitchquillContextUsageIndicator.ts`) reflects the real state
	 * instead of inventing its own estimate.
	 * `(repoRoot: string, sessionId: string) => Promise<IHitchQuillContextUsage | undefined>`
	 */
	GetContextUsage = 'hitchquill.sessions.internal.getContextUsage',
	/**
	 * Persists the permission mode ("auto"/"acceptEdits"/"bypass") a
	 * specific daemon session should use for its next prompt -- same
	 * per-session storage shape as {@link SetMode}/{@link SetEffort}.
	 * `(repoRoot: string, sessionId: string, mode: string) => Promise<void>`
	 */
	SetPermissionMode = 'hitchquill.sessions.internal.setPermissionMode',
	SetMultitask = 'hitchquill.sessions.internal.setMultitask',
	GetMultitask = 'hitchquill.sessions.internal.getMultitask',
	OpenFullChat = 'hitchquill.sessions.internal.openFullChat',
}

export interface IHitchQuillContextUsage {
	readonly percent: number;
	readonly willCompact: boolean;
}

export interface IHitchQuillCanvasSummary {
	/** Repo-relative path, as passed to `hitchquill.openCanvas`. */
	readonly path: string;
}

export interface IHitchQuillModelSummary {
	readonly id: string;
	readonly displayName?: string;
	readonly ownedBy?: string;
	readonly supportsTools?: boolean;
	readonly supportsReasoningEffort?: boolean;
	readonly reasoningEffortLevels?: readonly string[];
	readonly supportsImageInput?: boolean;
}

export interface IHitchQuillModelListResult {
	readonly models: readonly IHitchQuillModelSummary[];
	/** The repo's currently-configured model id, if any (may not appear in {@link models} if it's stale/unavailable). */
	readonly selectedModelId?: string;
	/** Set when discovery failed, e.g. because Databricks auth expired. */
	readonly error?: {
		readonly message: string;
		readonly needsDatabricksSignIn: boolean;
	};
}

export interface IHitchQuillRepoCandidate {
	readonly repoRoot: string;
}

export interface IHitchQuillSessionSummary {
	readonly id: string;
	readonly title: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly isRunning: boolean;
}

/**
 * Mirrors the shape of the daemon's real `Message.toolRequest`
 * (`packages/protocol/src/index.ts`) closely enough to drive structured
 * response-part rendering in {@link HitchQuillSessionsProvider}, without this
 * core-side file importing the extension-only `@hitchquill/protocol` package.
 */
export interface IHitchQuillSessionToolRequest {
	readonly id: string;
	readonly tool:
	| 'readFile' | 'writeFile' | 'applyPatch' | 'searchReplace' | 'editBatch'
	| 'run' | 'task' | 'taskOutput' | 'chatTask' | 'mcpTool' | 'createCanvas' | 'updateCanvas' | 'publishArtifact'
	| 'semanticSearch' | 'listDir' | 'grepSearch' | 'historySearch' | 'askUser'
	| 'updatePlan' | 'proposePlan';
	readonly arguments: Record<string, unknown>;
}

export interface IHitchQuillSessionMessage {
	readonly id: string;
	readonly role: 'user' | 'assistant' | 'system' | 'tool';
	readonly content: string;
	readonly createdAt: string;
	/**
	 * Present on a `tool`-role message (the result of a tool call) and on the
	 * `assistant`-role message that requested it (via {@link toolRequest}'s
	 * own `id`) -- correlating the two is how {@link HitchQuillSessionsProvider}
	 * knows a tool call's outcome (success/failure, output text) when
	 * rendering it as a structured response part.
	 */
	readonly toolCallId?: string;
	/** The daemon run this message was produced during, if any. */
	readonly runId?: string;
	/** Set on the `assistant`-role message that requested a tool call. */
	readonly toolRequest?: IHitchQuillSessionToolRequest;
	/** Free-form metadata (e.g. `{ failed: true }` on a tool-result message). */
	readonly metadata?: Record<string, unknown>;
}

export type IHitchQuillSessionUpdateEvent =
	| { readonly type: 'started' }
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'error'; readonly message: string; readonly cancelled?: boolean }
	/** `usage` mirrors the daemon's own per-turn token counts (`AgentEvent`'s `done` variant, `packages/protocol/src/index.ts`) -- not always present (e.g. a cached/instant response). */
	| { readonly type: 'done'; readonly usage?: { readonly inputTokens: number; readonly outputTokens: number } };
