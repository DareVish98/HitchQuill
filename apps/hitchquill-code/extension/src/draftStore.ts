import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as nodePath from "node:path";
import type {
	ContextAttachment,
	ImageAttachment,
	ReasoningEffort,
} from "@hitchquill/protocol";
import type * as vscode from "vscode";

export type DraftChatMode = "Ask" | "Plan" | "Agent" | "Debug";

export type DraftMessage = {
	id: string;
	role: "user" | "assistant" | "error" | "notice";
	text: string;
	createdAt: string;
	/** The prompt was refused before a resumable daemon run was created. */
	dispatchFailed?: boolean;
	/** The refused prompt associated with a local dispatch error. */
	dispatchMessageId?: string;
	/** Images retained for a prompt that has not yet reached daemon history. */
	images?: ImageAttachment[];
	/** A cloud task's line in the transcript (what was asked, that it started,
	 * how it ended). The daemon's session has no such lines, so a reopened chat
	 * puts these back from here. */
	cloud?: boolean;
	/** An orchestration a plan became: which run's plan, and what it started.
	 * A reopened chat draws its card in that run's turn from this, instead of
	 * a line of text wherever the clock puts it. */
	orchestration?: {
		runId: string;
		folderId: string;
		title: string;
		steps: number;
	};
};

export type DraftChatState = {
	id: string;
	sessionId?: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	model: string;
	/** This chat picked Auto (route by task): its own choice, not a global one. */
	autoModel?: boolean;
	effort?: ReasoningEffort;
	profile: string;
	mode: DraftChatMode;
	composer: string;
	history: DraftMessage[];
	context: ContextAttachment[];
	open: boolean;
	pinned: boolean;
	viewColumn?: number;
	forkedFromDraftId?: string;
	workspaceSelected: boolean;
	/** Links of the merge requests this chat raised or worked on, so the Review
	 * panel lists them again after a restart without re-reading the transcript
	 * (whose older part is archived). */
	mergeRequestUrls?: string[];
	/** Merge requests taken off the Changes tab by hand; they are not listed
	 * again when the transcript, a branch lookup or an orchestration finds them. */
	dismissedMergeRequestUrls?: string[];
	/** Orchestration status lines put away above the box: folder id to the line
	 * they showed, so they stay away after a reopen until the line changes. */
	dismissedOrchestrationPins?: Record<string, string>;
	/** Chats whose "Made for you" files this fork also shows, so a fork carries
	 * the pages, images and files its source made (each file has one owner). */
	madeForYouFrom?: string[];
	/** Jira tickets the chat works on or made. */
	jiraTickets?: Array<{ key: string; url?: string }>;
	/** Workspace-relative path to this chat's saved Plan-mode markdown, once one exists. */
	planFilePath?: string;
	/** Opt-in, off by default: when true, a follow-up sent while a turn is
	 * active may be spawned as a parallel background task instead of always
	 * being queued to run after the active turn finishes. */
	multitaskEnabled?: boolean;
	/** This chat's own spend limit in US dollars; 0 turns the limit off for
	 * it, and undefined follows `hitchquill.cost.chatBudgetUsd`. */
	chatBudgetUsd?: number;
	/** This chat's prompt-cache lifetime (developer edition): HitchQuill picks
	 * ("auto", or unset), or always the 5-minute or the 1-hour one. */
	cacheTtl?: "auto" | "5m" | "1h";
	/** Per-chat approval posture. The four canonical choices share one model
	 * across edits, commands, child runs, MCP, browser actions, and
	 * integrations. Older picker values remain readable for migration. */
	permissionMode?:
		| "review"
		| "sandbox"
		| "allowlist"
		| "unrestricted"
		| "auto"
		| "allowAll"
		| "autopilot"
		| "acceptEdits"
		| "bypass";
	/** Absolute path of the workspace folder this chat was created in.
	 * Undefined on drafts persisted before this field existed — list()
	 * lazily stamps those with whichever workspace next reads them, so an
	 * old chat settles into one workspace's sidebar rather than either
	 * disappearing everywhere or continuing to leak into every workspace
	 * indefinitely. */
	workspaceRoot?: string;
	/** Git worktree used by this chat's recent tool activity. Kept separate from
	 * workspaceRoot, which owns the chat and its daemon connection. */
	activeWorktreeRoot?: string;
	/** Rolling, LLM-maintained plain-text summary of this chat's key points,
	 * decisions, and current state — updated after each turn. Used as a
	 * cheap substitute for the raw transcript when this chat is attached as
	 * context elsewhere, and reused to skip compaction's provider-summary call. */
	summary?: string;
	/** ISO timestamp of the last message that fed `summary`, used to find
	 * new messages to fold in next time and to judge compaction coverage. */
	summaryUpdatedAt?: string;
};

