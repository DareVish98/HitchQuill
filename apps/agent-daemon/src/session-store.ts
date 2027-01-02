import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	copyFile,
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	utimes,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	type CompactionRecord,
	CompactionRecord as CompactionRecordSchema,
	type ContextLimits,
	type EffectiveContextLimits,
	type ImageAttachment,
	type Message,
	Message as MessageSchema,
	type RunStatus,
	type Session,
	type SessionListParams,
	type SessionRun,
	Session as SessionSchema,
	type SteeringMessage,
	type WorkLocation,
} from "@hitchquill/protocol";
import { chatCostSummary, runUsageParts } from "./chat-cost.js";
import { compactsAtWorkingSize } from "./context-limits.js";
import { streamLargeSession } from "./large-session-stream.js";
import { type JournaledCall, RunJournal } from "./run-journal.js";
import {
	extractLedgerBlock,
	LEDGER_BEGIN,
	LEDGER_END,
	ledgerFromMessages,
	wrapLedgerBlock,
} from "./run-ledger.js";
import { type LedgerEntry, UsageLedger } from "./usage-ledger.js";

/** Schema version of the *legacy* monolithic `sessions.json` this store
 * migrates away from (see `migrateLegacyUnsafe`) -- never written by this
 * version of the store, only ever read as a one-time migration source. */
export const SESSION_STORE_VERSION = 4;
/** Schema version of one session's own file under `sessions/<id>.json`. */
export const SESSION_FILE_VERSION = 1;
/** Schema version of `sessions/index.json`, the lightweight manifest. */
export const MANIFEST_VERSION = 1;

type RunUsage = NonNullable<SessionRun["usage"]>;

function combinedRunUsage(run: SessionRun): RunUsage | undefined {
	const parts = [
		run.primaryUsage,
		...(run.subagentUsages ?? []).map((child) => child.usage),
		...(run.auxiliaryUsages ?? []).map((item) => item.usage),
	].filter((usage): usage is RunUsage => usage !== undefined);
	if (parts.length === 0) return undefined;
	const models = new Set(parts.map((part) => part.model).filter(Boolean));
	const allCallsKnown = parts.every(
		(part) =>
			part.calls &&
			(part.modelCalls === undefined || part.calls.length === part.modelCalls),
	);
	return {
		inputTokens: parts.reduce((sum, part) => sum + part.inputTokens, 0),
		outputTokens: parts.reduce((sum, part) => sum + part.outputTokens, 0),
		...(parts.every((part) => part.cachedInputTokens !== undefined)
			? {
					cachedInputTokens: parts.reduce(
						(sum, part) => sum + (part.cachedInputTokens ?? 0),
						0,
					),
				}
			: {}),
		...(parts.every((part) => part.cacheWriteTokens !== undefined)
			? {
					cacheWriteTokens: parts.reduce(
						(sum, part) => sum + (part.cacheWriteTokens ?? 0),
						0,
					),
				}
			: {}),
		...(parts.every((part) => part.reasoningTokens !== undefined)
			? {
					reasoningTokens: parts.reduce(
						(sum, part) => sum + (part.reasoningTokens ?? 0),
						0,
					),
				}
			: {}),
		...(parts.every((part) => part.modelCalls !== undefined)
			? {
					modelCalls: parts.reduce(
						(sum, part) => sum + (part.modelCalls ?? 0),
						0,
					),
				}
			: {}),
		...(models.size === 1 && parts.every((part) => part.model)
			? { model: [...models][0] }
			: {}),
		...(allCallsKnown
			? {
					calls: parts.flatMap((part) =>
						(part.calls ?? []).map((call) => ({
							...call,
							...(call.model || !part.model ? {} : { model: part.model }),
						})),
					),
				}
			: {}),
	};
}

type StoreFile = {
	version: typeof SESSION_STORE_VERSION;
	sessions: Record<string, Session>;
};
/** The subset of a `Session` cheap enough to keep resident for every
 * session at once, so listing/filtering/sorting never has to open every
 * session's own (potentially huge) file just to answer "which sessions
 * match, in what order" -- see `ManifestFile`'s doc. */
type ManifestEntry = {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	/** When something last happened in it: its newest message or a run
	 * starting or ending. Not bumped by writes that change nothing in the
	 * conversation (opening it, settling a status), so an archived chat
	 * stays archived until something new happens. */
	activityAt?: string;
	isRunning?: boolean;
	parentSessionId?: string;
	rootSessionId: string;
	sideChat: boolean;
	activeModel?: string;
	activeProfileId?: string;
	activeMode?: string;
};
/**
 * `sessions/index.json` -- the one shared file in the per-session layout,
 * deliberately kept to *only* the fields `list()`'s filter/sort/paginate
 * step needs (see `ManifestEntry`). Every mutating session-file write
 * refreshes its own entry here as a second, small write -- cheap compared
 * to the full transcript, and nothing correctness-critical depends on it
 * being perfectly up to date at every instant (recoverInterrupted/
 * sessionsWithSteering scan the real per-session files directly, precisely
 * so a momentarily-stale manifest can never orphan a run or a queued
 * message -- see those methods' own docs).
 */
type ManifestFile = {
	version: typeof MANIFEST_VERSION;
	entries: Record<string, ManifestEntry>;
};
// Chats Tandem encrypted carry its name for the format and the key id; they
// are the same AES-GCM envelope and key, so both names are read.
const ENCRYPTED_SESSION_FORMATS: readonly string[] = [
	"hitchquill-encrypted-session-store",
	"tandem-encrypted-session-store",
];
type EncryptedEnvelope = {
	format:
		| "hitchquill-encrypted-session-store"
		| "tandem-encrypted-session-store";
	version: 1;
	algorithm: "aes-256-gcm";
	metadata?: SessionStoreMetadata;
	iv: string;
	authTag: string;
	ciphertext: string;
};
export type SessionStoreOptions = {
	encryptionKey?: string | Uint8Array;
	/** Defaults to true: a key encrypts everything written. Pass false to write
	 * plain JSON; a key then only opens files an earlier version encrypted, and
	 * each is rewritten as plain JSON the next time it is saved. */
	encryptWrites?: boolean;
	retentionDays?: number;
	installationId?: string;
	workspaceId?: string;
	/** Bounds eager startup recovery; oversized transcripts remain on disk. */
	startupRecoveryMaxSessionBytes?: number;
	/** Storage thresholds can be lowered by tests to exercise checkpoints. */
	historyChunkBytes?: number;
	activeSessionTargetBytes?: number;
	maxReadableSessionBytes?: number;
	/** Exercise streaming recovery with a lowered file ceiling in tests. */
	migrateOversizedSessions?: boolean;
};
export type SessionRecord = Session;

export const SESSION_STORE_DIAGNOSTICS_REFERENCE =
	"hitchquill://diagnostics/session-store";

export type SessionStoreRecoveryCode =
	| "SESSION_STORE_KEY_MISSING"
	| "SESSION_STORE_KEY_INVALID"
	| "SESSION_STORE_KEY_MISMATCH";

export type SessionStoreRecoveryAction =
	| "retry-credential-access"
	| "import-recovery-key"
	| "archive-unreadable-store"
	| "create-new-store"
	| "open-diagnostics";

export type SessionStoreMetadata = {
	installationId: string;
	workspaceId: string;
	keyId: string;
	createdAt: string;
};

const RECOVERY_ACTIONS: SessionStoreRecoveryAction[] = [
	"retry-credential-access",
	"import-recovery-key",
	"archive-unreadable-store",
	"create-new-store",
	"open-diagnostics",
];

/** A deliberately safe, stable startup error. It never contains key material,
 * transcript text, or the absolute store path. */
export class SessionStoreRecoveryError extends Error {
	readonly diagnosticsReference = SESSION_STORE_DIAGNOSTICS_REFERENCE;
	readonly recoveryActions = RECOVERY_ACTIONS;

	constructor(
		readonly code: SessionStoreRecoveryCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(
			`${code}: ${message} Open ${SESSION_STORE_DIAGNOSTICS_REFERENCE} or choose a history recovery action.`,
			options,
		);
		this.name = "SessionStoreRecoveryError";
	}
}

export type ArchivedSessionStore = {
	archivePath: string;
	reason: SessionStoreRecoveryCode;
	metadata?: SessionStoreMetadata;
};

const pathQueues = new Map<string, Promise<void>>();
const terminalStatuses: RunStatus[] = [
	"completed",
	"cancelled",
	"failed",
	"interrupted",
];
const SESSION_FILE_SUFFIX = ".json";
const MANIFEST_FILE_NAME = "index.json";

class OversizedSessionHistoryError extends Error {}

/** A chat file this build cannot read. The file is never renamed, replaced or
 * deleted for that: a newer build may have written fields this one does not
 * know, and the chat comes back as soon as a build that does reads it. Every
 * read and write of that chat fails with this error instead of starting an
 * empty chat under the same id. */
export class UnreadableSessionError extends Error {
	constructor(
		readonly sessionId: string,
		reason: string,
	) {
		super(
			`Chat ${sessionId} can't be read by this version of HitchQuill (${reason}). Its file is untouched on disk; update HitchQuill and it will open.`,
		);
		this.name = "UnreadableSessionError";
	}
}

/** Drops the fields a schema check rejected, so a chat written by another
 * build still opens: a number that came out as null becomes 0, any other
 * rejected value is removed. Returns undefined when a rejected value is a
 * required one (an array item or a field the chat cannot do without), which
 * only a build that understands it can read. */
export function repairSessionCandidate(
	candidate: unknown,
	issues: ReadonlyArray<{ path: PropertyKey[] }>,
): unknown | undefined {
	const repaired = structuredClone(candidate);
	for (const issue of issues) {
		const path = issue.path;
		if (!path.length) return undefined;
		let parent: unknown = repaired;
		for (const key of path.slice(0, -1)) {
			if (!parent || typeof parent !== "object") return undefined;
			parent = (parent as Record<PropertyKey, unknown>)[key];
		}
		const last = path[path.length - 1];
		if (last === undefined) return undefined;
		if (!parent || typeof parent !== "object" || Array.isArray(parent))
			return undefined;
		const record = parent as Record<PropertyKey, unknown>;
		if (!(last in record)) continue;
		if (record[last] === null && last === "outputTokens") record[last] = 0;
		else delete record[last];
	}
	return repaired;
}

export function estimateTokens(value: string): number {
	return Math.max(1, Math.ceil(Buffer.byteLength(value, "utf8") / 4));
}

/** `process.kill(pid, 0)` sends no actual signal; it just probes whether the
 * pid is a live process this user can signal, throwing ESRCH if it's gone. */
function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function messageTokens(message: Message): number {
	return (
		4 +
		estimateTokens(message.content) +
		(message.toolRequest
			? estimateTokens(JSON.stringify(message.toolRequest))
			: 0)
	);
}

function defaultTitle(prompt?: string): string {
	const normalized = prompt?.replace(/\s+/g, " ").trim();
	return normalized ? normalized.slice(0, 80) : "New conversation";
}

function redactText(value: string): string {
	return value
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
		.replace(
			/\b(api[_-]?key|token|secret|password)\b(\s*[:=]\s*)[^\s,;"']+/gi,
			"$1$2[REDACTED]",
		)
		.replace(/\b(dapi[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED]");
}

function redactUnknown(value: unknown, key = ""): unknown {
	if (/secret|token|password|api.?key|credential/i.test(key))
		return "[REDACTED]";
	if (typeof value === "string") return redactText(value);
	if (Array.isArray(value)) return value.map((item) => redactUnknown(item));
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([childKey, child]) => [
				childKey,
				redactUnknown(child, childKey),
			]),
		);
	}
	return value;
}

/** Session ids are always either a plain `randomUUID()` or one of the
 * synthetic `subagent:`/`compaction:` prefixes that `mutate()` never
 * persists to disk at all (see its own doc) -- both already
 * filesystem-safe. This is a defensive fallback only, guarding the actual
 * write path against a hostile/malformed id (e.g. containing `/` or `..`)
 * ever escaping `sessionsDir`. */
function sanitizeSessionFileId(id: string): string {
	return id.replace(/[^A-Za-z0-9_.-]/g, "_") || "_";
}

function defaultSession(id: string, now: string): Session {
	return {
		id,
		title: "New conversation",
		createdAt: now,
		updatedAt: now,
		rootSessionId: id,
		sideChat: false,
		contextMetadata: {},
		contextLimits: {},
		compactions: [],
		messages: [],
		runs: [],
		steeringQueue: [],
	};
}

/** The newest message or run start or end of a session (ISO), else its
 * creation time. */
export function sessionActivityAt(
	session: Pick<Session, "createdAt" | "messages" | "runs">,
): string {
	let latest = session.createdAt;
	const consider = (at: string | undefined) => {
		if (at && at > latest) latest = at;
	};
	consider(session.messages.at(-1)?.createdAt);
	for (const run of session.runs) {
		consider(run.startedAt);
		consider(run.completedAt);
	}
	return latest;
}

function manifestEntryFor(session: Session): ManifestEntry {
	return {
		id: session.id,
		title: session.title,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		activityAt: sessionActivityAt(session),
		isRunning: session.runs.some((run) =>
			["queued", "running", "waiting_approval", "waiting_input"].includes(
				run.status,
			),
		),
		parentSessionId: session.parentSessionId,
		rootSessionId: session.rootSessionId,
		sideChat: session.sideChat,
		activeModel: session.activeModel,
		activeProfileId: session.activeProfileId,
		activeMode: session.activeMode,
	};
}

function isSyntheticSessionId(id: string): boolean {
	return /^(subagent|compaction):/.test(id);
}

export class SessionStore {
	/** The legacy monolithic file this instance migrates *from* -- see
	 * `ensureMigrated()`. Never written by this version of the store; kept
	 * on disk forever as a permanent backup of pre-migration history. */
	private readonly legacyPath: string;
	/** `<legacyPath's dir>/sessions/` -- one `<id>.json` per session, plus
	 * `index.json` (the manifest). Lives alongside the legacy file rather
	 * than replacing it, so an old and new build can coexist on the same
	 * checkout without either clobbering the other's expectations. */
	private readonly sessionsDir: string;
	/** What tool calls a run had in flight, so a hard crash can be settled
	 * honestly on the next start (see run-journal.ts). */
	readonly journal: RunJournal;
	private readonly manifestPath: string;
	/** Where a legacy session that no longer fits the schema is kept aside. */
	private readonly legacyQuarantineDir: string;
	private readonly encryptionKey?: Buffer;
	private readonly encryptWrites: boolean;
	private readonly invalidEncryptionKey: boolean;
	private readonly retentionDays?: number;
	private readonly startupRecoveryMaxSessionBytes: number;
	private readonly steeringCounts = new Map<string, number>();
	/** How often a held lock is touched so it never looks abandoned. */
	lockHeartbeatMs = 10_000;
	private readonly metadata: Omit<SessionStoreMetadata, "keyId" | "createdAt">;
	private envelopeMetadata?: SessionStoreMetadata;
	// Per-file mtime caches (keyed by resolved path), replacing the old
	// single whole-store cache -- a read between writes to a *different*
	// session no longer has to reparse anything for this one.
	private readonly sessionCache = new Map<
		string,
		{ mtimeMs: number; session: Session; bytes: number }
	>();
	// What bounds the cache is how much it holds, not how many chats: a few
	// large ones can exhaust the daemon heap. One chat at the active-file
	// target fits (an encrypted file is a third larger than its text), because
	// the chat in use is the one read on every step of a run, and reading it
	// from disk each time cost more than everything else done with it.
	private readonly maxCachedSessionBytes = 10 * 1024 * 1024;
	private readonly maxCachedBytes = 24 * 1024 * 1024;
	// A legacy 49 MiB chat must be readable once so it can be checkpointed.
	// Subsequent writes keep its active encrypted file well below this ceiling.
	private readonly maxReadableSessionBytes: number;
	private readonly allowOversizedMigration: boolean;
	private readonly historyChunkBytes: number;
	private readonly activeSessionTargetBytes: number;
	private manifestCache?: {
		mtimeMs: number;
		entries: Record<string, ManifestEntry>;
	};
	// Memoized: every public entry point awaits this before touching any
	// per-file lock (never from *inside* one -- see the method's own doc for
	// why that ordering matters), so concurrent callers on a freshly-opened
	// store all wait on the exact same migration attempt instead of racing
	// N separate ones.
	private migrated?: Promise<void>;
	// Tracks every operation this instance currently has in flight, across
	// however many distinct session files they touch, so flush() can wait
	// for all of them -- see flush()'s own doc for why a single shared
	// chain (the pre-split design's `this.operation`) would wrongly
	// serialize unrelated sessions' operations against each other.
	private readonly inFlight = new Set<Promise<unknown>>();
	// Populated by recoverInterrupted() with the runs it just swept to
	// "interrupted", so the daemon can cascade that cancellation to any
	// task/subagent those runs had spawned (see server.ts's constructor) --
	// mirroring the same cascade session/cancel and a run's own error path
	// already do. Without this, a run interrupted by a daemon restart left
	// its background subagents with no parent left to ever collect their
	// result, stuck showing "running" forever.
	/** What deleted chats spent: a chat's spend is written here before its file
	 * goes, so deleting a chat never erases what it cost. */
	private readonly ledger: UsageLedger;

	private lastRecoveredRunIds: Array<{ sessionId: string; runId: string }> = [];
	private lastRecoveredSteeringSessionIds: string[] = [];
	private lastDeferredRecoverySessionIds: string[] = [];

	constructor(path: string, options: SessionStoreOptions = {}) {
		this.legacyPath = resolve(path);
		this.sessionsDir = resolve(dirname(this.legacyPath), "sessions");
		this.ledger = new UsageLedger(
			resolve(dirname(this.legacyPath), "usage-ledger.jsonl"),
		);
		this.manifestPath = join(this.sessionsDir, MANIFEST_FILE_NAME);
		this.legacyQuarantineDir = join(this.sessionsDir, "legacy-quarantine");
		this.journal = new RunJournal(
			resolve(dirname(this.legacyPath), "run-journal"),
		);
		this.invalidEncryptionKey =
			options.encryptionKey !== undefined &&
			!hasUsableEncryptionKey(options.encryptionKey);
		this.encryptionKey = this.invalidEncryptionKey
			? undefined
			: options.encryptionKey
				? normalizeEncryptionKey(options.encryptionKey)
				: undefined;
		this.encryptWrites = options.encryptWrites !== false;
		this.retentionDays = options.retentionDays;
		this.maxReadableSessionBytes =
			options.maxReadableSessionBytes ?? 50 * 1024 * 1024;
		this.allowOversizedMigration =
			options.migrateOversizedSessions ??
			options.maxReadableSessionBytes === undefined;
		this.historyChunkBytes = options.historyChunkBytes ?? 10 * 1024 * 1024;
		// The previous 30 MiB plaintext tail became a roughly 40 MiB RPC
		// response. Even after checkpointing, opening it could exceed the
		// editor's 30-second loading deadline. Keep only a small recent tail;
		// the encrypted checkpoints retain the exact older messages.
		this.activeSessionTargetBytes =
			options.activeSessionTargetBytes ?? 6 * 1024 * 1024;
		// Encrypted JSON expands several-fold while decoding, validating, and
		// cloning a session. Even a 68 MiB file exhausted the daemon's heap in
		// a real workspace, so keep the eager recovery budget conservative.
		this.startupRecoveryMaxSessionBytes =
			options.startupRecoveryMaxSessionBytes ?? 8 * 1024 * 1024;
		this.metadata = {
			installationId:
				options.installationId?.trim() || "installation-unavailable",
			workspaceId:
				options.workspaceId?.trim() ||
				createHash("sha256")
					.update(resolve(dirname(this.legacyPath), ".."))
					.digest("hex")
					.slice(0, 32),
		};
	}

	/** Opens the encrypted manifest to verify the history key without loading a
	 * potentially enormous transcript. Used to gate daemon readiness. */
	async open(): Promise<{
		metadata?: SessionStoreMetadata;
		sessionCount: number;
	}> {
		await this.ensureMigrated();
		const manifest = await this.loadManifestUnsafe();
		const ids = Object.keys(manifest.entries);
		return {
			metadata: await this.readMetadata(),
			sessionCount: ids.length,
		};
	}

