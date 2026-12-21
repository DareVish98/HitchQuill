import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@hitchquill/protocol";
import * as vscode from "vscode";
import {
	AUTO_MODEL_ID,
	autoModelSelectionEnabled,
	configuredChatModel,
} from "./modelConfiguration";
import type { RepoWorkspaceRegistry } from "./repoWorkspaces";

/**
 * URI scheme used to identify a chat session that lives in some *other*
 * repo's daemon than the one backing the current workspace. The resource
 * shape is `hitchquill-cross-session:///<encoded repo root>/<session id>` -- the
 * repo root is base64url-encoded so arbitrary path characters (including
 * more `/`) survive round-tripping through a single Uri path segment.
 */
const SCHEME = "hitchquill-cross-session";
const CHAT_SESSION_TYPE = "hitchquill-cross-repo";

function encodeRepoRoot(repoRoot: string): string {
	return Buffer.from(repoRoot, "utf8").toString("base64url");
}

function decodeRepoRoot(segment: string): string {
	return Buffer.from(segment, "base64url").toString("utf8");
}

export function makeSessionResource(
	repoRoot: string,
	sessionId: string,
): vscode.Uri {
	return vscode.Uri.from({
		scheme: SCHEME,
		path: `/${encodeRepoRoot(repoRoot)}/${sessionId}`,
	});
}

export function parseSessionResource(
	resource: vscode.Uri,
): { repoRoot: string; sessionId: string } | undefined {
	if (resource.scheme !== SCHEME) return undefined;
	const parts = resource.path.split("/").filter(Boolean);
	if (parts.length !== 2) return undefined;
	try {
		return { repoRoot: decodeRepoRoot(parts[0]), sessionId: parts[1] };
	} catch {
		return undefined;
	}
}

/**
 * Raw shape persisted at `<repo>/.hitchquill/sessions.json` by
 * `apps/agent-daemon/src/session-store.ts`. Read directly (no daemon
 * required) for listing/history; when the store turns out to be the
 * encrypted variant (`format: "hitchquill-encrypted-session-store"`), the
 * caller should fall back to going through a live daemon instead.
 */
type OnDiskSessionStore =
	| {
			format:
				| "hitchquill-encrypted-session-store"
				| "tandem-encrypted-session-store";
			[key: string]: unknown;
	  }
	| { [sessionId: string]: Session };

/**
 * Exported for reuse by `hitchquillSessionsBridge.ts`, which backs the core
 * `HitchQuillSessionsProvider` (`vs/sessions/contrib/providers/hitchquill`) -- the
 * primary Sessions-sidebar list now goes through that provider rather than
 * through this module's `vscode.chat.*` registration (see that file's
 * header for why), but the "which repos have HitchQuill sessions" and "read
 * them without spinning up a daemon" logic is identical, so it isn't
 * duplicated.
 */
export async function readSessionsFile(
	repoRoot: string,
): Promise<Session[] | "encrypted" | undefined> {
	try {
		const raw = await readFile(
			join(repoRoot, ".hitchquill", "sessions.json"),
			"utf8",
		);
		const parsed = JSON.parse(raw) as OnDiskSessionStore;
		if (
			parsed &&
			typeof parsed === "object" &&
			/^(hitchquill|tandem)-encrypted-session-store$/.test(
				String((parsed as { format?: string }).format),
			)
		) {
			return "encrypted";
		}
		return Object.values(parsed as Record<string, Session>).filter(
			(value): value is Session =>
				!!value && typeof value === "object" && typeof value.id === "string",
		);
	} catch {
		// No plain store, but chats kept another way (the per-chat index, or
		// Tandem's not yet copied across): only the folder's daemon reads
		// those, so say so as for a sealed store and the app starts it.
		return hasSessionStore(repoRoot) ? "encrypted" : undefined;
	}
}

/**
 * Candidate repo roots to scan for `.hitchquill` sessions: the editor's own
 * recently-opened-workspace history. `_workbench.getRecentlyOpened` is an
 * internal (but extension-host-callable) command already registered by
 * `vendor/code-oss/src/vs/workbench/browser/actions/workspaceCommands.ts` --
 * no new native/IPC surface is required to reach it.
 */
