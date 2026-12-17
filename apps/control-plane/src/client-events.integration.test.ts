import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresClientEvents } from "./client-events.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL client crash reports", () => {
	const store = new UsageStore(databaseUrl as string);
	const events = new PostgresClientEvents(store.pool as pg.Pool);
	const tenant = `events-${randomUUID()}`;

	beforeAll(async () => store.migrate());
	afterAll(async () => store.close());

	it("records crashes and summarises them without any text", async () => {
		const base = {
			type: "daemon-crash" as const,
			appVersion: "1.2.3",
			os: "darwinarm64",
		};
		await events.record(tenant, "user-1", {
			...base,
			edition: "business",
			exitCode: 134,
			signal: "SIGABRT",
			phase: "ready",
		});
		await events.record(tenant, "user-1", {
			...base,
			edition: "business",
			exitCode: 134,
			signal: "SIGABRT",
			phase: "ready",
		});
		await events.record(tenant, "user-2", {
			type: "startup-failed",
			appVersion: "1.2.4",
			os: "darwinarm64",
			edition: "developer",
			errorCode: "SESSION_STORE_KEY_MISSING",
		});
		const now = new Date();
		const health = (await events.health(tenant, {
			from: new Date(now.getTime() - 86_400_000).toISOString(),
			to: new Date(now.getTime() + 60_000).toISOString(),
		})) as {
			totals: {
				events: number;
				crashes: number;
				startupFailures: number;
				usersAffected: number;
			};
			versions: Array<{ appVersion: string }>;
			causes: Array<{ signal: string; events: number }>;
		};
		expect(health.totals).toEqual({
			events: 3,
			crashes: 2,
			startupFailures: 1,
			usersAffected: 2,
		});
		expect(health.versions.map((v) => v.appVersion).sort()).toEqual([
			"1.2.3",
			"1.2.4",
		]);
		expect(health.causes[0]).toMatchObject({ signal: "SIGABRT", events: 2 });
	});
});