	/** Reads only the cleartext envelope metadata. Transcript ciphertext is not
	 * decrypted or returned, so diagnostics can identify a store safely. */
	async readMetadata(): Promise<SessionStoreMetadata | undefined> {
		const candidates = [this.manifestPath, this.legacyPath];
		try {
			for (const name of await readdir(this.sessionsDir)) {
				if (name.endsWith(SESSION_FILE_SUFFIX) && name !== MANIFEST_FILE_NAME) {
					candidates.push(join(this.sessionsDir, name));
					break;
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		for (const candidate of candidates) {
			try {
				const value = JSON.parse(await readFile(candidate, "utf8")) as unknown;
				if (isEncryptedEnvelope(value) && value.metadata) return value.metadata;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
			}
		}
		return undefined;
	}

	/** Moves an unreadable encrypted store aside. The source is first proven to
	 * fail with a classified key error; a healthy store can never be archived by
	 * this method accidentally. */
	async archiveUnreadableStore(): Promise<ArchivedSessionStore> {
		let recoveryError: SessionStoreRecoveryError;
		try {
			await this.open();
			throw new Error("session store is readable; refusing to archive it");
		} catch (error) {
			if (!(error instanceof SessionStoreRecoveryError)) throw error;
			recoveryError = error;
		}
		const metadata = await this.readMetadata();
		let source = this.legacyPath;
		try {
			const info = await stat(this.sessionsDir);
			if (info.isDirectory()) source = this.sessionsDir;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const archivePath = `${source}.unreadable-${new Date()
			.toISOString()
			.replace(/[:.]/g, "-")}`;
		await this.withFileLock(source, () => rename(source, archivePath));
		this.sessionCache.clear();
		this.manifestCache = undefined;
		this.migrated = undefined;
		return { archivePath, reason: recoveryError.code, metadata };
	}

	async create(
		input: {
			id?: string;
			title?: string;
			parentSessionId?: string;
			sideChat?: boolean;
			model?: string;
			profileId?: string;
			mode?: string;
			contextMetadata?: Record<string, unknown>;
			contextLimits?: ContextLimits;
			workLocation?: WorkLocation;
		} = {},
	): Promise<SessionRecord> {
		await this.ensureMigrated();
		const id = input.id ?? randomUUID();
		return this.track(
			this.withFileLock(this.sessionFilePath(id), async () => {
				if (await this.loadSessionFileUnsafe(id)) {
					throw new Error(`session already exists: ${id}`);
				}
				const parent = input.parentSessionId
					? await this.loadSessionByIdLocked(input.parentSessionId)
					: undefined;
				if (input.parentSessionId && !parent) {
					throw new Error(`unknown parent session: ${input.parentSessionId}`);
				}
				const now = new Date().toISOString();
				const session: Session = {
					...(input.workLocation ? { workLocation: input.workLocation } : {}),
					id,
					title: input.title ?? "New conversation",
					createdAt: now,
					updatedAt: now,
					parentSessionId: parent?.id,
					rootSessionId: parent?.rootSessionId ?? id,
					sideChat: input.sideChat ?? false,
					activeModel: input.model,
					activeProfileId: input.profileId,
					activeMode: input.mode,
					contextMetadata: input.contextMetadata ?? {},
					contextLimits: input.contextLimits ?? {},
					compactions: [],
					messages: [],
					runs: [],
					steeringQueue: [],
				};
				await this.saveSessionFileUnsafe(session);
				await this.updateManifestEntry(session);
				return structuredClone(session);
			}),
		);
	}

	async append(
		sessionId: string,
		entry: { prompt: string; model?: string },
	): Promise<void> {
		await this.addMessage(sessionId, {
			role: "user",
			content: entry.prompt,
			...(entry.model ? { metadata: { model: entry.model } } : {}),
		});
	}

	async get(sessionId: string): Promise<SessionRecord | undefined> {
		return this.readOne(sessionId, (session) =>
			session ? structuredClone(session) : undefined,
		);
	}

	/** Read one bounded page from encrypted, older transcript checkpoints. */
	async historyPage(
		sessionId: string,
		cursor?: { sequence: number; index: number },
		limit = 50,
	): Promise<{
		messages: Message[];
		nextCursor?: { sequence: number; index: number };
		hasMore: boolean;
	}> {
		const snapshot = await this.readOne(sessionId, (session) => {
			if (!session) throw new Error(`unknown session: ${sessionId}`);
			return {
				segments: [...(session.historySegments ?? [])],
				activeIds: new Set(session.messages.map((message) => message.id)),
			};
		});
		// Archive files are immutable. Release the active chat's lock before
		// decrypting or parsing them so scrollback cannot stall a live turn.
		const { segments, activeIds } = snapshot;
		const requested = Math.max(1, Math.min(100, limit));
		let segmentIndex = cursor
			? segments.findIndex((segment) => segment.sequence === cursor?.sequence)
			: segments.length - 1;
		if (cursor && segmentIndex < 0) throw new Error("history cursor expired");
		const reversed: Message[] = [];
		let bytes = 0;
		while (
			segmentIndex >= 0 &&
			reversed.length < requested &&
			bytes < 512 * 1024
		) {
			const segment = segments[segmentIndex] as (typeof segments)[number];
			const messages = await this.loadHistorySegmentUnsafe(
				sessionId,
				segment.sequence,
			);
			let index =
				cursor?.sequence === segment.sequence
					? Math.min(cursor.index, messages.length - 1)
					: messages.length - 1;
			for (; index >= 0 && reversed.length < requested; index--) {
				const original = messages[index] as Message;
				// The active tail retains a placeholder for an oversized last
				// message. Avoid rendering its archived twin twice.
				if (activeIds.has(original.id)) continue;
				const originalBytes = Buffer.byteLength(
					JSON.stringify(original),
					"utf8",
				);
				const message: Message =
					originalBytes > 256 * 1024
						? {
								id: original.id,
								role: original.role,
								createdAt: original.createdAt,
								...(original.runId ? { runId: original.runId } : {}),
								...(original.toolCallId
									? { toolCallId: original.toolCallId }
									: {}),
								content: `${original.content.slice(0, 96 * 1024)}\n\n[Large archived message preview; full content and attachments remain in encrypted history and export.]`,
							}
						: original;
				reversed.push(message);
				bytes += Math.min(originalBytes, 128 * 1024);
				if (bytes >= 512 * 1024) {
					index--;
					break;
				}
			}
			if (index >= 0) {
				return {
					messages: reversed.reverse(),
					nextCursor: { sequence: segment.sequence, index },
					hasMore: true,
				};
			}
			segmentIndex--;
			cursor = undefined;
		}
		return {
			messages: reversed.reverse(),
			...(segmentIndex >= 0
				? {
						nextCursor: {
							sequence: (segments[segmentIndex] as (typeof segments)[number])
								.sequence,
							index: Number.MAX_SAFE_INTEGER,
						},
					}
				: {}),
			hasMore: segmentIndex >= 0,
		};
	}

	/** Search encrypted checkpoints without injecting the archive into replay. */
	async searchHistory(
		sessionId: string,
		query: string,
		limit = 8,
	): Promise<
		Array<{
			id: string;
			role: Message["role"];
			createdAt: string;
			excerpt: string;
		}>
	> {
		return this.readOne(sessionId, async (session) => {
			if (!session) throw new Error(`unknown session: ${sessionId}`);
			const needle = query.trim().toLowerCase();
			if (needle.length < 2 || needle.length > 200)
				throw new Error("history search query must be 2–200 characters");
			const found: Array<{
				id: string;
				role: Message["role"];
				createdAt: string;
				excerpt: string;
			}> = [];
			const add = (message: Message) => {
				const at = message.content.toLowerCase().indexOf(needle);
				if (at < 0 || message.metadata?.archivedContent) return;
				const start = Math.max(0, at - 220);
				found.push({
					id: message.id,
					role: message.role,
					createdAt: message.createdAt,
					excerpt: redactText(
						message.content
							.slice(start, at + needle.length + 500)
							.replace(/\s+/g, " "),
					),
				});
			};
			for (const message of [...session.messages].reverse()) {
				add(message);
				if (found.length >= limit) return found;
			}
			for (const segment of [...(session.historySegments ?? [])].reverse()) {
				for (const message of (
					await this.loadHistorySegmentUnsafe(session.id, segment.sequence)
				).reverse()) {
					add(message);
					if (found.length >= limit) return found;
				}
			}
			return found;
		});
	}

	/** Check queue presence without cloning the whole conversation transcript. */
	async hasQueuedSteering(sessionId: string): Promise<boolean> {
		return this.readOne(sessionId, (session) =>
			Boolean(session?.steeringQueue.length),
		);
	}

	/** Whether the index says this chat has a run that is not finished (or a
	 * queued one), without reading its transcript; undefined when the index does
	 * not say (no entry, or one written before it recorded this). Startup
	 * recovery only changes chats like that. */
	async indexedAsRunning(sessionId: string): Promise<boolean | undefined> {
		await this.ensureMigrated();
		return (await this.loadManifestUnsafe()).entries[sessionId]?.isRunning;
	}

	/** Return sidebar metadata without decrypting and serializing every full transcript. */
	async listSummaries(filters: Partial<SessionListParams> = {}): Promise<
		Array<{
			id: string;
			title: string;
			createdAt: string;
			updatedAt: string;
			activityAt?: string;
			isRunning: boolean;
			parentSessionId?: string;
			sideChat?: boolean;
		}>
	> {
		await this.ensureMigrated();
		const manifest = await this.loadManifestUnsafe();
		return (
			Object.values(manifest.entries)
				.filter((entry) => !isSyntheticSessionId(entry.id))
				.filter(
					(entry) =>
						filters.parentSessionId === undefined ||
						entry.parentSessionId === filters.parentSessionId,
				)
				.filter((entry) => !filters.rootOnly || !entry.parentSessionId)
				.filter(
					(entry) =>
						filters.sideChat === undefined ||
						entry.sideChat === filters.sideChat,
				)
				.filter(
					(entry) => !filters.model || entry.activeModel === filters.model,
				)
				.filter(
					(entry) =>
						!filters.profileId || entry.activeProfileId === filters.profileId,
				)
				.filter((entry) => !filters.mode || entry.activeMode === filters.mode)
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
				.slice(
					filters.offset ?? 0,
					(filters.offset ?? 0) + (filters.limit ?? 100),
				)
				// The parent lets a list that loads only the newest chats in full
				// still file an older fork or orchestration step under its parent.
				.map(
					({
						id,
						title,
						createdAt,
						updatedAt,
						activityAt,
						isRunning,
						parentSessionId,
						sideChat,
					}) => ({
						id,
						title,
						createdAt,
						updatedAt,
						...(activityAt ? { activityAt } : {}),
						isRunning: isRunning ?? false,
						...(parentSessionId ? { parentSessionId } : {}),
						...(sideChat ? { sideChat } : {}),
					}),
				)
		);
	}

	async list(
		filters: Partial<SessionListParams> = {},
	): Promise<SessionRecord[]> {
		await this.ensureMigrated();
		return this.track(
			(async () => {
				const manifest = await this.loadManifestUnsafe();
				const query = filters.query?.toLocaleLowerCase();
				const candidates = Object.values(manifest.entries).filter((entry) => {
					// Sessions keyed "subagent:<runId>" (and the daemon-internal
					// "compaction:" prefix) are never real conversations -- see
					// mutate()'s own doc on why they're never even written to disk.
					if (isSyntheticSessionId(entry.id)) return false;
					if (
						filters.parentSessionId !== undefined &&
						entry.parentSessionId !== filters.parentSessionId
					)
						return false;
					if (filters.rootOnly && entry.parentSessionId) return false;
					if (
						filters.sideChat !== undefined &&
						entry.sideChat !== filters.sideChat
					)
						return false;
					if (filters.model && entry.activeModel !== filters.model)
						return false;
					if (filters.profileId && entry.activeProfileId !== filters.profileId)
						return false;
					if (filters.mode && entry.activeMode !== filters.mode) return false;
					return true;
				});
				// A text query needs message content, which the manifest
				// deliberately doesn't carry (see ManifestEntry's doc) -- rare and
				// heavy by design, so open exactly the candidates that already
				// passed every other filter, not the whole store.
				let matches = candidates;
				const loaded = new Map<string, Session>();
				if (query) {
					matches = [];
					for (const entry of candidates) {
						const session = await this.loadListCandidateUnsafe(entry.id);
						if (!session) continue;
						const haystack = `${session.title}\n${session.messages
							.map((message) => message.content)
							.join("\n")}`.toLocaleLowerCase();
						if (haystack.includes(query)) {
							matches.push(entry);
							loaded.set(entry.id, session);
						}
					}
				}
				const page = matches
					.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
					.slice(
						filters.offset ?? 0,
						(filters.offset ?? 0) + (filters.limit ?? 100),
					);
				const results: SessionRecord[] = [];
				for (const entry of page) {
					const session =
						loaded.get(entry.id) ??
						(await this.loadListCandidateUnsafe(entry.id));
					if (session) results.push(structuredClone(session));
				}
				return results;
			})(),
		);
	}

	private async loadListCandidateUnsafe(
		sessionId: string,
	): Promise<Session | undefined> {
		try {
			return await this.loadSessionFileUnsafe(sessionId);
		} catch (error) {
			// One legacy monolith above the safe migration ceiling must not make
			// every other chat disappear from a list or search. Opening that chat
			// directly still reports its actionable oversized-history error.
			// So must one encrypted with a history key this computer no longer
			// has: the rest of the folder's chats are still readable.
			if (
				error instanceof OversizedSessionHistoryError ||
				error instanceof UnreadableSessionError ||
				error instanceof SessionStoreRecoveryError
			)
				return undefined;
			throw error;
		}
	}

	async setWorkLocation(
		sessionId: string,
		workLocation: WorkLocation | undefined,
	): Promise<SessionRecord> {
		return this.mutate(sessionId, (session) => {
			session.workLocation = workLocation
				? structuredClone(workLocation)
				: undefined;
			return structuredClone(session);
		});
	}

	async rename(sessionId: string, title: string): Promise<SessionRecord> {
		return this.mutate(sessionId, (session) => {
			session.title = title.trim();
			return structuredClone(session);
		});
	}

	/**
	 * Keeps the chat's rolling summary where the agent can find it. The newest
	 * wins, so a late or replayed write never replaces a fresher summary.
	 */
	async setChatSummary(
		sessionId: string,
		text: string,
		updatedAt: string,
	): Promise<boolean> {
		await this.ensureMigrated();
		// A chat that is gone must not be recreated just to hold a summary.
		const known = await this.track(
			this.loadManifestUnsafe().then((manifest) =>
				Boolean(manifest.entries[sessionId]),
			),
		);
		if (!known) return false;
		// Writing a summary is not the chat being used: leave its date alone.
		return this.mutate(
			sessionId,
			(session) => {
				const current = session.chatSummary;
				if (current && Date.parse(current.updatedAt) > Date.parse(updatedAt))
					return false;
				session.chatSummary = { text, updatedAt };
				return true;
			},
			{ touch: false },
		);
	}

	/**
	 * What the agent's `chat_history` tool shows of the user's saved chats:
	 * a dated list with each chat's summary, a search across them, or one
	 * chat in full. Text is redacted and bounded, and only the daemon can
	 * read the (encrypted) chats at all, which is why this is a tool and not
	 * a file the agent opens.
	 */
	async chatHistory(request: {
		action: "list" | "search" | "read";
		query?: string;
		sessionId?: string;
		since?: string;
		until?: string;
		detail?: "summary" | "transcript";
		limit?: number;
	}): Promise<unknown> {
		await this.ensureMigrated();
		const limit = Math.min(request.limit ?? 20, 50);
		const clip = (value: string, max: number) => {
			const text = redactText(value).replace(/\s+/g, " ").trim();
			return text.length > max ? `${text.slice(0, max - 1)}…` : text;
		};
		const talk = (session: Session) =>
			session.messages.filter(
				(message) =>
					(message.role === "user" || message.role === "assistant") &&
					message.content.trim() &&
					!message.metadata?.archivedContent,
			);
		const summaryOf = (session: Session) =>
			session.chatSummary?.text ?? session.historySummary?.text;
		const overview = (session: Session) => {
			const summary = summaryOf(session);
			const first = talk(session).find((message) => message.role === "user");
			// What this chat has cost, from the usage its runs recorded: the figure
			// behind the chat's Usage link. The agent used to answer "I can't see
			// the cost" because nothing here carried it.
			const cost = chatCostSummary(
				session.runs.flatMap((run) => runUsageParts(run)),
			);
			return {
				id: session.id,
				title: session.title,
				createdAt: session.createdAt,
				updatedAt: session.updatedAt,
				messages: session.messages.length,
				cost: {
					spentUsd: cost.spentUsd,
					modelCalls: cost.calls,
					...(cost.approximate ? { approximate: true } : {}),
				},
				...(session.parentSessionId
					? { parentSessionId: session.parentSessionId }
					: {}),
				summary: summary
					? clip(summary, 700)
					: first
						? `(no summary yet) first request: ${clip(first.content, 400)}`
						: "(empty chat)",
			};
		};
		const dated = async () => {
			const manifest = await this.loadManifestUnsafe();
			return Object.values(manifest.entries)
				.filter((entry) => !isSyntheticSessionId(entry.id))
				.filter((entry) => !request.since || entry.updatedAt >= request.since)
				.filter((entry) => !request.until || entry.updatedAt <= request.until)
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		};
		return this.track(
			(async () => {
				if (request.action === "read") {
					if (!request.sessionId)
						throw new Error("chat_history read needs a sessionId");
					const session = await this.loadListCandidateUnsafe(request.sessionId);
					if (!session) throw new Error(`unknown chat: ${request.sessionId}`);
					const messages = talk(session);
					if (request.detail !== "transcript") {
						return {
							...overview(session),
							summary: summaryOf(session)
								? redactText(summaryOf(session) ?? "")
								: "(no summary yet)",
							recent: messages.slice(-6).map((message) => ({
								role: message.role,
								at: message.createdAt,
								text: clip(message.content, 600),
							})),
							note: "Ask with detail: transcript for the messages themselves.",
						};
					}
					let budget = 40_000;
					const kept: Array<{ role: string; at: string; text: string }> = [];
					for (const message of [...messages].reverse()) {
						const text = clip(message.content, 1_500);
						if (budget - text.length < 0) break;
						budget -= text.length;
						kept.unshift({ role: message.role, at: message.createdAt, text });
					}
					return {
						...overview(session),
						summary: summaryOf(session)
							? redactText(summaryOf(session) ?? "")
							: undefined,
						transcript: kept,
						omittedMessages: messages.length - kept.length,
						note: session.historySegments?.length
							? "Older messages are archived; the summary covers them."
							: undefined,
					};
				}
				const entries = await dated();
				if (request.action === "list") {
					const chats: unknown[] = [];
					for (const entry of entries.slice(0, limit)) {
						const session = await this.loadListCandidateUnsafe(entry.id);
						if (session) chats.push(overview(session));
					}
					return { total: entries.length, chats };
				}
				const needle = request.query?.trim().toLowerCase();
				if (!needle) throw new Error("chat_history search needs a query");
				const found: unknown[] = [];
				for (const entry of entries.slice(0, 400)) {
					if (found.length >= limit) break;
					const session = await this.loadListCandidateUnsafe(entry.id);
					if (!session) continue;
					const excerpts: string[] = [];
					const around = (text: string) => {
						const at = text.toLowerCase().indexOf(needle);
						if (at < 0) return undefined;
						return clip(
							text.slice(Math.max(0, at - 150), at + needle.length + 250),
							400,
						);
					};
					const inSummary = around(summaryOf(session) ?? "");
					if (inSummary) excerpts.push(`(summary) ${inSummary}`);
					for (const message of talk(session)) {
						const hit = around(message.content);
						if (hit) excerpts.push(`(${message.role}) ${hit}`);
						if (excerpts.length >= 3) break;
					}
					const inTitle = session.title.toLowerCase().includes(needle);
					if (!excerpts.length && !inTitle) continue;
					found.push({ ...overview(session), excerpts });
				}
				return { query: request.query, scanned: entries.length, chats: found };
			})(),
		);
	}

	async setContextLimits(
		sessionId: string,
		limits: ContextLimits,
	): Promise<SessionRecord> {
		return this.mutate(sessionId, (session) => {
			session.contextLimits = structuredClone(limits);
			return structuredClone(session);
		});
	}

	async delete(sessionId: string, includeChildren = false): Promise<number> {
		await this.ensureMigrated();
		return this.track(
			(async () => {
				const manifest = await this.loadManifestUnsafe();
				if (!manifest.entries[sessionId]) return 0;
				const children = Object.values(manifest.entries).filter(
					(entry) => entry.parentSessionId === sessionId,
				);
				if (children.length && !includeChildren) {
					throw new Error("session has children; includeChildren is required");
				}
				const pending = [sessionId];
				const toDelete = new Set<string>();
				while (pending.length) {
					const id = pending.pop() as string;
					if (toDelete.has(id)) continue;
					toDelete.add(id);
					for (const entry of Object.values(manifest.entries)) {
						if (entry.parentSessionId === id) pending.push(entry.id);
					}
				}
				let deleted = 0;
				for (const id of toDelete) {
					const removedFile = await this.withFileLock(
						this.sessionFilePath(id),
						async () => {
							const existed = await this.loadSessionFileUnsafe(id);
							if (!existed) return false;
							// Its spend is kept before anything is removed. If the ledger
							// cannot be written the chat is not deleted: losing the record
							// of what was spent is the thing this exists to prevent.
							await this.ledger.record(existed);
							await rm(this.sessionFilePath(id), { force: true });
							await rm(this.historyDir(id), { recursive: true, force: true });
							this.sessionCache.delete(this.sessionFilePath(id));
							return true;
						},
					);
					if (removedFile) deleted++;
				}
				if (toDelete.size) await this.removeManifestEntries(toDelete);
				return deleted;
			})(),
		);
	}

	/** What chats deleted from this store spent (see UsageLedger). */
	listUsageLedger(): Promise<LedgerEntry[]> {
		return this.ledger.list();
	}

	async fork(
		sessionId: string,
		input: {
			id?: string;
			throughMessageId?: string;
			title?: string;
			sideChat?: boolean;
		} = {},
	): Promise<SessionRecord> {
		await this.ensureMigrated();
		const id = input.id ?? randomUUID();
		// Forks of one chat run one at a time, so two quick clicks on "Side chat"
		// cannot both pass the "is there already an untouched one?" check.
		return this.track(
			this.withFileLock(`${this.sessionFilePath(sessionId)}.fork`, () =>
				this.forkLocked(sessionId, id, input),
			),
		);
	}

	private async forkLocked(
		sessionId: string,
		id: string,
		input: {
			id?: string;
			throughMessageId?: string;
			title?: string;
			sideChat?: boolean;
		},
	): Promise<SessionRecord> {
		return this.withFileLock(this.sessionFilePath(id), async () => {
			const source = await this.loadSessionByIdLocked(sessionId);
			if (!source) throw new Error(`unknown session: ${sessionId}`);
			if (await this.loadSessionFileUnsafe(id)) {
				throw new Error(`session already exists: ${id}`);
			}
			let messages = source.messages;
			if (input.throughMessageId) {
				const index = messages.findIndex(
					(message) => message.id === input.throughMessageId,
				);
				if (index < 0)
					throw new Error(`unknown message: ${input.throughMessageId}`);
				messages = messages.slice(0, index + 1);
			}
			// Asking again for a side chat or fork nobody has used yet gives
			// back that one instead of piling up identical copies.
			if (!input.id) {
				const untouched = await this.findUntouchedFork(
					source.id,
					input.sideChat ?? false,
					messages.length,
				);
				if (untouched) return structuredClone(untouched);
			}
			const now = new Date().toISOString();
			const fork: Session = {
				...structuredClone(source),
				// A fork starts without the source chat's worktree; it gets its own.
				workLocation: undefined,
				contextMetadata: Object.fromEntries(
					Object.entries(source.contextMetadata).filter(
						([key]) => key !== "workspaceRoot" && key !== "worktreeBaseCommit",
					),
				),
				id,
				title: input.title ?? source.title,
				createdAt: now,
				updatedAt: now,
				parentSessionId: source.id,
				rootSessionId: source.rootSessionId,
				sideChat: input.sideChat ?? false,
				messages: structuredClone(messages),
				historySegments: [],
				runs: [],
				steeringQueue: [],
			};
			await this.saveSessionFileUnsafe(fork);
			await this.updateManifestEntry(fork);
			return structuredClone(fork);
		});
	}

	/** A chat exported from another HitchQuill (`export(id, "json")`), as a new
	 * chat here: a new id, its messages and compactions, and nothing tied to
	 * where it ran (its worktree, workspace root, runs and queued messages). */
	async importSession(
		exported: unknown,
		input: { title?: string } = {},
	): Promise<SessionRecord> {
		await this.ensureMigrated();
		const source =
			exported && typeof exported === "object" && !Array.isArray(exported)
				? (exported as Record<string, unknown>)
				: undefined;
		if (!source || !Array.isArray(source.messages))
			throw new Error("That is not an exported chat");
		const id = randomUUID();
		const now = new Date().toISOString();
		const metadata =
			source.contextMetadata && typeof source.contextMetadata === "object"
				? (source.contextMetadata as Record<string, unknown>)
				: {};
		const candidate = {
			...structuredClone(source),
			workLocation: undefined,
			contextMetadata: Object.fromEntries(
				Object.entries(metadata).filter(
					([key]) => key !== "workspaceRoot" && key !== "worktreeBaseCommit",
				),
			),
			id,
			title:
				input.title?.trim() ||
				(typeof source.title === "string" && source.title.trim()) ||
				"Imported chat",
			createdAt: typeof source.createdAt === "string" ? source.createdAt : now,
			updatedAt: now,
			parentSessionId: undefined,
			rootSessionId: id,
			sideChat: false,
			historySegments: [],
			compactionSegments: [],
			runs: [],
			steeringQueue: [],
		};
		const parsed = SessionSchema.safeParse(candidate);
		if (!parsed.success)
			throw new Error("That exported chat could not be read here");
		const session = parsed.data as Session;
		return this.track(
			this.withFileLock(this.sessionFilePath(id), async () => {
				await this.saveSessionFileUnsafe(session);
				await this.updateManifestEntry(session);
				return structuredClone(session);
			}),
		);
	}

	/** Another place's newer copy of this chat (`export(id, "json")`): its
	 * messages, compactions, steps and title replace this chat's, which keeps
	 * its id, where it runs, its settings and its queue. The copy holds the
	 * whole history inline, so older segments are no longer needed. */
	async syncSession(
		sessionId: string,
		exported: unknown,
		/** Made here with this id when there is none (another place's chat). */
		options: { create?: boolean } = {},
	): Promise<SessionRecord> {
		const source =
			exported && typeof exported === "object" && !Array.isArray(exported)
				? (exported as Record<string, unknown>)
				: undefined;
		if (!source || !Array.isArray(source.messages))
			throw new Error("That is not an exported chat");
		if (options.create && !(await this.get(sessionId)))
			return this.createSynced(sessionId, source);
		return this.writeExisting(
			sessionId,
			async (session) => {
				// A copy cut to fit (cutMessage) never cuts the chat here: its
				// own messages stay whole, and only what is new is added.
				const kept = await this.keptWithNew(
					session,
					source.messages as unknown[],
				);
				const runs = (Array.isArray(source.runs) ? source.runs : []).map(
					(run) => {
						const record = { ...(run as Record<string, unknown>) };
						// A copy is made between turns: nothing in it is still running.
						if (
							typeof record.status === "string" &&
							[
								"queued",
								"running",
								"waiting_approval",
								"waiting_input",
							].includes(record.status)
						)
							record.status = "interrupted";
						return record;
					},
				);
				const candidate = {
					...structuredClone(session),
					title:
						(typeof source.title === "string" && source.title.trim()) ||
						session.title,
					...(kept
						? // Its stored history stays as it is; only what is new is added.
							{ messages: kept }
						: {
								messages: structuredClone(source.messages),
								compactions: Array.isArray(source.compactions)
									? structuredClone(source.compactions)
									: [],
								historySegments: [],
								compactionSegments: [],
							}),
					runs,
				};
				// The chat was last used when its copy was: lists sort by that.
				const at = (value: unknown) =>
					typeof value === "string" && !Number.isNaN(Date.parse(value))
						? value
						: undefined;
				const parsed = SessionSchema.safeParse({
					...candidate,
					createdAt: at(source.createdAt) ?? session.createdAt,
					updatedAt: at(source.updatedAt) ?? new Date().toISOString(),
				});
				if (!parsed.success)
					throw new Error("That copy of the chat could not be read here");
				Object.assign(session, parsed.data);
				return structuredClone(session);
			},
			{ keepUpdatedAt: true },
		);
	}

	/** From a copy cut to fit (cutMessage): this chat's own messages, all
	 * of them whole, and after them only the copy's messages this chat does
	 * not have (said in the other place since). Undefined for a whole copy,
	 * which replaces the messages as before. Read under the chat's lock, one
	 * stored piece of its history at a time. */
	private async keptWithNew(
		session: SessionRecord,
		messages: unknown[],
	): Promise<unknown[] | undefined> {
		const isNote = (message: unknown) => {
			const id = (message as { id?: unknown }).id;
			return typeof id === "string" && id.startsWith(LEFT_OUT_ID);
		};
		const cut = messages.some((message) => {
			const content = (message as { content?: unknown }).content;
			return (
				isNote(message) ||
				(typeof content === "string" && CUT_NOTE.test(content))
			);
		});
		if (!cut) return undefined;
		const here = new Set(session.messages.map((message) => message.id));
		for (const segment of session.historySegments ?? [])
			for (const message of await this.loadHistorySegmentUnsafe(
				session.id,
				segment.sequence,
			))
				here.add(message.id);
		const added = messages.filter((message) => {
			const id = (message as { id?: unknown }).id;
			return typeof id === "string" && !here.has(id) && !isNote(message);
		});
		return [...structuredClone(session.messages), ...structuredClone(added)];
	}

	/** Another place's chat, made here under the same id (one store,
	 * docs/design/one-store.md): its whole history, its parent and kind, and
	 * its times; where it runs and its queue are this place's own. */
	private async createSynced(
		id: string,
		source: Record<string, unknown>,
	): Promise<SessionRecord> {
		await this.ensureMigrated();
		const now = new Date().toISOString();
		const at = (value: unknown) =>
			typeof value === "string" && !Number.isNaN(Date.parse(value))
				? value
				: undefined;
		const metadata =
			source.contextMetadata && typeof source.contextMetadata === "object"
				? (source.contextMetadata as Record<string, unknown>)
				: {};
		const text = (value: unknown) =>
			typeof value === "string" && value.trim() ? value : undefined;
		const candidate = {
			...structuredClone(source),
			id,
			workLocation: undefined,
			contextMetadata: Object.fromEntries(
				Object.entries(metadata).filter(
					([key]) => key !== "workspaceRoot" && key !== "worktreeBaseCommit",
				),
			),
			title: text(source.title)?.trim() || "Chat",
			createdAt: at(source.createdAt) ?? now,
			updatedAt: at(source.updatedAt) ?? now,
			parentSessionId: text(source.parentSessionId),
			rootSessionId: text(source.rootSessionId) ?? id,
			sideChat: source.sideChat === true,
			historySegments: [],
			compactionSegments: [],
			runs: (Array.isArray(source.runs) ? source.runs : []).map((run) => {
				const record = { ...(run as Record<string, unknown>) };
				if (
					typeof record.status === "string" &&
					["queued", "running", "waiting_approval", "waiting_input"].includes(
						record.status,
					)
				)
					record.status = "interrupted";
				return record;
			}),
			steeringQueue: [],
		};
		const parsed = SessionSchema.safeParse(candidate);
		if (!parsed.success)
			throw new Error("That copy of the chat could not be read here");
		const session = parsed.data as Session;
		return this.track(
			this.withFileLock(this.sessionFilePath(id), async () => {
				await this.saveSessionFileUnsafe(session);
				await this.updateManifestEntry(session);
				return structuredClone(session);
			}),
		);
	}

	/** A child of `parentId` of this kind that was never run, edited or queued. */
	private async findUntouchedFork(
		parentId: string,
		sideChat: boolean,
		messageCount: number,
	): Promise<Session | undefined> {
		const manifest = await this.loadManifestUnsafe();
		const candidates = Object.values(manifest.entries)
			.filter(
				(entry) =>
					entry.parentSessionId === parentId && entry.sideChat === sideChat,
			)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
		for (const entry of candidates) {
			const child = await this.loadSessionByIdLocked(entry.id);
			if (
				child &&
				child.runs.length === 0 &&
				child.steeringQueue.length === 0 &&
				child.messages.length === messageCount
			)
				return child;
		}
		return undefined;
	}

	async beginRun(
		sessionId: string,
		runId: string,
		prompt: string,
		options: {
			model?: string;
			profileId?: string;
			mode?: string;
			contextMetadata?: Record<string, unknown>;
			persistPrompt?: boolean;
			criteria?: string[];
			messageId?: string;
			images?: ImageAttachment[];
			messageMetadata?: Record<string, unknown>;
		} = {},
	): Promise<SessionRun> {
		return this.mutate(sessionId, (session, now) => {
			if (session.runs.some((run) => run.id === runId)) {
				throw new Error(`duplicate run: ${runId}`);
			}
			const run: SessionRun = {
				id: runId,
				sessionId,
				status: "running",
				startedAt: now,
				updatedAt: now,
				...(options.model ? { model: options.model } : {}),
				criteria: [...(options.criteria ?? [])],
				evidence: [],
			};
			session.runs.push(run);
			if (options.persistPrompt !== false) {
				session.messages.push({
					id: options.messageId ?? randomUUID(),
					role: "user",
					content: prompt,
					images: options.images ?? [],
					createdAt: now,
					runId,
					...(options.messageMetadata
						? { metadata: structuredClone(options.messageMetadata) }
						: {}),
				});
			}
			if (session.title === "New conversation")
				session.title = defaultTitle(prompt);
			if (options.model !== undefined) session.activeModel = options.model;
			if (options.profileId !== undefined)
				session.activeProfileId = options.profileId;
			if (options.mode !== undefined) session.activeMode = options.mode;
			if (options.contextMetadata) {
				session.contextMetadata = {
					...session.contextMetadata,
					...options.contextMetadata,
				};
			}
			return structuredClone(run);
		});
	}

	async setActiveModel(
		sessionId: string,
		model: string,
	): Promise<SessionRecord> {
		return this.mutate(sessionId, (session) => {
			session.activeModel = model;
			return structuredClone(session);
		});
	}

	async mergeContextMetadata(
		sessionId: string,
		contextMetadata: Record<string, unknown>,
	): Promise<SessionRecord> {
		return this.mutate(sessionId, (session) => {
			session.contextMetadata = {
				...session.contextMetadata,
				...contextMetadata,
			};
			return structuredClone(session);
		});
	}

	async enqueueSteering(
		input: Omit<SteeringMessage, "createdAt" | "updatedAt" | "position">,
	): Promise<{ message: SteeringMessage; created: boolean }> {
		return this.mutate(input.sessionId, (session, now) => {
			const existing = session.steeringQueue.find(
				(message) => message.id === input.id,
			);
			if (existing) {
				if (
					existing.prompt !== input.prompt ||
					existing.runId !== input.runId
				) {
					throw new Error(`client message id conflict: ${input.id}`);
				}
				return { message: structuredClone(existing), created: false };
			}
			const persisted = session.messages.find(
				(message) => message.id === input.id && message.role === "user",
			);
			if (persisted) {
				if (persisted.content !== input.prompt) {
					throw new Error(`client message id conflict: ${input.id}`);
				}
				const run = session.runs.find(
					(candidate) => candidate.id === persisted.runId,
				);
				return {
					message: {
						...structuredClone(input),
						runId: run?.id ?? input.runId,
						createdAt: persisted.createdAt,
						updatedAt: run?.updatedAt ?? persisted.createdAt,
						position: -1,
					},
					created: false,
				};
			}
			const message: SteeringMessage = {
				...structuredClone(input),
				createdAt: now,
				updatedAt: now,
				position: session.steeringQueue.length,
			};
			session.steeringQueue.push(message);
			session.runs.push({
				id: message.runId,
				sessionId: input.sessionId,
				status: "queued",
				startedAt: now,
				updatedAt: now,
				criteria: [...message.criteria],
				evidence: [],
			});
			return { message: structuredClone(message), created: true };
		});
	}

	async startNextSteering(
		sessionId: string,
		expectedMessageId?: string,
	): Promise<SteeringMessage | undefined> {
		return this.mutate(sessionId, (session, now) => {
			if (
				expectedMessageId &&
				session.steeringQueue[0]?.id !== expectedMessageId
			)
				return undefined;
			const message = session.steeringQueue.shift();
			if (!message) return undefined;
			session.steeringQueue.forEach((item, index) => {
				item.position = index;
				item.updatedAt = now;
			});
			const run = session.runs.find(
				(candidate) => candidate.id === message.runId,
			);
			if (!run) throw new Error(`queued run is missing: ${message.runId}`);
			run.status = "running";
			run.updatedAt = now;
			session.messages.push({
				id: message.id,
				role: "user",
				content: message.prompt,
				images: message.images,
				createdAt: now,
				runId: message.runId,
				metadata: {
					clientMessageId: message.id,
					gracefullySteered: true,
					...(message.hidden ? { hidden: true } : {}),
					...followUpMetadata(message),
				},
			});
			return structuredClone({ ...message, position: 0, updatedAt: now });
		});
	}

	async listSteering(sessionId: string): Promise<SteeringMessage[]> {
		const session = await this.get(sessionId);
		if (!session) throw new Error(`unknown session: ${sessionId}`);
		return structuredClone(session.steeringQueue);
	}

	async removeSteering(
		sessionId: string,
		messageId: string,
	): Promise<SteeringMessage | undefined> {
		return this.mutate(sessionId, (session, now) => {
			const index = session.steeringQueue.findIndex(
				(message) => message.id === messageId,
			);
			if (index < 0) return undefined;
			const [removed] = session.steeringQueue.splice(index, 1);
			const run = session.runs.find(
				(candidate) => candidate.id === removed?.runId,
			);
			if (run) {
				run.status = "cancelled";
				run.error = "queued message removed";
				run.updatedAt = now;
				run.completedAt = now;
			}
			session.steeringQueue.forEach((item, position) => {
				item.position = position;
				item.updatedAt = now;
			});
			return removed ? structuredClone(removed) : undefined;
		});
	}

	/** Drops every queued message of a chat, cancelling the run each was waiting
	 * to become. Returns how many were dropped. */
	async clearSteering(sessionId: string): Promise<number> {
		if (!(await this.get(sessionId))?.steeringQueue.length) return 0;
		return this.mutate(sessionId, (session, now) => {
			const dropped = session.steeringQueue.splice(0);
			for (const message of dropped) {
				const run = session.runs.find(
					(candidate) =>
						candidate.id === message.runId && candidate.status === "queued",
				);
				if (run) {
					run.status = "cancelled";
					run.error = "the orchestration was stopped";
					run.updatedAt = now;
					run.completedAt = now;
				}
			}
			return dropped.length;
		});
	}

	async updateSteering(
		sessionId: string,
		messageId: string,
		prompt: string,
		delivery?: SteeringMessage["delivery"],
		/** The images the message ends with; undefined leaves them as they are. */
		images?: ImageAttachment[],
	): Promise<SteeringMessage> {
		return this.mutate(sessionId, (session, now) => {
			const message = session.steeringQueue.find(
				(item) => item.id === messageId,
			);
			if (!message) throw new Error(`queued message not found: ${messageId}`);
			const nextImages = images ?? message.images;
			if (!prompt.trim() && nextImages.length === 0)
				throw new Error("A message needs text or an image attachment.");
			message.prompt = prompt;
			if (images) message.images = structuredClone(images);
			if (delivery) message.delivery = delivery;
			message.updatedAt = now;
			return structuredClone(message);
		});
	}

	/** Mid-turn steering: remove every queued `next_step` message, persist each
	 * as a user message of the active run `runId`, and drop the placeholder
	 * queued run that enqueueSteering created for it (it never runs). */
	async takeNextStepSteering(
		sessionId: string,
		runId: string,
	): Promise<SteeringMessage[]> {
		if (!(await this.get(sessionId))?.steeringQueue.length) return [];
		return this.mutate(sessionId, (session, now) => {
			const taken = session.steeringQueue.filter(
				(message) => message.delivery === "next_step",
			);
			if (!taken.length) return [];
			const ids = new Set(taken.map((message) => message.id));
			const placeholderRuns = new Set(taken.map((message) => message.runId));
			session.steeringQueue = session.steeringQueue.filter(
				(message) => !ids.has(message.id),
			);
			session.steeringQueue.forEach((item, position) => {
				item.position = position;
				item.updatedAt = now;
			});
			session.runs = session.runs.filter(
				(run) =>
					run.id === runId ||
					!placeholderRuns.has(run.id) ||
					run.status !== "queued",
			);
			for (const message of taken)
				session.messages.push({
					id: message.id,
					role: "user",
					content: message.prompt,
					images: message.images,
					createdAt: now,
					runId,
					metadata: {
						clientMessageId: message.id,
						steeredMidTurn: true,
						steeringRunId: message.runId,
						...(message.hidden ? { hidden: true } : {}),
						...followUpMetadata(message),
					},
				});
			return structuredClone(taken);
		});
	}

	/** Record where an "auto" follow-up went, on its queued entry and/or its
	 * delivered user message (followup/reroute keeps both current). */
	async setFollowUpRoute(
		sessionId: string,
		messageId: string,
		followUp: NonNullable<SteeringMessage["followUp"]>,
	): Promise<void> {
		await this.mutate(sessionId, (session) => {
			const queued = session.steeringQueue.find(
				(item) => item.id === messageId,
			);
			if (queued) queued.followUp = structuredClone(followUp);
			const message = session.messages.find(
				(item) => item.id === messageId && item.role === "user",
			);
			if (message)
				message.metadata = {
					...message.metadata,
					...followUpMetadata({ followUp }),
				};
		});
	}

	/** Remove a user message (a routed follow-up being moved back into the
	 * steering queue, which persists it again on delivery). */
	async removeUserMessage(
		sessionId: string,
		messageId: string,
	): Promise<boolean> {
		return this.mutate(sessionId, (session) => {
			const index = session.messages.findIndex(
				(message) => message.id === messageId && message.role === "user",
			);
			if (index < 0) return false;
			session.messages.splice(index, 1);
			return true;
		});
	}

	async recordRunPlan(
		sessionId: string,
		runId: string,
		plan: NonNullable<SessionRun["plan"]>,
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			run.plan = structuredClone(plan);
			run.updatedAt = now;
		});
	}

	async setActiveMode(sessionId: string, mode: string): Promise<void> {
		await this.mutate(sessionId, (session) => {
			session.activeMode = mode;
		});
	}

	/** Truncate the active transcript to just before `toMessageId`, keeping
	 * the session id. The dropped tail (and the runs that only it referenced)
	 * is archived in `session.rewinds`, and a compaction summarizing dropped
	 * messages is rolled back so they are never replayed. */
	async rewind(
		sessionId: string,
		toMessageId: string,
		options: { restoreCode?: boolean; restoredFiles?: string[] } = {},
	): Promise<{ removed: Message[]; runIds: string[] }> {
		return this.mutate(sessionId, (session, now) => {
			const index = session.messages.findIndex(
				(message) => message.id === toMessageId,
			);
			if (index < 0)
				throw new Error(
					`message ${toMessageId} is not in the active transcript; fork the chat instead`,
				);
			const removed = session.messages.splice(index);
			const removedIds = new Set(removed.map((message) => message.id));
			const remainingRunIds = new Set(
				session.messages.map((message) => message.runId).filter(Boolean),
			);
			const runIds = [
				...new Set(
					removed
						.map((message) => message.runId)
						.filter((runId): runId is string => Boolean(runId)),
				),
			].filter((runId) => !remainingRunIds.has(runId));
			const dropped = new Set(runIds);
			session.runs = session.runs.filter((run) => !dropped.has(run.id));
			const active = session.compactions.find(
				(item) => item.id === session.activeCompactionId,
			);
			if (
				active &&
				(removedIds.has(active.throughMessageId) ||
					active.sourceMessageIds.some((id) => removedIds.has(id)))
			) {
				active.status = "rolled-back";
				const parent = session.compactions.find(
					(item) =>
						active.parentSummaryIds.includes(item.id) &&
						!removedIds.has(item.throughMessageId),
				);
				if (parent) parent.status = "active";
				session.activeCompactionId = parent?.id;
			}
			if (
				session.compaction &&
				removedIds.has(session.compaction.throughMessageId)
			)
				session.compaction = undefined;
			session.rewinds = [
				...(session.rewinds ?? []),
				{
					id: randomUUID(),
					rewoundAt: now,
					toMessageId,
					restoreCode: options.restoreCode === true,
					restoredFiles: options.restoredFiles ?? [],
					runIds,
					messages: structuredClone(removed),
				},
			].slice(-20);
			return { removed: structuredClone(removed), runIds };
		});
	}

	/** What replaying this conversation would cost now, in estimated tokens. */
	async estimateReplayTokens(sessionId: string): Promise<number | undefined> {
		const session = await this.get(sessionId);
		if (!session) return undefined;
		return replayWithActiveCompaction(session, Number.MAX_SAFE_INTEGER).reduce(
			(total, message) => total + messageTokens(message),
			0,
		);
	}

	/** Compact the conversation now (session/compact), regardless of the
	 * automatic threshold. */
	async compactNow(
		sessionId: string,
		input: { targetTokens: number; minRecentTurns: number; model?: string },
	): Promise<{
		record: CompactionRecord;
		beforeTokens: number;
		afterTokens: number;
	}> {
		return this.writeExisting(sessionId, (session) => {
			const replayTokens = () =>
				replayWithActiveCompaction(session, Number.MAX_SAFE_INTEGER).reduce(
					(total, message) => total + messageTokens(message),
					0,
				);
			const beforeTokens = replayTokens();
			const compactKeeping = (recentTurns: number) =>
				createCompactionRecord(
					session,
					input.targetTokens,
					recentTurns,
					"deterministic-compaction",
					undefined,
					input.model,
				);
			let record = compactKeeping(input.minRecentTurns);
			// A chat can be one huge turn: the retained recent turns are then the
			// whole transcript and nothing sits before them. When the replay is
			// larger than the target, keep fewer recent turns instead of refusing.
			if (!record && beforeTokens > input.targetTokens) {
				for (
					let recentTurns = input.minRecentTurns - 1;
					recentTurns >= 0 && !record;
					recentTurns--
				)
					record = compactKeeping(recentTurns);
			}
			if (!record)
				throw new Error(
					"Nothing to compact yet: the conversation has no completed turns outside the retained recent context.",
				);
			const existing = session.compactions.find(
				(item) => item.id === record.id,
			);
			activateCompaction(session, existing ?? record);
			return {
				record: structuredClone(existing ?? record),
				beforeTokens,
				afterTokens: replayTokens(),
			};
		});
	}

	async reorderSteering(
		sessionId: string,
		messageId: string,
		position: number,
	): Promise<SteeringMessage[]> {
		return this.mutate(sessionId, (session, now) => {
			const index = session.steeringQueue.findIndex(
				(message) => message.id === messageId,
			);
			if (index < 0) throw new Error(`queued message not found: ${messageId}`);
			const [message] = session.steeringQueue.splice(index, 1);
			session.steeringQueue.splice(
				Math.min(position, session.steeringQueue.length),
				0,
				message as SteeringMessage,
			);
			session.steeringQueue.forEach((item, itemPosition) => {
				item.position = itemPosition;
				item.updatedAt = now;
			});
			return structuredClone(session.steeringQueue);
		});
	}

	/** Explicit scan of session files for callers that need a fresh steering
	 * view. Daemon startup reuses the bounded recovery scan instead. */
	async sessionsWithSteering(): Promise<string[]> {
		await this.ensureMigrated();
		return this.track(
			(async () => {
				const ids: string[] = [];
				for (const id of await this.listSessionFileIds()) {
					const session = await this.loadSessionFileUnsafe(id);
					if (session && session.steeringQueue.length > 0) ids.push(id);
				}
				return ids;
			})(),
		);
	}

	/** How many follow-ups are waiting in a chat, without copying the chat. */
	async steeringCount(sessionId: string): Promise<number> {
		// Answered from what the last read or write of the chat saw: this is
		// asked for every running chat on every poll of the health view, and
		// taking the chat's lock and decrypting a multi-megabyte transcript each
		// time stalled the very chat it was reporting on.
		const known = this.steeringCounts.get(sessionId);
		if (known !== undefined) return known;
		await this.ensureMigrated();
		return this.track(
			this.withFileLock(
				this.sessionFilePath(sessionId),
				async () =>
					(await this.loadSessionFileUnsafe(sessionId))?.steeringQueue.length ??
					0,
			),
		);
	}

	async addMessage(
		sessionId: string,
		message: Message | Omit<Message, "id" | "createdAt">,
	): Promise<Message> {
		return this.mutate(sessionId, (session, now) => {
			const complete: Message = {
				id: "id" in message ? message.id : randomUUID(),
				createdAt: "createdAt" in message ? message.createdAt : now,
				...message,
			};
			session.messages.push(complete);
			return structuredClone(complete);
		});
	}

	/** Replaces the message with the same id in place (keeping its position
	 * and creation time), or appends it. Streamed assistant text is
	 * checkpointed this way, so the final message replaces its partial. */
	async upsertMessage(
		sessionId: string,
		message: Omit<Message, "createdAt"> & { createdAt?: string },
	): Promise<Message> {
		return this.mutate(sessionId, (session, now) => {
			const index = session.messages.findIndex(
				(candidate) => candidate.id === message.id,
			);
			const existing = index >= 0 ? session.messages[index] : undefined;
			const { metadata, ...rest } = message;
			const complete: Message = {
				...rest,
				createdAt: existing?.createdAt ?? message.createdAt ?? now,
				...(metadata && Object.keys(metadata).length ? { metadata } : {}),
			};
			if (index >= 0) session.messages[index] = complete;
			else session.messages.push(complete);
			return structuredClone(complete);
		});
	}

	async updateRun(
		sessionId: string,
		runId: string,
		status: RunStatus,
		error?: string,
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			run.status = status;
			run.updatedAt = now;
			run.error = error;
			if (terminalStatuses.includes(status)) run.completedAt = now;
		});
	}

