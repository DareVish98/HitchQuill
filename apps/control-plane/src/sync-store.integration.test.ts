import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	PostgresSyncBlobStore,
	PostgresSyncRecordStore,
} from "./sync-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL one store", () => {
	const database = new UsageStore(databaseUrl as string);
	const records = new PostgresSyncRecordStore(database.pool);
	const blobs = new PostgresSyncBlobStore(database.pool);
	const person = { tenantId: `sync-${randomUUID()}`, userId: "alice" };

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	const write = (id: string, body: string) => ({
		...person,
		kind: "chat" as const,
		id,
		bodySealed: body,
		deleted: false,
		updatedBy: "mac-1",
		updatedAt: new Date(),
		bytes: body.length,
	});

	it("feeds writes in order, writes only over the expected version, and caps records", async () => {
		const a = await records.put(write("a", "one"), 3, 0);
		const b = await records.put(write("b", "two"), 3);
		expect(a.ok && b.ok).toBe(true);
		if (!a.ok || !b.ok) return;
		expect(b.seq).toBeGreaterThan(a.seq);
		const stale = await records.put(write("a", "late"), 3, 0);
		expect(stale).toMatchObject({ ok: false, reason: "stale" });
		const again = await records.put(write("a", "three"), 3, a.seq);
		expect(again.ok).toBe(true);
		const changes = await records.since(person, b.seq, 10);
		expect(changes.map((row) => [row.id, row.bodySealed])).toEqual([
			["a", "three"],
		]);
		expect(await records.latest(person)).toBe(again.ok ? again.seq : 0);
		await records.put(write("c", "x"), 3);
		expect(await records.put(write("d", "y"), 3)).toMatchObject({
			ok: false,
			reason: "full",
		});
		expect((await records.get(person, "chat", "c"))?.bodySealed).toBe("x");
	});

	it("keeps blobs by name within the person's room", async () => {
		const blob = (name: string, bytes: number) => ({
			...person,
			name,
			sealed: "s".repeat(bytes),
			bytes,
			updatedBy: "mac-1",
			updatedAt: new Date(),
		});
		expect(await blobs.put(blob("chat/a", 6), 10)).toBe(true);
		expect(await blobs.put(blob("chat/a", 8), 10)).toBe(true);
		expect(await blobs.put(blob("chat/b", 4), 10)).toBe(false);
		expect((await blobs.get(person, "chat/a"))?.bytes).toBe(8);
		expect(await blobs.delete(person, "chat/a")).toBe(true);
		expect(await blobs.get(person, "chat/a")).toBeUndefined();
	});
});
