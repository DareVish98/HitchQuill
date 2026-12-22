import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageStore } from "./usage-store.js";
import { ONLINE_MS, PostgresComputerRegistry } from "./web-relay.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL computer registry (HitchQuill in the browser)", () => {
	const database = new UsageStore(databaseUrl as string);
	const registry = new PostgresComputerRegistry(database.pool);
	const tenantId = `relay-${randomUUID()}`;
	const computerId = randomUUID();
	const key = { tenantId, userId: "alice", computerId };

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	it("records a computer's line, lists it for its owner only, and forgets it", async () => {
		const at = new Date("2026-12-22T10:00:00Z");
		await registry.connected(
			{ ...key, name: "Studio Mac", replicaUrl: "http://10.0.0.1:4310" },
			at,
		);
		expect(await registry.list(tenantId, "alice", at)).toEqual([
			expect.objectContaining({
				computerId,
				name: "Studio Mac",
				online: true,
				replicaUrl: "http://10.0.0.1:4310",
			}),
		]);
		expect(await registry.list(tenantId, "mallory", at)).toEqual([]);
		// Not heard from for too long: offline, whatever the row says.
		const later = new Date(at.getTime() + ONLINE_MS + 1);
		expect((await registry.find(key, later))?.online).toBe(false);
		await registry.seen(key, later);
		expect((await registry.find(key, later))?.online).toBe(true);
		// Another replica took the line since: this one's goodbye changes nothing.
		await registry.connected(
			{ ...key, name: "Studio Mac", replicaUrl: "http://10.0.0.2:4310" },
			later,
		);
		await registry.disconnected(key, "http://10.0.0.1:4310");
		expect((await registry.find(key, later))?.online).toBe(true);
		await registry.disconnected(key, "http://10.0.0.2:4310");
		expect((await registry.find(key, later))?.online).toBe(false);
		expect(await registry.forget(key)).toBe(true);
		expect(await registry.find(key, later)).toBeUndefined();
	});

	it("refuses an id or a name the table does not allow", async () => {
		await expect(
			registry.connected(
				{ tenantId, userId: "alice", computerId: "not-an-id", name: "Mac" },
				new Date(),
			),
		).rejects.toThrow();
		await expect(
			registry.connected(
				{ tenantId, userId: "alice", computerId: randomUUID(), name: "" },
				new Date(),
			),
		).rejects.toThrow();
	});
});