export async function discoverCandidateRepoRoots(): Promise<string[]> {
	const roots = new Set<string>();
	const activeRoots = new Set<string>();
	const unreadableRoots = new Set<string>();
	try {
		const recentlyOpened = await vscode.commands.executeCommand<{
			workspaces?: Array<{
				folderUri?: vscode.Uri;
				workspace?: { configPath?: vscode.Uri };
			}>;
			files?: unknown[];
		}>("_workbench.getRecentlyOpened");
		for (const entry of recentlyOpened?.workspaces ?? []) {
			const folderUri = entry.folderUri;
			if (folderUri && folderUri.scheme === "file") {
				roots.add(folderUri.fsPath);
			}
			// Multi-root workspace files aren't handled here -- a `.code-workspace`
			// doesn't map 1:1 to a single repo root the daemon can be pinned to,
			// and HitchQuill's per-repo daemon model assumes a single folder anyway.
		}
	} catch {
		// Internal command unavailable (e.g. older host) -- fall back to just
		// the active workspace folder(s), handled by the caller.
	}
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		if (folder.uri.scheme === "file") {
			roots.add(folder.uri.fsPath);
			activeRoots.add(folder.uri.fsPath);
		}
	}
	// The shared daemon registry records repos used outside this window's
	// bounded recent-workspace list. Keep only entries with a session store,
	// so stale registry files never cause arbitrary daemons to be started.
	try {
		// The same registry repoCities reads: a test or a second install that
		// moves HitchQuill's state elsewhere never sees this machine's repos.
		for (const registryDir of registryDirs()) {
			for (const name of await readdir(registryDir).catch(() => [])) {
				if (!name.endsWith(".json") || name.includes(".tmp")) continue;
				try {
					const value = JSON.parse(
						await readFile(join(registryDir, name), "utf8"),
					) as {
						workspace?: unknown;
						startupFailureCode?: unknown;
						startupFailureKeyId?: unknown;
					};
					if (typeof value.workspace !== "string") continue;
					const repoRoot = value.workspace;
					// A marker without a key is from before keys were recorded and may
					// be out of date: that folder is tried again, not written off.
					if (
						value.startupFailureCode === "SESSION_STORE_KEY_MISMATCH" &&
						typeof value.startupFailureKeyId === "string"
					) {
						unreadableRoots.add(repoRoot);
						continue;
					}
					if (hasSessionStore(repoRoot)) roots.add(repoRoot);
				} catch {
					// Ignore one partially-written or stale registry entry.
				}
			}
		}
	} catch {
		// First run: recent workspaces and active folders still provide discovery.
	}
	// Do not repeatedly start daemons for historical stores that the current
	// key cannot decrypt. Keep an actively open folder visible so its recovery
	// error is still actionable; explicit daemon recovery clears the marker.
	// A folder under the system's temporary folders (a test or a scratch run)
	// is not a project: it is listed only while a window has it open.
	return [...roots].filter(
		(repoRoot) =>
			activeRoots.has(repoRoot) ||
			(!isTemporaryFolder(repoRoot) &&
				!unreadableRoots.has(repoRoot) &&
				hasSessionStore(repoRoot)),
	);
}

/** Whether a folder is under the system's temporary folders. */
export function isTemporaryFolder(
	folder: string,
	temp: string = tmpdir(),
): boolean {
	const bases = new Set(
		[temp, "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].flatMap(
			(base) => {
				const trimmed = base.replace(/[\\/]+$/, "");
				// macOS: /var/folders/... is /private/var/folders/...
				return trimmed.startsWith("/var/")
					? [trimmed, `/private${trimmed}`]
					: [trimmed];
			},
		),
	);
	const path = folder.replace(/[\\/]+$/, "");
	return [...bases].some(
		(base) =>
			base &&
			(path === base ||
				path.startsWith(`${base}/`) ||
				path.startsWith(`${base}\\`)),
	);
}

/** The daemon registries that name repositories worked in: HitchQuill's, and
 * Tandem's for people moving from it (its repos are cities too; a repo's
 * daemon copies its Tandem chats across the first time it starts). A test or
 * second install that moves HitchQuill's state elsewhere sees only that. */
export function registryDirs(): string[] {
	const own = join(
		process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
	);
	const tandemHome =
		process.env.TANDEM_STATE_HOME ??
		(process.env.HITCHQUILL_STATE_HOME ? undefined : homedir());
	return tandemHome ? [own, join(tandemHome, ".tandem", "daemon")] : [own];
}

