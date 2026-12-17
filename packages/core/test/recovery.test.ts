import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunIdentity } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	createSqliteRecoveryBackup,
	RUN_STORE_SCHEMA_VERSION,
	RunStore,
	restoreSqliteRecoveryBackup,
} from "../src/index.js";

const identity: RunIdentity = {
	projectId: "project",
	threadId: "thread",
	runId: "run",
	kind: "primary",
};

describe("SQLite recovery drills", () => {
	it("backs up and restores encrypted run history with a rollback copy", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-recovery-"));
		const source = join(root, "source.sqlite");
		const backup = join(root, "backup.sqlite");
		const destination = join(root, "restored.sqlite");
		const key = Buffer.alloc(32, 4);
		const store = new RunStore(source, { encryptionKey: key });
		store.append("start", [{ kind: "run.started", identity }]);
		store.append("done", [{ kind: "run.completed", identity }]);
		const manifest = await createSqliteRecoveryBackup(source, backup, {
			now: new Date("2026-09-23T10:00:00.000Z"),
		});
		store.close();
		expect(manifest).toMatchObject({
			schemaVersion: 1,
			databaseSchemaVersion: RUN_STORE_SCHEMA_VERSION,
			createdAt: "2026-09-23T10:00:00.000Z",
		});
		expect(await readFile(backup)).not.toContain(Buffer.from("project"));

		await writeFile(destination, "previous database");
		const restored = await restoreSqliteRecoveryBackup(backup, destination, {
			maximumSchemaVersion: RUN_STORE_SCHEMA_VERSION,
		});
		expect(restored.rollbackPath).toBeDefined();
		expect(await readFile(restored.rollbackPath as string, "utf8")).toBe(
			"previous database",
		);
		const reopened = new RunStore(destination, { encryptionKey: key });
		expect(reopened.get("run")).toMatchObject({
			status: "completed",
			cursor: 2,
		});
		expect(reopened.verify("run")).toEqual({ valid: true, sequence: 2 });
		reopened.close();
	});

	it("rejects tampered backup bytes without touching the destination", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-recovery-"));
		const source = join(root, "source.sqlite");
		const backup = join(root, "backup.sqlite");
		const destination = join(root, "restored.sqlite");
		const store = new RunStore(source);
		store.append("start", [{ kind: "run.started", identity }]);
		store.close();
		await createSqliteRecoveryBackup(source, backup);
		await writeFile(destination, "keep me");
		const content = await readFile(backup);
		content[content.length - 1] = (content[content.length - 1] ?? 0) ^ 0xff;
		await writeFile(backup, content);
		await expect(
			restoreSqliteRecoveryBackup(backup, destination, {
				maximumSchemaVersion: RUN_STORE_SCHEMA_VERSION,
			}),
		).rejects.toThrow("checksum or size mismatch");
		expect(await readFile(destination, "utf8")).toBe("keep me");
	});
});