	/** Record the model a run actually used (after Auto or routing picked
	 * one), so a restored turn can name it. */
	async recordRunModel(
		sessionId: string,
		runId: string,
		model: string,
	): Promise<void> {
		await this.mutate(sessionId, (session) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			// Throwing before the write keeps an unknown session from being
			// synthesized on disk.
			if (!run) throw new Error(`unknown run: ${runId}`);
			run.model = model;
		});
	}

	/**
	 * Drops the orchestrator's resolved check-ins: a check-in whose whole run was
	 * the prompt and a bare "No change" reply. They carry nothing, the chat
	 * re-reads them on every later turn, and a long orchestration had over a
	 * hundred. Returns how many were dropped.
	 */
	async pruneQuietCheckIns(sessionId: string): Promise<number> {
		return this.mutate(sessionId, (session) => {
			const quiet = /^\s*no change\.?\s*$/i;
			const byRun = new Map<string, Message[]>();
			for (const message of session.messages)
				if (message.runId)
					byRun.set(message.runId, [
						...(byRun.get(message.runId) ?? []),
						message,
					]);
			const drop = new Set<string>();
			for (const [, messages] of byRun) {
				const [first, ...rest] = messages;
				if (
					first?.role !== "user" ||
					!first.content.startsWith("Automatic check-in on your child chats.")
				)
					continue;
				const answers = rest.filter((message) => !message.metadata?.reasoning);
				if (
					answers.length === 1 &&
					answers[0]?.role === "assistant" &&
					!answers[0].toolRequest &&
					quiet.test(answers[0].content)
				)
					for (const message of messages) drop.add(message.id);
			}
			if (drop.size === 0) return 0;
			session.messages = session.messages.filter(
				(message) => !drop.has(message.id),
			);
			return drop.size;
		});
	}

	async recordRunUsage(
		sessionId: string,
		runId: string,
		usage: NonNullable<SessionRun["usage"]>,
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			run.primaryUsage = structuredClone(usage);
			run.usage = combinedRunUsage(run);
			run.updatedAt = now;
		});
	}

	async recordRunContextUsage(
		sessionId: string,
		runId: string,
		usage: NonNullable<SessionRun["contextUsage"]>,
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			run.contextUsage = structuredClone(usage);
			run.updatedAt = now;
		});
	}

	async recordSubagentRunUsage(
		sessionId: string,
		runId: string,
		subagentRunId: string,
		usage: RunUsage,
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			const children = run.subagentUsages ?? [];
			const existing = children.find(
				(candidate) => candidate.subagentRunId === subagentRunId,
			);
			if (existing) existing.usage = structuredClone(usage);
			else children.push({ subagentRunId, usage: structuredClone(usage) });
			run.subagentUsages = children;
			run.usage = combinedRunUsage(run);
			run.updatedAt = now;
		});
	}

	async recordAuxiliaryRunUsage(
		sessionId: string,
		runId: string,
		purpose: string,
		usage: RunUsage,
		options: { background?: boolean } = {},
	): Promise<number> {
		// Every helper call is billed, so each is kept: two compactions or two
		// follow-up answers in one run are two calls, not one. Returns where it
		// sits, which is part of the key the usage report sends it under.
		// A background helper (the memory learner reading an idle chat) is not
		// the chat changing: it keeps the chat's and the run's times, so the chat
		// does not jump up the list, look new to the next sweep and be read
		// again, or be uploaded again by store sync.
		let position = -1;
		await this.mutate(
			sessionId,
			(session, now) => {
				const run = session.runs.find((candidate) => candidate.id === runId);
				if (!run) throw new Error(`unknown run: ${runId}`);
				const items = run.auxiliaryUsages ?? [];
				position = items.length;
				items.push({ purpose, usage: structuredClone(usage) });
				run.auxiliaryUsages = items;
				run.usage = combinedRunUsage(run);
				if (!options.background) run.updatedAt = now;
			},
			{ touch: !options.background },
		);
		return position;
	}

	async recordEvidence(
		sessionId: string,
		runId: string,
		evidence: SessionRun["evidence"][number],
	): Promise<void> {
		await this.mutate(sessionId, (session, now) => {
			const run = session.runs.find((candidate) => candidate.id === runId);
			if (!run) throw new Error(`unknown run: ${runId}`);
			if (!run.evidence.some((item) => item.digest === evidence.digest)) {
				run.evidence.push(structuredClone(evidence));
			}
			run.updatedAt = now;
		});
	}

	async resumablePrompt(sessionId: string, runId?: string): Promise<string> {
		return this.readOne(sessionId, async (session) => {
			if (!session) throw new Error(`unknown session: ${sessionId}`);
			const run = runId
				? session.runs.find((candidate) => candidate.id === runId)
				: [...session.runs]
						.reverse()
						.find((candidate) => resumableStatuses.includes(candidate.status));
			if (!run || !resumableStatuses.includes(run.status)) {
				throw new Error("no stopped run is available to resume");
			}
			let prompt = session.messages.find(
				(message) => message.runId === run.id && message.role === "user",
			);
			if (!prompt || prompt.metadata?.archivedContent) {
				for (const segment of [...(session.historySegments ?? [])].reverse()) {
					if (!segment.runIds.includes(run.id)) continue;
					const messages = await this.loadHistorySegmentUnsafe(
						session.id,
						segment.sequence,
					);
					prompt = messages.find(
						(message) => message.runId === run.id && message.role === "user",
					);
					if (prompt) break;
				}
			}
			if (!prompt) throw new Error("stopped run has no durable prompt");
			return prompt.content;
		});
	}

	async prepareReplay(
		sessionId: string,
		options:
			| number
			| {
					limits: EffectiveContextLimits;
					attachmentTokens?: number;
					rollingSummary?: { text: string; updatedAt: string };
					/** A summary the model wrote of this chat (forked from its warm
					 * cache). Used as the text of a compaction this replay makes, and
					 * for nothing else. */
					forkSummary?: { text: string; updatedAt: string; model?: string };
					/** Called when this replay activated a new compaction. */
					onCompaction?: (info: {
						compactionId: string;
						beforeTokens: number;
						afterTokens: number;
					}) => void;
			  } = 16_000,
	): Promise<Message[]> {
		// Reading a chat back (its context meter, a turn about to start, a
		// compaction made on the way) is not something happening in it: its
		// time stays, and a turn's own messages and run move it.
		return this.readBack(sessionId, async (session) => {
			undoEmptyCompactions(session);
			if (!session.taskHandoff && session.historySegments?.length) {
				let user: Message | undefined;
				let assistant: Message | undefined;
				for (const segment of [...session.historySegments].reverse()) {
					const archived = await this.loadHistorySegmentUnsafe(
						session.id,
						segment.sequence,
					);
					for (const message of archived.reverse()) {
						if (!user && message.role === "user" && message.content.trim())
							user = message;
						if (
							!assistant &&
							message.role === "assistant" &&
							!message.toolRequest &&
							!message.metadata?.reasoning &&
							!message.metadata?.backgroundTask &&
							message.content.trim()
						)
							assistant = message;
						if (user && assistant) break;
					}
					if (user && assistant) break;
				}
				session.taskHandoff = {
					...(user ? { user: handoffExcerpt(user.content, 1_600) } : {}),
					...(assistant &&
					(!user ||
						Date.parse(assistant.createdAt) >= Date.parse(user.createdAt))
						? {
								assistant: handoffExcerpt(assistant.content, 1_600),
								assistantRunId: assistant.runId,
							}
						: {}),
					updatedAt:
						assistant?.createdAt ?? user?.createdAt ?? session.updatedAt,
				};
			}
			const limits =
				typeof options === "number"
					? legacyReplayLimits(options)
					: options.limits;
			const attachmentTokens =
				typeof options === "number" ? 0 : (options.attachmentTokens ?? 0);
			const failureRecovery = await this.recentFailedRunContextUnsafe(session);
			const withFailureRecovery = (replayed: Message[]): Message[] => {
				// Every turn that failed, was stopped or was interrupted keeps its
				// recorded steps in replay, followed by a note of how it ended.
				const messages = withRunOutcomeNotes(session, replayed);
				// The bounded recovery digest is only needed when the failed turn's
				// start is no longer in replay (archived or compacted away). When
				// the whole turn is present its steps and outcome note say more,
				// and a prepended digest would shift the cached prompt prefix.
				if (
					!failureRecovery ||
					messages.some(
						(message) =>
							message.role === "user" &&
							message.runId === failureRecovery.runId &&
							!message.metadata?.runOutcome,
					)
				)
					return messages;
				// Preserve the archived-history checkpoint as the replay's first
				// message; the recovery note supplements rather than replaces it.
				return messages[0]?.metadata?.historyCheckpoint
					? [messages[0], failureRecovery, ...messages.slice(1)]
					: [failureRecovery, ...messages];
			};
			const historyBudget = Math.max(
				1,
				limits.maxInputTokens -
					Math.min(attachmentTokens, limits.totalAttachmentTokens) -
					(failureRecovery ? estimateTokens(failureRecovery.content) : 0),
			);
			const rollingSummary =
				typeof options === "number" ? undefined : options.rollingSummary;
			if (
				rollingSummary &&
				session.historySummary &&
				Date.parse(rollingSummary.updatedAt) >=
					Date.parse(session.historySummary.updatedAt)
			) {
				session.historySummary = rollingSummary;
			}
			// What this turn would send as it stands. Compaction is decided on
			// that, not on every message the chat ever had: counting those, a chat
			// past the trigger compacted again on every turn, each time moving the
			// summary at the start of the replay and so rewriting the whole cached
			// conversation.
			const currentTokens = replayTokenCount(currentReplay(session));
			if (
				limits.strategy === "off" ||
				(currentTokens < limits.compactionThresholdTokens &&
					currentTokens <= historyBudget)
			) {
				// A user-approved provider summary can carry facts that the
				// checkpoint's short verbatim excerpts do not. Keep it in replay
				// even when the reduced active tail is below the threshold.
				return withFailureRecovery(
					session.activeCompactionId
						? replayWithActiveCompaction(session, historyBudget)
						: replayWithHistorySummary(
								session,
								structuredClone(session.messages),
							),
				);
			}
			if (limits.strategy === "manual") {
				return withFailureRecovery(
					replayWithActiveCompaction(session, historyBudget),
				);
			}
			// Fewer recent turns than configured are kept only when the configured
			// number leaves nothing to summarize (a chat that is one huge turn).
			// The bare-number budget of older callers keeps its exact behavior.
			const initial = compactionRecordKeepingFewerTurnsIfNeeded(
				session,
				limits.targetPostCompactionTokens,
				limits.minRecentTurns,
				typeof options !== "number",
			);
			let record = initial?.record;
			const keptRecentTurns = initial?.recentTurns ?? limits.minRecentTurns;
			const summary =
				(typeof options === "number" ? undefined : options.forkSummary) ??
				rollingSummary;
			if (record && summary) {
				const through = session.messages.find(
					(message) => message.id === record?.throughMessageId,
				);
				if (
					through &&
					Date.parse(summary.updatedAt) >= Date.parse(through.createdAt)
				) {
					record = createCompactionRecord(
						session,
						limits.targetPostCompactionTokens,
						keptRecentTurns,
						"provider-summary",
						summary.text,
						typeof options === "number"
							? undefined
							: options.forkSummary?.model,
					);
				}
			}
			// The configured compaction target is a summary-size target, not a
			// total-replay target. A large retained recent tail can therefore leave
			// summary + tail over the actual history budget. Size the summary around
			// that tail before activating it so the post-compaction meter and the
			// provider both see the same bounded replay.
			if (record && typeof options !== "number") {
				let selected: CompactionRecord = record;
				const replayTokensFor = (candidate: CompactionRecord): number => {
					const preview = structuredClone(session);
					activateCompaction(preview, structuredClone(candidate));
					return replayWithActiveCompaction(preview, historyBudget).reduce(
						(total, message) => total + messageTokens(message),
						0,
					);
				};
				const previewTokens = replayTokensFor(selected);
				const overflow = Math.max(0, previewTokens - historyBudget);
				if (overflow > 0 && selected.estimatedTokens > 32) {
					const fittedTarget = Math.max(
						32,
						selected.estimatedTokens - overflow - 16,
					);
					selected =
						createCompactionRecord(
							session,
							fittedTarget,
							keptRecentTurns,
							selected.kind,
							selected.kind === "provider-summary" ? summary?.text : undefined,
							selected.model,
						) ?? selected;
				}
				// A model switch can shrink the input window below the retained
				// recent tail. Shrinking only the summary cannot fix that. Include
				// progressively older recent turns in the summary until replay fits.
				// At the working size it must also land well under the trigger, or
				// the next turn compacts again; the turn in progress is always kept.
				const fitBudget = compactsAtWorkingSize(limits)
					? Math.min(
							historyBudget,
							Math.floor(limits.compactionThresholdTokens / 2),
						)
					: historyBudget;
				const fewestTurns = fewestWorkingSizeTurns(session, limits);
				if (replayTokensFor(selected) > fitBudget) {
					for (
						let recentTurns = keptRecentTurns - 1;
						recentTurns >= fewestTurns;
						recentTurns--
					) {
						const candidate = createCompactionRecord(
							session,
							Math.min(selected.estimatedTokens, Math.max(256, fitBudget / 4)),
							recentTurns,
							selected.kind,
							selected.kind === "provider-summary" ? summary?.text : undefined,
							selected.model,
						);
						if (!candidate) continue;
						if (replayTokensFor(candidate) < replayTokensFor(selected))
							selected = candidate;
						if (replayTokensFor(selected) <= fitBudget) break;
					}
				}
				record = selected;
				// A compaction that barely shrinks the replay (the recent turns
				// are most of it) costs a full cache rewrite for little, and would
				// fire again next turn: keep the replay as it is.
				if (
					compactsAtWorkingSize(limits) &&
					currentTokens <= historyBudget &&
					replayTokensFor(selected) > currentTokens * 0.85
				)
					record = undefined;
			}
			const replayTokens = (messages: Message[]) =>
				messages.reduce((total, message) => total + messageTokens(message), 0);
			// What would have been replayed without this compaction. Long chats
			// slide their compaction forward every turn; only report one that
			// materially shrank the replay.
			const beforeTokens =
				record && typeof options !== "number" && options.onCompaction
					? replayTokens(replayWithActiveCompaction(session, historyBudget))
					: 0;
			const previousCompactionId = session.activeCompactionId;
			if (record) activateCompaction(session, record);
			const replay = withFailureRecovery(
				replayWithActiveCompaction(session, historyBudget),
			);
			const afterTokens = replayTokens(replay);
			if (
				record &&
				typeof options !== "number" &&
				options.onCompaction &&
				session.activeCompactionId !== previousCompactionId &&
				beforeTokens - afterTokens >= Math.max(64, beforeTokens * 0.1)
			)
				options.onCompaction({
					compactionId: record.id,
					beforeTokens,
					afterTokens,
				});
			return replay;
		});
	}

	/**
	 * Whether the next prepareReplay would compact this chat, and the replay as
	 * it stands without `excludeRunId`'s messages (the turn being started): the
	 * conversation the chat last sent, from which a summary can be forked while
	 * its cache is warm. Changes nothing.
	 */
	async compactionPreview(
		sessionId: string,
		options: {
			limits: EffectiveContextLimits;
			attachmentTokens?: number;
			excludeRunId?: string;
		},
	): Promise<{ due: boolean; history: Message[]; tokens: number }> {
		return this.readOne(sessionId, (session) => {
			if (!session) return { due: false, history: [], tokens: 0 };
			const replay = currentReplay(session);
			const tokens = replayTokenCount(replay);
			const { limits } = options;
			const historyBudget = Math.max(
				1,
				limits.maxInputTokens -
					Math.min(options.attachmentTokens ?? 0, limits.totalAttachmentTokens),
			);
			const over =
				tokens >= limits.compactionThresholdTokens || tokens > historyBudget;
			// What a compaction keeping only the latest turn could fold away: when
			// that is little, prepareReplay keeps the replay as it is.
			const foldable = replayTokenCount(
				resolveCompactionSource(
					session,
					fewestWorkingSizeTurns(session, limits),
				).source,
			);
			const due =
				limits.strategy === "auto" &&
				over &&
				(!compactsAtWorkingSize(limits) || foldable >= tokens * 0.15);
			const history = withRunOutcomeNotes(session, replay).filter(
				(message) =>
					!options.excludeRunId || message.runId !== options.excludeRunId,
			);
			return { due, history, tokens };
		});
	}

	/** Recover bounded progress from a failed turn without replaying archived
	 * tool arguments or tool output, which may contain sensitive data. */
	private async recentFailedRunContextUnsafe(
		session: Session,
	): Promise<Message | undefined> {
		const latestTerminal = [...session.runs]
			.reverse()
			.find(
				(run) =>
					!["queued", "running", "waiting_approval", "waiting_input"].includes(
						run.status,
					),
			);
		if (
			!latestTerminal ||
			!["failed", "interrupted", "cancelled"].includes(latestTerminal.status)
		)
			return undefined;
		const runId = latestTerminal.id;
		const retained: Message[] = session.messages
			.filter(
				(message) =>
					message.runId === runId && !message.metadata?.archivedContent,
			)
			.slice(-32);
		let scannedBytes = 0;
		let archivedNarrative: Message | undefined;
		for (const segment of [...(session.historySegments ?? [])].reverse()) {
			if (
				(retained.length >= 16 &&
					(session.taskHandoff?.assistantRunId === runId ||
						archivedNarrative ||
						retained.some(
							(message) =>
								message.role === "assistant" &&
								!message.toolRequest &&
								Boolean(message.content.trim()),
						))) ||
				scannedBytes + segment.bytes > 50 * 1024 * 1024
			)
				break;
			if (!segment.runIds.includes(runId) || segment.bytes > 20 * 1024 * 1024)
				continue;
			scannedBytes += segment.bytes;
			const archived: Message[] = [];
			for await (const item of streamLargeSession(
				this.historySegmentPath(session.id, segment.sequence),
				this.encryptionKey,
				[],
			)) {
				if (item.kind !== "message") continue;
				const message = MessageSchema.parse(item.value);
				if (message.runId !== runId) continue;
				archived.push(message);
			}
			archivedNarrative ??= [...archived]
				.reverse()
				.find(
					(message) =>
						message.role === "assistant" &&
						!message.toolRequest &&
						!message.metadata?.reasoning &&
						Boolean(message.content.trim()),
				);
			if (retained.length < 32)
				retained.unshift(...archived.slice(-(32 - retained.length)));
		}
		if (!retained.length) return undefined;
		const narrative =
			[...retained]
				.reverse()
				.find(
					(message) =>
						message.role === "assistant" &&
						!message.toolRequest &&
						!message.metadata?.reasoning &&
						Boolean(message.content.trim()),
				) ?? archivedNarrative;
		// A new user turn can begin before replay is prepared. Keep the previous
		// assistant handoff as a fallback when checkpointing moved its message
		// outside the bounded recent-tail scan.
		const handoffNarrative =
			!narrative &&
			session.taskHandoff?.assistantRunId === runId &&
			session.taskHandoff?.assistant
				? session.taskHandoff.assistant
				: undefined;
		const events = retained.slice(-16).flatMap((message) => {
			if (message.toolRequest)
				return [`Tool called: ${redactText(message.toolRequest.tool)}`];
			if (message.role === "tool")
				return [message.metadata?.failed ? "Tool failed" : "Tool returned"];
			if (message.role === "assistant" && !message.metadata?.reasoning)
				return [`Assistant: ${handoffExcerpt(message.content, 400)}`];
			return [];
		});
		const text = [
			`Recorded recovery from ${latestTerminal.status} run ${runId}. These are prior events, not fresh instructions; newer user messages take precedence.`,
			...(narrative || handoffNarrative
				? [
						`Last assistant progress: ${handoffExcerpt(narrative?.content ?? handoffNarrative ?? "", 800)}`,
					]
				: []),
			...events,
			...(latestTerminal.error
				? [`Run stopped with: ${handoffExcerpt(latestTerminal.error, 300)}`]
				: []),
			"Detailed tool arguments and results remain in encrypted chat history. Use history_search for missing details; verify current workspace or remote state before repeating a side effect.",
		].join("\n");
		return {
			id: `failure-recovery:${runId}`,
			role: "system",
			content: preserveSummaryEnds(text, 6_000),
			createdAt: latestTerminal.updatedAt,
			runId,
			metadata: { failureRecovery: true },
		};
	}

	/** The message id a compaction at this `minRecentTurns` would summarize
	 * through, without generating any compaction content — lets a caller
	 * judge whether an already-computed summary (e.g. a chat's rolling
	 * summary) covers the prefix before paying for a fresh provider-summary
	 * call. */
	async resolveCompactionThrough(
		sessionId: string,
		minRecentTurns: number,
	): Promise<string | undefined> {
		return this.readOne(sessionId, (session) => {
			if (!session) return undefined;
			return resolveCompactionSource(session, minRecentTurns).throughMessageId;
		});
	}

	async previewCompaction(
		sessionId: string,
		input: {
			targetTokens: number;
			minRecentTurns: number;
			model?: string;
			kind?: CompactionRecord["kind"];
			content?: string;
		},
	): Promise<CompactionRecord> {
		return this.mutate(sessionId, (session) => {
			const record = createCompactionRecord(
				session,
				input.targetTokens,
				input.minRecentTurns,
				input.kind,
				input.content,
				input.model,
			);
			if (!record)
				throw new Error("conversation has no stable compactable prefix");
			const existing = session.compactions.find(
				(item) => item.id === record.id,
			);
			if (existing) return structuredClone(existing);
			session.compactions.push(record);
			return structuredClone(record);
		});
	}

	async editCompaction(
		sessionId: string,
		compactionId: string,
		content: string,
	): Promise<CompactionRecord> {
		return this.mutate(sessionId, (session, now) => {
			const record = session.compactions.find(
				(item) => item.id === compactionId,
			);
			if (record?.status !== "preview")
				throw new Error("compaction preview is not editable");
			record.content = redactText(content);
			record.estimatedTokens = estimateTokens(record.content);
			record.editedAt = now;
			record.integrityHash = compactionIntegrity(record);
			return structuredClone(record);
		});
	}

	async approveCompaction(
		sessionId: string,
		compactionId: string,
	): Promise<CompactionRecord> {
		return this.mutate(sessionId, (session) => {
			const record = session.compactions.find(
				(item) => item.id === compactionId,
			);
			if (record?.status !== "preview")
				throw new Error("compaction preview is not pending");
			activateCompaction(session, record);
			return structuredClone(record);
		});
	}

	async rollbackCompaction(
		sessionId: string,
		compactionId?: string,
	): Promise<CompactionRecord | undefined> {
		return this.mutate(sessionId, async (session) => {
			const active = session.compactions.find(
				(item) => item.id === session.activeCompactionId,
			);
			if (!active) return undefined;
			if (compactionId && active.id !== compactionId)
				throw new Error("requested compaction is not active");
			active.status = "rolled-back";
			let previous = [...session.compactions]
				.reverse()
				.find(
					(item) =>
						item.id !== active.id &&
						item.status === "superseded" &&
						active.parentSummaryIds.includes(item.id),
				);
			if (!previous) {
				for (const id of active.parentSummaryIds) {
					const archived = await this.findArchivedCompactionUnsafe(session, id);
					if (archived?.status === "superseded") {
						previous = archived;
						session.compactions.push(previous);
						break;
					}
				}
			}
			if (previous) previous.status = "active";
			session.activeCompactionId = previous?.id;
			return structuredClone(active);
		});
	}

	/** Called when a chat that was too large for the startup sweep is swept the
	 * first time it is opened: the daemon notes the problem and cancels what the
	 * dead runs left behind, as it does for the chats swept at startup. */
	onDeferredRecovery?: (sweep: {
		sessionId: string;
		runIds: string[];
		hasSteering: boolean;
	}) => void;

	/** Ends every run a restart left in flight: marks it interrupted and gives
	 * each of its unfinished tool calls a result. Returns the runs it ended. */
	private sweepInterruptedRuns(
		session: Session,
		journaled: Map<string, JournaledCall> | undefined,
		now: string,
	): string[] {
		const ended: string[] = [];
		for (const run of session.runs) {
			if (
				["running", "waiting_approval", "waiting_input"].includes(run.status) ||
				(run.status === "queued" &&
					!session.steeringQueue.some((message) => message.runId === run.id))
			) {
				run.status = "interrupted";
				run.error = "daemon restarted before the run completed";
				run.updatedAt = now;
				run.completedAt = now;
				settleOrphanToolCalls(session, run.id, journaled, now);
				ended.push(run.id);
			}
		}
		if (ended.length > 0) session.updatedAt = now;
		return ended;
	}

	/** Scans every session's own file directly (see sessionsWithSteering's
	 * identical reasoning) -- called once at daemon startup, so this is a
	 * one-time cost, not something that scales with hot-path traffic. */
	async recoverInterrupted(): Promise<number> {
		await this.ensureMigrated();
		await this.sweepStaleTemporaryFiles().catch(() => undefined);
		return this.track(
			(async () => {
				let recovered = 0;
				const recoveredRunIds: Array<{ sessionId: string; runId: string }> = [];
				const steeringSessionIds: string[] = [];
				const deferredSessionIds: string[] = [];
				const now = new Date().toISOString();
				const journaled = await this.journal
					.unfinished()
					.catch(() => new Map());
				for (const id of await this.listSessionFileIds()) {
					const path = this.sessionFilePath(id);
					const fileStat = await stat(path).catch(() => undefined);
					if (fileStat && fileStat.size > this.startupRecoveryMaxSessionBytes) {
						deferredSessionIds.push(id);
						continue;
					}
					const swept = await this.withFileLock(path, async () => {
						const session = await this.loadSessionFileUnsafe(id);
						if (!session) return 0;
						if (session.steeringQueue.length > 0) steeringSessionIds.push(id);
						const sweptRuns = this.sweepInterruptedRuns(
							session,
							journaled.get(id),
							now,
						);
						for (const runId of sweptRuns)
							recoveredRunIds.push({ sessionId: session.id, runId });
						const changed = sweptRuns.length > 0;
						if (!changed) return 0;
						session.updatedAt = now;
						await this.saveSessionFileUnsafe(session);
						await this.updateManifestEntry(session);
						return recoveredRunIds.filter(
							(entry) => entry.sessionId === session.id,
						).length;
					});
					// Recovery is a scan, not a request for every transcript to remain
					// resident. Keeping parsed chats here can exhaust the heap even when
					// each individual file is below the startup size limit.
					this.sessionCache.delete(path);
					recovered += swept;
					if (journaled.has(id)) await this.journal.clear(id);
				}
				this.lastRecoveredRunIds = recoveredRunIds;
				this.lastRecoveredSteeringSessionIds = steeringSessionIds;
				this.lastDeferredRecoverySessionIds = deferredSessionIds;
				return recovered;
			})(),
		);
	}

	/**
	 * Removes the temporary copies a crash or a full disk left behind
	 * (`<file>.<pid>.<uuid>.tmp`, each a whole copy of the data, 1 to 18 MB
	 * apiece in a real chat folder). Nothing recent is touched: a file is only
	 * removed once it is old, and then only if the process that wrote it is gone
	 * (or it has been lying around for hours, which a recycled pid cannot excuse).
	 */
	async sweepStaleTemporaryFiles(now = Date.now()): Promise<number> {
		const pattern = /\.(\d+)\.[0-9a-f-]{36}\.tmp$/;
		let removed = 0;
		const folders: Array<{ dir: string; only?: RegExp }> = [
			{ dir: this.sessionsDir },
			// The folder above also holds other components' own files; only the
			// legacy store's copies are ours.
			{ dir: dirname(this.legacyPath), only: /^sessions\.json\./ },
		];
		for (const { dir, only } of folders) {
			let names: string[];
			try {
				names = await readdir(dir);
			} catch {
				continue;
			}
			for (const name of names) {
				const match = pattern.exec(name);
				if (!match || (only && !only.test(name))) continue;
				const path = join(dir, name);
				const info = await stat(path).catch(() => undefined);
				if (!info?.isFile()) continue;
				const age = now - info.mtimeMs;
				const pid = Number(match[1]);
				const writerGone = !isPidAlive(pid);
				if (age > 10 * 60_000 && (writerGone || age > 6 * 3_600_000)) {
					await rm(path, { force: true }).catch(() => undefined);
					removed++;
				}
			}
		}
		return removed;
	}

	/** The (sessionId, runId) pairs the most recent recoverInterrupted() call
	 * swept to "interrupted" -- see the field comment above. */
	recoveredRunIds(): Array<{ sessionId: string; runId: string }> {
		return this.lastRecoveredRunIds;
	}

	/** Steering was inspected during the recovery sweep; do not parse every
	 * transcript for a second startup pass. */
	recoveredSteeringSessionIds(): string[] {
		return [...this.lastRecoveredSteeringSessionIds];
	}

	deferredRecoverySessionIds(): string[] {
		return [...this.lastDeferredRecoverySessionIds];
	}

	async applyRetention(
		now = new Date(),
		onRemoved?: (sessionIds: string[]) => void,
	): Promise<number> {
		if (this.retentionDays === undefined || this.retentionDays === 0) return 0;
		await this.ensureMigrated();
		const cutoff = now.getTime() - this.retentionDays * 86_400_000;
		return this.track(
			(async () => {
				const manifest = await this.loadManifestUnsafe();
				const expired = Object.values(manifest.entries).filter(
					(entry) => new Date(entry.updatedAt).getTime() < cutoff,
				);
				let deleted = 0;
				const removedIds = new Set<string>();
				for (const entry of expired) {
					const removed = await this.withFileLock(
						this.sessionFilePath(entry.id),
						async () => {
							const existed = await this.loadSessionFileUnsafe(entry.id);
							if (!existed) return false;
							await this.ledger.record(existed);
							await rm(this.sessionFilePath(entry.id), { force: true });
							await rm(this.historyDir(entry.id), {
								recursive: true,
								force: true,
							});
							this.sessionCache.delete(this.sessionFilePath(entry.id));
							return true;
						},
					);
					if (removed) {
						deleted++;
						removedIds.add(entry.id);
					}
				}
				if (removedIds.size) await this.removeManifestEntries(removedIds);
				if (removedIds.size) onRemoved?.([...removedIds]);
				return deleted;
			})(),
		);
	}

	/** Forces the manifest to be (re-)written in its current encrypted form
	 * even if nothing has mutated it yet -- individual session files are
	 * already encrypted on their own first natural write, so the manifest
	 * (the one file guaranteed to exist once anything has happened) is the
	 * one worth sealing explicitly. No-op without an encryption key. */
	async seal(): Promise<void> {
		if (!this.encryptionKey || !this.encryptWrites) return;
		await this.ensureMigrated();
		await this.track(
			this.withFileLock(this.manifestPath, async () => {
				const manifest = await this.loadManifestFileUnsafe();
				await this.saveManifestFileUnsafe(manifest);
			}),
		);
	}

	async export(
		sessionId: string,
		format: "json" | "markdown",
		shareSafe = true,
	): Promise<string> {
		return (await this.exportPieces(sessionId, format, shareSafe)).join("");
	}

	/** The export as consecutive pieces of text, which joined are the whole
	 * export. A chat of tens of megabytes is never held twice: there is no
	 * copy of it, each archived part is turned into text as it is read and
	 * then let go, and no single string of the whole is made here (the
	 * daemon sends a big one in parts). */
	async exportPieces(
		sessionId: string,
		format: "json" | "markdown",
		shareSafe = true,
		/** A json export longer than this has its longest messages cut. */
		budget?: number,
	): Promise<string[]> {
		if (budget === undefined || format !== "json")
			return this.exportPiecesWithin(sessionId, format, shareSafe);
		// Whole first; over the budget, again with each message held to less,
		// so no more than the budget is ever kept while it is made.
		for (const cap of [undefined, ...EXPORT_MESSAGE_CAPS])
			try {
				return await this.exportPiecesWithin(
					sessionId,
					format,
					shareSafe,
					budget,
					cap,
				);
			} catch (error) {
				if (!(error instanceof ExportOverBudget)) throw error;
			}
		// Still too long (a great many messages): its newest messages, as
		// many as fit, after a note of how many earlier ones were left out.
		return this.exportPiecesWithin(
			sessionId,
			format,
			shareSafe,
			budget,
			EXPORT_MESSAGE_CAPS.at(-1),
			true,
		);
	}

	private async exportPiecesWithin(
		sessionId: string,
		format: "json" | "markdown",
		shareSafe: boolean,
		budget?: number,
		cap?: number,
		/** Keep the newest messages that fit, rather than give up. */
		newestOnly = false,
	): Promise<string[]> {
		const redact = <T>(value: T): T =>
			shareSafe ? (redactUnknown(value) as T) : value;
		let length = 0;
		const kept = (piece: string): string => {
			length += piece.length;
			if (budget !== undefined && length > budget) throw new ExportOverBudget();
			return piece;
		};
		// newestOnly: the messages kept so far, oldest first, dropped from the
		// front once they come to more than the budget leaves.
		const window: string[] = [];
		let windowStart = 0;
		let windowLength = 0;
		let leftOut = 0;
		let firstKept: Message | undefined;
		const pieces = await this.readOne(sessionId, async (active) => {
			if (!active) return undefined;
			// Opening/resuming a chat reads only its active tail. Export is the
			// explicit full-history path and reassembles archived checkpoints in
			// chronological order without changing the writable session file.
			const compactions = new Map<string, CompactionRecord>();
			for (const segment of active.compactionSegments ?? []) {
				for (const record of await orMissing(
					this.loadCompactionSegmentUnsafe(active.id, segment.sequence),
				)) {
					compactions.set(record.id, record);
				}
			}
			for (const record of active.compactions)
				compactions.set(record.id, record);
			const out: string[] = [];
			let count = 0;
			const add = (message: Message) => {
				const safe = redact(message);
				if (format === "json" && newestOnly) {
					const text = JSON.stringify(
						cap === undefined ? safe : cutMessage(safe, cap),
					);
					window.push(text);
					windowLength += text.length + 1;
					const room = (budget ?? Number.POSITIVE_INFINITY) - length - 1_024;
					while (windowLength > room && windowStart < window.length - 1) {
						windowLength -= (window[windowStart]?.length ?? 0) + 1;
						window[windowStart] = "";
						windowStart += 1;
						leftOut += 1;
					}
					if (windowStart > 4_096) {
						window.splice(0, windowStart);
						windowStart = 0;
					}
					firstKept = safe;
					return;
				}
				if (format === "json") {
					out.push(
						kept(
							`${count ? "," : ""}${JSON.stringify(cap === undefined ? safe : cutMessage(safe, cap))}`,
						),
					);
				} else {
					const lines = [`## ${safe.role}`, "", safe.content, ""];
					if (safe.toolRequest)
						lines.push(
							`Tool request: \`${safe.toolRequest.tool}\` \`${JSON.stringify(safe.toolRequest.arguments)}\``,
							"",
						);
					out.push(lines.map((line) => `\n${line}`).join(""));
				}
				count += 1;
			};
			if (format === "json") {
				const { messages: _messages, ...rest } = active;
				const all = [...compactions.values()];
				const head = JSON.stringify(
					redact(
						newestOnly
							? // Its latest runs and summaries: the rest are about
								// messages this copy leaves out.
								{
									...rest,
									runs: (rest.runs ?? []).slice(-200),
									compactions: all.slice(-20),
								}
							: { ...rest, compactions: all },
					),
				);
				out.push(
					kept(
						head === "{}"
							? '{"messages":['
							: `${head.slice(0, -1)},"messages":[`,
					),
				);
			} else {
				out.push(`# ${redact(active.title)}\n`);
			}
			// A stored piece of its history that is gone (lost from the disk)
			// leaves the rest of the chat to copy, rather than none of it.
			for (const segment of active.historySegments ?? []) {
				for (const message of await orMissing(
					this.loadHistorySegmentUnsafe(active.id, segment.sequence),
				))
					add(message);
			}
			for (const message of active.messages)
				if (!message.metadata?.archivedContent) add(message);
			if (newestOnly) {
				const kept = window.slice(windowStart);
				if (leftOut && firstKept)
					kept.unshift(
						JSON.stringify({
							...firstKept,
							id: `${LEFT_OUT_ID}${active.id}`,
							role: "system",
							content: `[${leftOut.toLocaleString("en-US")} earlier messages were left out of this copy; the whole chat is on the computer it came from.]`,
							toolRequest: undefined,
							metadata: undefined,
						}),
					);
				out.push(kept.join(","));
			}
			if (format === "json") out.push("]}");
			return out;
		});
		if (!pieces) throw new Error(`unknown session: ${sessionId}`);
		return pieces;
	}

	// -- Single-session primitives --------------------------------------

	private readOne<T>(
		sessionId: string,
		operation: (session: Session | undefined) => T | Promise<T>,
	): Promise<T> {
		return (async () => {
			await this.ensureMigrated();
			return this.track(
				this.withFileLock(this.sessionFilePath(sessionId), async () =>
					operation(await this.loadSessionFileUnsafe(sessionId)),
				),
			);
		})();
	}

	/** The single-session read-modify-write primitive nearly every mutating
	 * method above goes through. Auto-creates a fresh default session for an
	 * unknown id (matching every call site's existing expectation) -- except
	 * for the synthetic "subagent:"/"compaction:" id prefixes, which are
	 * computed the same way but deliberately never written to disk: nothing
	 * ever reads them back (a subagent's own transcript comes from
	 * SubagentManager's own durable log), so persisting one would just leave
	 * a permanent, meaningless "New conversation" file behind for every
	 * subagent run that ever touched a tool. */
	private mutate<T>(
		sessionId: string,
		change: (session: SessionRecord, now: string) => T | Promise<T>,
		options: { touch?: boolean } = {},
	): Promise<T> {
		return (async () => {
			await this.ensureMigrated();
			return this.track(
				this.withFileLock(this.sessionFilePath(sessionId), async () => {
					const now = new Date().toISOString();
					const existing = await this.loadSessionFileUnsafe(sessionId);
					const session: SessionRecord =
						existing ?? defaultSession(sessionId, now);
					const result = await change(session, now);
					if (options.touch !== false) session.updatedAt = now;
					if (!isSyntheticSessionId(sessionId)) {
						await this.saveSessionFileUnsafe(session);
						await this.updateManifestEntry(session);
					}
					return result;
				}),
			);
		})();
	}

	/** Like `mutate()`, but throws on an unknown session instead of
	 * synthesizing a default one -- used only by `prepareReplay`, which
	 * (unlike every `mutate()` caller) has no sensible behavior for a
	 * session that doesn't exist yet. */
	private writeExisting<T>(
		sessionId: string,
		change: (session: SessionRecord) => T | Promise<T>,
		options: { keepUpdatedAt?: boolean } = {},
	): Promise<T> {
		return (async () => {
			await this.ensureMigrated();
			return this.track(
				this.withFileLock(this.sessionFilePath(sessionId), async () => {
					const session = await this.loadSessionFileUnsafe(sessionId);
					if (!session) throw new Error(`unknown session: ${sessionId}`);
					const result = await change(session);
					if (!options.keepUpdatedAt)
						session.updatedAt = new Date().toISOString();
					await this.saveSessionFileUnsafe(session);
					await this.updateManifestEntry(session);
					return result;
				}),
			);
		})();
	}

	/** `writeExisting()` that leaves the chat's time as it was. */
	private readBack<T>(
		sessionId: string,
		change: (session: SessionRecord) => T | Promise<T>,
	): Promise<T> {
		return this.writeExisting(sessionId, change, { keepUpdatedAt: true });
	}

	/** Reads another session's file from *inside* an already-held lock on a
	 * different session's file (create()'s parent lookup, fork()'s source
	 * read) -- safe precisely because it's a different path, never the one
	 * the caller already holds. */
	private async loadSessionByIdLocked(
		sessionId: string,
	): Promise<Session | undefined> {
		return this.loadSessionFileUnsafe(sessionId);
	}

	/**
	 * Waits for every operation this instance currently has in flight,
	 * across however many distinct session files they touch. The daemon's
	 * own shutdown path calls this right after cleaning up runs/processes/
	 * harnesses, before `process.exit()` — with N per-session locks now
	 * live instead of one, a single shared "last operation" promise
	 * (the pre-split design's `this.operation`) would only ever wait for
	 * one of them; this waits for the whole in-flight set, so an exit
	 * timed right as several different sessions are mid-write no longer
	 * risks abandoning some of their `.lock` files on disk (see
	 * `withFileLock`'s own doc on why an orphaned lock is costly for the
	 * *next* daemon to clean up).
	 */
	async flush(): Promise<void> {
		await Promise.allSettled([...this.inFlight]);
	}

	private track<T>(promise: Promise<T>): Promise<T> {
		const settleMarker = promise.then(
			() => undefined,
			() => undefined,
		);
		this.inFlight.add(settleMarker);
		void settleMarker.finally(() => this.inFlight.delete(settleMarker));
		return promise;
	}

	// -- Path helpers -----------------------------------------------------

	private sessionFilePath(sessionId: string): string {
		return join(
			this.sessionsDir,
			`${sanitizeSessionFileId(sessionId)}${SESSION_FILE_SUFFIX}`,
		);
	}

	private historyDir(sessionId: string): string {
		return join(
			this.sessionsDir,
			`${sanitizeSessionFileId(sessionId)}.history`,
		);
	}

	private historySegmentPath(sessionId: string, sequence: number): string {
		return join(this.historyDir(sessionId), `${sequence}.json`);
	}

	private compactionSegmentPath(sessionId: string, sequence: number): string {
		return join(this.historyDir(sessionId), `compactions-${sequence}.json`);
	}

	private async loadCompactionSegmentUnsafe(
		sessionId: string,
		sequence: number,
	): Promise<CompactionRecord[]> {
		const content = await readFile(
			this.compactionSegmentPath(sessionId, sequence),
			"utf8",
		);
		const raw: unknown = JSON.parse(content);
		const decoded = isEncryptedEnvelope(raw) ? this.decrypt(raw) : raw;
		const records =
			decoded && typeof decoded === "object"
				? (decoded as { compactions?: unknown }).compactions
				: undefined;
		if (!Array.isArray(records))
			throw new Error(`invalid compaction checkpoint ${sequence}`);
		return records as CompactionRecord[];
	}

	private async findArchivedCompactionUnsafe(
		session: Session,
		id: string,
	): Promise<CompactionRecord | undefined> {
		for (const segment of [...(session.compactionSegments ?? [])].reverse()) {
			const record = (
				await this.loadCompactionSegmentUnsafe(session.id, segment.sequence)
			).find((item) => item.id === id);
			if (record) return record;
		}
		return undefined;
	}

	private async loadHistorySegmentUnsafe(
		sessionId: string,
		sequence: number,
	): Promise<Message[]> {
		const content = await readFile(
			this.historySegmentPath(sessionId, sequence),
			"utf8",
		);
		const raw: unknown = JSON.parse(content);
		const decoded = isEncryptedEnvelope(raw) ? this.decrypt(raw) : raw;
		if (!decoded || typeof decoded !== "object") {
			throw new Error(`invalid history checkpoint ${sequence}`);
		}
		const messages = (decoded as { messages?: unknown }).messages;
		if (!Array.isArray(messages)) {
			throw new Error(`invalid history checkpoint ${sequence}`);
		}
		return messages as Message[];
	}

	private async listSessionFileIds(): Promise<string[]> {
		let names: string[];
		try {
			names = await readdir(this.sessionsDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const ids: string[] = [];
		for (const name of names) {
			if (name === MANIFEST_FILE_NAME) continue;
			if (!name.endsWith(SESSION_FILE_SUFFIX)) continue;
			if (name.includes(".corrupt-")) continue;
			// Pre-split stores persisted internal subagent transcripts. They can be
			// very large, are never user conversations, and have their own durable
			// event store. Do not decrypt/cache every one during daemon recovery.
			if (/^(subagent|compaction)_/.test(name)) continue;
			// Session IDs produced by this store are already safe filenames. Do not
			// decrypt and parse every transcript just to enumerate them: a single
			// encrypted chat can be hundreds of megabytes.
			const id = name.slice(0, -SESSION_FILE_SUFFIX.length);
			if (!isSyntheticSessionId(id)) ids.push(id);
		}
		return ids;
	}

	// -- Session-file load/save -------------------------------------------

	private async loadSessionFileUnsafe(
		sessionId: string,
	): Promise<Session | undefined> {
		const path = this.sessionFilePath(sessionId);
		const cached = this.sessionCache.get(path);
		let fileStat: { mtimeMs: number; size: number } | undefined;
		try {
			fileStat = await stat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.sessionCache.delete(path);
				return undefined;
			}
			throw error;
		}
		if (fileStat.size > this.maxReadableSessionBytes) {
			if (!this.allowOversizedMigration) {
				throw new OversizedSessionHistoryError(
					`Chat ${sessionId} is ${Math.ceil(fileStat.size / 1024 / 1024)} MB and exceeds the configured active-file ceiling. Its history remains on disk.`,
				);
			}
			await this.migrateOversizedSessionUnsafe(sessionId, path, fileStat);
			fileStat = await stat(path);
		}
		if (cached && cached.mtimeMs === fileStat.mtimeMs) {
			this.sessionCache.delete(path);
			this.sessionCache.set(path, cached);
			return cached.session;
		}
		let content: string;
		try {
			content = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.sessionCache.delete(path);
				return undefined;
			}
			throw error;
		}
		if (!content.trim()) {
			this.sessionCache.delete(path);
			return undefined;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(content);
		} catch {
			throw new UnreadableSessionError(sessionId, "its file is not valid JSON");
		}
		// Decryption failures propagate as classified recovery errors. They are
		// never treated as corruption or replaced by an empty session.
		const envelope = isEncryptedEnvelope(raw) ? this.decrypt(raw) : raw;
		const object =
			envelope && typeof envelope === "object"
				? (envelope as Record<string, unknown>)
				: undefined;
		const sessionCandidate =
			object && "session" in object ? object.session : object;
		// Older builds rewrote the entire encrypted chat on every turn. Split a
		// large legacy file before Zod clones its enormous message array; archive
		// segments are written first, then the smaller active file is atomically
		// replaced. A crash anywhere before that replacement leaves the original
		// intact, so the migration can be retried without losing history.
		let checkpointed = false;
		if (
			fileStat.size > this.activeSessionTargetBytes &&
			sessionCandidate &&
			typeof sessionCandidate === "object" &&
			(sessionCandidate as Session).id === sessionId &&
			Array.isArray((sessionCandidate as Session).messages)
		) {
			checkpointed = await this.checkpointSessionUnsafe(
				sessionCandidate as Session,
			);
		}
		let parsed = SessionSchema.safeParse(sessionCandidate);
		if (!parsed.success) {
			// Never move the file aside: that is how a chat written by a newer
			// build (one unknown value in a diagnostic field) vanished and an
			// empty one took its id. Repair what can be dropped; otherwise fail
			// loudly and leave the file where it is.
			const repaired = repairSessionCandidate(
				sessionCandidate,
				parsed.error.issues,
			);
			const reparsed =
				repaired === undefined ? undefined : SessionSchema.safeParse(repaired);
			if (!reparsed?.success) {
				throw new UnreadableSessionError(
					sessionId,
					"its contents do not match this version's format",
				);
			}
			// One untouched copy of the original, taken before the repaired chat
			// is first saved over it, and only one: a chat read again before it
			// is saved (each time it was opened) once left hundreds of copies.
			await copyFile(
				path,
				`${path}.before-repair`,
				fsConstants.COPYFILE_EXCL,
			).catch(() => undefined);
			parsed = reparsed;
		}
		if (checkpointed) {
			await this.saveSessionFileUnsafe(parsed.data);
			fileStat = await stat(path);
		}
		if (this.lastDeferredRecoverySessionIds.includes(sessionId)) {
			// A chat too big to sweep at startup is swept now, the first time it is
			// read, with exactly the work the startup sweep does for the others.
			this.lastDeferredRecoverySessionIds =
				this.lastDeferredRecoverySessionIds.filter((id) => id !== sessionId);
			const now = new Date().toISOString();
			const journaled = await this.journal
				.unfinished()
				.catch(() => new Map<string, Map<string, JournaledCall>>());
			const swept = this.sweepInterruptedRuns(
				parsed.data,
				journaled.get(sessionId),
				now,
			);
			if (swept.length > 0) {
				parsed.data.updatedAt = now;
				await this.saveSessionFileUnsafe(parsed.data);
				await this.updateManifestEntry(parsed.data);
				fileStat = await stat(path);
			}
			if (journaled.has(sessionId)) await this.journal.clear(sessionId);
			if (swept.length > 0 || parsed.data.steeringQueue.length > 0)
				this.onDeferredRecovery?.({
					sessionId,
					runIds: swept,
					hasSteering: parsed.data.steeringQueue.length > 0,
				});
		}
		this.rememberSession(path, fileStat.mtimeMs, parsed.data, fileStat.size);
		return parsed.data;
	}

	/** Stream a legacy monolith through authenticated decryption and a SAX JSON
	 * parser. Only a small recent tail and one archive chunk exist in memory at
	 * a time; the original inode is retained as a recoverable hard-link backup. */
	private async migrateOversizedSessionUnsafe(
		sessionId: string,
		path: string,
		original: { mtimeMs: number; size: number },
	): Promise<void> {
		const fields: Record<string, unknown> = {};
		const recent: Message[] = [];
		const keptCompactions: CompactionRecord[] = [];
		let recentBytes = 0;
		let messageChunk: Message[] = [];
		let messageChunkBytes = 0;
		let compactionChunk: CompactionRecord[] = [];
		let compactionChunkBytes = 0;
		const newHistorySegments: NonNullable<Session["historySegments"]> = [];
		const newCompactionSegments: NonNullable<Session["compactionSegments"]> =
			[];
		const sequenceBase = randomBytes(6).readUIntBE(0, 6);
		const recentTargetBytes = Math.min(
			2 * 1024 * 1024,
			Math.max(1024, Math.floor(this.activeSessionTargetBytes / 2)),
		);
		const excerpts: string[] = [];
		const firstExcerpts: string[] = [];
		let taskHandoff: Session["taskHandoff"];
		let lastArchivedAt: string | undefined;
		const flushMessages = async () => {
			if (!messageChunk.length) return;
			const first = messageChunk[0] as Message;
			const last = messageChunk.at(-1) as Message;
			const sequence = sequenceBase + newHistorySegments.length;
			await this.saveJsonAtomic(this.historySegmentPath(sessionId, sequence), {
				version: 1,
				messages: messageChunk,
			});
			newHistorySegments.push({
				sequence,
				firstMessageId: first.id,
				throughMessageId: last.id,
				messageCount: messageChunk.length,
				bytes: messageChunkBytes,
				runIds: [
					...new Set(
						messageChunk
							.map((item) => item.runId)
							.filter((id): id is string => Boolean(id)),
					),
				],
			});
			messageChunk = [];
			messageChunkBytes = 0;
		};
		const flushCompactions = async () => {
			if (!compactionChunk.length) return;
			const sequence = sequenceBase + newCompactionSegments.length;
			await this.saveJsonAtomic(
				this.compactionSegmentPath(sessionId, sequence),
				{
					version: 1,
					compactions: compactionChunk,
				},
			);
			newCompactionSegments.push({
				sequence,
				count: compactionChunk.length,
				bytes: compactionChunkBytes,
			});
			compactionChunk = [];
			compactionChunkBytes = 0;
		};
		const fieldNames = Object.keys(SessionSchema.shape).filter(
			(name) => name !== "messages" && name !== "compactions",
		);
		for await (const item of streamLargeSession(
			path,
			this.encryptionKey,
			fieldNames,
		)) {
			if (item.kind === "field") {
				fields[item.name] = item.value;
			} else if (item.kind === "message") {
				const message = MessageSchema.parse(item.value);
				const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
				recent.push(message);
				recentBytes += bytes;
				while (recentBytes > recentTargetBytes && recent.length > 1) {
					const older = recent.shift() as Message;
					const olderBytes = Buffer.byteLength(JSON.stringify(older), "utf8");
					recentBytes -= olderBytes;
					const handoffSession = { taskHandoff } as Session;
					updateTaskHandoff(handoffSession, [older]);
					taskHandoff = handoffSession.taskHandoff;
					messageChunk.push(older);
					messageChunkBytes += olderBytes;
					lastArchivedAt = older.createdAt;
					if (older.content?.trim()) {
						const excerpt = `[${older.role}] ${redactText(older.content.slice(0, 500)).replace(/\s+/g, " ")}`;
						if (firstExcerpts.length < 2) firstExcerpts.push(excerpt);
						excerpts.push(excerpt);
						if (excerpts.length > 12) excerpts.shift();
					}
				}
				if (messageChunkBytes >= this.historyChunkBytes) await flushMessages();
			} else {
				const record = CompactionRecordSchema.parse(item.value);
				if (record.status === "active" || record.status === "preview") {
					keptCompactions.push(record);
				} else {
					compactionChunk.push(record);
					compactionChunkBytes += Buffer.byteLength(
						JSON.stringify(record),
						"utf8",
					);
					if (compactionChunkBytes >= this.historyChunkBytes)
						await flushCompactions();
				}
			}
		}
		if (recentBytes > recentTargetBytes && recent.length === 1) {
			const originalMessage = recent[0] as Message;
			messageChunk.push(originalMessage);
			const handoffSession = { taskHandoff } as Session;
			updateTaskHandoff(handoffSession, [originalMessage]);
			taskHandoff = handoffSession.taskHandoff;
			messageChunkBytes += recentBytes;
			lastArchivedAt = originalMessage.createdAt;
			const sequence = sequenceBase + newHistorySegments.length;
			recent[0] = {
				...originalMessage,
				content: `[Large message archived in encrypted history checkpoint ${sequence}]`,
				metadata: { ...originalMessage.metadata, archivedContent: true },
			};
		}
		await flushMessages();
		await flushCompactions();
		if (fields.id !== sessionId)
			throw new Error("oversized history identity mismatch");
		if (
			fields.activeCompactionId &&
			!keptCompactions.some((record) => record.id === fields.activeCompactionId)
		) {
			throw new Error("oversized history has no usable active summary");
		}
		const candidate = {
			...fields,
			...(taskHandoff ? { taskHandoff } : {}),
			messages: recent,
			compactions: keptCompactions,
			historySegments: [
				...((fields.historySegments as Session["historySegments"]) ?? []),
				...newHistorySegments,
			],
			compactionSegments: [
				...((fields.compactionSegments as Session["compactionSegments"]) ?? []),
				...newCompactionSegments,
			],
			...(!fields.historySummary && excerpts.length
				? {
						historySummary: {
							text: preserveSummaryEnds(
								[...new Set([...firstExcerpts, ...excerpts])].join("\n"),
								8_000,
							),
							updatedAt: lastArchivedAt ?? new Date().toISOString(),
						},
					}
				: {}),
		};
		const parsed = SessionSchema.safeParse(candidate);
		if (!parsed.success)
			throw new Error("oversized history has invalid session metadata");
		if (
			Buffer.byteLength(JSON.stringify(parsed.data), "utf8") >
			this.maxReadableSessionBytes / 2
		) {
			throw new Error(
				"oversized history contains too much active metadata to checkpoint safely",
			);
		}
		const current = await stat(path);
		if (
			current.size !== original.size ||
			current.mtimeMs !== original.mtimeMs
		) {
			throw new Error(
				"oversized history changed during migration; original left intact",
			);
		}
		const backup = `${path}.pre-stream-migration-${Date.now()}.backup`;
		await link(path, backup);
		await this.saveSessionFileUnsafe(parsed.data);
	}

	private async saveSessionFileUnsafe(session: Session): Promise<void> {
		const path = this.sessionFilePath(session.id);
		try {
			// The text measured against the size budget is the text written: a
			// large chat is turned into JSON once per save.
			let text = JSON.stringify(session);
			if (await this.checkpointSessionUnsafe(session, text))
				text = JSON.stringify(session);
			const written = await this.saveTextAtomic(
				path,
				`{"version":${JSON.stringify(SESSION_FILE_VERSION)},"session":${text}}`,
			);
			this.rememberSession(path, written.mtimeMs, session, written.size);
		} catch (error) {
			// The chat in memory was changed in place and the file was not.
			this.sessionCache.delete(path);
			throw error;
		}
	}

	private async checkpointSessionUnsafe(
		session: Session,
		text = JSON.stringify(session),
	): Promise<boolean> {
		let activeBytes = Buffer.byteLength(text, "utf8");
		if (activeBytes <= this.activeSessionTargetBytes) return false;
		let changed = false;
		// Only the messages are archived here, so judge them against what is
		// left of the budget after everything else the file carries (run usage
		// records, the segment index). A long chat can carry more than the whole
		// budget in those alone; measuring the file as a whole then archived
		// every message on every save, leaving the model one message and a short
		// excerpt of the last two days. Always keep at least half the target.
		const messageBudget = (): number => {
			const messagesBytes = Buffer.byteLength(
				JSON.stringify(session.messages),
				"utf8",
			);
			const other = Math.max(0, activeBytes - messagesBytes);
			return Math.max(
				this.activeSessionTargetBytes - other,
				Math.floor(this.activeSessionTargetBytes / 2),
			);
		};
		const messagesOverBudget = (): boolean =>
			Buffer.byteLength(JSON.stringify(session.messages), "utf8") >
			messageBudget();
		while (messagesOverBudget() && session.messages.length > 1) {
			let count = 0;
			let chunkBytes = 0;
			// Archive the oldest messages until the rest fit the budget with room
			// to spare. Archiving only the overshoot left a chat sitting at the
			// limit, so every later save (a usage record, a title) archived
			// another message or two and rewrote the summary: the chat never
			// settled. The headroom makes that one pass, not one per save. It never
			// cuts into the half of the target that is always kept; at that floor
			// the budget no longer shrinks as the rest grows, so none is needed.
			const budget = messageBudget();
			const headroom = Math.min(
				Math.floor(this.activeSessionTargetBytes / 8),
				Math.max(0, budget - Math.floor(this.activeSessionTargetBytes / 2)),
			);
			const excess =
				Buffer.byteLength(JSON.stringify(session.messages), "utf8") -
				budget +
				headroom;
			for (const message of session.messages) {
				if (count >= session.messages.length - 1) break;
				chunkBytes += Buffer.byteLength(JSON.stringify(message), "utf8");
				count++;
				if (chunkBytes >= Math.min(excess, this.historyChunkBytes)) break;
			}
			if (count === 0) break;
			const chunk = session.messages.slice(0, count);
			updateTaskHandoff(session, chunk);
			const first = chunk[0];
			const last = chunk.at(-1);
			if (!first || !last) break;
			const sequence = (session.historySegments?.at(-1)?.sequence ?? -1) + 1;
			await this.saveJsonAtomic(this.historySegmentPath(session.id, sequence), {
				version: 1,
				messages: chunk,
			});
			session.historySegments ??= [];
			session.historySegments.push({
				sequence,
				firstMessageId: first.id,
				throughMessageId: last.id,
				messageCount: chunk.length,
				bytes: chunkBytes,
				runIds: [
					...new Set(
						chunk
							.map((message) => message.runId)
							.filter((id): id is string => Boolean(id)),
					),
				],
			});
			const previous =
				session.historySummary?.text ??
				session.compactions?.find(
					(record) => record.id === session.activeCompactionId,
				)?.content ??
				"";
			const excerpts = chunk
				.filter((message) => Boolean(message.content?.trim()))
				.slice(-12)
				.map(
					(message) =>
						`[${message.role}] ${redactText(message.content).replace(/\s+/g, " ").slice(0, 300)}`,
				)
				.join("\n");
			session.historySummary = {
				text: preserveSummaryEnds(`${previous}\n${excerpts}`, 8_000),
				updatedAt: last.createdAt,
			};
			session.messages.splice(0, count);
			activeBytes = Buffer.byteLength(JSON.stringify(session), "utf8");
			changed = true;
		}
		if (
			messagesOverBudget() &&
			session.messages.length === 1 &&
			Buffer.byteLength(JSON.stringify(session.messages[0]), "utf8") >
				this.activeSessionTargetBytes / 2
		) {
			// A single enormous tool result (or pasted prompt) must not recreate
			// the unopenable-file problem. Keep its identity and a small visible
			// placeholder in the active tail; the exact content remains encrypted
			// in a checkpoint and resumablePrompt can retrieve it by run id.
			const original = session.messages[0];
			if (!original) return changed;
			updateTaskHandoff(session, [original]);
			const sequence = (session.historySegments?.at(-1)?.sequence ?? -1) + 1;
			await this.saveJsonAtomic(this.historySegmentPath(session.id, sequence), {
				version: 1,
				messages: [original],
			});
			session.historySegments ??= [];
			session.historySegments.push({
				sequence,
				firstMessageId: original.id,
				throughMessageId: original.id,
				messageCount: 1,
				bytes: Buffer.byteLength(JSON.stringify(original), "utf8"),
				runIds: original.runId ? [original.runId] : [],
			});
			session.historySummary = {
				text: preserveSummaryEnds(
					`${session.historySummary?.text ?? ""}\n[${original.role}] ${redactText(original.content).replace(/\s+/g, " ").slice(0, 500)}`,
					8_000,
				),
				updatedAt: original.createdAt,
			};
			session.messages[0] = {
				...original,
				content: `[Large message archived in encrypted history checkpoint ${sequence}]`,
				metadata: { ...original.metadata, archivedContent: true },
			};
			changed = true;
		}
		// Compaction previews/active summaries participate in replay, but older
		// superseded records are audit history. Large chats can accumulate many
		// megabytes of those records even after messages have been checkpointed.
		activeBytes = Buffer.byteLength(JSON.stringify(session), "utf8");
		if (activeBytes > this.activeSessionTargetBytes) {
			const active = session.compactions.find(
				(record) => record.id === session.activeCompactionId,
			);
			const protectedIds = new Set([
				session.activeCompactionId,
				...(active?.parentSummaryIds ?? []),
			]);
			const archived = session.compactions.filter(
				(record) =>
					!protectedIds.has(record.id) &&
					["superseded", "rolled-back"].includes(record.status),
			);
			if (archived.length > 0) {
				const sequence =
					(session.compactionSegments?.at(-1)?.sequence ?? -1) + 1;
				const bytes = Buffer.byteLength(JSON.stringify(archived), "utf8");
				await this.saveJsonAtomic(
					this.compactionSegmentPath(session.id, sequence),
					{ version: 1, compactions: archived },
				);
				session.compactionSegments ??= [];
				session.compactionSegments.push({
					sequence,
					count: archived.length,
					bytes,
				});
				const archivedIds = new Set(archived.map((record) => record.id));
				session.compactions = session.compactions.filter(
					(record) => !archivedIds.has(record.id),
				);
				changed = true;
			}
		}
		return changed;
	}

	private rememberSession(
		path: string,
		mtimeMs: number,
		session: Session,
		fileBytes: number,
	): void {
		// What the health view shows, kept small and apart from the (size
		// limited) session cache so it never needs the transcript.
		this.steeringCounts.delete(session.id);
		this.steeringCounts.set(session.id, session.steeringQueue.length);
		while (this.steeringCounts.size > 2_000) {
			const oldestId = this.steeringCounts.keys().next().value;
			if (oldestId === undefined) break;
			this.steeringCounts.delete(oldestId);
		}
		this.sessionCache.delete(path);
		if (fileBytes > this.maxCachedSessionBytes) return;
		this.sessionCache.set(path, { mtimeMs, session, bytes: fileBytes });
		let held = 0;
		for (const entry of this.sessionCache.values()) held += entry.bytes;
		for (const [oldest, entry] of this.sessionCache) {
			if (held <= this.maxCachedBytes) break;
			this.sessionCache.delete(oldest);
			held -= entry.bytes;
		}
	}

	// -- Manifest load/save ------------------------------------------------

	private async loadManifestFileUnsafe(): Promise<ManifestFile> {
		const cached = this.manifestCache;
		let fileStat: { mtimeMs: number } | undefined;
		try {
			fileStat = await stat(this.manifestPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.manifestCache = undefined;
				return { version: MANIFEST_VERSION, entries: {} };
			}
			throw error;
		}
		if (cached && cached.mtimeMs === fileStat.mtimeMs) {
			return { version: MANIFEST_VERSION, entries: { ...cached.entries } };
		}
		let content: string;
		try {
			content = await readFile(this.manifestPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.manifestCache = undefined;
				return { version: MANIFEST_VERSION, entries: {} };
			}
			throw error;
		}
		if (!content.trim()) return { version: MANIFEST_VERSION, entries: {} };
		let raw: unknown;
		try {
			raw = JSON.parse(content);
		} catch {
			// A corrupt manifest is never the authoritative record of
			// anything (see ManifestEntry's doc) -- rebuild it from the real
			// per-session files instead of just discarding it, so listing
			// recovers immediately rather than lazily as sessions happen to
			// be touched again.
			await this.backupCorrupt(this.manifestPath);
			return this.rebuildManifestUnsafe();
		}
		const envelope = isEncryptedEnvelope(raw) ? this.decrypt(raw) : raw;
		const entries =
			envelope &&
			typeof envelope === "object" &&
			"entries" in (envelope as Record<string, unknown>) &&
			typeof (envelope as Record<string, unknown>).entries === "object"
				? ((envelope as Record<string, unknown>).entries as Record<
						string,
						ManifestEntry
					>)
				: undefined;
		if (!entries) {
			await this.backupCorrupt(this.manifestPath);
			return this.rebuildManifestUnsafe();
		}
		this.manifestCache = { mtimeMs: fileStat.mtimeMs, entries };
		return { version: MANIFEST_VERSION, entries: { ...entries } };
	}

	/** Public-facing read of the manifest, always through the same lock as
	 * every write to it (avoids reading it mid-rewrite from another
	 * process; the atomic rename means this is about consistency of intent,
	 * not torn reads, which the rename already rules out on its own). */
	private async loadManifestUnsafe(): Promise<ManifestFile> {
		return this.withFileLock(this.manifestPath, () =>
			this.loadManifestFileUnsafe(),
		);
	}

	private async saveManifestFileUnsafe(manifest: ManifestFile): Promise<void> {
		const mtimeMs = await this.saveJsonAtomic(this.manifestPath, manifest);
		this.manifestCache = { mtimeMs, entries: { ...manifest.entries } };
	}

	private async updateManifestEntry(session: Session): Promise<void> {
		await this.withFileLock(this.manifestPath, async () => {
			const manifest = await this.loadManifestFileUnsafe();
			manifest.entries[session.id] = manifestEntryFor(session);
			await this.saveManifestFileUnsafe(manifest);
		});
	}

	private async removeManifestEntries(ids: Iterable<string>): Promise<void> {
		await this.withFileLock(this.manifestPath, async () => {
			const manifest = await this.loadManifestFileUnsafe();
			let changed = false;
			for (const id of ids) {
				if (manifest.entries[id]) {
					delete manifest.entries[id];
					changed = true;
				}
			}
			if (changed) await this.saveManifestFileUnsafe(manifest);
		});
	}

	private async rebuildManifestUnsafe(): Promise<ManifestFile> {
		const entries: Record<string, ManifestEntry> = {};
		for (const id of await this.listSessionFileIds()) {
			const session = await this.loadSessionFileUnsafe(id).catch((error) => {
				if (error instanceof UnreadableSessionError) return undefined;
				throw error;
			});
			if (session) entries[id] = manifestEntryFor(session);
		}
		const manifest: ManifestFile = { version: MANIFEST_VERSION, entries };
		await this.saveManifestFileUnsafe(manifest);
		return manifest;
	}

	private async backupCorrupt(path: string): Promise<void> {
		try {
			await rename(path, `${path}.corrupt-${Date.now()}`);
		} catch {
			// Already moved/removed by a concurrent reader hitting the same
			// corruption -- nothing left to back up.
		}
	}

	// -- Legacy migration ---------------------------------------------------

	/**
	 * One-time, memoized upgrade from the pre-split monolithic
	 * `sessions.json` (all sessions in one file, rewritten wholesale on
	 * every message) to one file per session plus the manifest. Always
	 * awaited by every public entry point *before* it takes any
	 * session-file or manifest lock — never from inside one — so a
	 * migration that itself needs to write session files never deadlocks
	 * against a caller that already holds the lock for the very session
	 * being migrated.
	 *
	 * Deliberately never deletes, renames, or otherwise touches the legacy
	 * file on success — it stays on disk forever as a permanent backup.
	 * That makes this idempotent by construction: if the process dies
	 * partway through (some session files written, the manifest not yet
	 * written), the next startup finds the manifest still missing and
	 * simply reruns the whole migration from the untouched legacy file,
	 * overwriting whatever partial output the last attempt left behind
	 * with the exact same source data — never a second, diverging copy.
	 */
	private async ensureMigrated(): Promise<void> {
		if (!this.migrated) this.migrated = this.migrateLegacyUnsafe();
		const migration = this.migrated;
		try {
			await migration;
		} catch (error) {
			// A failed migration must not poison this store for good (every call
			// after it threw the same error until the daemon restarted): the
			// next call tries again, so a fixed legacy file is picked up.
			if (this.migrated === migration) this.migrated = undefined;
			throw error;
		}
	}

	private async migrateLegacyUnsafe(): Promise<void> {
		try {
			await stat(this.manifestPath);
			// Manifest already exists -- either a previous migration
			// finished, or this is a fresh repo that has already created at
			// least one session directly. Either way, migration is done.
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		let legacyContent: string;
		try {
			legacyContent = await readFile(this.legacyPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				// Nothing to migrate -- a brand-new repo. Leave the manifest
				// absent; rebuildManifestUnsafe/updateManifestEntry create it
				// lazily on first real write.
				return;
			}
			throw error;
		}
		if (!legacyContent.trim()) return;
		let legacyRaw: unknown;
		try {
			legacyRaw = JSON.parse(legacyContent);
		} catch {
			// The legacy monolith itself is corrupt. Unlike a corrupt
			// *session* file (one conversation) or a corrupt *manifest*
			// (rebuildable from the real files), this is the single
			// highest-value blob a user has -- back it up for forensic
			// recovery, but do NOT treat "unparseable" as "empty": leave the
			// manifest absent so a fresh, empty per-session store starts
			// clean rather than silently discarding history that a person
			// could still hand-recover from the backup.
			await this.backupCorrupt(this.legacyPath);
			return;
		}
		let sessions: Record<string, Session>;
		if (isEncryptedEnvelope(legacyRaw)) {
			// A wrong/missing key must fail loudly, not be treated as "no
			// legacy data to migrate" -- see loadSessionFileUnsafe's/the
			// original design's identical reasoning for why decrypt
			// failures are real errors, never silent data loss.
			sessions = await this.migrateLegacyRecords(this.decrypt(legacyRaw));
		} else {
			sessions = await this.migrateLegacyRecords(legacyRaw);
		}
		await mkdir(this.sessionsDir, { recursive: true });
		const entries: Record<string, ManifestEntry> = {};
		for (const session of Object.values(sessions)) {
			if (isSyntheticSessionId(session.id)) continue;
			await this.withFileLock(this.sessionFilePath(session.id), () =>
				this.saveSessionFileUnsafe(session),
			);
			entries[session.id] = manifestEntryFor(session);
		}
		await this.withFileLock(this.manifestPath, () =>
			this.saveManifestFileUnsafe({ version: MANIFEST_VERSION, entries }),
		);
	}

	/** Parses the legacy monolith's `{version, sessions}` (or the
	 * pre-versioned "prompt map") shape into today's `Session` records --
	 * identical logic to every prior version of this store's own
	 * `migrate()`, kept as a pure function of the already-decrypted raw
	 * value so migration can reuse it verbatim. */
	private async migrateLegacyRecords(
		raw: unknown,
	): Promise<Record<string, Session>> {
		const object =
			raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
		const source =
			typeof object.version === "number" &&
			object.sessions &&
			typeof object.sessions === "object"
				? (object.sessions as Record<string, unknown>)
				: object;
		const sessions: Record<string, Session> = Object.create(null);
		for (const [key, unknownValue] of Object.entries(source)) {
			if (!unknownValue || typeof unknownValue !== "object") continue;
			const value = unknownValue as Record<string, unknown>;
			if (Array.isArray(value.prompts)) {
				const prompts = value.prompts as Array<Record<string, unknown>>;
				const createdAt = String(
					prompts[0]?.timestamp ?? value.updatedAt ?? new Date().toISOString(),
				);
				sessions[key] = {
					id: String(value.sessionId ?? key),
					title: defaultTitle(String(prompts[0]?.prompt ?? "")),
					createdAt,
					updatedAt: String(value.updatedAt ?? createdAt),
					rootSessionId: String(value.sessionId ?? key),
					sideChat: false,
					contextMetadata: {},
					contextLimits: {},
					compactions: [],
					messages: prompts.map((prompt) => ({
						id: randomUUID(),
						role: "user",
						content: String(prompt.prompt ?? ""),
						createdAt: String(prompt.timestamp ?? createdAt),
					})),
					runs: [],
					steeringQueue: [],
				};
				continue;
			}
			const now = new Date().toISOString();
			const candidate = {
				...value,
				id: String(value.id ?? key),
				title:
					typeof value.title === "string"
						? value.title
						: defaultTitle(
								(
									value.messages as Array<Record<string, unknown>> | undefined
								)?.find((message) => message.role === "user")
									?.content as string,
							),
				createdAt: String(value.createdAt ?? value.updatedAt ?? now),
				updatedAt: String(value.updatedAt ?? value.createdAt ?? now),
				rootSessionId: String(value.rootSessionId ?? value.id ?? key),
				sideChat: value.sideChat === true,
				contextMetadata:
					value.contextMetadata && typeof value.contextMetadata === "object"
						? value.contextMetadata
						: {},
				contextLimits:
					value.contextLimits && typeof value.contextLimits === "object"
						? value.contextLimits
						: {},
				compactions: Array.isArray(value.compactions) ? value.compactions : [],
				messages: Array.isArray(value.messages) ? value.messages : [],
				runs: Array.isArray(value.runs) ? value.runs : [],
				steeringQueue: Array.isArray(value.steeringQueue)
					? value.steeringQueue
					: [],
			};
			const parsed = SessionSchema.safeParse(candidate);
			if (!parsed.success) {
				// One session that no longer fits the schema used to make every
				// store call fail. Keep it aside (written like every other
				// session, so encrypted when the store is) and migrate the rest.
				const quarantinePath = join(
					this.legacyQuarantineDir,
					`${sanitizeSessionFileId(key)}.json`,
				);
				await this.saveJsonAtomic(quarantinePath, {
					key,
					value: unknownValue,
					issues: parsed.error.issues.map((issue) => ({
						path: issue.path,
						message: issue.message,
					})),
				});
				console.error(
					`Quarantined invalid legacy session ${key} at ${quarantinePath}`,
				);
				continue;
			}
			sessions[key] = parsed.data;
		}
		return sessions;
	}

	// -- Low-level atomic file I/O + locking --------------------------------

	private async saveJsonAtomic(path: string, value: unknown): Promise<number> {
		return (await this.saveTextAtomic(path, JSON.stringify(value))).mtimeMs;
	}

	/** Writes JSON text (encrypted when this store encrypts) in one step. */
	private async saveTextAtomic(
		path: string,
		text: string,
	): Promise<{ mtimeMs: number; size: number }> {
		await mkdir(dirname(path), { recursive: true });
		const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
		const file = await open(temporary, "w", 0o600);
		try {
			try {
				await file.writeFile(
					this.encryptionKey && this.encryptWrites
						? JSON.stringify(this.encrypt(text), null, 2)
						: text,
				);
				await file.sync();
			} finally {
				await file.close();
			}
			await rename(temporary, path);
		} catch (error) {
			// A full disk or a crash mid-write used to leave a whole copy of the
			// data behind every time.
			await rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
		const { mtimeMs, size } = await stat(path);
		return { mtimeMs, size };
	}

	/**
	 * The only OS-level exclusivity primitive in this store: an exclusive-
	 * create lockfile at `${path}.lock`, keyed by the exact resolved path
	 * being touched (a session file, or the manifest) so unrelated
	 * sessions' operations never wait on each other — only two operations
	 * on the *same* path do. `pathQueues` additionally serializes same-path
	 * callers within this process (multiple `SessionStore` instances
	 * pointed at the same directory); the lockfile itself is what protects
	 * against a second daemon process. Losing that lockfile to an
	 * ungraceful exit (a request landing right as SIGTERM/restart occurs)
	 * would otherwise force every future daemon to wait out the 30s
	 * staleness heuristic below before it's recognized as abandoned and
	 * removed — see `flush()`'s doc for the shutdown-side half of this.
	 */
	private async withFileLock<T>(
		path: string,
		operation: () => Promise<T>,
	): Promise<T> {
		const previous = pathQueues.get(path) ?? Promise.resolve();
		let releaseQueue!: () => void;
		const queued = new Promise<void>((resolveQueue) => {
			releaseQueue = resolveQueue;
		});
		const current = previous.then(() => queued);
		pathQueues.set(path, current);
		await previous;
		const lockPath = `${path}.lock`;
		await mkdir(dirname(path), { recursive: true });
		let lock: Awaited<ReturnType<typeof open>> | undefined;
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		try {
			// 3000 * 10ms comfortably exceeds the 30s staleness threshold
			// below, so a lock that becomes eligible for removal partway
			// through this wait still gets picked up within the SAME
			// request instead of forcing the caller to fail and retry
			// separately later.
			for (let attempt = 0; attempt < 3000; attempt++) {
				try {
					lock = await open(lockPath, "wx", 0o600);
					await lock.writeFile(`${process.pid}\n${Date.now()}\n`);
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					try {
						const [holderPid, info] = await Promise.all([
							readFile(lockPath, "utf8").then(
								(content) => Number.parseInt(content, 10),
								() => undefined,
							),
							stat(lockPath),
						]);
						// The lock file records its holder's pid -- if that
						// process is simply gone (crashed, force-killed, or
						// exited before its own SIGTERM handler could flush
						// and release the lock), there's no reason to wait
						// out the age-based heuristic below at all.
						const holderIsDead =
							typeof holderPid === "number" &&
							Number.isInteger(holderPid) &&
							!isPidAlive(holderPid);
						if (holderIsDead || Date.now() - info.mtimeMs > 30_000) {
							// Judged stale a moment ago; look again right before removing.
							// If the lock changed in between (its holder finished and
							// someone else took a fresh one), it is not ours to remove.
							const again = await stat(lockPath);
							if (again.ino === info.ino && again.mtimeMs === info.mtimeMs)
								await rm(lockPath);
						}
					} catch {
						// Another writer released or replaced the lock.
					}
					await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
				}
			}
			if (!lock) throw new Error("timed out acquiring session store lock");
			// A holder that is merely slow (a 27 MB session, an fsync) must not
			// look abandoned: touch the lock while the operation runs, so only a
			// lock nobody is tending ever gets old.
			heartbeat = setInterval(() => {
				const now = new Date();
				void utimes(lockPath, now, now).catch(() => undefined);
			}, this.lockHeartbeatMs);
			heartbeat.unref?.();
			return await operation();
		} finally {
			if (heartbeat) clearInterval(heartbeat);
			await lock?.close().catch(() => undefined);
			if (lock) await rm(lockPath, { force: true }).catch(() => undefined);
			releaseQueue();
			if (pathQueues.get(path) === current) pathQueues.delete(path);
		}
	}

	private encrypt(text: string): EncryptedEnvelope {
		if (!this.encryptionKey)
			throw new SessionStoreRecoveryError(
				this.invalidEncryptionKey
					? "SESSION_STORE_KEY_INVALID"
					: "SESSION_STORE_KEY_MISSING",
				this.invalidEncryptionKey
					? "The history encryption key is empty or invalid."
					: "The encrypted history key is unavailable from secure credential storage.",
			);
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
		const ciphertext = Buffer.concat([
			cipher.update(text, "utf8"),
			cipher.final(),
		]);
		this.envelopeMetadata ??= {
			...this.metadata,
			keyId: keyIdentifier(this.encryptionKey),
			createdAt: new Date().toISOString(),
		};
		return {
			format: "hitchquill-encrypted-session-store",
			version: 1,
			algorithm: "aes-256-gcm",
			metadata: this.envelopeMetadata,
			iv: iv.toString("base64"),
			authTag: cipher.getAuthTag().toString("base64"),
			ciphertext: ciphertext.toString("base64"),
		};
	}

	private decrypt(store: EncryptedEnvelope): unknown {
		if (!this.encryptionKey) {
			throw new SessionStoreRecoveryError(
				this.invalidEncryptionKey
					? "SESSION_STORE_KEY_INVALID"
					: "SESSION_STORE_KEY_MISSING",
				this.invalidEncryptionKey
					? "The history encryption key is empty or invalid."
					: "The encrypted history key is unavailable from secure credential storage.",
			);
		}
		if (
			store.metadata?.keyId &&
			store.metadata.keyId !== keyIdentifier(this.encryptionKey) &&
			store.metadata.keyId !== keyIdentifier(this.encryptionKey, "tandem")
		) {
			throw new SessionStoreRecoveryError(
				"SESSION_STORE_KEY_MISMATCH",
				"The supplied key does not match this encrypted history store.",
			);
		}
		try {
			const decipher = createDecipheriv(
				"aes-256-gcm",
				this.encryptionKey,
				Buffer.from(store.iv, "base64"),
			);
			decipher.setAuthTag(Buffer.from(store.authTag, "base64"));
			return JSON.parse(
				Buffer.concat([
					decipher.update(Buffer.from(store.ciphertext, "base64")),
					decipher.final(),
				]).toString("utf8"),
			);
		} catch (error) {
			throw new SessionStoreRecoveryError(
				"SESSION_STORE_KEY_MISMATCH",
				"The supplied key does not match this encrypted history store.",
				{ cause: error },
			);
		}
	}
}

function legacyReplayLimits(budget: number): EffectiveContextLimits {
	const safeBudget = Math.max(1, Math.floor(budget));
	return {
		model: "legacy",
		modelContextWindow: safeBudget + 1,
		modelOutputLimit: 1,
		maxInputTokens: safeBudget,
		reservedOutputTokens: 1,
		compactionThresholdPercent: 100,
		compactionThresholdTokens: safeBudget,
		targetPostCompactionTokens: Math.max(1, Math.floor(safeBudget / 3)),
		minRecentTurns: 1,
		totalAttachmentTokens: 0,
		perAttachmentTokens: 1,
		strategy: "auto",
		allowProviderSummaries: false,
		sources: {},
		explanations: [],
	};
}

/** The prefix of messages a compaction at this `minRecentTurns` would
 * summarize away, and its own trailing message id — shared by
 * `createCompactionRecord` and by callers that want to know the boundary
 * up front (e.g. to judge whether an already-computed summary covers it,
 * without generating any compaction content). */
/** Run states in which a reply is still being written: their messages are
 * never folded into a summary. */
const UNSTABLE_RUN_STATUSES = [
	"queued",
	"running",
	"waiting_approval",
	"waiting_input",
];

/** How few recent turns a compaction at the working size may keep. With a turn
 * in progress (always kept) the last finished turn can be folded too: keeping
 * it let one long turn leave the chat above the trigger, so the next message
 * compacted it again. With no turn in progress, the latest one stays. */
function fewestWorkingSizeTurns(
	session: Session,
	limits: Parameters<typeof compactsAtWorkingSize>[0],
): number {
	if (!compactsAtWorkingSize(limits)) return 0;
	return session.runs.some((run) => UNSTABLE_RUN_STATUSES.includes(run.status))
		? 0
		: 1;
}

function resolveCompactionSource(
	session: Session,
	minRecentTurns: number,
): { source: Message[]; throughMessageId?: string } {
	const unstableRunIds = new Set(
		session.runs
			.filter((run) =>
				["queued", "running", "waiting_approval", "waiting_input"].includes(
					run.status,
				),
			)
			.map((run) => run.id),
	);
	const stableEnd = session.messages.findIndex(
		(message) => message.runId && unstableRunIds.has(message.runId),
	);
	const boundaryEnd = stableEnd < 0 ? session.messages.length : stableEnd;
	let retainedTurns = 0;
	let tailStart = boundaryEnd;
	for (let index = boundaryEnd - 1; index >= 0; index--) {
		const message = session.messages[index] as Message;
		if (message.role === "user") retainedTurns++;
		tailStart = index;
		if (retainedTurns >= minRecentTurns) break;
	}
	if (minRecentTurns === 0) tailStart = boundaryEnd;
	const prefix = session.messages.slice(0, tailStart);
	const source = prefix.filter((message) => !mustPreserve(message));
	return { source, throughMessageId: source.at(-1)?.id };
}

/** The compaction record for `minRecentTurns` recent turns, or, when that
 * leaves nothing to summarize, for the largest smaller number that does
 * (down to none). Returns the number of recent turns the record keeps. */
function compactionRecordKeepingFewerTurnsIfNeeded(
	session: Session,
	targetTokens: number,
	minRecentTurns: number,
	allowFewer: boolean,
): { record: CompactionRecord; recentTurns: number } | undefined {
	const lowest = allowFewer ? 0 : minRecentTurns;
	for (let recentTurns = minRecentTurns; recentTurns >= lowest; recentTurns--) {
		const record = createCompactionRecord(session, targetTokens, recentTurns);
		if (record) return { record, recentTurns };
	}
	return undefined;
}

const SUMMARY_HEADING =
	/^\s*(?:[-*]\s*)?(?:\*\*)?[A-Z][^:\n]{0,60}:(?:\*\*)?\s*$/;

/**
 * The "Environment" part of a rolling summary: where each service runs and how
 * it is reached. A compaction keeps it whole and first, because it is the kind
 * of fact said once, early, and never again, so the excerpts of recent turns
 * never carry it and the agent would go looking for it all over again.
 */
export function environmentSection(summary: string, maxChars = 1_500): string {
	const lines = summary.split("\n");
	const start = lines.findIndex((line) =>
		/^\s*(?:[-*]\s*)?(?:\*\*)?Environment[^:\n]{0,40}:/i.test(line),
	);
	if (start < 0) return "";
	const indent = (line: string) => line.length - line.trimStart().length;
	const base = indent(lines[start] as string);
	const kept = [(lines[start] as string).trim()];
	for (const line of lines.slice(start + 1)) {
		if (!line.trim()) continue;
		if (indent(line) <= base && SUMMARY_HEADING.test(line)) break;
		kept.push(line.trim());
	}
	return kept.join("\n").slice(0, maxChars);
}

function withoutLedger(content: string): string {
	const start = content.indexOf(LEDGER_BEGIN);
	if (start < 0) return content;
	const end = content.indexOf(LEDGER_END, start);
	const preface = content.lastIndexOf("\nLedger of what was said", start);
	return `${content.slice(0, preface >= 0 ? preface : start)}${end < 0 ? "" : content.slice(end + LEDGER_END.length)}`;
}

function createCompactionRecord(
	session: Session,
	targetTokens: number,
	minRecentTurns: number,
	kind: CompactionRecord["kind"] = "deterministic-compaction",
	providerContent?: string,
	model?: string,
): CompactionRecord | undefined {
	const { source } = resolveCompactionSource(session, minRecentTurns);
	if (!source.length) return undefined;
	const sourceRunIds = [
		...new Set(
			source
				.map((message) => message.runId)
				.filter((runId): runId is string => Boolean(runId)),
		),
	];
	const evidenceLines = session.runs
		.filter((run) => sourceRunIds.includes(run.id))
		.flatMap((run) =>
			run.evidence.map(
				(evidence) =>
					`[evidence run=${run.id} kind=${evidence.kind}] ${redactText(evidence.criterion)}: ${redactText(evidence.artifact)}`,
			),
		);
	const parentSummaryIds = session.activeCompactionId
		? [session.activeCompactionId]
		: [];
	const maxChars = Math.max(1, targetTokens) * 4;
	const heading =
		"Deterministic transcript compaction (redacted verbatim excerpts; not a semantic summary):";
	const parent = session.compactions.find(
		(item) => item.id === session.activeCompactionId,
	);
	// The ledger of what was said, decided and done rides along in every
	// compaction, built from the messages being compacted plus the one before,
	// so it does not shrink to a 2,000-character excerpt each time.
	const parentContent = parent?.content ?? "";
	const parentLedger = extractLedgerBlock(parentContent);
	const ledger = ledgerFromMessages(source);
	if (parentLedger) ledger.merge(parentLedger);
	// A very small target leaves no room for a ledger and the recent turns both.
	const ledgerBlock =
		maxChars >= 8_000
			? ledger.toBlock(Math.min(36_000, Math.floor(maxChars / 2)))
			: "";
	// The ledger stands in for the work it describes: it is left out when it
	// would not be smaller than what is being compacted.
	const sourceChars = source.reduce((sum, m) => sum + m.content.length, 0);
	const ledgerText =
		ledgerBlock && sourceChars >= 4_000 && ledgerBlock.length < sourceChars
			? `Ledger of what was said, decided and already done in this chat (settled; use it instead of repeating a read or search listed here unless the file changed). One JSON object per line: u = a user message (b = what it answered), q = a question the user answered, p = the plan they were shown, s = something found, w = work done (label, ok, full = the whole result, or digest/note = a short pointer only, stale = changed since).\n${wrapLedgerBlock(ledgerBlock)}`
			: "";
	// The excerpt of the earlier summary leaves its ledger out (it is carried
	// above), so the excerpt shows its recent turns instead.
	const parentText = withoutLedger(parentContent).slice(
		-Math.min(2_000, Math.floor(maxChars / 4)),
	);
	// The chat's rolling summary (a small model's note of the goal, decisions
	// and where the chat stands, written after each reply) leads the excerpts:
	// they carry only what was said word for word, it carries what it meant.
	// It is already paid for, so this costs nothing extra.
	const chatSummaryText = session.chatSummary?.text.trim()
		? `Chat summary (as of ${session.chatSummary.updatedAt}): ${session.chatSummary.text.trim().slice(0, Math.min(4_000, Math.floor(maxChars / 3)))}`
		: "";
	const environment = session.chatSummary
		? environmentSection(session.chatSummary.text)
		: "";
	const environmentText =
		environment && !chatSummaryText.includes(environment)
			? `Where things run (kept whole from the chat summary): ${environment}`
			: "";
	const recentLines: string[] = [];
	let available = Math.max(
		0,
		maxChars -
			heading.length -
			parentText.length -
			(chatSummaryText ? chatSummaryText.length + 1 : 0) -
			(environmentText ? environmentText.length + 1 : 0) -
			(ledgerText ? ledgerText.length + 1 : 0) -
			80,
	);
	// The old first-to-last slice discarded the newest work first: in a long
	// transcript the summary could contain only early tool output. Select
	// human turns from the newest end, then serialize them chronologically.
	for (const message of [...source].reverse()) {
		if (
			message.role !== "user" &&
			(message.role !== "assistant" ||
				message.toolRequest ||
				message.metadata?.reasoning)
		)
			continue;
		if (available < 24) break;
		const line = `[${message.role}${message.runId ? ` run=${message.runId}` : ""}] ${redactText(message.content).replace(/\s+/g, " ").trim().slice(0, Math.min(500, available))}`;
		recentLines.unshift(line);
		available -= line.length + 1;
	}
	const deterministic = [
		heading,
		...(environmentText ? [environmentText] : []),
		...(chatSummaryText ? [chatSummaryText] : []),
		...(ledgerText ? [ledgerText] : []),
		...(parentText ? [`Previous summary (recent excerpt): ${parentText}`] : []),
		...recentLines,
		...evidenceLines.slice(-3),
	].join("\n");
	const content = redactText(
		(kind === "provider-summary" && providerContent
			? providerContent
			: deterministic
		).slice(0, maxChars),
	);
	const base = {
		kind,
		content,
		sourceMessageIds: source.map((message) => message.id),
		sourceRunIds,
		fromMessageId: source[0]?.id as string,
		throughMessageId: source.at(-1)?.id as string,
		parentSummaryIds,
		model,
		strategy:
			kind === "provider-summary"
				? "policy-approved-provider-summary"
				: "hierarchical-deterministic-offline-v1",
		estimatedTokens: estimateTokens(content),
		version: 1,
		status: "preview" as const,
	};
	const integrityHash = createHash("sha256")
		.update(
			JSON.stringify({
				...base,
				status: undefined,
			}),
		)
		.digest("hex");
	return {
		id: `cmp-${integrityHash.slice(0, 24)}`,
		createdAt: new Date().toISOString(),
		integrityHash,
		...base,
	};
}

/**
 * A compaction made under a too-small context window (an unrecognised model
 * was assumed to have 32k) summarised dozens of turns into a bare heading,
 * "32 tokens kept", and the chat kept replaying that instead of its history.
 * The messages it replaced are still in the session, so undo those: replay
 * goes back to the real history (or the nearest compaction that kept
 * something) and compacts again against the real window only if it must.
 */
/**
 * After a crash, gives every tool call of `runId` that has no result a
 * durable one that says what is known: a call still waiting for approval
 * never ran; any other may have partly finished (with its output tail, when
 * the journal kept one). The chat then shows the call as interrupted rather
 * than running forever, and the next turn replays the same words every time.
 */
export function settleOrphanToolCalls(
	session: Session,
	runId: string,
	journaled: Map<string, JournaledCall> | undefined,
	now: string,
): number {
	const answered = new Set(
		session.messages
			.filter((message) => message.role === "tool" && message.toolCallId)
			.map((message) => message.toolCallId),
	);
	let settled = 0;
	for (const message of [...session.messages]) {
		if (
			message.role !== "assistant" ||
			message.runId !== runId ||
			!message.toolRequest ||
			answered.has(message.toolRequest.id)
		)
			continue;
		const id = message.toolRequest.id;
		const known = journaled?.get(id);
		const waiting = known?.phase === "approval";
		const output = known?.output?.trim();
		session.messages.push({
			id: randomUUID(),
			role: "tool",
			createdAt: now,
			runId,
			toolCallId: id,
			content: waiting
				? "Tool did not run: the app restarted while this call was waiting for approval."
				: `Tool interrupted: the app restarted before this call finished; it may have partly completed.${
						output
							? `\nPartial output before it stopped:\n${redactText(output)}`
							: ""
					}`,
			metadata: {
				failed: true,
				interrupted: true,
				recovered: true,
				...(waiting ? { awaitingApproval: true } : {}),
			},
		});
		answered.add(id);
		settled++;
	}
	return settled;
}

function undoEmptyCompactions(session: Session): void {
	const empty = (record: CompactionRecord): boolean =>
		record.kind === "deterministic-compaction" &&
		record.estimatedTokens <= 64 &&
		record.sourceMessageIds.length >= 6;
	let changed = false;
	for (const record of session.compactions)
		if (record.status !== "rolled-back" && empty(record)) {
			record.status = "rolled-back";
			changed = true;
		}
	if (!changed) return;
	const byId = new Map(session.compactions.map((item) => [item.id, item]));
	let active = session.activeCompactionId
		? byId.get(session.activeCompactionId)
		: undefined;
	if (active?.status !== "rolled-back") return;
	// Fall back to the newest ancestor that still kept something.
	const seen = new Set<string>();
	let candidates = [...active.parentSummaryIds];
	active = undefined;
	while (candidates.length) {
		const next: string[] = [];
		for (const id of candidates) {
			if (seen.has(id)) continue;
			seen.add(id);
			const parent = byId.get(id);
			if (!parent) continue;
			if (parent.status !== "rolled-back") {
				active = parent;
				break;
			}
			next.push(...parent.parentSummaryIds);
		}
		if (active) break;
		candidates = next;
	}
	if (active) {
		active.status = "active";
		session.activeCompactionId = active.id;
		session.compaction = {
			kind: "deterministic-compaction",
			throughMessageId: active.throughMessageId,
			content: active.content,
			createdAt: active.createdAt,
			estimatedTokens: active.estimatedTokens,
		};
	} else {
		session.activeCompactionId = undefined;
		session.compaction = undefined;
	}
}

function activateCompaction(session: Session, record: CompactionRecord): void {
	const current = session.compactions.find(
		(item) => item.id === session.activeCompactionId,
	);
	if (current && current.id !== record.id) current.status = "superseded";
	if (!session.compactions.some((item) => item.id === record.id))
		session.compactions.push(record);
	record.status = "active";
	record.approvedAt = new Date().toISOString();
	session.activeCompactionId = record.id;
	session.compaction = {
		kind: "deterministic-compaction",
		throughMessageId: record.throughMessageId,
		content: record.content,
		createdAt: record.createdAt,
		estimatedTokens: record.estimatedTokens,
	};
}

/** The replay as it stands, before any new compaction. */
function currentReplay(session: Session): Message[] {
	return session.activeCompactionId
		? replayWithActiveCompaction(session, 0)
		: replayWithHistorySummary(session, structuredClone(session.messages));
}

function replayTokenCount(messages: Message[]): number {
	return messages.reduce((total, message) => total + messageTokens(message), 0);
}

function replayWithActiveCompaction(
	session: Session,
	_budget: number,
): Message[] {
	const record = session.compactions.find(
		(item) =>
			item.id === session.activeCompactionId && item.status === "active",
	);
	if (!record)
		return replayWithHistorySummary(session, structuredClone(session.messages));
	const through = session.messages.findIndex(
		(message) => message.id === record.throughMessageId,
	);
	if (through < 0) {
		// The compaction boundary may now live in an archived checkpoint. Its
		// summary must still be replayed; falling back to only the active tail
		// would silently erase all earlier context for a resumed chat.
		return replayWithHistorySummary(session, [
			compactionMessage(record),
			...structuredClone(session.messages),
		]);
	}
	const preservedPrefix = session.messages
		.slice(0, through + 1)
		.filter(mustPreserve);
	return replayWithHistorySummary(session, [
		compactionMessage(record),
		...structuredClone(preservedPrefix),
		...structuredClone(session.messages.slice(through + 1)),
	]);
}

function compactionMessage(record: CompactionRecord): Message {
	return {
		id: `compaction:${record.id}`,
		role: "system",
		content: record.content,
		createdAt: record.createdAt,
		metadata: {
			compactionKind: record.kind,
			compactionId: record.id,
			integrityHash: record.integrityHash,
			sourceMessageIds: record.sourceMessageIds,
			parentSummaryIds: record.parentSummaryIds,
		},
	};
}

function handoffExcerpt(text: string, limit: number): string {
	const clean = redactText(text).replace(/\s+/g, " ").trim();
	if (clean.length <= limit) return clean;
	return `${clean.slice(0, Math.floor(limit * 0.7))} … ${clean.slice(-Math.floor(limit * 0.25))}`;
}

/** Preserve the opening goal and the newest progress as checkpoints grow. */
function preserveSummaryEnds(text: string, limit: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= limit) return trimmed;
	const head = Math.floor(limit * 0.25);
	const tail = limit - head - 5;
	return `${trimmed.slice(0, head)}\n…\n${trimmed.slice(-tail)}`;
}

