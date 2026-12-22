import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UsageStore } from "./usage-store.js";
import {
	hashSecret,
	ONLINE_MS,
	PostgresComputerRegistry,
	PostgresTicketLedger,
} from "./web-relay.js";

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

	it("binds a computer id to its secret, whatever replica asks", async () => {
		const claimed = { tenantId, userId: "alice", computerId: randomUUID() };
		const named = { ...claimed, name: "Studio Mac" };
		const mine = hashSecret("mine");
		expect(await registry.claim(named, mine)).toBe(true);
		expect(await registry.claim(named, mine)).toBe(true);
		expect(await registry.claim(named, hashSecret("theirs"))).toBe(false);
		// Connecting keeps the binding.
		await registry.connected(named, new Date());
		expect(await registry.claim(named, hashSecret("theirs"))).toBe(false);
		expect(await registry.claim(named, mine)).toBe(true);
	});

	it("prunes used tickets by the database's clock", async () => {
		const old = randomUUID();
		await database.pool.query(
			"INSERT INTO relay_tickets(jti, expires_at) VALUES($1, now() - interval '1 minute')",
			[old],
		);
		// A replica whose clock is far behind still prunes what has expired.
		const behind = new PostgresTicketLedger(
			database.pool,
			() => Date.now() - 365 * 24 * 3_600_000,
		);
		await behind.use(randomUUID(), Date.now() + 15_000);
		const left = await database.pool.query(
			"SELECT 1 FROM relay_tickets WHERE jti=$1",
			[old],
		);
		expect(left.rowCount).toBe(0);
	});

	it("lets a ticket open one socket, across replicas", async () => {
		// Two replicas, one database.
		const first = new PostgresTicketLedger(database.pool);
		const second = new PostgresTicketLedger(database.pool);
		const jti = randomUUID();
		const until = Date.now() + 15_000;
		expect(await first.use(jti, until)).toBe(true);
		expect(await second.use(jti, until)).toBe(false);
		expect(await first.use(jti, until)).toBe(false);
		expect(await second.use(randomUUID(), until)).toBe(true);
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
