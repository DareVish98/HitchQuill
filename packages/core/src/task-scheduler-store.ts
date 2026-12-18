import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { ManagedTask, TaskSpawnInput } from "./task-scheduler.js";

export type PersistedTaskRecord = {
	task: ManagedTask;
	spawnInput: TaskSpawnInput;
	archivedAt?: string;
};

type TaskSchedulerEvent = {
	sequence: number;
	type: "task.registered" | "task.updated";
	taskId: string;
	recordedAt: string;
	record: PersistedTaskRecord;
};

type TaskSchedulerFile = {
	version: 1;
	nextSequence: number;
	events: TaskSchedulerEvent[];
	archive: PersistedTaskRecord[];
};

type EncryptedTaskSchedulerFile = {
	format:
		| "hitchquill-encrypted-task-scheduler-store"
		| "tandem-encrypted-task-scheduler-store";
	version: 1;
	algorithm: "aes-256-gcm";
	keyId: string;
	iv: string;
	authTag: string;
	ciphertext: string;
};

export type TaskSchedulerStoreErrorCode =
	| "TASK_SCHEDULER_ENCRYPTION_KEY_MISSING"
	| "TASK_SCHEDULER_ENCRYPTION_KEY_INVALID"
	| "TASK_SCHEDULER_ENCRYPTION_KEY_MISMATCH"
	| "TASK_SCHEDULER_ENCRYPTED_STORE_INVALID";

export class TaskSchedulerStoreError extends Error {
	constructor(
		readonly code: TaskSchedulerStoreErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "TaskSchedulerStoreError";
	}
}

const EMPTY: TaskSchedulerFile = {
	version: 1,
	nextSequence: 1,
	events: [],
	archive: [],
};