function updateTaskHandoff(session: Session, messages: Message[]): void {
	for (const message of messages) {
		if (!message.content.trim()) continue;
		if (message.role === "user") {
			session.taskHandoff = {
				...(session.taskHandoff?.assistant
					? {
							assistant: session.taskHandoff.assistant,
							assistantRunId: session.taskHandoff.assistantRunId,
						}
					: {}),
				user: handoffExcerpt(message.content, 1_600),
				updatedAt: message.createdAt,
			};
		} else if (
			message.role === "assistant" &&
			!message.toolRequest &&
			!message.metadata?.reasoning &&
			!message.metadata?.backgroundTask
		) {
			session.taskHandoff = {
				...session.taskHandoff,
				assistant: handoffExcerpt(message.content, 1_600),
				assistantRunId: message.runId,
				updatedAt: message.createdAt,
			};
		}
	}
}

/** Runs that ended before finishing; their recorded steps stay in replay. */
const resumableStatuses: string[] = ["failed", "cancelled", "interrupted"];

function describeToolStep(
	request: NonNullable<Message["toolRequest"]>,
): string {
	const args = request.arguments ?? {};
	const pick = (key: string): string | undefined =>
		typeof args[key] === "string" ? (args[key] as string) : undefined;
	const command = pick("command");
	const target = command
		? [
				command,
				...(Array.isArray(args.args)
					? (args.args as unknown[]).map((item) => String(item))
					: []),
			].join(" ")
		: (pick("path") ?? pick("query") ?? pick("pattern") ?? pick("description"));
	return target
		? `${request.tool} ${handoffExcerpt(target, 160)}`
		: request.tool;
}

