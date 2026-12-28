import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresModelControls } from "./model-controls.js";
import { type StoreError, UsageStore } from "./usage-store.js";

// Runs wherever the other PostgreSQL tests run (HITCHQUILL_TEST_DATABASE_URL set).
const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL model controls", () => {
	const store = new UsageStore(databaseUrl as string);
	const controls = new PostgresModelControls(store.pool);
	const tenant = `models-${randomUUID()}`;

	beforeAll(async () => store.migrate());
	afterAll(async () => store.close());

	it("starts with nothing switched off", async () => {
		expect(await controls.get(tenant)).toEqual({
			disabledGroups: [],
			disabledModels: [],
			version: 0,
		});
	});

	it("saves, reads back, and counts versions", async () => {
		const first = await controls.put(tenant, "admin-1", {
			disabledGroups: ["xai", "open-source"],
			disabledModels: ["gpt-5.6-sol", "claude-opus-*"],
		});
		expect(first).toMatchObject({
			version: 1,
			disabledGroups: ["xai", "open-source"],
			disabledModels: ["gpt-5.6-sol", "claude-opus-*"],
			updatedBy: "admin-1",
		});
		expect(await controls.get(tenant)).toMatchObject({
			version: 1,
			disabledGroups: ["xai", "open-source"],
		});
		const second = await controls.put(tenant, "admin-2", {
			disabledGroups: [],
			disabledModels: [],
		});
		expect(second).toMatchObject({ version: 2, updatedBy: "admin-2" });
	});

	it("refuses a save made from an out-of-date screen", async () => {
		const current = await controls.get(tenant);
		await expect(
			controls.put(tenant, "admin-1", {
				disabledGroups: ["xai"],
				disabledModels: [],
				expectedVersion: current.version - 1,
			}),
		).rejects.toMatchObject({ statusCode: 409 } satisfies Partial<StoreError>);
		// The refused save changed nothing.
		expect((await controls.get(tenant)).version).toBe(current.version);
	});

	it("keeps each tenant's list to itself", async () => {
		const other = `models-${randomUUID()}`;
		await controls.put(other, "admin-9", {
			disabledGroups: ["openai"],
			disabledModels: [],
		});
		expect((await controls.get(tenant)).disabledGroups).not.toContain("openai");
		expect((await controls.get(other)).disabledGroups).toEqual(["openai"]);
	});

	it("records who changed what, in the audit log", async () => {
		const audited = `models-${randomUUID()}`;
		await controls.put(audited, "admin-3", {
			disabledGroups: ["xai"],
			disabledModels: [],
		});
		await controls.put(audited, "admin-3", {
			disabledGroups: [],
			disabledModels: ["grok-4"],
		});
		const rows = await store.pool.query(
			`SELECT actor_id,action,metadata FROM audit_events
			 WHERE tenant_id=$1 AND resource_type='model-controls' ORDER BY occurred_at`,
			[audited],
		);
		expect(rows.rows).toHaveLength(2);
		expect(rows.rows[1]).toMatchObject({
			actor_id: "admin-3",
			action: "model-controls.updated",
		});
		expect(rows.rows[1].metadata).toMatchObject({
			groupsTurnedOn: "xai",
			modelsTurnedOff: "grok-4",
		});
	});

	it("lists the models people have used, one spelling each, most used first", async () => {
		const used = `models-${randomUUID()}`;
		const event = (key: string, modelId: string) => ({
			idempotencyKey: key,
			occurredAt: new Date().toISOString(),
			userId: "user-1",
			runId: `run-${key}`,
			modelId,
			providerId: "databricks",
			source: "agent" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: 10,
			actualOutputTokens: 1,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		await store.ingest(used, event("a", "databricks-claude-opus-5-5"));
		await store.ingest(used, event("b", "databricks-claude-opus-5-5"));
		await store.ingest(used, event("c", "team_gpt-5_6-sol"));
		// A tool call is not a model call, and "unknown" is no model.
		await store.ingest(used, {
			...event("d", "databricks-claude-opus-5-5"),
			toolId: "readFile",
			featureKind: "tool",
		});
		await store.ingest(used, event("e", "unknown"));
		const catalog = await controls.catalog(used);
		expect(catalog.map((item) => item.group)).toEqual(["anthropic", "openai"]);
		expect(catalog[0]).toMatchObject({ calls: 2 });
		expect(catalog.map((item) => item.model)).toHaveLength(2);
	});
});