/** Whether a folder keeps chats: HitchQuill's store, or Tandem's not yet
 * copied across. */
export function hasSessionStore(repoRoot: string): boolean {
	return [".hitchquill", ".tandem"].some(
		(folder) =>
			existsSync(join(repoRoot, folder, "sessions.json")) ||
			existsSync(join(repoRoot, folder, "sessions", "index.json")),
	);
}

function toChatSessionItem(
	repoRoot: string,
	session: Session,
): vscode.ChatSessionItem {
	const label = session.title.trim() || "New conversation";
	const item: vscode.ChatSessionItem = {
		resource: makeSessionResource(repoRoot, session.id),
		label,
		description: repoRoot,
		tooltip: new vscode.MarkdownString(
			`**${label}**\n\n${repoRoot}\n\nUpdated ${new Date(session.updatedAt).toLocaleString()}`,
		),
		timing: {
			created: Date.parse(session.createdAt) || Date.now(),
			lastRequestEnded: Date.parse(session.updatedAt) || undefined,
		},
	};
	return item;
}

function messageToTurn(
	message: Session["messages"][number],
	participantId: string,
): vscode.ChatRequestTurn2 | vscode.ChatResponseTurn2 | undefined {
	if (message.role === "user") {
		return new vscode.ChatRequestTurn2(
			message.content,
			undefined,
			[],
			participantId,
			[],
			undefined,
			message.id,
			undefined,
			undefined,
		);
	}
	if (message.role === "assistant") {
		return new vscode.ChatResponseTurn2(
			[new vscode.ChatResponseMarkdownPart(message.content)],
			{},
			participantId,
		);
	}
	// "system"/"tool" messages aren't rendered as their own turns in the
	// native chat history view; they're folded into the surrounding
	// assistant response elsewhere in the product. Skipping them here is a
	// deliberate simplification for this read+continue MVP.
	return undefined;
}

/**
 * Registers the cross-repo "Agents window" session list + content
 * providers. Scoped deliberately small: list sessions from every repo with
 * an on-disk `.hitchquill/sessions.json`, and support opening + continuing them
 * via a per-repo daemon. See crossRepoSessions design notes in the task
 * description for what's explicitly out of scope.
 */