/** A deterministic, clearly marked note of how a stopped turn ended. It is
 * derived only from durable run records, so the replayed prefix (and the
 * provider's prompt cache) stays byte-identical on every later turn. */
function runOutcomeNote(
	run: Session["runs"][number],
	runMessages: Message[],
): Message {
	const how =
		run.status === "failed"
			? `it failed${run.error ? ` with: ${handoffExcerpt(run.error, 300)}` : ""}`
			: run.status === "cancelled"
				? `it was stopped before finishing${run.error ? ` (${handoffExcerpt(run.error, 120)})` : ""}`
				: `it was interrupted${run.error ? ` (${handoffExcerpt(run.error, 120)})` : ""}`;
	const lastCall = [...runMessages]
		.reverse()
		.find((message) => message.role === "assistant" && message.toolRequest);
	let last = "none; it stopped before using any tool";
	if (lastCall?.toolRequest) {
		const result = runMessages.find(
			(message) =>
				message.role === "tool" &&
				message.toolCallId === lastCall.toolRequest?.id,
		);
		last = `${describeToolStep(lastCall.toolRequest)} (${
			!result
				? "no result was recorded; it may or may not have finished"
				: result.metadata?.awaitingApproval
					? "did not run; it was waiting for approval"
					: result.metadata?.interrupted
						? "interrupted before it finished"
						: result.metadata?.failed
							? "failed"
							: "completed"
		})`;
	}
	const steps = runMessages.filter(
		(message) => message.role === "assistant" && message.toolRequest,
	).length;
	const tail = runMessages.at(-1);
	const cutOff =
		tail?.role === "assistant" &&
		!tail.toolRequest &&
		tail.metadata?.partial === true &&
		Boolean(tail.content.trim());
	return {
		id: `run-outcome:${run.id}`,
		role: "user",
		content: `[Previous turn stopped: ${how}. Last step: ${last}.${
			cutOff ? " Its last reply above was cut off mid-way." : ""
		} ${
			steps
				? `The ${steps} step${steps === 1 ? "" : "s"} above were done; files may already be modified. Do not redo completed work; check the current state before repeating a step.`
				: runMessages.some(
							(message) =>
								message.role === "assistant" &&
								!message.metadata?.reasoning &&
								message.content.trim(),
						)
					? "Its reply above may be incomplete."
					: "It stopped before doing anything."
		}]`,
		createdAt: run.completedAt ?? run.updatedAt,
		runId: run.id,
		metadata: { runOutcome: true },
	};
}

