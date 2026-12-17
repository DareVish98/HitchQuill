# HitchQuillSessionsProvider — HitchQuill Daemon-Backed Sessions

**File:** `src/vs/sessions/contrib/providers/hitchquill/browser/hitchquillSessionsProvider.ts`

Registered with ID `'hitchquill'`. Backs the Agents window's primary Sessions sidebar and New Session harness picker with HitchQuill's own per-repo daemon, reached through the HitchQuill Code extension host via a command bridge (`common/hitchquillSessionsBridge.ts`, mirrored on the extension side by `apps/hitchquill-code/extension/src/hitchquillSessionsBridge.ts`).

## Why this exists

Prior work (`apps/hitchquill-code/extension/src/crossRepoSessions.ts`) registered `vscode.chat.registerChatSessionItemProvider` / `registerChatSessionContentProvider` — a largely-deprecated *extension* API. That is not what drives the Sessions sidebar or the New Session harness dropdown; those are driven by the internal-only `ISessionsProvider` interface (`services/sessions/common/sessionsProvider.ts`), registered via `ISessionsProvidersService.registerProvider()`. This provider is the correct integration point. `crossRepoSessions.ts` is left registered (harmless) rather than removed; see its own updated header comment.

## Bridging core ↔ extension host

Core code under `vs/sessions` cannot import the extension's TypeScript. The bridge is a small, explicit set of command ids (declared once in `common/hitchquillSessionsBridge.ts`, duplicated as string literals on the extension side since the two are separate TypeScript projects):

- **Extension-registered, core-called** (pull): `list`, `getHistory`, `discoverRepos`, `createSession`, `sendRequest`, `cancelRequest`, `deleteSession`, `renameSession`, `getCurrentBranch`. Core calls these via `ICommandService.executeCommand`.
- **Core-registered, extension-called** (push): `notifySessionsChanged`, `pushUpdate`. The extension calls these via `vscode.commands.executeCommand` whenever the daemon's `onUpdate` stream produces an event for a session, or the on-disk session store changes.

This is the same generic mechanism VS Code already uses for cross-boundary command invocation in both directions (`_workbench.getRecentlyOpened`, called by `crossRepoSessions.ts`, is a core-registered internal command invoked from the extension host the same way). It was chosen over an `IExtHostContext`/`MainThread*`-style RPC proxy (the pattern used for built-in, shipped-with-core integrations like `MainThreadLanguageModels`) because that requires extending `vs/workbench/api/common/extHost.protocol.ts`, a much larger and more invasive surface for a single product's bridge. It was chosen over a raw IPC channel (the pattern `windowsMainService.ts`'s `vscode:selectAgentsFolder` uses) because that message only travels main → renderer, not renderer (core) ↔ extension host.

Repo discovery reuses `crossRepoSessions.ts#discoverCandidateRepoRoots` and `#readSessionsFile` (both now exported) rather than duplicating the recently-opened-workspaces scan and the on-disk `.hitchquill/sessions.json` parsing.

## Simplifications (MVP)

- **Single chat per session.** No primary/child hierarchy, no `changesets`, no fork support. `LocalChatSessionsProvider`'s multi-chat grouping was not carried over.
- **No local persistence.** The daemon's own `.hitchquill/sessions.json` is the source of truth; this provider only caches what it last fetched via `list`/`pushUpdate`.
- **No model picker parity.** HitchQuill's configured model lives in the extension's own settings (`modelConfiguration.ts`), not core's `ILanguageModelsService` registry. `getModelsSnapshot`/`getModelPickerOptions` report no models and no picker affordances; the extension's configured model (Auto or explicit) is what the daemon actually uses.
- **Branch, not worktree.** `resolveWorkspace` + `_applyCurrentBranch` show the repo's *current* checked-out branch on the session's workspace summary (via the `getCurrentBranch` bridge command). There is no worktree creation or base-branch picker — the parity target for that is `baseAgentHostSessionsProvider`'s `SessionConfigKey.Branch` UX. `HitchQuillSessionType.supportsWorktreeConfiguration` is `false`.
- **Known gap — transcript rendering.** `applyUpdate` only updates session *metadata* (status/updatedAt/lastTurnEnd) from streamed daemon events; it does not accumulate or expose message text anywhere on `ISession`/`IChat`, which are metadata interfaces, not transcript storage. `LocalChatSessionsProvider` gets transcript rendering for free by delegating to `IChatService`/`IChatModel`; the agent-host provider has its own protocol-level transcript. Making an opened HitchQuill session actually render its streaming conversation needs one of: (a) a `chatSessionType` bridge from `HitchQuillSessionType` into `IChatService` plus a registered chat participant (the general pattern), or (b) a dedicated HitchQuill transcript view reading through the bridge's `getHistory`/`pushUpdate` commands directly. This is the most important concrete follow-up — list/create/rename/delete/status all work end-to-end without it, but "open a session and read what was said" does not yet.

## Hiding the built-in Copilot/Claude/Codex harnesses

See `product.hideBuiltInAgentHostSessionTypes` (`vs/base/common/product.ts`) and its check in `contrib/providers/agentHost/browser/localAgentHost.contribution.ts`. It stops `LocalAgentHostSessionsProvider` (which contributes the Copilot/Claude/Codex session types agent-host detects on `PATH`) from registering at all when set, without touching `chat.agentHost.enabled` (used by other agent-host consumers, e.g. the regular workbench chat sidebar's `AgentHostContribution`, registered separately and unaffected) or un-bundling `extensions/copilot` (which also backs the regular chat sidebar and would have a much larger blast radius).
