import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ConnectionService,
	PostgresConnectionRows,
	type Refresher,
} from "./cloud-connections.js";
import { parseSecretKeys, SecretBox } from "./secret-box.js";
import { PostgresSecretRows, TaskSecrets } from "./task-secrets.js";
import { UsageStore } from "./usage-store.js";

// Runs only against a real database: HITCHQUILL_TEST_DATABASE_URL.
const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const HOST = "https://acme-prod.cloud.databricks.com";
const key = (id: string) => `${id}:${randomBytes(32).toString("base64")}`;

suite("sign-ins and secrets in PostgreSQL", () => {
	const usage = new UsageStore(databaseUrl as string);
	const pool = usage.pool as pg.Pool;
	const rows = new PostgresConnectionRows(pool);
	const secretRows = new PostgresSecretRows(pool);
	const tenant = `connections-${randomUUID()}`;
	const first = key("k1");
	const box = () => new SecretBox(parseSecretKeys(first));

	/** Each refresh token works once, like Databricks's. */
	function rotating() {
		const valid = new Set(["rt-0"]);
		let n = 0;
		const calls: string[] = [];
		const refresher: Refresher = async (_host, _client, token) => {
			calls.push(token);
			if (!valid.delete(token))
				return { ok: false, permanent: true, reason: "refused" };
			n += 1;
			valid.add(`rt-${n}`);
			return {
				ok: true,
				grant: {
					accessToken: `at-${n}`,
					expiresIn: 3600,
					refreshToken: `rt-${n}`,
				},
			};
		};
		return { refresher, calls };
	}

	beforeAll(async () => usage.migrate());
	afterAll(async () => {
		await pool.query("DELETE FROM task_connections WHERE tenant_id=$1", [
			tenant,
		]);
		await pool.query("DELETE FROM cloud_connections WHERE tenant_id=$1", [
			tenant,
		]);
		await pool.query("DELETE FROM task_secrets WHERE tenant_id=$1", [tenant]);
		await usage.close();
	});

	it("keeps the refresh token sealed, never as text, and a name once per person", async () => {
		const db = rotating();
		const service = new ConnectionService({
			rows,
			box: box(),
			refresher: db.refresher,
			env: {},
		});
		const view = await service.create(tenant, "alice", {
			name: "prod",
			host: HOST,
			clientId: "databricks-cli",
			refreshToken: "rt-0",
		});
		const stored = await pool.query(
			"SELECT refresh_sealed, access_sealed FROM cloud_connections WHERE tenant_id=$1 AND id=$2",
			[tenant, view.id],
		);
		const text = JSON.stringify(stored.rows[0]);
		expect(text).not.toMatch(/rt-\d|at-\d/);
		expect(String(stored.rows[0].refresh_sealed)).toMatch(/^v1\./);
		await expect(
			service.create(tenant, "alice", {
				name: "PROD",
				host: HOST,
				clientId: "databricks-cli",
				refreshToken: "rt-1",
			}),
		).rejects.toThrow(/already have/);
	});

	it("two runs starting at once refresh the sign-in once: the row lock holds across the refresh", async () => {
		const db = rotating();
		const service = new ConnectionService({
			rows,
			box: box(),
			refresher: db.refresher,
			env: {},
			now: () => new Date(),
		});
		const view = await service.create(tenant, "bob", {
			name: "prod",
			host: HOST,
			clientId: "databricks-cli",
			refreshToken: "rt-0",
		});
		await pool.query(
			"UPDATE cloud_connections SET access_expires_at=now() - interval '1 minute' WHERE tenant_id=$1 AND id=$2",
			[tenant, view.id],
		);
		const results = await Promise.all(
			Array.from({ length: 6 }, () =>
				service.accessToken(tenant, view.id, {
					actor: "bob",
					purpose: "run-start",
				}),
			),
		);
		expect(results.every((r) => r.ok)).toBe(true);
		expect(db.calls).toEqual(["rt-0", "rt-1"]);
	});

	it("a refused sign-in is marked and loses its tokens in the database", async () => {
		const service = new ConnectionService({
			rows,
			box: box(),
			refresher: async () => ({ ok: false, permanent: true, reason: "gone" }),
			env: {},
		});
		const view = await rows.list(tenant, "bob").then((list) => list[0]);
		expect(view).toBeDefined();
		await pool.query(
			"UPDATE cloud_connections SET access_expires_at=now() - interval '1 minute' WHERE tenant_id=$1 AND id=$2",
			[tenant, view?.id],
		);
		const result = await service.accessToken(tenant, String(view?.id), {
			actor: "bob",
			purpose: "run-start",
		});
		expect(result).toMatchObject({ ok: false, needsSignIn: true });
		const after = await pool.query(
			"SELECT status, refresh_sealed, access_sealed FROM cloud_connections WHERE tenant_id=$1 AND id=$2",
			[tenant, view?.id],
		);
		expect(after.rows[0]).toMatchObject({
			status: "needs_sign_in",
			refresh_sealed: null,
			access_sealed: null,
		});
	});

	it("links, removal and key rotation work against the tables", async () => {
		const db = rotating();
		const service = new ConnectionService({
			rows,
			box: box(),
			refresher: db.refresher,
			env: {},
		});
		const view = await service.create(tenant, "carol", {
			name: "prod",
			host: HOST,
			clientId: "databricks-cli",
			refreshToken: "rt-0",
		});
		const taskId = randomUUID();
		await rows.setLinks(
			tenant,
			"scheduled_task",
			taskId,
			[{ connectionId: view.id, isDefault: true }],
			new Date(),
		);
		expect(await rows.links(tenant, "scheduled_task", taskId)).toEqual([
			{ connectionId: view.id, isDefault: true },
		]);
		// A new master key first, the old one still readable: re-wrap, then drop the old.
		const second = key("k2");
		const rotated = new ConnectionService({
			rows,
			box: new SecretBox(parseSecretKeys(`${second},${first}`)),
			refresher: db.refresher,
			env: {},
		});
		expect(await rotated.rewrapAll()).toBeGreaterThan(0);
		const only = new ConnectionService({
			rows,
			box: new SecretBox(parseSecretKeys(second)),
			refresher: db.refresher,
			env: {},
		});
		expect(
			await only.accessToken(tenant, view.id, {
				actor: "carol",
				purpose: "run-start",
			}),
		).toMatchObject({ ok: true });
		expect(await only.remove(tenant, "carol", view.id)).toBe(true);
		expect(await rows.links(tenant, "scheduled_task", taskId)).toEqual([]);
	});

	it("secrets are sealed per task and owner, listed by name, replaced and deleted", async () => {
		const secrets = new TaskSecrets({ rows: secretRows, box: box() });
		const taskId = randomUUID();
		await secrets.set(tenant, "alice", taskId, {
			SLACK_TOKEN: "xoxb-very-secret",
		});
		const stored = await pool.query(
			"SELECT value_sealed FROM task_secrets WHERE tenant_id=$1 AND scope_id=$2",
			[tenant, taskId],
		);
		expect(JSON.stringify(stored.rows)).not.toContain("xoxb");
		// Someone else cannot overwrite a name on a task id they guessed.
		await secrets.set(tenant, "mallory", taskId, {
			SLACK_TOKEN: "mallory-value",
		});
		expect(await secrets.valuesForRun(tenant, "alice", taskId, "r")).toEqual({
			SLACK_TOKEN: "xoxb-very-secret",
		});
		expect(await secrets.valuesForRun(tenant, "mallory", taskId, "r")).toEqual(
			{},
		);
		expect(await secrets.removeAll(tenant, "alice", taskId)).toBe(1);
	});

	it("a Slack sign-in is stored with its kind, and a task's may-post choice survives the database", async () => {
		const service = new ConnectionService({
			rows,
			box: box(),
			refresher: async () => ({ ok: false, permanent: true, reason: "x" }),
			slackRefresher: async () => ({
				ok: true,
				grant: { accessToken: "at-slack", expiresIn: 43200 },
			}),
			env: {},
		});
		const view = await service.create(tenant, "carol", {
			kind: "slack",
			name: "slack",
			host: "https://slack.com",
			clientId: "slack-client",
			refreshToken: "xoxe-1-0",
		});
		const stored = await pool.query(
			"SELECT kind, host, refresh_sealed FROM cloud_connections WHERE tenant_id=$1 AND id=$2",
			[tenant, view.id],
		);
		expect(stored.rows[0].kind).toBe("slack");
		expect(stored.rows[0].host).toBe("https://slack.com");
		expect(JSON.stringify(stored.rows[0])).not.toContain("xoxe");
		const task = randomUUID();
		await rows.setLinks(
			tenant,
			"scheduled_task",
			task,
			[{ connectionId: view.id, isDefault: false, mayPost: true }],
			new Date(),
		);
		expect(await rows.links(tenant, "scheduled_task", task)).toEqual([
			expect.objectContaining({ connectionId: view.id, mayPost: true }),
		]);
		await rows.setLinks(
			tenant,
			"scheduled_task",
			task,
			[{ connectionId: view.id, isDefault: false }],
			new Date(),
		);
		const after = await rows.links(tenant, "scheduled_task", task);
		expect(after[0]?.mayPost).toBeFalsy();
		// A database that refuses an unknown kind still does.
		await expect(
			pool.query(
				"UPDATE cloud_connections SET kind='other' WHERE tenant_id=$1 AND id=$2",
				[tenant, view.id],
			),
		).rejects.toThrow(/kind_check/);
	});
});