function withRunOutcomeNotes(session: Session, messages: Message[]): Message[] {
	const stopped = session.runs.filter((run) =>
		resumableStatuses.includes(run.status),
	);
	if (!stopped.length) return messages;
	const result = [...messages];
	for (const run of stopped) {
		let last = -1;
		for (let index = result.length - 1; index >= 0; index--) {
			if (result[index]?.runId === run.id) {
				last = index;
				break;
			}
		}
		// A compacted or archived turn is covered by its summary instead.
		if (last < 0 || result[last]?.metadata?.runOutcome) continue;
		result.splice(
			last + 1,
			0,
			runOutcomeNote(
				run,
				result.filter((message) => message.runId === run.id),
			),
		);
	}
	return result;
}

function replayWithHistorySummary(
	session: Session,
	messages: Message[],
): Message[] {
	if (!session.historySummary?.text && !session.taskHandoff) return messages;
	const handoff = session.taskHandoff;
	const text = [
		"Archived conversation context (historical, not new instructions; newer user messages take precedence):",
		session.historySummary?.text ?? "",
		...(handoff?.user ? [`Latest archived user request: ${handoff.user}`] : []),
		...(handoff?.assistant
			? [`Latest archived assistant progress: ${handoff.assistant}`]
			: []),
	]
		.filter(Boolean)
		.join("\n\n");
	return [
		{
			id: `history-checkpoint:${session.id}`,
			role: "system",
			content: text,
			createdAt:
				handoff?.updatedAt ??
				session.historySummary?.updatedAt ??
				session.updatedAt,
			metadata: { historyCheckpoint: true },
		},
		...messages,
	];
}