export type TileNode =
	| { type: "leaf"; id: string }
	| {
			type: "split";
			dir: "row" | "col";
			sizes: number[];
			children: TileNode[];
	  };

function removeTile(
	node: TileNode | undefined,
	id: string,
): TileNode | undefined {
	if (!node) return undefined;
	if (node.type === "leaf") return node.id === id ? undefined : node;
	const children = node.children
		.map((child) => removeTile(child, id))
		.filter((child): child is TileNode => Boolean(child));
	if (children.length === 0) return undefined;
	if (children.length === 1) return children[0];
	return { ...node, children, sizes: children.map(() => 1 / children.length) };
}

export type WorkspaceLayoutPreset = {
	id: string;
	name: string;
	draftIds: string[];
	tile?: TileNode;
};

type SavedWorkspaceState = {
	draftIds: string[];
	layout: "auto" | "two" | "grid" | "list";
	maximizedId?: string;
	focusedId?: string;
	tile?: TileNode;
	presets?: WorkspaceLayoutPreset[];
	aliases?: Record<string, string>;
};

type DraftSecretDocument = {
	version: 1;
	drafts: DraftChatState[];
	closedIds: string[];
	/** Chats deleted in any window (most recent last, capped): without them a
	 * window that still holds a deleted chat would write it back. */
	deletedIds?: string[];
	/** Legacy single-project state, retained for migration. */
	workspace?: SavedWorkspaceState;
	/** Layouts are scoped to a repository instead of leaking across windows. */
	workspaces?: Record<string, SavedWorkspaceState>;
};

const secretKey = "hitchquill.localDraftChats.v1";

/** How many deleted chat ids the document remembers. */
const DELETED_IDS_KEPT = 500;

/** Where every window keeps the drafts: next to the extension's other state. */
export function draftChatsFile(context: {
	globalStorageUri: { fsPath: string };
}): string {
	return nodePath.join(context.globalStorageUri.fsPath, "draft-chats.json");
}

export class DraftChatStore {
	private document: DraftSecretDocument = {
		version: 1,
		drafts: [],
		closedIds: [],
	};
	private readonly loaded: Promise<void>;
	private writes: Promise<void> = Promise.resolve();
	/** Chats this window took off the closed list (reopened, or deleted): the
	 * list another window wrote must not put them back. */
	private readonly closedRemoved = new Set<string>();
	/** Stored drafts this build could not read (corrupt, or a newer
	 * version). Kept aside before the first write replaces them. */
	private unreadable?: string;

	private get workspaceKey(): string {
		return this.workspaceRoot ?? "__untitled__";
	}

	/**
	 * `file` is where the document lives. Without it (tests) it stays in the
	 * secret store, as it used to. Reading the secret store at every start made
	 * macOS ask for the keychain password after each update, since each build
	 * is signed differently; drafts are not secrets, chats are plain files too.
	 * The file is read fresh every time, so windows still see each other's writes.
	 */
	constructor(
		private readonly secrets: vscode.SecretStorage,
		private readonly workspaceRoot: string | undefined,
		private readonly file?: string,
	) {
		this.loaded = this.load();
	}