const TERMINAL_STATUSES = new Set([
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);

/**
 * Atomic, versioned local persistence for managed task scheduling.
 *
 * Active task changes are retained as durable events. Terminal task histories are
 * compacted into complete archive records after the configured retention period,
 * so result text and child-run/worktree identity remain inspectable without an
 * indefinitely growing event journal.
 */
export class TaskSchedulerStore {
	private queue: Promise<unknown> = Promise.resolve();
	private readonly encryptionKey?: Buffer;
	private readonly encrypting: boolean;

	constructor(
		private readonly path: string,
		private readonly options: {
			retentionDays?: number;
			maxArchivedTasks?: number;
			now?: () => Date;
			encryptionKey?: string | Uint8Array;
			/** Defaults to true: the file is encrypted and needs a key. Pass false
			 * to keep it as plain JSON; a key then only opens a file an earlier
			 * version encrypted, which is rewritten as plain JSON. */
			encryptWrites?: boolean;
		} = {},
	) {
		this.encryptionKey = normalizeEncryptionKey(options.encryptionKey);
		this.encrypting = options.encryptWrites !== false;
	}

	async load(): Promise<PersistedTaskRecord[]> {
		return this.exclusive(async () => {
			const { file, rewrite } = await this.read();
			const changed = this.compact(file);
			// A file in the other form is read once and atomically replaced: a
			// plain v1 file by the authenticated envelope (never without a key),
			// or, when not encrypting, an encrypted file by plain JSON.
			if (changed || rewrite) await this.save(file);
			return this.records(file);
		});
	}

	async append(
		type: TaskSchedulerEvent["type"],
		record: PersistedTaskRecord,
	): Promise<void> {
		await this.exclusive(async () => {
			const { file } = await this.read();
			// Retrying or otherwise updating an archived task makes it active again.
			file.archive = file.archive.filter(
				(item) => item.task.taskId !== record.task.taskId,
			);
			file.events.push({
				sequence: file.nextSequence++,
				type,
				taskId: record.task.taskId,
				recordedAt: this.now().toISOString(),
				record: structuredClone(record),
			});
			this.compact(file);
			await this.save(file);
		});
	}

	async flush(): Promise<void> {
		await this.queue;
	}

	private records(file: TaskSchedulerFile): PersistedTaskRecord[] {
		const records = new Map<string, PersistedTaskRecord>();
		for (const item of file.archive) {
			records.set(item.task.taskId, structuredClone(item));
		}
		for (const event of file.events) {
			records.set(event.taskId, structuredClone(event.record));
		}
		return [...records.values()].sort((left, right) =>
			left.task.createdAt.localeCompare(right.task.createdAt),
		);
	}

	private compact(file: TaskSchedulerFile): boolean {
		const retentionDays = Math.max(0, this.options.retentionDays ?? 30);
		const cutoff = this.now().getTime() - retentionDays * 24 * 60 * 60 * 1_000;
		const latest = new Map<string, PersistedTaskRecord>();
		for (const event of file.events) latest.set(event.taskId, event.record);
		const archivedIds = new Set<string>();
		for (const [taskId, record] of latest) {
			if (
				TERMINAL_STATUSES.has(record.task.status) &&
				Date.parse(record.task.updatedAt) <= cutoff
			) {
				archivedIds.add(taskId);
				file.archive = file.archive.filter(
					(item) => item.task.taskId !== taskId,
				);
				file.archive.push({
					...structuredClone(record),
					archivedAt: this.now().toISOString(),
				});
			}
		}
		if (archivedIds.size > 0) {
			file.events = file.events.filter(
				(event) => !archivedIds.has(event.taskId),
			);
		}
		const maxArchivedTasks = Math.max(
			1,
			this.options.maxArchivedTasks ?? 1_000,
		);
		file.archive.sort((left, right) =>
			(right.archivedAt ?? right.task.updatedAt).localeCompare(
				left.archivedAt ?? left.task.updatedAt,
			),
		);
		const trimmed = file.archive.length > maxArchivedTasks;
		if (trimmed) file.archive = file.archive.slice(0, maxArchivedTasks);
		return archivedIds.size > 0 || trimmed;
	}

	private async read(): Promise<{
		file: TaskSchedulerFile;
		rewrite: boolean;
	}> {
		try {
			const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
			if (isEncryptedTaskSchedulerFile(parsed)) {
				return { file: this.decrypt(parsed), rewrite: !this.encrypting };
			}
			if (this.encrypting && !this.encryptionKey) {
				throw new TaskSchedulerStoreError(
					"TASK_SCHEDULER_ENCRYPTION_KEY_MISSING",
					"plaintext task scheduler migration requires the session encryption key",
				);
			}
			const plaintext = parsed as Partial<TaskSchedulerFile>;
			if (plaintext.version !== 1) {
				throw new Error(
					`unsupported task scheduler store version: ${String(plaintext.version)}`,
				);
			}
			return {
				file: {
					version: 1,
					nextSequence: plaintext.nextSequence ?? 1,
					events: plaintext.events ?? [],
					archive: plaintext.archive ?? [],
				},
				rewrite: this.encrypting,
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { file: structuredClone(EMPTY), rewrite: false };
			}
			if (!this.encrypting && error instanceof TaskSchedulerStoreError) {
				// An encrypted file whose key is gone (or is a different one) can
				// never be read again. Task state is not worth stopping every task
				// from starting: a store that cannot be read left the scheduler
				// unusable and tasks queued for good. Keep the file and start empty.
				await rename(
					this.path,
					`${this.path}.unreadable-${new Date()
						.toISOString()
						.replace(/[:.]/g, "-")}`,
				).catch(() => undefined);
				return { file: structuredClone(EMPTY), rewrite: false };
			}
			throw error;
		}
	}

	private async save(file: TaskSchedulerFile): Promise<void> {
		if (this.encrypting && !this.encryptionKey) {
			throw new TaskSchedulerStoreError(
				"TASK_SCHEDULER_ENCRYPTION_KEY_MISSING",
				"task scheduler persistence requires the session encryption key",
			);
		}
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
		const handle = await open(temporary, "w", 0o600);
		try {
			await handle.writeFile(
				JSON.stringify(this.encrypting ? this.encrypt(file) : file, null, 2),
				"utf8",
			);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temporary, this.path);
	}

	private encrypt(file: TaskSchedulerFile): EncryptedTaskSchedulerFile {
		if (!this.encryptionKey) {
			throw new TaskSchedulerStoreError(
				"TASK_SCHEDULER_ENCRYPTION_KEY_MISSING",
				"task scheduler persistence requires the session encryption key",
			);
		}
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
		const ciphertext = Buffer.concat([
			cipher.update(JSON.stringify(file), "utf8"),
			cipher.final(),
		]);
		return {
			format: "hitchquill-encrypted-task-scheduler-store",
			version: 1,
			algorithm: "aes-256-gcm",
			keyId: encryptionKeyId(this.encryptionKey),
			iv: iv.toString("base64"),
			authTag: cipher.getAuthTag().toString("base64"),
			ciphertext: ciphertext.toString("base64"),
		};
	}

	private decrypt(envelope: EncryptedTaskSchedulerFile): TaskSchedulerFile {
		if (!this.encryptionKey) {
			throw new TaskSchedulerStoreError(
				"TASK_SCHEDULER_ENCRYPTION_KEY_MISSING",
				"encrypted task scheduler store requires its session encryption key",
			);
		}
		if (
			envelope.keyId !== encryptionKeyId(this.encryptionKey) &&
			envelope.keyId !== encryptionKeyId(this.encryptionKey, "tandem")
		) {
			throw new TaskSchedulerStoreError(
				"TASK_SCHEDULER_ENCRYPTION_KEY_MISMATCH",
				"task scheduler encryption key does not match this store",
			);
		}
		try {
			const decipher = createDecipheriv(
				"aes-256-gcm",
				this.encryptionKey,
				Buffer.from(envelope.iv, "base64"),
			);
			decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
			const parsed = JSON.parse(
				Buffer.concat([
					decipher.update(Buffer.from(envelope.ciphertext, "base64")),
					decipher.final(),
				]).toString("utf8"),
			) as Partial<TaskSchedulerFile>;
			if (parsed.version !== 1) throw new Error("unsupported inner version");
			return {
				version: 1,
				nextSequence: parsed.nextSequence ?? 1,
				events: parsed.events ?? [],
				archive: parsed.archive ?? [],
			};
		} catch (error) {
			throw new TaskSchedulerStoreError(
				"TASK_SCHEDULER_ENCRYPTED_STORE_INVALID",
				"encrypted task scheduler store failed authentication or validation",
				{ cause: error },
			);
		}
	}

	private now(): Date {
		return this.options.now?.() ?? new Date();
	}

	private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.queue.then(operation, operation);
		this.queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
}

function normalizeEncryptionKey(
	value: string | Uint8Array | undefined,
): Buffer | undefined {
	if (value === undefined) return undefined;
	const bytes =
		typeof value === "string"
			? Buffer.from(value, "base64")
			: Buffer.from(value);
	if (bytes.byteLength === 0) {
		throw new TaskSchedulerStoreError(
			"TASK_SCHEDULER_ENCRYPTION_KEY_INVALID",
			"task scheduler encryption key is empty or invalid",
		);
	}
	if (bytes.byteLength === 32) return bytes;
	return createHash("sha256").update(bytes).digest();
}

/** A store Tandem wrote holds its name in the key id; same key, both match. */
function encryptionKeyId(
	key: Buffer,
	name: "hitchquill" | "tandem" = "hitchquill",
): string {
	return createHash("sha256")
		.update(`${name}-task-scheduler-key-id\0`)
		.update(key)
		.digest("base64url")
		.slice(0, 22);
}

function isEncryptedTaskSchedulerFile(
	value: unknown,
): value is EncryptedTaskSchedulerFile {
	if (!value || typeof value !== "object") return false;
	const envelope = value as Partial<EncryptedTaskSchedulerFile>;
	if (
		envelope.format !== "hitchquill-encrypted-task-scheduler-store" &&
		envelope.format !== "tandem-encrypted-task-scheduler-store"
	) {
		return false;
	}
	if (
		envelope.version !== 1 ||
		envelope.algorithm !== "aes-256-gcm" ||
		typeof envelope.keyId !== "string" ||
		typeof envelope.iv !== "string" ||
		typeof envelope.authTag !== "string" ||
		typeof envelope.ciphertext !== "string"
	) {
		throw new TaskSchedulerStoreError(
			"TASK_SCHEDULER_ENCRYPTED_STORE_INVALID",
			"encrypted task scheduler store envelope is invalid",
		);
	}
	return true;
}
