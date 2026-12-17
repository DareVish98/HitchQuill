import { randomUUID } from "node:crypto";
import type { Schedule } from "@hitchquill/core/schedule";
import { packBundle } from "@hitchquill/core/task-bundle";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	PostgresScheduledTasks,
	type ScheduledTaskFields,
} from "./scheduled-task-store.js";
import { PostgresTaskBundles } from "./task-bundles.js";
import { UsageStore } from "./usage-store.js";

// Runs only against a real database: HITCHQUILL_TEST_DATABASE_URL.
const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const DAILY: Schedule = { kind: "daily", time: "09:00", timezone: "UTC" };

suite("task bundles in PostgreSQL", () => {
	const usage = new UsageStore(databaseUrl as string);
	const pool = usage.pool as pg.Pool;
	const bundles = new PostgresTaskBundles(pool);
	const tasks = new PostgresScheduledTasks(pool);
	const tenant = `bundles-${randomUUID()}`;
	const packed = (text = "hello") =>
		packBundle([{ path: "a/b.txt", data: Buffer.from(text) }]);
	const put = (
		kind: "input" | "outputs" = "input",
		runId?: string,
		owner = "alice",
	) => {
		const bundle = packed();
		return bundles.put({
			tenantId: tenant,
			owner,
			kind,
			...(runId ? { runId } : {}),
			data: bundle.data,
			entries: bundle.entries,
			uncompressedBytes: bundle.uncompressedBytes,
			sha256: bundle.sha256,
			expiresAt: new Date(Date.now() + 60_000),
		});
	};

	beforeAll(async () => usage.migrate());
	afterAll(async () => {
		await pool.query("DELETE FROM task_bundles WHERE tenant_id=$1", [tenant]);
		await pool.query("DELETE FROM scheduled_task_runs WHERE tenant_id=$1", [
			tenant,
		]);
		await pool.query("DELETE FROM scheduled_tasks WHERE tenant_id=$1", [
			tenant,
		]);
		await usage.close();
	});

	it("stores a bundle and reads it back, bytes and all", async () => {
		const record = await put();
		const found = await bundles.read(tenant, record.id);
		expect(found?.record).toMatchObject({
			owner: "alice",
			kind: "input",
			fileCount: 1,
		});
		expect(Buffer.compare(found?.data ?? Buffer.alloc(0), packed().data)).toBe(
			0,
		);
		expect(await bundles.ownerBytes(tenant, "alice")).toBeGreaterThan(0);
	});

	it("keeps one set of outputs per run, the newest", async () => {
		const run = randomUUID();
		await put("outputs", run);
		const second = await put("outputs", run);
		expect((await bundles.readOutputs(tenant, run))?.record.id).toBe(second.id);
		const count = await pool.query(
			"SELECT count(*)::int AS n FROM task_bundles WHERE tenant_id=$1 AND run_id=$2",
			[tenant, run],
		);
		expect(count.rows[0].n).toBe(1);
	});

	it("ties files to a scheduled task and drops them with it", async () => {
		const bundle = await put();
		const fields: ScheduledTaskFields = {
			name: "Digest",
			prompt: "Run it",
			repository: null,
			bundleId: bundle.id,
			emptyWorkspace: false,
			baseRef: "HEAD",
			modelId: null,
			effort: null,
			profile: "default",
			permissions: "read-only",
			schedule: DAILY,
			spendCapUsd: null,
			webhookFilter: "any",
		};
		const task = await tasks.create(
			tenant,
			{ userId: "alice", teams: [] },
			fields,
			new Date(),
		);
		expect(task).toMatchObject({ repository: null, bundleId: bundle.id });
		expect(await bundles.attach(tenant, "alice", bundle.id, task.id)).toBe(
			true,
		);
		expect((await bundles.meta(tenant, bundle.id))?.expiresAt).toBeUndefined();
		// Not purged with the others that expire.
		await bundles.purge(new Date(Date.now() + 3_600_000));
		expect(await bundles.meta(tenant, bundle.id)).toBeDefined();
		expect(await bundles.removeForTask(tenant, task.id)).toBe(1);
	});

	it("will not attach someone else's files", async () => {
		const bundle = await put("input", undefined, "bob");
		expect(await bundles.attach(tenant, "alice", bundle.id, randomUUID())).toBe(
			false,
		);
		expect(await bundles.remove(tenant, "alice", bundle.id)).toBe(false);
		expect(await bundles.remove(tenant, "bob", bundle.id)).toBe(true);
	});

	it("expires what was not tied to a task", async () => {
		const record = await put();
		const gone = await bundles.purge(new Date(Date.now() + 3_600_000));
		expect(gone).toBeGreaterThanOrEqual(1);
		expect(await bundles.meta(tenant, record.id)).toBeUndefined();
	});

	it("has a repository or files, never both and never neither", async () => {
		const base = {
			name: "x",
			prompt: "y",
			baseRef: "HEAD",
			modelId: null,
			effort: null,
			profile: "default",
			permissions: "read-only" as const,
			schedule: DAILY,
			spendCapUsd: null,
			webhookFilter: "any" as const,
		};
		const owner = { userId: "alice", teams: [] };
		await expect(
			tasks.create(
				tenant,
				owner,
				{ ...base, repository: null, bundleId: null, emptyWorkspace: false },
				new Date(),
			),
		).rejects.toThrow();
		// The marker cannot go with a source.
		await expect(
			tasks.create(
				tenant,
				owner,
				{
					...base,
					repository: "https://gitlab.example/g/p.git",
					bundleId: null,
					emptyWorkspace: true,
				},
				new Date(),
			),
		).rejects.toThrow();
		// A repository with files, and an outright empty task, are fine.
		await expect(
			tasks.create(
				tenant,
				owner,
				{
					...base,
					repository: "https://gitlab.example/g/p.git",
					bundleId: randomUUID(),
					emptyWorkspace: false,
				},
				new Date(),
			),
		).resolves.toBeTruthy();
		await expect(
			tasks.create(
				tenant,
				owner,
				{ ...base, repository: null, bundleId: null, emptyWorkspace: true },
				new Date(),
			),
		).resolves.toBeTruthy();
	});
});