	private async readDocument(): Promise<string | undefined> {
		if (!this.file) return this.secrets.get(secretKey);
		try {
			return await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		// First start with this file: take over what an earlier build kept in the
		// secret store (one keychain read, once), then never look there again.
		let legacy: string | undefined;
		try {
			legacy = await this.secrets.get(secretKey);
		} catch {
			// The keychain said no (or failed): start empty for now but leave the
			// file unwritten, so the next start tries again instead of losing them.
			return undefined;
		}
		await this.writeDocument(
			legacy ?? JSON.stringify({ version: 1, drafts: [], closedIds: [] }),
		);
		if (legacy)
			await Promise.resolve(this.secrets.delete(secretKey)).catch(() => {});
		return legacy;
	}

	private async writeDocument(serialized: string): Promise<void> {
		if (!this.file) return this.secrets.store(secretKey, serialized);
		await mkdir(nodePath.dirname(this.file), { recursive: true });
		// Unique per write: two stores in one process (several projects in a
		// window) write at the same time, and a shared name made one's rename
		// fail because the other had already moved the file.
		const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, serialized, { mode: 0o600 });
		await rename(temporary, this.file);
	}

	private async keepAside(serialized: string): Promise<void> {
		if (!this.file)
			return this.secrets.store(`${secretKey}.unreadable`, serialized);
		await writeFile(`${this.file}.unreadable`, serialized, { mode: 0o600 });
	}

	async list(): Promise<DraftChatState[]> {
		await this.loaded;
		// Secret storage is shared across every workspace on the machine (it's
		// scoped to the extension, not the workspace), so without this filter
		// every repo's chats showed up in every other repo's sidebar. A draft
		// with no workspaceRoot predates this field — settle it into whichever
		// workspace reads it first instead of leaving it permanently
		// cross-workspace or invisible everywhere.
		let migrated = false;
		for (const draft of this.document.drafts) {
			if (draft.workspaceRoot === undefined && this.workspaceRoot) {
				draft.workspaceRoot = this.workspaceRoot;
				migrated = true;
			}
		}
		if (migrated) await this.persist();
		return structuredClone(
			this.document.drafts.filter(
				(draft) => draft.workspaceRoot === this.workspaceRoot,
			),
		);
	}

	async get(id: string): Promise<DraftChatState | undefined> {
		await this.loaded;
		const draft = this.document.drafts.find(
			(item) => item.id === id && item.workspaceRoot === this.workspaceRoot,
		);
		return draft ? structuredClone(draft) : undefined;
	}

	/**
	 * Looks up a draft by its bound daemon session id rather than its own
	 * draft id -- used to bridge mode/effort/permission-mode between a
	 * regular window's webview chat and the Agents window's native picker
	 * for the *same* daemon session (see `hitchquillSessionsBridge.ts`'s
	 * `SetMode`/`SetEffort`/`SetPermissionMode` handlers), since the native
	 * picker only ever knows the daemon session id, never the draft id.
	 */
	async findBySessionId(
		sessionId: string,
	): Promise<DraftChatState | undefined> {
		return this.findBySessionIdInWorkspace(sessionId, this.workspaceRoot);
	}

	/** The Agents window owns a workspace-less store; bridge lookups must explicitly scope the repository. */
	async findBySessionIdInWorkspace(
		sessionId: string,
		workspaceRoot: string | undefined,
	): Promise<DraftChatState | undefined> {
		await this.loaded;
		// The Agents window has its own long-lived store instance. Reload shared
		// SecretStorage so chats created in another repository/window appear here.
		await this.writes;
		await this.load();
		const draft = this.document.drafts.find(
			(item) =>
				item.sessionId === sessionId && item.workspaceRoot === workspaceRoot,
		);
		return draft ? structuredClone(draft) : undefined;
	}

	/** {@link update}, but resolving the draft by its bound session id (see {@link findBySessionId}) -- a no-op if no draft is bound to that session yet. */
	async updateBySessionId(
		sessionId: string,
		patch: Partial<Omit<DraftChatState, "id" | "createdAt">>,
	): Promise<DraftChatState | undefined> {
		return this.updateBySessionIdInWorkspace(
			sessionId,
			this.workspaceRoot,
			patch,
		);
	}

