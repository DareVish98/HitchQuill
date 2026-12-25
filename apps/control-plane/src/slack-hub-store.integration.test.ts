import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	InMemorySlackHubStore,
	PostgresSlackHubStore,
	type SlackHubStore,
} from "./slack-hub-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;

function contract(name: string, make: () => SlackHubStore) {
	describe(name, () => {
		const tenant = `slack-${randomUUID()}`;
		const alice = { tenantId: tenant, userId: "alice" };
		const bob = { tenantId: tenant, userId: "bob" };
		const slackUser = `U${randomUUID().slice(0, 8).toUpperCase()}`;
		const at = new Date("2026-03-07T15:00:00.000Z");

		it("links an account once, and moves it to whoever confirms last", async () => {
			const store = make();
			await store.setPending(alice, {
				slackUserId: slackUser,
				name: "Alice",
				codeHash: "ab",
				until: new Date(at.getTime() + 60_000).toISOString(),
				tries: 0,
			});
			expect(await store.wrongCode(alice)).toBe(1);
			expect((await store.link(alice))?.pending?.tries).toBe(1);
			await store.confirm(alice, slackUser, "Alice", at);
			expect(await store.bySlackUser(slackUser)).toMatchObject({
				userId: "alice",
				slackName: "Alice",
			});
			expect((await store.link(alice))?.pending).toBeUndefined();
			await store.confirm(bob, slackUser, "Alice", at);
			expect((await store.bySlackUser(slackUser))?.userId).toBe("bob");
			expect((await store.link(alice))?.slackUserId).toBeUndefined();
			await store.setPrefs(bob, { approvals: false });
			expect((await store.link(bob))?.prefs).toEqual({ approvals: false });
			await store.unlink(bob);
			expect(await store.bySlackUser(slackUser)).toBeUndefined();
		});

		it("keeps a chat's thread and finds it by its message", async () => {
			const store = make();
			const channel = `D${randomUUID().slice(0, 8)}`;
			await store.saveThread({
				...alice,
				sessionId: "s1",
				placeId: "mac",
				folder: "/work",
				channel,
				threadTs: "1.1",
			});
			expect(await store.thread(alice, "s1")).toMatchObject({
				placeId: "mac",
				threadTs: "1.1",
			});
			expect((await store.threadByTs(channel, "1.1"))?.sessionId).toBe("s1");
			expect(await store.thread(bob, "s1")).toBeUndefined();
		});

		it("hands a place its requests once, and expires the rest", async () => {
			const store = make();
			await store.seen(
				alice,
				{ placeId: "mac", name: "Mac", kind: "computer" },
				at,
			);
			expect((await store.places(alice)).map((place) => place.name)).toEqual([
				"Mac",
			]);
			const command = (id: string, seconds: number) => ({
				...alice,
				id,
				placeId: "mac",
				kind: "status",
				input: {},
				reply: { channel: "D1" },
				createdAt: at.toISOString(),
				expiresAt: new Date(at.getTime() + seconds * 1000).toISOString(),
			});
			const one = randomUUID();
			const two = randomUUID();
			await store.enqueue(command(one, 90));
			await store.enqueue(command(two, 90));
			const taken = await store.take(alice, "mac", at, 1);
			expect(taken.map((row) => row.id)).toEqual([one]);
			expect(await store.take(bob, "mac", at, 5)).toEqual([]);
			expect(await store.finish(bob, one, { ok: true }, at)).toBeUndefined();
			expect(
				(await store.finish(alice, one, { ok: true }, at))?.result,
			).toEqual({ ok: true });
			expect(await store.finish(alice, one, { ok: true }, at)).toBeUndefined();
			const later = new Date(at.getTime() + 91_000);
			const expired = (await store.expire(later, 500)).filter(
				(row) => row.tenantId === tenant,
			);
			expect(expired.map((row) => row.id)).toEqual([two]);
			expect(
				(await store.expire(later, 500)).filter(
					(row) => row.tenantId === tenant,
				),
			).toEqual([]);
		});
	});
}

contract("the Slack hub store in memory", () => new InMemorySlackHubStore());

(databaseUrl ? describe : describe.skip)("in PostgreSQL", () => {
	const usage = new UsageStore(databaseUrl as string);
	beforeAll(async () => usage.migrate());
	afterAll(async () => usage.close());
	contract(
		"the Slack hub store in PostgreSQL",
		() => new PostgresSlackHubStore(usage.pool as pg.Pool),
	);
});
