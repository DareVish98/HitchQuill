import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type CopyRow,
	type ItemRow,
	PostgresChatCopyStore,
	PostgresLibraryItemStore,
} from "./chat-copies.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL chat copies and Library items", () => {
	const database = new UsageStore(databaseUrl as string);
	const copies = new PostgresChatCopyStore(database.pool);
	const items = new PostgresLibraryItemStore(database.pool);
	const tenantId = `copies-${randomUUID()}`;
	const person = { tenantId, userId: "alice" };
	const computerId = randomUUID();

	beforeAll(async () => database.migrate());
	afterAll(async () => database.close());

	const copy = (sessionId: string, minute: number): CopyRow => ({
		...person,
		computerId,
		sessionId,
		summarySealed: `summary-${sessionId}`,
		bundleSealed: `bundle-${sessionId}`,
		bytes: 10,
		updatedAt: new Date(Date.UTC(2026, 11, 23, 9, minute)),
	});

	it("keeps copies, their moved mark, and only the newest past the cap", async () => {
		await copies.put(copy("a", 0), 2);
		expect(
			await copies.setMoved({ ...person, computerId, sessionId: "a" }, "moved"),
		).toBe(true);
		await copies.put({ ...copy("a", 1), summarySealed: "new" }, 2);
		const a = await copies.get({ ...person, computerId, sessionId: "a" });
		expect(a).toMatchObject({ summarySealed: "new", movedSealed: "moved" });
		await copies.put(copy("b", 2), 2);
		await copies.put(copy("c", 3), 2);
		const listed = await copies.list(person);
		expect(listed.map((row) => row.sessionId)).toEqual(["c", "b"]);
		expect("bundleSealed" in (listed[0] ?? {})).toBe(false);
		expect(await copies.delete({ ...person, computerId, sessionId: "b" })).toBe(
			true,
		);
		expect(await copies.deleteComputer(person, computerId)).toBe(1);
		expect(await copies.list(person)).toEqual([]);
	});

	it("takes a Library change only when it is later, and counts new items", async () => {
		const row = (name: string, minute: number, synced: number): ItemRow => ({
			...person,
			kind: "memory",
			name,
			contentSealed: `v${minute}`,
			deleted: false,
			updatedAt: new Date(Date.UTC(2026, 11, 23, 9, minute)),
			updatedBy: "mac",
			syncedAt: new Date(Date.UTC(2026, 11, 23, 10, synced)),
		});
		expect(await items.apply(person, [row("MEMORY.md", 5, 0)], 2)).toEqual({
			applied: [{ kind: "memory", name: "MEMORY.md" }],
			stale: [],
		});
		const older = await items.apply(person, [row("MEMORY.md", 4, 1)], 2);
		expect(older).toMatchObject({
			applied: [],
			stale: [{ name: "MEMORY.md", contentSealed: "v5" }],
		});
		await items.apply(person, [row("MEMORY.md", 6, 2)], 2);
		expect(
			(await items.list(person, new Date(Date.UTC(2026, 11, 23, 10, 2)))).map(
				(item) => item.contentSealed,
			),
		).toEqual(["v6"]);
		expect(
			await items.apply(person, [row("a", 1, 3), row("b", 1, 3)], 2),
		).toEqual({ full: true });
		expect(await items.list(person)).toHaveLength(1);
	});
});