	async updateBySessionIdInWorkspace(
		sessionId: string,
		workspaceRoot: string | undefined,
		patch: Partial<Omit<DraftChatState, "id" | "createdAt">>,
	): Promise<DraftChatState | undefined> {
		const draft = await this.findBySessionIdInWorkspace(
			sessionId,
			workspaceRoot,
		);
		if (!draft) return undefined;
		const index = this.document.drafts.findIndex(
			(item) => item.id === draft.id && item.workspaceRoot === workspaceRoot,
		);
		if (index < 0) return undefined;
		const current = this.document.drafts[index];
		const updated = {
			...current,
			...structuredClone(patch),
			id: current.id,
			createdAt: current.createdAt,
			workspaceRoot: current.workspaceRoot,
			updatedAt: new Date().toISOString(),
		};
		this.document.drafts[index] = updated;
		await this.persist();
		return structuredClone(updated);
	}

	async create(
		defaults: Pick<DraftChatState, "model" | "profile"> &
			Partial<
				Pick<
					DraftChatState,
					| "title"
					| "mode"
					| "composer"
					| "history"
					| "context"
					| "viewColumn"
					| "forkedFromDraftId"
					| "workspaceSelected"
					| "effort"
					| "permissionMode"
					| "sessionId"
				>
			> & {
				/** The id to give it, for a draft that stands for a chat that exists. */
				id?: string;
			} = { model: "", profile: "local" },
	): Promise<DraftChatState> {
		await this.loaded;
		const now = new Date().toISOString();
		const draft: DraftChatState = {
			id: defaults.id ?? randomUUID(),
			...(defaults.sessionId ? { sessionId: defaults.sessionId } : {}),
			title: defaults.title?.trim() || "New HitchQuill chat",
			createdAt: now,
			updatedAt: now,
			model: defaults.model,
			effort: defaults.effort,
			permissionMode: defaults.permissionMode,
			profile: defaults.profile,
			mode: defaults.mode ?? "Agent",
			composer: defaults.composer ?? "",
			history: structuredClone(defaults.history ?? []),
			context: structuredClone(defaults.context ?? []),
			open: true,
			pinned: false,
			viewColumn: defaults.viewColumn,
			forkedFromDraftId: defaults.forkedFromDraftId,
			workspaceSelected: defaults.workspaceSelected ?? true,
			workspaceRoot: this.workspaceRoot,
		};
		this.document.drafts.push(draft);
		await this.persist();
		return structuredClone(draft);
	}

	async ensure(
		id: string,
		defaults: Pick<DraftChatState, "model" | "profile"> & {
			sessionId?: string;
			viewColumn?: number;
			permissionMode?: DraftChatState["permissionMode"];
		},
	): Promise<DraftChatState> {
		const existing = await this.get(id);
		if (existing) return existing;
		// Made with its own id and session in one write. Making it under a random
		// id first and renaming it left that first copy in storage: the next
		// save merges stored drafts back in, so every chat opened this way left
		// an empty "New chat" in the list.
		return this.create({
			id,
			sessionId: defaults.sessionId,
			model: defaults.model,
			profile: defaults.profile,
			viewColumn: defaults.viewColumn,
			permissionMode: defaults.permissionMode,
		});
	}

	async update(
		id: string,
		patch:
			| Partial<Omit<DraftChatState, "id" | "createdAt">>
			| ((
					current: DraftChatState,
			  ) => Partial<Omit<DraftChatState, "id" | "createdAt">>),
	): Promise<DraftChatState | undefined> {
		await this.loaded;
		const index = this.document.drafts.findIndex(
			(item) => item.id === id && item.workspaceRoot === this.workspaceRoot,
		);
		if (index < 0) return undefined;
		const current = this.document.drafts[index];
		const value =
			typeof patch === "function" ? patch(structuredClone(current)) : patch;
		const updated = {
			...current,
			...structuredClone(value),
			id: current.id,
			createdAt: current.createdAt,
			workspaceRoot: current.workspaceRoot,
			updatedAt: new Date().toISOString(),
		};
		this.document.drafts[index] = updated;
		await this.persist();
		return structuredClone(updated);
	}

	async bind(id: string, sessionId: string): Promise<DraftChatState> {
		const bound = await this.update(id, { sessionId });
		if (!bound) throw new Error(`Unknown HitchQuill draft: ${id}`);
		return bound;
	}