export function registerCrossRepoSessions(
	_extensionContext: vscode.ExtensionContext,
	output: vscode.OutputChannel,
	defaultChatParticipant: vscode.ChatParticipant,
	repoWorkspaces: RepoWorkspaceRegistry,
): vscode.Disposable {
	// Listing (readSessionsFile) never needs a live daemon, so it keeps using
	// its own throwaway pool. Anything that needs to *continue* a session
	// goes through `repoWorkspaces`, whose pool is shared with the rich
	// MultiChatManager UI those sessions get routed into below -- one
	// DaemonClient per repo root either way, never two competing ones.
	const pool = repoWorkspaces.pool;
	const disposables: vscode.Disposable[] = [];

	const controller = vscode.chat.createChatSessionItemController(
		CHAT_SESSION_TYPE,
		async (_token) => {
			const repoRoots = await discoverCandidateRepoRoots();
			const items: vscode.ChatSessionItem[] = [];
			for (const repoRoot of repoRoots) {
				const sessions = await readSessionsFile(repoRoot);
				if (!sessions || sessions === "encrypted") continue;
				for (const session of sessions) {
					items.push(toChatSessionItem(repoRoot, session));
				}
			}
			controller.items.replace(items);
		},
	);
	disposables.push(controller);

	const contentProvider: vscode.ChatSessionContentProvider = {
		async provideChatSessionContent(resource, _token) {
			const parsed = parseSessionResource(resource);
			if (!parsed)
				throw new Error(`Not a HitchQuill cross-repo session: ${resource}`);
			const { repoRoot, sessionId } = parsed;

			let session: Session | undefined;
			const onDisk = await readSessionsFile(repoRoot);
			if (onDisk && onDisk !== "encrypted") {
				session = onDisk.find((candidate) => candidate.id === sessionId);
			}
			if (!session) {
				// Either an encrypted store, or the session moved since the list
				// was built -- fall back to a live per-repo daemon.
				const client = pool.get(repoRoot);
				await client.start();
				session = await client.getSession(sessionId);
			}
			if (!session)
				throw new Error(`Session ${sessionId} not found in ${repoRoot}`);

			// Redirect the *real* experience for this session into
			// MultiChatManager's rich webview (tiles, canvas, sub-agent runs,
			// diffs, terminal) rather than leaving it to the generic native
			// chat transcript below, which only ever renders plain markdown
			// turns. This mounts `repoRoot` as an additional workspace folder
			// (additive -- see ensureRepoFolderMounted) the first time a
			// session from it is opened, then opens/focuses that repo's own
			// MultiChatManager panel on the same session.
			//
			// Simplification: continuing the conversation by typing into
			// *this* native transcript (the `requestHandler` below) still
			// goes straight to the daemon rather than being forwarded through
			// the just-opened MultiChatManager panel's own input -- wiring a
			// prompt submitted here into ChatView's tile UI as if the user
			// had typed it there is real follow-up work. Because both paths
			// share the same on-disk session/daemon, a message sent from
			// either place is visible from the other next time it's opened.
			void repoWorkspaces
				.getOrCreate(repoRoot)
				.then((bundle) => bundle.chat.openSession(sessionId))
				.catch((error) => {
					output.appendLine(
						`[crossRepoSessions] failed to open MultiChatManager panel for ${repoRoot}: ${String(error)}`,
					);
				});

			const history = session.messages
				.map((message: Session["messages"][number]) =>
					messageToTurn(message, defaultChatParticipant.id),
				)
				.filter(
					(
						turn:
							| vscode.ChatRequestTurn2
							| vscode.ChatResponseTurn2
							| undefined,
					): turn is vscode.ChatRequestTurn2 | vscode.ChatResponseTurn2 =>
						!!turn,
				);

			return {
				title: session.title || undefined,
				history,
				requestHandler: async (request, _context, responseStream, token) => {
					const client = pool.get(repoRoot);
					await client.start();
					await new Promise<void>((resolveRequest, rejectRequest) => {
						let settled = false;
						const finish = (error?: Error) => {
							if (settled) return;
							settled = true;
							updateListener.dispose();
							cancelListener.dispose();
							error ? rejectRequest(error) : resolveRequest();
						};
						const updateListener = client.onUpdate(
							(updatedSessionId, _runId, event) => {
								if (updatedSessionId !== sessionId) return;
								if (event.type === "text") responseStream.markdown(event.text);
								else if (event.type === "error")
									finish(new Error(event.message));
								else if (event.type === "done") finish();
							},
						);
						const cancelListener = token.onCancellationRequested(() => {
							void client.cancel(sessionId).finally(() => finish());
						});
						void client
							.prompt(sessionId, request.prompt, [])
							.catch((error) =>
								finish(
									error instanceof Error ? error : new Error(String(error)),
								),
							);
					});
				},
			};
		},
		// Best-effort model-picker parity: replaces the Agents window's
		// generic Copilot sign-in UI with HitchQuill's own configured model,
		// sourced the same way `chat.ts`'s composer dropdown is (see
		// modelConfiguration.ts). Necessarily a simplification -- there's no
		// per-repo hook here (the deprecated, call-once
		// `provideChatSessionProviderOptions` API reports one snapshot for
		// the whole provider), unlike the rich MultiChatManager panel's own
		// live, per-repo model picker.
		async provideChatSessionProviderOptions() {
			const auto = autoModelSelectionEnabled();
			const current = configuredChatModel();
			const items: vscode.ChatSessionProviderOptionItem[] = [
				{
					id: AUTO_MODEL_ID,
					name: "Auto (route by task and language)",
					default: auto,
				},
				...(current && current !== AUTO_MODEL_ID
					? [{ id: current, name: current, default: !auto }]
					: []),
			];
			return {
				optionGroups: [
					{
						id: "models",
						name: "Models",
						items,
						selected: items.find((item) => item.default) ?? items[0],
					},
				],
			};
		},
	};

	disposables.push(
		vscode.chat.registerChatSessionContentProvider(
			SCHEME,
			contentProvider,
			defaultChatParticipant,
			{ supportsInterruptions: false },
		),
	);

	return vscode.Disposable.from(...disposables);
}
