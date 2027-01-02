import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresOperationalRepository } from "./operational-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("multi-instance PostgreSQL operational state", () => {
	const database = new UsageStore(databaseUrl as string);
	const first = new PostgresOperationalRepository(database.pool);
	const second = new PostgresOperationalRepository(database.pool);
	const tenant = `multi-${randomUUID()}`;

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	it("allows only one replica to claim a queued run", async () => {
		await first.registerWorker(tenant, {
			id: "worker-a",
			labels: { runtime: "container" },
			capacity: 1,
			publicKey: "reference:a",
		});
		await second.registerWorker(tenant, {
			id: "worker-b",
			labels: { runtime: "container" },
			capacity: 1,
			publicKey: "reference:b",
		});
		const id = randomUUID();
		await first.createRun(
			tenant,
			{
				idempotencyKey: "create-once",
				repository: "https://example.invalid/repository.git",
				baseRef: "HEAD",
				owner: "owner",
				execution: "isolated-container",
			},
			{
				id,
				idempotencyKey: "create-once",
				objectiveHash: createHash("sha256").update("objective").digest("hex"),
				status: "queued",
			},
			{},
			"owner",
		);
		const claims = await Promise.allSettled([
			first.claimRun(tenant, id, "claim-a", "worker-a", 60, "worker-a"),
			second.claimRun(tenant, id, "claim-b", "worker-b", 60, "worker-b"),
		]);
		expect(claims.filter((claim) => claim.status === "fulfilled")).toHaveLength(
			1,
		);
		expect(claims.filter((claim) => claim.status === "rejected")).toHaveLength(
			1,
		);
		const run = await second.getRun(tenant, id);
		expect(run.status).toBe("running");
		expect(["worker-a", "worker-b"]).toContain(run.workerId);
	});

	it("deduplicates commands across replicas and isolates tenants", async () => {
		const id = randomUUID();
		await first.createRun(
			tenant,
			{
				idempotencyKey: "duplicate-create",
				repository: "https://example.invalid/repository.git",
				baseRef: "HEAD",
				owner: "owner",
				execution: "isolated-container",
			},
			{
				id,
				idempotencyKey: "duplicate-create",
				objectiveHash: "a".repeat(64),
				status: "queued",
			},
			{},
			"owner",
		);
		const results = await Promise.all([
			first.appendRunEvent(
				tenant,
				id,
				"command-1",
				"progress",
				{ percent: 10 },
				"worker",
			),
			second.appendRunEvent(
				tenant,
				id,
				"command-1",
				"progress",
				{ percent: 10 },
				"worker",
			),
		]);
		expect(results.filter((result) => result.duplicate)).toHaveLength(1);
		await expect(second.getRun("another-tenant", id)).rejects.toMatchObject({
			statusCode: 404,
		});
		const page = await first.readRunEvents(tenant, id, 0, 100);
		expect(
			page.events.filter((event) => event.type === "agent-run.progress"),
		).toHaveLength(1);
	});

	it("requeues an expired lease once after worker loss", async () => {
		const id = randomUUID();
		await first.createRun(
			tenant,
			{
				idempotencyKey: "lost-worker-create",
				repository: "https://example.invalid/repository.git",
				baseRef: "HEAD",
				owner: "owner",
				execution: "isolated-container",
			},
			{
				id,
				idempotencyKey: "lost-worker-create",
				objectiveHash: "b".repeat(64),
				status: "queued",
			},
			{},
			"owner",
		);
		await first.claimRun(
			tenant,
			id,
			"lost-worker-claim",
			"worker-a",
			60,
			"worker-a",
		);
		await database.pool.query(
			"UPDATE agent_runs SET lease_expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
			[tenant, id],
		);
		await Promise.all([
			first.requeueExpiredRuns(),
			second.requeueExpiredRuns(),
		]);
		expect(await second.getRun(tenant, id)).toMatchObject({
			status: "interrupted",
			workerId: null,
		});
		const events = await first.readRunEvents(tenant, id, 0, 100);
		expect(
			events.events.filter(
				(event) =>
					event.type === "agent-run.interrupted" &&
					event.payload.reason === "lease-expired",
			),
		).toHaveLength(1);
	});

	it("invalidates shared policy versions and rejects stale writes", async () => {
		const created = await first.putResource(
			tenant,
			"policy",
			"team-a",
			{ teamId: "team-a", allowedModels: ["first"] },
			"admin",
		);
		const seen = await second.getResource<{ allowedModels: string[] }>(
			tenant,
			"policy",
			"team-a",
		);
		expect(seen?.allowedModels).toEqual(["first"]);
		await second.putResource(
			tenant,
			"policy",
			"team-a",
			{ teamId: "team-a", allowedModels: ["second"] },
			"admin",
			created.version,
		);
		await expect(
			first.putResource(
				tenant,
				"policy",
				"team-a",
				{ teamId: "team-a", allowedModels: ["stale"] },
				"admin",
				created.version,
			),
		).rejects.toMatchObject({ statusCode: 409 });
	});

	it("fails over automation scheduling without double dispatch", async () => {
		await first.putResource(
			tenant,
			"automation",
			"scheduled-a",
			{
				id: "scheduled-a",
				name: "scheduled",
				enabled: true,
				trigger: { type: "schedule", cron: "*/5 * * * *" },
			},
			"admin",
		);
		await Promise.all([
			first.dispatchDueAutomations("instance-a"),
			second.dispatchDueAutomations("instance-b"),
		]);
		const events = await second.readOperationalEvents(tenant, 0, 1_000);
		expect(
			events.events.filter(
				(event) =>
					event.type === "automation.scheduled" &&
					event.payload.automationId === "scheduled-a",
			),
		).toHaveLength(1);
	});

	it("uses NOTIFY as a wakeup and durable cursors for gap repair", async () => {
		let resolveNotification:
			| ((value: { cursor: number; tenantId: string }) => void)
			| undefined;
		const notified = new Promise<{ cursor: number; tenantId: string }>(
			(resolve, reject) => {
				resolveNotification = resolve;
				setTimeout(
					() => reject(new Error("LISTEN notification timeout")),
					2_000,
				).unref();
			},
		);
		const stop = await first.subscribe((cursor, tenantId) => {
			resolveNotification?.({ cursor, tenantId });
		});
		await second.appendOperationalEvent(
			tenant,
			"incident",
			"incident-a",
			"notify-a",
			"incident.updated",
			{ incidentId: "incident-a" },
			"operator",
		);
		expect(await notified).toMatchObject({ tenantId: tenant });
		await stop();
		const repaired = await first.readOperationalEvents(tenant, 0, 1_000);
		expect(
			repaired.events.some((event) => event.type === "incident.updated"),
		).toBe(true);
	});

	it("retries outbox delivery and preserves one durable row", async () => {
		await first.appendOperationalEvent(
			tenant,
			"incident",
			"incident-b",
			"outbox-a",
			"incident.notification",
			{ incidentId: "incident-b" },
			"operator",
			"notification",
		);
		let attempts = 0;
		await first.processOutbox("instance-a", async (event) => {
			if (event.eventType === "incident.notification") {
				attempts++;
				throw new Error("temporary delivery failure");
			}
		});
		await database.pool.query(
			"UPDATE outbox_events SET available_at=now() WHERE tenant_id=$1 AND idempotency_key='outbox-a'",
			[tenant],
		);
		await second.processOutbox("instance-b", async (event) => {
			if (event.eventType === "incident.notification") attempts++;
		});
		expect(attempts).toBe(2);
		const rows = await database.pool.query(
			"SELECT status,attempt_count FROM outbox_events WHERE tenant_id=$1 AND idempotency_key='outbox-a'",
			[tenant],
		);
		expect(rows.rows).toEqual([
			expect.objectContaining({ status: "delivered", attempt_count: 2 }),
		]);
	});

	it("rolls back scheduler events when cron validation fails", async () => {
		await first.putResource(
			tenant,
			"automation",
			"invalid-schedule",
			{
				id: "invalid-schedule",
				enabled: true,
				trigger: { type: "schedule", cron: "invalid" },
			},
			"admin",
		);
		await expect(
			first.dispatchDueAutomations("instance-a", 10_000),
		).rejects.toMatchObject({ statusCode: 400 });
		const events = await second.readOperationalEvents(tenant, 0, 10_000);
		expect(
			events.events.some(
				(event) =>
					event.type === "automation.scheduled" &&
					event.payload.automationId === "invalid-schedule",
			),
		).toBe(false);
	});

	it("lists runs, and one person's runs, oldest first in one query", async () => {
		const owner = `runs-${randomUUID()}`;
		const create = async (createdBy: string, createdAt: string) => {
			const id = randomUUID();
			await first.createRun(
				owner,
				{
					idempotencyKey: id,
					repository: "https://example.invalid/repository.git",
					baseRef: "HEAD",
					owner: "owner",
					execution: "isolated-container",
				},
				{
					id,
					idempotencyKey: id,
					objectiveHash: createHash("sha256").update(id).digest("hex"),
					createdBy,
					status: "queued",
				},
				{},
				createdBy,
			);
			await database.pool.query(
				"UPDATE agent_runs SET created_at=$3 WHERE tenant_id=$1 AND id=$2",
				[owner, id, createdAt],
			);
			return id;
		};
		// Created out of order, so the order comes from created_at.
		const late = await create("alice", "2026-12-03T00:00:00Z");
		const bob = await create("bob", "2026-12-02T00:00:00Z");
		const early = await create("alice", "2026-12-01T00:00:00Z");
		const gone = await create("alice", "2026-12-04T00:00:00Z");
		await database.pool.query(
			"UPDATE agent_runs SET deleted_at=now() WHERE tenant_id=$1 AND id=$2",
			[owner, gone],
		);
		await first.appendRunEvent(owner, late, "c1", "started", {}, "worker");

		let queries = 0;
		const counted = new PostgresOperationalRepository({
			query: (...args: [string, unknown[]]) => {
				queries += 1;
				return database.pool.query(...args);
			},
		} as unknown as typeof database.pool);
		const all = await counted.listRuns(owner);
		expect(queries).toBe(1);
		const alice = await counted.listRunsCreatedBy(owner, "alice");
		expect(queries).toBe(2);

		// The same records, cursor and version included, as reading each run.
		const each = (ids: string[]) =>
			Promise.all(ids.map((id) => first.getRun(owner, id)));
		expect(all).toEqual(await each([early, bob, late]));
		expect(alice).toEqual(await each([early, late]));
		expect(alice[1]).toMatchObject({ id: late, status: "running", version: 2 });
		expect(alice[1]?.cursor).toBeGreaterThan(alice[0]?.cursor ?? 0);
		expect(await first.listRunsCreatedBy(owner, "nobody")).toEqual([]);
		expect(await first.listRunsCreatedBy("elsewhere", "alice")).toEqual([]);
	});
});
