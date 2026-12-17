import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type RecoveryBackupManifest = {
	schemaVersion: 1;
	createdAt: string;
	databaseSchemaVersion: number;
	sha256: string;
	size: number;
};

export type RecoveryRestoreResult = {
	restoredPath: string;
	rollbackPath?: string;
	manifest: RecoveryBackupManifest;
};

/**
 * Creates a transactionally consistent SQLite backup without copying WAL/SHM
 * files. The backup remains encrypted when the source database is encrypted.
 */
export async function createSqliteRecoveryBackup(
	sourcePath: string,
	backupPath: string,
	options: { now?: Date } = {},
): Promise<RecoveryBackupManifest> {
	const source = resolve(sourcePath);
	const backup = resolve(backupPath);
	if (source === backup) throw new Error("backup path must differ from source");
	await assertRegularFile(source, "source database");
	await assertAbsent(backup, "backup database");
	await mkdir(dirname(backup), { recursive: true, mode: 0o700 });

	const database = new DatabaseSync(source, { readOnly: true });
	try {
		assertSqliteIntegrity(database, "source database");
		// VACUUM INTO takes a consistent snapshot even when the source uses WAL.
		database.exec(`VACUUM INTO ${sqliteString(backup)}`);
	} finally {
		database.close();
	}
	await chmod(backup, 0o600);
	const manifest = await inspectBackup(backup, options.now ?? new Date());
	await writePrivateJson(`${backup}.manifest.json`, manifest);
	return manifest;
}

/**
 * Validates checksum, file type, SQLite integrity, and schema compatibility,
 * then atomically installs the backup. An existing destination is retained as
 * a rollback file and is never deleted by this operation.
 */
export async function restoreSqliteRecoveryBackup(
	backupPath: string,
	destinationPath: string,
	options: { maximumSchemaVersion: number },
): Promise<RecoveryRestoreResult> {
	const backup = resolve(backupPath);
	const destination = resolve(destinationPath);
	if (backup === destination)
		throw new Error("restore destination must differ from backup");
	await assertRegularFile(backup, "backup database");
	await assertRegularFile(`${backup}.manifest.json`, "backup manifest");
	const manifest = JSON.parse(
		await readFile(`${backup}.manifest.json`, "utf8"),
	) as RecoveryBackupManifest;
	assertManifest(manifest);
	const actual = await digestFile(backup);
	if (actual.sha256 !== manifest.sha256 || actual.size !== manifest.size)
		throw new Error("backup checksum or size mismatch");
	const database = new DatabaseSync(backup, { readOnly: true });
	try {
		assertSqliteIntegrity(database, "backup database");
		const version = userVersion(database);
		if (version !== manifest.databaseSchemaVersion)
			throw new Error("backup schema version does not match its manifest");
		if (version > options.maximumSchemaVersion)
			throw new Error(
				`backup schema version ${version} exceeds supported version ${options.maximumSchemaVersion}`,
			);
	} finally {
		database.close();
	}

	await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
	const temporary = `${destination}.${process.pid}.${randomUUID()}.restore`;
	let rollbackPath: string | undefined;
	try {
		await copyFile(backup, temporary, 1);
		await chmod(temporary, 0o600);
		const existing = await lstat(destination).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			},
		);
		if (existing) {
			if (!existing.isFile() || existing.isSymbolicLink())
				throw new Error("restore destination must be a regular file");
			rollbackPath = `${destination}.pre-restore-${randomUUID()}`;
			await rename(destination, rollbackPath);
		}
		try {
			await rename(temporary, destination);
		} catch (error) {
			if (rollbackPath) await rename(rollbackPath, destination);
			throw error;
		}
		return { restoredPath: destination, rollbackPath, manifest };
	} finally {
		await rm(temporary, { force: true });
	}
}

async function inspectBackup(
	path: string,
	now: Date,
): Promise<RecoveryBackupManifest> {
	const database = new DatabaseSync(path, { readOnly: true });
	let databaseSchemaVersion: number;
	try {
		assertSqliteIntegrity(database, "backup database");
		databaseSchemaVersion = userVersion(database);
	} finally {
		database.close();
	}
	const digest = await digestFile(path);
	return {
		schemaVersion: 1,
		createdAt: now.toISOString(),
		databaseSchemaVersion,
		...digest,
	};
}

function assertSqliteIntegrity(database: DatabaseSync, label: string): void {
	const row = database.prepare("PRAGMA integrity_check").get() as {
		integrity_check: string;
	};
	if (row.integrity_check !== "ok")
		throw new Error(
			`${label} failed SQLite integrity check: ${row.integrity_check}`,
		);
}

function userVersion(database: DatabaseSync): number {
	return Number(
		(database.prepare("PRAGMA user_version").get() as { user_version: number })
			.user_version,
	);
}

async function digestFile(
	path: string,
): Promise<{ sha256: string; size: number }> {
	const content = await readFile(path);
	return {
		sha256: createHash("sha256").update(content).digest("hex"),
		size: content.byteLength,
	};
}

async function assertRegularFile(path: string, label: string): Promise<void> {
	const metadata = await lstat(path);
	if (!metadata.isFile() || metadata.isSymbolicLink())
		throw new Error(`${label} must be a regular file`);
}

async function assertAbsent(path: string, label: string): Promise<void> {
	try {
		await stat(path);
		throw new Error(`${label} already exists`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

function assertManifest(value: RecoveryBackupManifest): void {
	if (
		value.schemaVersion !== 1 ||
		!Number.isInteger(value.databaseSchemaVersion) ||
		value.databaseSchemaVersion < 0 ||
		!/^[a-f0-9]{64}$/.test(value.sha256) ||
		!Number.isSafeInteger(value.size) ||
		value.size < 1 ||
		!Number.isFinite(Date.parse(value.createdAt))
	)
		throw new Error("backup manifest is invalid");
}

function sqliteString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}
