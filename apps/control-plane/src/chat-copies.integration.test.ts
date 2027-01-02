import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ChatCopyService,
	type CopyRow,
	type ItemRow,
	PostgresChatCopyStore,
	PostgresLibraryItemStore,
} from "./chat-copies.js";
import { SecretBox } from "./secret-box.js";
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

	it("re-wraps every copy and item under the new key, leaving rows written meanwhile", async () => {
		const owner = { tenantId, userId: `rotate-${randomUUID()}` };
		const oldKey = { id: "old", key: randomBytes(32) };
		const newKey = { id: "new", key: randomBytes(32) };
		const using = (keys: Array<{ id: string; key: Buffer }>) =>
			new ChatCopyService({
				copies,
				items,
				box: new SecretBox(keys),
				now: () => new Date(),
			});
		const key = { ...owner, computerId, sessionId: "rotate" };
		const before = using([oldKey]);
		await before.put(
			key,
			{
				title: "Plan",
				folder: "/repo",
				folderName: "repo",
				updatedAt: "2026-12-23T09:00:00Z",
				messages: 1,
			},
			JSON.stringify({ secret: "hi" }),
		);
		await before.applyItems(owner, computerId, [
			{
				kind: "memory",
				name: "MEMORY.md",
				content: "- keep notes",
				updatedAt: new Date("2026-12-23T08:00:00Z"),
			},
		]);
		const stale = await copies.get(key);
		// A row whose sealed text changed since it was read is not overwritten.
		expect(
			await copies.reseal(
				key,
				{ summarySealed: "x", bundleSealed: "y" },
				{ summarySealed: "a", bundleSealed: "b" },
			),
		).toBe(false);
		const rotating = using([newKey, oldKey]);
		const done = await rotating.rewrapAll();
		expect(done.copies).toBeGreaterThanOrEqual(1);
		expect(done.items).toBeGreaterThanOrEqual(1);
		expect((await copies.get(key))?.bundleSealed).not.toBe(stale?.bundleSealed);
		const after = using([newKey]);
		expect(await after.get(key)).toMatchObject({ bundle: { secret: "hi" } });
		expect((await after.items(owner)).items).toMatchObject([
			{ name: "MEMORY.md", content: "- keep notes" },
		]);
	});

	it("narrows the list to a computer, a chat and moved chats", async () => {
		const owner = { tenantId, userId: `narrow-${randomUUID()}` };
		const second = randomUUID();
		await copies.put({ ...copy("a", 1), ...owner }, 10);
		await copies.put({ ...copy("b", 2), ...owner }, 10);
		await copies.put({ ...copy("a", 3), ...owner, computerId: second }, 10);
		await copies.setMoved({ ...owner, computerId, sessionId: "b" }, "moved");
		await copies.setMoved(
			{ ...owner, computerId: second, sessionId: "a" },
			"moved",
		);
		const ids = async (only?: Parameters<typeof copies.list>[1]) =>
			(await copies.list(owner, only)).map(
				(row) =>
					`${row.computerId === second ? "second" : "first"}/${row.sessionId}`,
			);
		expect(await ids()).toEqual(["second/a", "first/b", "first/a"]);
		expect(await ids({ computerId })).toEqual(["first/b", "first/a"]);
		expect(await ids({ sessionId: "a" })).toEqual(["second/a", "first/a"]);
		expect(await ids({ computerId, sessionId: "a" })).toEqual(["first/a"]);
		expect(await ids({ computerId, moved: true })).toEqual(["first/b"]);
		expect(await ids({ computerId, sessionId: "nope" })).toEqual([]);
	});
});