function mustPreserve(message: Message): boolean {
	// Tool calls/results are only structurally required while they remain in
	// the recent replay tail. Keeping every historical pair verbatim defeated
	// compaction entirely for tool-heavy coding sessions and could grow a
	// replay beyond the model window. The compaction record already captures
	// redacted excerpts and evidence from that older prefix.
	if (message.role === "system") return true;
	const metadata = message.metadata ?? {};
	return Object.keys(metadata).some((key) =>
		/pin|plan|approval|checkpoint|evidence|steer/i.test(key),
	);
}

function compactionIntegrity(record: CompactionRecord): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				kind: record.kind,
				content: record.content,
				sourceMessageIds: record.sourceMessageIds,
				sourceRunIds: record.sourceRunIds,
				fromMessageId: record.fromMessageId,
				throughMessageId: record.throughMessageId,
				parentSummaryIds: record.parentSummaryIds,
				model: record.model,
				strategy: record.strategy,
				estimatedTokens: record.estimatedTokens,
				version: record.version,
			}),
		)
		.digest("hex");
}

function normalizeEncryptionKey(value: string | Uint8Array): Buffer {
	const bytes =
		typeof value === "string"
			? Buffer.from(value, "base64")
			: Buffer.from(value);
	if (bytes.byteLength === 32) return bytes;
	return createHash("sha256").update(bytes).digest();
}