	async close(id: string): Promise<void> {
		const closed = await this.update(id, { open: false });
		if (!closed) return;
		this.closedRemoved.delete(id);
		this.document.closedIds = [
			id,
			...this.document.closedIds.filter((item) => item !== id),
		].slice(0, 100);
		await this.persist();
	}

	async reopenLast(): Promise<DraftChatState | undefined> {
		await this.loaded;
		for (const id of this.document.closedIds) {
			const draft = this.document.drafts.find(
				(item) => item.id === id && item.workspaceRoot === this.workspaceRoot,
			);
			if (!draft) continue;
			this.document.closedIds = this.document.closedIds.filter(
				(item) => item !== id,
			);
			this.closedRemoved.add(id);
			draft.open = true;
			draft.updatedAt = new Date().toISOString();
			await this.persist();
			return structuredClone(draft);
		}
		return undefined;
	}

	async remove(id: string): Promise<void> {
		await this.loaded;
		const owned = this.document.drafts.some(
			(item) => item.id === id && item.workspaceRoot === this.workspaceRoot,
		);
		const workspace = this.document.workspaces?.[this.workspaceKey];
		const referenced =
			workspace?.draftIds.includes(id) ||
			workspace?.maximizedId === id ||
			workspace?.presets?.some((preset) => preset.draftIds.includes(id));
		if (!owned && !referenced) return;
		if (owned) {
			this.document.drafts = this.document.drafts.filter(
				(item) => item.id !== id,
			);
			this.document.closedIds = this.document.closedIds.filter(
				(item) => item !== id,
			);
			this.closedRemoved.add(id);
			this.document.deletedIds = [
				...(this.document.deletedIds ?? []).filter((item) => item !== id),
				id,
			].slice(-DELETED_IDS_KEPT);
		}
		if (workspace) {
			workspace.draftIds = workspace.draftIds.filter((item) => item !== id);
			workspace.tile = removeTile(workspace.tile, id);
			for (const preset of workspace.presets ?? []) {
				preset.draftIds = preset.draftIds.filter((item) => item !== id);
				preset.tile = removeTile(preset.tile, id);
			}
			if (workspace.maximizedId === id) {
				workspace.maximizedId = undefined;
			}
		}
		// Also clean up the legacy state until every installation has migrated.
		if (!this.workspaceRoot && this.document.workspace) {
			this.document.workspace.draftIds =
				this.document.workspace.draftIds.filter((item) => item !== id);
			this.document.workspace.tile = removeTile(
				this.document.workspace.tile,
				id,
			);
		}
		await this.persist();
	}

	async workspace(): Promise<SavedWorkspaceState | undefined> {
		await this.loaded;
		return structuredClone(
			this.document.workspaces?.[this.workspaceKey] ?? this.document.workspace,
		);
	}

	async saveWorkspace(state: SavedWorkspaceState): Promise<void> {
		await this.loaded;
		// Another window's drafts and layouts are folded in by the write itself
		// (see persist), so saving this project cannot erase another's.
		this.document.workspaces ??= {};
		this.document.workspaces[this.workspaceKey] = structuredClone(state);
		// Untitled windows keep the old field populated for backward compatibility.
		if (!this.workspaceRoot) this.document.workspace = structuredClone(state);
		const selected = new Set(state.draftIds);
		for (const draft of this.document.drafts) {
			if (draft.workspaceRoot === this.workspaceRoot)
				draft.workspaceSelected = selected.has(draft.id);
		}
		await this.persist();
	}

	private async load(): Promise<void> {
		const serialized = await this.readDocument();
		if (!serialized) return;
		try {
			const parsed = JSON.parse(serialized) as Partial<DraftSecretDocument>;
			if (parsed.version !== 1 || !Array.isArray(parsed.drafts)) {
				this.unreadable = serialized;
				return;
			}
			this.document = {
				version: 1,
				drafts: parsed.drafts.filter(validDraft),
				closedIds: Array.isArray(parsed.closedIds)
					? parsed.closedIds.map(String)
					: [],
				deletedIds: Array.isArray(parsed.deletedIds)
					? parsed.deletedIds.map(String)
					: [],
				workspace: parsed.workspace,
				workspaces: parsed.workspaces,
			};
		} catch {
			// Corrupt encrypted draft state is ignored rather than starting the daemon.
			this.unreadable = serialized;
		}
	}

