import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageStore } from "./usage-store.js";
import { PostgresWorkspaceStore } from "./workspaces.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL workspace store (cloud workspaces)", () => {
	const database = new UsageStore(databaseUrl as string);
	const store = new PostgresWorkspaceStore(database.pool);
	const tenantId = `workspace-${randomUUID()}`;
	const at = new Date("2026-12-23T09:00:00Z");

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	it("starts once per start, keeps the volume and bumps the generation", async () => {
		const id = randomUUID();
		const first = await store.begin({
			tenantId,
			userId: "alice",
			id,
			storage: "10Gi",
			at,
			maxRunning: 10_000,
		});
		if ("full" in first) throw new Error("full");
		expect(first).toMatchObject({
			started: true,
			row: { id, state: "starting", generation: 1, storage: "10Gi" },
		});
		const again = await store.begin({
			tenantId,
			userId: "alice",
			id: randomUUID(),
			storage: "20Gi",
			at,
			maxRunning: 10_000,
		});
		expect(again).toMatchObject({ started: false, row: { id, generation: 1 } });
		// An old start's late write changes nothing.
		expect(
			await store.update(tenantId, "alice", { state: "running" }, 0),
		).toBeUndefined();
		await store.update(tenantId, "alice", { state: "stopped" }, 1);
		const second = await store.begin({
			tenantId,
			userId: "alice",
			id: randomUUID(),
			storage: "20Gi",
			at,
			maxRunning: 10_000,
		});
		if ("full" in second) throw new Error("full");
		expect(second.row).toMatchObject({
			id,
			generation: 2,
			storage: "10Gi",
			pvcName: first.row.pvcName,
		});
		expect(
			(await store.active()).some(
				(row) => row.tenantId === tenantId && row.userId === "alice",
			),
		).toBe(true);
		const patched = await store.update(
			tenantId,
			"alice",
			{
				busy: true,
				tabs: 2,
				problem: undefined,
				lastHeartbeatAt: at.toISOString(),
			},
			2,
		);
		expect(patched).toMatchObject({ busy: true, tabs: 2 });
	});

	it("refuses a start when the server is full", async () => {
		const result = await store.begin({
			tenantId,
			userId: "bob",
			id: randomUUID(),
			storage: "10Gi",
			at,
			maxRunning: 0,
		});
		expect(result).toMatchObject({ full: true });
		expect(await store.get(tenantId, "bob")).toBeUndefined();
	});
});