function hasUsableEncryptionKey(value: string | Uint8Array): boolean {
	return typeof value === "string"
		? value.trim().length > 0
		: value.byteLength > 0;
}

function keyIdentifier(
	key: Uint8Array,
	name: "hitchquill" | "tandem" = "hitchquill",
): string {
	return createHash("sha256")
		.update(`${name}-session-store-key-id-v1\0`)
		.update(key)
		.digest("hex")
		.slice(0, 32);
}

function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
	return (
		typeof value === "object" &&
		value !== null &&
		ENCRYPTED_SESSION_FORMATS.includes(
			String((value as Partial<EncryptedEnvelope>).format),
		)
	);
}

// Kept only so a caller importing the old monolith type name at compile
// time (there are none left in this codebase) wouldn't silently break --
// StoreFile itself is still used internally by legacy-migration parsing.
export type { StoreFile as LegacySessionStoreFile };

function followUpMetadata(
	message: Pick<SteeringMessage, "followUp">,
): Record<string, unknown> {
	if (!message.followUp) return {};
	return {
		followUpRoute: message.followUp.route,
		...(message.followUp.reason
			? { followUpReason: message.followUp.reason }
			: {}),
	};
}

/** How long each message may be, tried in turn, when a chat's copy must fit
 * a budget (exportPieces). */
export const EXPORT_MESSAGE_CAPS = [32_768, 4_096, 512] as const;

class ExportOverBudget extends Error {}

/** The id of the note a copy of a chat's newest messages starts with. */
const LEFT_OUT_ID = "left-out-of-copy-";

/** A stored piece read, or nothing when its file is gone. */
async function orMissing<T>(read: Promise<T[]>): Promise<T[]> {
	try {
		return await read;
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return [];
		throw error;
	}
}

/** The note cutMessage leaves, as syncSession finds it. */
const CUT_NOTE =
	/\n\n\[[\d,]+ more characters were left out of this copy; the whole message is on the computer it came from\.\]$/;

/** A message held to about `cap` characters: its text cut with a note, and
 * a long tool request or attachment list left out, said so. */
export function cutMessage(message: Message, cap: number): Message {
	if (JSON.stringify(message).length <= cap) return message;
	const note = (left: number) =>
		`\n\n[${left.toLocaleString("en-US")} more characters were left out of this copy; the whole message is on the computer it came from.]`;
	const content =
		message.content.length > cap
			? `${message.content.slice(0, cap)}${note(message.content.length - cap)}`
			: message.content;
	const out: Message = { ...message, content };
	if (
		out.toolRequest &&
		JSON.stringify(out.toolRequest.arguments ?? {}).length > cap
	)
		out.toolRequest = {
			...out.toolRequest,
			arguments: { leftOut: "too long for this copy" },
		};
	if (out.metadata && JSON.stringify(out.metadata).length > cap) {
		const { archivedContent, ...rest } = out.metadata as Record<
			string,
			unknown
		>;
		const small = Object.fromEntries(
			Object.entries(rest).filter(
				([, value]) => JSON.stringify(value ?? null).length <= 256,
			),
		);
		out.metadata = {
			...small,
			...(archivedContent === undefined ? {} : { archivedContent }),
		} as Message["metadata"];
	}
	return out;
}