	/**
	 * Writes the document. Every window keeps its drafts in this one file, and a
	 * window's copy goes stale the moment another saves, so the file is read
	 * again first and what is in it is folded in: a chat another window made or
	 * changed more recently is kept, one deleted anywhere stays deleted, and the
	 * layouts of other projects are theirs. Writing the window's own copy as it
	 * stood overwrote them (a second window dropped the first's new chats).
	 */
	private persist(): Promise<void> {
		const operation = this.writes.then(async () => {
			await this.mergeStored();
			const unreadable = this.unreadable;
			this.unreadable = undefined;
			// Every window's drafts share this one key: never write over a
			// document we couldn't read without keeping a copy.
			if (unreadable) await this.keepAside(unreadable);
			await this.writeDocument(JSON.stringify(this.document));
		});
		// A write that fails is reported to whoever asked for it, and logged; it
		// must not stop the writes queued behind it (one rejected write used to
		// make every later save fail silently, as callers do not wait for them).
		this.writes = operation.catch((error: unknown) => {
			console.error("Failed to persist HitchQuill draft chats", error);
		});
		return operation;
	}

	private async mergeStored(): Promise<void> {
		const serialized = await this.readDocument();
		if (!serialized) return;
		let stored: Partial<DraftSecretDocument>;
		try {
			stored = JSON.parse(serialized) as Partial<DraftSecretDocument>;
		} catch {
			this.unreadable ??= serialized;
			return;
		}
		if (stored.version !== 1 || !Array.isArray(stored.drafts)) {
			this.unreadable ??= serialized;
			return;
		}
		const deleted = new Set([
			...(this.document.deletedIds ?? []),
			...(Array.isArray(stored.deletedIds)
				? stored.deletedIds.map(String)
				: []),
		]);
		const drafts = new Map(
			this.document.drafts.map((draft) => [draft.id, draft]),
		);
		for (const draft of stored.drafts.filter(validDraft)) {
			if (deleted.has(draft.id)) continue;
			const mine = drafts.get(draft.id);
			// The more recently changed copy wins; a tie is this window's.
			if (!mine || Date.parse(draft.updatedAt) > Date.parse(mine.updatedAt))
				drafts.set(draft.id, draft);
		}
		for (const id of deleted) drafts.delete(id);
		this.document.drafts = [...drafts.values()];
		this.document.deletedIds = [...deleted].slice(-DELETED_IDS_KEPT);
		// The closed list is newest first. This window's order stands; chats
		// another window closed come after it, and ones this window reopened or
		// deleted are not put back.
		const closed = this.document.closedIds;
		this.document.closedIds = [
			...closed,
			...(Array.isArray(stored.closedIds)
				? stored.closedIds.map(String)
				: []
			).filter(
				(id) =>
					!closed.includes(id) &&
					!this.closedRemoved.has(id) &&
					!deleted.has(id),
			),
		].slice(0, 100);
		// Another project's layout is its own window's; this project's is ours.
		const own = this.document.workspaces?.[this.workspaceKey];
		this.document.workspaces = {
			...(this.document.workspaces ?? {}),
			...(stored.workspaces ?? {}),
			...(own ? { [this.workspaceKey]: own } : {}),
		};
		this.document.workspace = this.document.workspace ?? stored.workspace;
	}
}

function validDraft(value: unknown): value is DraftChatState {
	if (!value || typeof value !== "object") return false;
	const draft = value as Partial<DraftChatState>;
	return (
		typeof draft.id === "string" &&
		typeof draft.title === "string" &&
		typeof draft.createdAt === "string" &&
		typeof draft.updatedAt === "string" &&
		typeof draft.composer === "string" &&
		Array.isArray(draft.history) &&
		Array.isArray(draft.context)
	);
}
