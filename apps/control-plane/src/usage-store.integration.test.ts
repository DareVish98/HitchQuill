import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAdminUsage, resolveAdminRange } from "./admin-usage.js";
import { loadSeedPrices } from "./price-admin.js";
import { type StoreError, UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("PostgreSQL usage, guardrails, and bump workflow", () => {
	const store = new UsageStore(databaseUrl as string);
	const tenant = `integration-${randomUUID()}`;

	beforeAll(async () => store.migrate());
	afterAll(async () => store.close());

	it("deduplicates usage and atomically enforces reservations", async () => {
		await store.addPrice(tenant, "admin", {
			providerId: "provider",
			modelId: "model",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "1000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		await store.upsertPolicy(tenant, "admin", {
			scopeType: "organization",
			scopeId: tenant,
			periodType: "monthly",
			timezone: "UTC",
			hardLimitMicros: "150",
			approvedModels: ["model"],
			blockLocalModels: false,
			enabled: true,
		});
		const first = (await store.preflight(tenant, {
			idempotencyKey: "preflight-1",
			runId: "run-1",
			userId: "user-1",
			providerId: "provider",
			modelId: "model",
			localModel: false,
			estimatedInputTokens: 100,
			estimatedOutputTokens: 0,
			reservationSeconds: 300,
		})) as { allowed: boolean };
		expect(first.allowed).toBe(true);
		const denied = (await store.preflight(tenant, {
			idempotencyKey: "preflight-2",
			runId: "run-2",
			userId: "user-1",
			providerId: "provider",
			modelId: "model",
			localModel: false,
			estimatedInputTokens: 100,
			estimatedOutputTokens: 0,
			reservationSeconds: 300,
		})) as { allowed: boolean; reason: string };
		expect(denied).toMatchObject({ allowed: false, reason: "hard_cap" });

		const usage = {
			idempotencyKey: "usage-1",
			occurredAt: new Date().toISOString(),
			userId: "user-1",
			runId: "run-1",
			modelId: "model",
			providerId: "provider",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 100,
			estimatedOutputTokens: 0,
			actualInputTokens: 90,
			actualOutputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		const inserted = (await store.ingest(tenant, usage)) as { id: string };
		const duplicate = (await store.ingest(tenant, usage)) as { id: string };
		expect(duplicate.id).toBe(inserted.id);
	});

	it("keeps local models zero-cost unless explicitly blocked", async () => {
		const decision = await store.preflight(tenant, {
			idempotencyKey: "local-1",
			runId: "local-run",
			userId: "user-1",
			providerId: "local",
			modelId: "local-model",
			localModel: true,
			estimatedInputTokens: 1_000_000,
			estimatedOutputTokens: 1_000_000,
			reservationSeconds: 300,
		});
		expect(decision).toMatchObject({
			allowed: true,
			localModel: true,
			reservedMicros: "0",
		});
	});

	it("reconciles harness reported/provider actual usage tenant-safely", async () => {
		const harnessTenant = `harness-usage-${randomUUID()}`;
		await store.addPrice(harnessTenant, "admin", {
			providerId: "hosted-harness",
			modelId: "hosted-model",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "1000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		const decision = (await store.preflight(harnessTenant, {
			idempotencyKey: "harness-reserve",
			runId: "harness-run",
			userId: "harness-user",
			providerId: "hosted-harness",
			modelId: "hosted-model",
			localModel: false,
			estimatedInputTokens: 100,
			estimatedOutputTokens: 100,
			reservationSeconds: 300,
		})) as { reservation: { id: string } };
		await expect(
			store.reconcileHarnessUsage("another-tenant", {
				idempotencyKey: "cross-tenant",
				reservationId: decision.reservation.id,
				runId: "harness-run",
				userId: "harness-user",
				harnessId: "hosted",
				harnessVersion: "1.0.0",
				modelId: "hosted-model",
				traceId: "trace",
				evidenceDigest: "a".repeat(64),
				reportedInputTokens: 100,
				reportedOutputTokens: 100,
				actualInputTokens: 100,
				actualOutputTokens: 100,
			}),
		).rejects.toMatchObject({ statusCode: 404 } satisfies Partial<StoreError>);
		const reconciled = await store.reconcileHarnessUsage(harnessTenant, {
			idempotencyKey: "harness-reconcile",
			reservationId: decision.reservation.id,
			runId: "harness-run",
			userId: "harness-user",
			harnessId: "hosted",
			harnessVersion: "1.0.0",
			modelId: "hosted-model",
			traceId: "trace",
			evidenceDigest: "b".repeat(64),
			reportedInputTokens: 100,
			reportedOutputTokens: 100,
			actualInputTokens: 1_000,
			actualOutputTokens: 1_000,
			providerRequestId: "provider-request",
		});
		expect(reconciled).toMatchObject({
			overage: true,
			fraud_suspected: true,
			trace_id: "trace",
		});
	});

	it("enforces per-scope request rate limits", async () => {
		const rateTenant = `integration-rate-${randomUUID()}`;
		await store.addPrice(rateTenant, "admin", {
			providerId: "provider",
			modelId: "model",
			currency: "USD",
			inputMicrosPerMillion: "1",
			outputMicrosPerMillion: "1",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		await store.upsertPolicy(rateTenant, "admin", {
			scopeType: "user",
			scopeId: "user-rate",
			periodType: "daily",
			timezone: "UTC",
			requestsPerMinute: 1,
			approvedModels: ["model"],
			blockLocalModels: false,
			enabled: true,
		});
		const request = (idempotencyKey: string, runId: string) =>
			store.preflight(rateTenant, {
				idempotencyKey,
				runId,
				userId: "user-rate",
				providerId: "provider",
				modelId: "model",
				localModel: false,
				estimatedInputTokens: 1,
				estimatedOutputTokens: 0,
				reservationSeconds: 300,
			});
		expect(await request("rate-1", "rate-run-1")).toMatchObject({
			allowed: true,
		});
		expect(await request("rate-2", "rate-run-2")).toMatchObject({
			allowed: false,
			reason: "rate_limit",
		});
	});

	it("enforces optimistic versions, separation of duties, and tenant isolation", async () => {
		const requested = (await store.requestBump(
			tenant,
			"user-1",
			{
				idempotencyKey: "bump-1",
				scopeType: "user",
				scopeId: "user-1",
				amountMicros: "1000000",
				currency: "USD",
				periodType: "monthly",
				reason: "Temporary project launch capacity",
				permanent: false,
				expiresAt: "2026-12-31T00:00:00.000Z",
			},
			{ requiredStages: 1 },
		)) as { id: string; version: number };
		await expect(
			store.actOnBump(
				tenant,
				requested.id,
				"user-1",
				"approve",
				undefined,
				requested.version,
				false,
			),
		).rejects.toMatchObject({ statusCode: 403 } satisfies Partial<StoreError>);
		await expect(
			store.actOnBump(
				"other-tenant",
				requested.id,
				"operator",
				"approve",
				undefined,
				requested.version,
				false,
			),
		).rejects.toMatchObject({ statusCode: 404 } satisfies Partial<StoreError>);
		const approved = await store.actOnBump(
			tenant,
			requested.id,
			"operator",
			"approve",
			"Approved for launch",
			requested.version,
			false,
			true,
		);
		expect(approved).toMatchObject({ status: "approved", version: 2 });
		const history = await store.listRequesterBumps(tenant, "user-1");
		expect(history).toHaveLength(1);
		expect(history[0]).toMatchObject({
			status: "approved",
			actions: [
				{ action: "request" },
				{ action: "approve", actorRole: "admin" },
			],
		});
		expect(await store.dashboard(tenant, "user-1")).not.toHaveProperty(
			"bumpQueue",
		);
	});

	it("records auto-approval rule identity and rationale in action and audit data", async () => {
		const autoTenant = `budget-auto-${randomUUID()}`;
		const approved = (await store.requestBump(
			autoTenant,
			"user-auto",
			{
				idempotencyKey: "auto-bump",
				scopeType: "user",
				scopeId: "user-auto",
				amountMicros: "100",
				currency: "USD",
				periodType: "daily",
				reason: "Short automated capacity",
				permanent: false,
				expiresAt: "2026-12-31T00:00:00.000Z",
			},
			{
				requiredStages: 2,
				autoApproval: {
					ruleId: "short-user",
					ruleVersion: 4,
					rationale: "Approved by bounded user rule",
					serviceIdentity: "service:budget-auto-approver",
				},
			},
		)) as { status: string };
		expect(approved.status).toBe("approved");
		const [history, audit] = await Promise.all([
			store.listRequesterBumps(autoTenant, "user-auto"),
			store.pool.query(
				`SELECT actor_id,actor_role,metadata FROM audit_events
				  WHERE tenant_id=$1 AND action='budget-bump.approve'`,
				[autoTenant],
			),
		]);
		expect(history[0]).toMatchObject({
			actions: [
				{ action: "request" },
				{
					action: "approve",
					actorId: "service:budget-auto-approver",
					actorRole: "service",
					metadata: { ruleId: "short-user", ruleVersion: 4 },
				},
			],
		});
		expect(audit.rows[0]).toMatchObject({
			actor_id: "service:budget-auto-approver",
			actor_role: "service",
			metadata: { ruleId: "short-user", ruleVersion: 4 },
		});
	});

	it("serializes concurrent reservation and bump approval races", async () => {
		const raceTenant = `budget-race-${randomUUID()}`;
		await store.addPrice(raceTenant, "admin", {
			providerId: "provider",
			modelId: "model",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "0",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		await store.upsertPolicy(raceTenant, "admin", {
			scopeType: "organization",
			scopeId: raceTenant,
			periodType: "monthly",
			timezone: "UTC",
			hardLimitMicros: "100",
			approvedModels: ["model"],
			blockLocalModels: false,
			enabled: true,
		});
		const reservations = (await Promise.all([
			store.preflight(raceTenant, {
				idempotencyKey: "reserve-a",
				runId: "run-a",
				userId: "user",
				providerId: "provider",
				modelId: "model",
				localModel: false,
				estimatedInputTokens: 100,
				estimatedOutputTokens: 0,
				reservationSeconds: 300,
			}),
			store.preflight(raceTenant, {
				idempotencyKey: "reserve-b",
				runId: "run-b",
				userId: "user",
				providerId: "provider",
				modelId: "model",
				localModel: false,
				estimatedInputTokens: 100,
				estimatedOutputTokens: 0,
				reservationSeconds: 300,
			}),
		])) as Array<{ allowed: boolean }>;
		expect(reservations.filter((decision) => decision.allowed)).toHaveLength(1);

		const bump = (await store.requestBump(
			raceTenant,
			"requester",
			{
				idempotencyKey: "bump-race",
				scopeType: "organization",
				scopeId: raceTenant,
				amountMicros: "100",
				currency: "USD",
				periodType: "monthly",
				reason: "Concurrent approval race evidence",
				permanent: false,
			},
			{ requiredStages: 1 },
		)) as { id: string; version: number };
		const approvals = await Promise.allSettled([
			store.actOnBump(
				raceTenant,
				bump.id,
				"operator-a",
				"approve",
				undefined,
				bump.version,
				false,
				true,
			),
			store.actOnBump(
				raceTenant,
				bump.id,
				"operator-b",
				"approve",
				undefined,
				bump.version,
				false,
				true,
			),
		]);
		expect(
			approvals.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			approvals.filter((result) => result.status === "rejected"),
		).toHaveLength(1);
	});

	it("imports prices, fills only gaps on request and keeps history on a change", async () => {
		const prices = `prices-${randomUUID()}`;
		const item = {
			providerId: "databricks",
			modelId: "databricks-claude-opus-5",
			inputPerMillion: 5,
			outputPerMillion: 25,
		};
		expect(
			await store.importPrices(prices, "admin", [item], "replace"),
		).toEqual({
			added: 1,
			changed: 0,
			unchanged: 0,
		});
		// The same price again, and a "missing" import over an existing one, do nothing.
		expect(
			await store.importPrices(prices, "admin", [item], "replace"),
		).toEqual({
			added: 0,
			changed: 0,
			unchanged: 1,
		});
		expect(
			await store.importPrices(
				prices,
				"seed",
				[{ ...item, outputPerMillion: 99 }],
				"missing",
			),
		).toEqual({ added: 0, changed: 0, unchanged: 1 });
		expect(
			await store.importPrices(
				prices,
				"admin",
				[{ ...item, outputPerMillion: 30 }],
				"replace",
			),
		).toEqual({ added: 0, changed: 1, unchanged: 0 });
		const current = await store.list(prices);
		expect(current).toHaveLength(1);
		expect(current[0]).toMatchObject({
			inputPerMillion: 5,
			outputPerMillion: 30,
		});
	});

	it("prices a model under any of its gateway names and re-prices events stored before it had a price", async () => {
		const priced = `price-${randomUUID()}`;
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
			actualInputTokens: 1_000_000,
			actualOutputTokens: 100_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		// No rate yet: counted at public list rates (1M x $1.25 + 100K x $10),
		// never at $0, and still listed as unpriced until a real rate arrives.
		const before = (await store.ingest(priced, event("a", "gpt-6-sol"))) as {
			cost_micros: string;
		};
		expect(before.cost_micros).toBe("2250000");
		// A price arrives under the prefixed gateway name; the old event is re-priced.
		await store.addPrice(priced, "admin", {
			providerId: "databricks",
			modelId: "databricks-gpt-6-sol",
			currency: "USD",
			inputMicrosPerMillion: "3000000",
			outputMicrosPerMillion: "20000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2020-01-01T00:00:00.000Z",
		});
		const rows = await store.pool.query(
			"SELECT idempotency_key,cost_micros::text FROM usage_events WHERE tenant_id=$1",
			[priced],
		);
		expect(rows.rows).toEqual([
			{ idempotency_key: "a", cost_micros: "5000000" },
		]);
		// Dated or regional variants of a priced model are priced too, but a model
		// whose name merely starts with the same characters is not.
		await store.addPrice(priced, "admin", {
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			currency: "USD",
			inputMicrosPerMillion: "5000000",
			outputMicrosPerMillion: "25000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2020-01-01T00:00:00.000Z",
		});
		const cost = async (key: string, model: string) =>
			(
				(await store.ingest(priced, event(key, model))) as {
					cost_micros: string;
				}
			).cost_micros;
		expect(await cost("dated", "claude-opus-5-5-20260101")).toBe("7500000");
		expect(await cost("region", "databricks-claude-opus-5-5-eu")).toBe(
			"7500000",
		);
		// Not matched to the 5-5 row: it is counted at list rates (which happen to
		// equal this row's) and stays flagged unpriced, with no rate row behind it.
		await cost("lookalike", "claude-opus-5-50");
		expect(
			(
				await store.pool.query(
					"SELECT price_snapshot_id FROM usage_events WHERE tenant_id=$1 AND idempotency_key='lookalike'",
					[priced],
				)
			).rows[0]?.price_snapshot_id,
		).toBeNull();
		// The model as the cloud inference service names it.
		expect(await cost("inference-id", "global.anthropic.claude-opus-5-5")).toBe(
			"7500000",
		);
		expect(await cost("regional", "eu.anthropic.claude-opus-5-5-v1:0")).toBe(
			"7500000",
		);
		// The longest matching name wins over a shorter one.
		await store.addPrice(priced, "admin", {
			providerId: "databricks",
			modelId: "gpt-6",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "1000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2020-01-01T00:00:00.000Z",
		});
		expect(await cost("longest", "gpt-6-sol-eu")).toBe("5000000");
		expect(await cost("shorter", "gpt-6-luna")).toBe("1100000");
		// A new event under the bare name is priced at ingest.
		const after = (await store.ingest(
			priced,
			event("b", "team_gpt-6-sol"),
		)) as {
			cost_micros: string;
		};
		expect(after.cost_micros).toBe("5000000");
	});
	it("one model is one row however it is spelled, and the top model is the one with the most spend", async () => {
		const tenantId = `rows-${randomUUID()}`;
		const event = (key: string, modelId: string, tokens: number) => ({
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
			actualInputTokens: tokens,
			actualOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		for (const [id, modelId, input, output] of [
			["opus", "databricks-claude-opus-5-5", 5, 25],
			["fable", "databricks-claude-fable-5-1", 10, 50],
		] as const)
			await store.addPrice(tenantId, "admin", {
				providerId: "databricks",
				modelId,
				currency: "USD",
				inputMicrosPerMillion: String(input * 1_000_000),
				outputMicrosPerMillion: String(output * 1_000_000),
				cacheReadMicrosPerMillion: "0",
				cacheWriteMicrosPerMillion: "0",
				effectiveAt: "2020-01-01T00:00:00.000Z",
			});
		// Opus under three spellings adds up to more than one big Fable call.
		await store.ingest(
			tenantId,
			event("a", "global.anthropic.claude-opus-5-5", 900_000),
		);
		await store.ingest(tenantId, event("b", "claude-opus-5-5", 900_000));
		await store.ingest(
			tenantId,
			event("c", "databricks-claude-opus-5-5", 900_000),
		);
		await store.ingest(
			tenantId,
			event("d", "global.anthropic.claude-fable-5-1", 1_000_000),
		);
		const reader = new PostgresAdminUsage(store.pool);
		const range = resolveAdminRange({}, new Date(Date.now() + 60_000));
		const users = (await reader.users(tenantId, range, "cost")) as Array<{
			topModel: string;
		}>;
		expect(users[0]?.topModel).toBe("claude-opus-5-5");
		const models = (await reader.models(tenantId, range)) as Array<{
			modelId: string;
			requests: number;
		}>;
		expect(models.find((m) => m.modelId === "claude-opus-5-5")?.requests).toBe(
			3,
		);
		const mine = (await store.dashboard(tenantId, "user-1")) as {
			breakdown: Array<{ model_id: string; requests: string }>;
		};
		expect(
			mine.breakdown.find((b) => b.model_id === "claude-opus-5-5")?.requests,
		).toBe("3");
	});

	it("cached input is not charged twice, and the migration fixes stored costs", async () => {
		const tenantId = `cache-${randomUUID()}`;
		await store.addPrice(tenantId, "admin", {
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			currency: "USD",
			inputMicrosPerMillion: "5000000",
			outputMicrosPerMillion: "25000000",
			cacheReadMicrosPerMillion: "500000",
			cacheWriteMicrosPerMillion: "6250000",
			effectiveAt: "2020-01-01T00:00:00.000Z",
		});
		const stored = (await store.ingest(tenantId, {
			idempotencyKey: "cached",
			occurredAt: new Date().toISOString(),
			userId: "user-1",
			runId: "run-cached",
			modelId: "global.anthropic.claude-opus-5-5",
			providerId: "databricks",
			source: "agent",
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: 1_000_000,
			actualOutputTokens: 100_000,
			cacheReadTokens: 800_000,
			cacheWriteTokens: 0,
		})) as { cost_micros: string };
		expect(stored.cost_micros).toBe("3900000");
		// A cost stored by the old arithmetic is recomputed by the migration.
		await store.pool.query(
			"UPDATE usage_events SET cost_micros=7500000 WHERE tenant_id=$1",
			[tenantId],
		);
		// The migration rewrites every tenant's events; this test shares the
		// database with others running at the same time, so it runs the migration
		// for its own tenant only.
		await store.pool.query(
			(
				await readFile(
					new URL(
						"../migrations/0015_recost_cached_input.sql",
						import.meta.url,
					),
					"utf8",
				)
			).replace(
				"e.tenant_id = p.tenant_id",
				`e.tenant_id = p.tenant_id AND e.tenant_id = '${tenantId}'`,
			),
		);
		const after = await store.pool.query(
			"SELECT cost_micros::text FROM usage_events WHERE tenant_id=$1",
			[tenantId],
		);
		expect(after.rows[0]?.cost_micros).toBe("3900000");
	});

	it("Your usage can look back a number of days, and counts model calls only", async () => {
		const tenantId = `window-${randomUUID()}`;
		const base = {
			userId: "user-1",
			modelId: "claude-opus-5-5",
			providerId: "databricks",
			source: "agent" as const,
			localModel: true,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		const daysAgo = (days: number) =>
			new Date(Date.now() - days * 86_400_000).toISOString();
		await store.ingest(tenantId, {
			...base,
			idempotencyKey: "recent",
			occurredAt: daysAgo(2),
			runId: "r1",
			actualInputTokens: 10,
			actualOutputTokens: 1,
		});
		await store.ingest(tenantId, {
			...base,
			idempotencyKey: "older",
			occurredAt: daysAgo(20),
			runId: "r2",
			actualInputTokens: 10,
			actualOutputTokens: 1,
		});
		// A connector call is not a model call: it must not count as one.
		await store.ingest(tenantId, {
			...base,
			idempotencyKey: "tool",
			occurredAt: daysAgo(1),
			runId: "r3",
			toolId: "slack",
			featureKind: "mcp",
		});
		const requests = async (days?: number) =>
			(
				(await store.dashboard(tenantId, "user-1", days)) as {
					breakdown: Array<{ requests: string }>;
				}
			).breakdown.reduce((sum, row) => sum + Number(row.requests), 0);
		expect(await requests(7)).toBe(1);
		expect(await requests(30)).toBe(2);
		// The chart's series: one entry per day with calls, oldest first, and
		// each model's own days and tokens. The connector call is in neither.
		const month = (await store.dashboard(tenantId, "user-1", 30)) as {
			daily: Array<{ day: string; requests: string; tokens: string }>;
			breakdown: Array<{
				input_tokens: string;
				output_tokens: string;
				daily: Array<{ day: string; requests: string }>;
			}>;
		};
		const day = (days: number) => daysAgo(days).slice(0, 10);
		expect(month.daily).toEqual([
			{ day: day(20), cost_micros: "0", requests: "1", tokens: "11" },
			{ day: day(2), cost_micros: "0", requests: "1", tokens: "11" },
		]);
		expect(month.breakdown[0]).toMatchObject({
			input_tokens: "20",
			output_tokens: "2",
		});
		expect(month.breakdown[0]?.daily.map((row) => row.day)).toEqual([
			day(20),
			day(2),
		]);
		// Refusals are the person's own on their page, everyone's without one.
		for (const actor of ["user-1", "user-2", "user-2"])
			await store.pool.query(
				`INSERT INTO audit_events
				 (tenant_id,id,actor_id,actor_role,action,resource_type,resource_id,outcome)
				 VALUES($1,$2,$3,'user','POST /v1/x','http-endpoint','/v1/x','denied')`,
				[tenantId, randomUUID(), actor],
			);
		const denials = async (userId?: string) =>
			((await store.dashboard(tenantId, userId, 30)) as { denials: string })
				.denials;
		expect(await denials("user-1")).toBe("1");
		expect(await denials()).toBe("3");
		// "This month" from the page: the asker's own month start, sent.
		const monthStart = new Date(Date.now() - 86_400_000).toISOString();
		const thisMonth = async (userId?: string) =>
			(
				(await store.dashboard(tenantId, userId, undefined, monthStart)) as {
					denials: string;
				}
			).denials;
		expect(await thisMonth("user-1")).toBe("1");
		expect(await thisMonth()).toBe("3");
	});

	it("reconciliation asks for a call again when the server never got its time", async () => {
		const tenantId = `latency-${randomUUID()}`;
		await store.ingest(tenantId, {
			idempotencyKey: "slow",
			occurredAt: new Date().toISOString(),
			userId: "user-1",
			runId: "run-slow",
			modelId: "claude-opus-5-5",
			providerId: "databricks",
			source: "agent",
			localModel: true,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: 10,
			actualOutputTokens: 1,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		const asked = (latencyMs?: number) =>
			store.reconcile(tenantId, "user-1", [
				{
					key: "slow",
					inputTokens: 10,
					outputTokens: 1,
					...(latencyMs !== undefined ? { latencyMs } : {}),
				},
			]);
		expect((await asked()).mismatched).toEqual([]);
		expect((await asked(2300)).mismatched).toEqual(["slow"]);
	});

	it("a seeded price covers calls made before it was loaded", async () => {
		const early = `early-${randomUUID()}`;
		const event = (key: string, occurredAt: string) => ({
			idempotencyKey: key,
			occurredAt,
			userId: "user-1",
			runId: `run-${key}`,
			modelId: "global.anthropic.claude-opus-5-5",
			providerId: "databricks",
			source: "agent" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: 1_000_000,
			actualOutputTokens: 100_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		// A call from before the price was ever loaded: counted at list rates
		// (1M x $5 + 100K x $25) and still listed as unpriced.
		const old = (await store.ingest(
			early,
			event("old", "2026-09-01T00:00:00.000Z"),
		)) as { cost_micros: string };
		expect(old.cost_micros).toBe("7500000");
		// An older deployment loaded the price with today's date.
		await store.addPrice(early, "service:price-seed", {
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			currency: "USD",
			inputMicrosPerMillion: "5000000",
			outputMicrosPerMillion: "25000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: new Date().toISOString(),
		});
		expect(await store.repriceUnpriced(early)).toBe(0);
		// Starting up moves a first price back, then re-prices the history.
		expect(await store.backdateSeedPrices(early)).toBe(1);
		expect(await store.repriceUnpriced(early)).toBe(1);
		const dashboard = (await store.dashboard(early, "user-1")) as {
			totals: { unpriced_requests: string };
		};
		expect(dashboard.totals.unpriced_requests).toBe("0");
		// A first price imported now is dated back from the start.
		const fresh = `fresh-${randomUUID()}`;
		await store.importPrices(
			fresh,
			"service:price-seed",
			[
				{
					providerId: "databricks",
					modelId: "databricks-claude-opus-5-5",
					inputPerMillion: 5,
					outputPerMillion: 25,
				},
			],
			"missing",
		);
		const before = (await store.ingest(
			fresh,
			event("fresh-old", "2026-09-01T00:00:00.000Z"),
		)) as { cost_micros: string };
		expect(before.cost_micros).toBe("7500000");
	});

	it("prices every model the gateway reports today from the seed", async () => {
		const tenant = `tenant-seed-${randomUUID()}`;
		await store.importPrices(
			tenant,
			"service:price-seed",
			await loadSeedPrices(),
			"replace",
		);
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
			actualInputTokens: 1_000_000,
			actualOutputTokens: 100_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		const priced = async (key: string, model: string) =>
			(
				(await store.ingest(tenant, event(key, model))) as {
					cost_micros: string;
				}
			).cost_micros !== "0";
		// What each endpoint actually answered with as `model`, from a live check.
		const reported = [
			"global.anthropic.claude-fable-5-1",
			"global.anthropic.claude-haiku-4-5-20251001-v1:0",
			"us.anthropic.claude-opus-4-1-20250805-v1:0",
			"global.anthropic.claude-opus-4-6-v1",
			"global.anthropic.claude-opus-5-5",
			"global.anthropic.claude-sonnet-4-5-20250929-v1:0",
			"global.anthropic.claude-sonnet-5-5",
			"deepseek-ai/DeepSeek-V4.1-Flash",
			"deepseek-ai/DeepSeek-V4-Flash-0731",
			"deepseek-ai/DeepSeek-V4-Pro-0813",
			"gemini-3.1-flash-lite",
			"gemini-3.1-pro-preview",
			"gemini-3.5-flash",
			"gemini-3-flash-preview",
			"gemini-3-pro-image",
			"gemma-3-12b-it-060225",
			"glm-5-3",
			"glm-5.3-flash",
			"gpt-5.1-2025-11-13",
			"gpt-5.4-2026-03-05",
			"gpt-5.4-mini-2026-03-17",
			"gpt-5.4-nano-2026-03-17",
			"gpt-5.5-2026-04-23",
			"gpt-5.6-sol",
			"gpt-6.1-sol",
			"gpt-6-astra",
			"gpt-oss-120b-080525",
			"kimi-k3",
			"meta-llama-4-maverick-040225",
			"meta-llama-3.1-8b-instruct-110524",
			"meta-llama-3.3-70b-instruct-121024",
			"qwen3-next-instruct-091725",
			"qwen35-122b-a10b",
		];
		const missing: string[] = [];
		for (const [index, model] of reported.entries())
			if (!(await priced(`seed-${index}`, model))) missing.push(model);
		expect(missing).toEqual([]);
	});

	it("keeps one person's request key from touching another person's usage or reservation", async () => {
		const tenantId = `keys-${randomUUID()}`;
		const base = {
			modelId: "claude-opus-5-5",
			providerId: "databricks",
			source: "agent" as const,
			localModel: true,
			occurredAt: new Date().toISOString(),
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		// Bob reports a call under a key Alice knows (keys embed the run id).
		await store.ingest(tenantId, {
			...base,
			userId: "bob",
			idempotencyKey: "call:run-b:1",
			runId: "run-b",
			actualInputTokens: 100,
			actualOutputTokens: 10,
		});
		// Alice posts a bigger event under the same key: it must be her own row.
		await store.ingest(tenantId, {
			...base,
			userId: "alice",
			idempotencyKey: "call:run-b:1",
			runId: "run-a",
			actualInputTokens: 9_000_000,
			actualOutputTokens: 9_000_000,
		});
		const rows = await store.pool.query(
			"SELECT user_id,actual_input_tokens::text FROM usage_events WHERE tenant_id=$1 ORDER BY user_id",
			[tenantId],
		);
		expect(rows.rows).toEqual([
			{ user_id: "alice", actual_input_tokens: "9000000" },
			{ user_id: "bob", actual_input_tokens: "100" },
		]);
		// Each person's retry still lands on their own row (idempotent).
		await store.ingest(tenantId, {
			...base,
			userId: "bob",
			idempotencyKey: "call:run-b:1",
			runId: "run-b",
			actualInputTokens: 100,
			actualOutputTokens: 10,
		});
		expect(
			(
				await store.pool.query(
					"SELECT count(*)::int AS n FROM usage_events WHERE tenant_id=$1",
					[tenantId],
				)
			).rows[0]?.n,
		).toBe(2);
		// Reservations: Alice reusing Bob's preflight key neither borrows his
		// reservation ("duplicate allowed") nor skips her own budget check.
		await store.addPrice(tenantId, "admin", {
			providerId: "provider",
			modelId: "hosted",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "1000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		const preflight = (userId: string) => ({
			idempotencyKey: "preflight-shared",
			runId: `run-${userId}`,
			userId,
			providerId: "provider",
			modelId: "hosted",
			localModel: false,
			estimatedInputTokens: 10,
			estimatedOutputTokens: 0,
			reservationSeconds: 300,
		});
		const bobs = (await store.preflight(tenantId, preflight("bob"))) as {
			allowed: boolean;
			duplicate?: boolean;
		};
		const alices = (await store.preflight(tenantId, preflight("alice"))) as {
			allowed: boolean;
			duplicate?: boolean;
		};
		expect(bobs.duplicate).toBeUndefined();
		expect(alices.duplicate).toBeUndefined();
		const reservations = await store.pool.query(
			"SELECT user_id FROM budget_reservations WHERE tenant_id=$1 ORDER BY user_id",
			[tenantId],
		);
		expect(reservations.rows.map((row) => row.user_id)).toEqual([
			"alice",
			"bob",
		]);
	});

	it("replaces the tenant-wide request-key constraints with per-person ones (migration 0016)", async () => {
		const constraints = await store.pool.query(
			`SELECT conrelid::regclass::text AS table_name
			   FROM pg_constraint
			  WHERE contype='u' AND conname LIKE '%tenant_user_idempotency_key'
			  ORDER BY conname`,
		);
		expect(constraints.rows.map((row) => row.table_name)).toEqual([
			"budget_reservations",
			"harness_usage_reconciliations",
			"usage_events",
		]);
		const old = await store.pool.query(
			`SELECT conrelid::regclass::text AS table_name
			   FROM pg_constraint
			  WHERE contype='u' AND conname IN (
			    'usage_events_tenant_id_idempotency_key_key',
			    'budget_reservations_tenant_id_idempotency_key_key',
			    'harness_usage_reconciliations_tenant_id_idempotency_key_key')`,
		);
		expect(old.rows).toEqual([]);
	});

	it("never lets two people's simultaneous requests both pass a limit they share", async () => {
		let overshoots = 0;
		for (let round = 0; round < 12; round++) {
			const tenantId = `race-${randomUUID()}`;
			await store.addPrice(tenantId, "admin", {
				providerId: "provider",
				modelId: "hosted",
				currency: "USD",
				inputMicrosPerMillion: "1000000",
				outputMicrosPerMillion: "1000000",
				cacheReadMicrosPerMillion: "0",
				cacheWriteMicrosPerMillion: "0",
				effectiveAt: "2026-01-01T00:00:00.000Z",
			});
			// Room for one 100-micro request, shared by the whole organization.
			await store.upsertPolicy(tenantId, "admin", {
				scopeType: "organization",
				scopeId: tenantId,
				periodType: "monthly",
				timezone: "UTC",
				hardLimitMicros: "150",
				approvedModels: ["hosted"],
				blockLocalModels: false,
				enabled: true,
			});
			const ask = (userId: string) =>
				store.preflight(tenantId, {
					idempotencyKey: `race-${userId}`,
					runId: `run-${userId}`,
					userId,
					providerId: "provider",
					modelId: "hosted",
					localModel: false,
					estimatedInputTokens: 100,
					estimatedOutputTokens: 0,
					reservationSeconds: 300,
				}) as Promise<{ allowed: boolean }>;
			const results = await Promise.all([ask("user-a"), ask("user-b")]);
			if (results.filter((result) => result.allowed).length !== 1)
				overshoots += 1;
		}
		expect(overshoots).toBe(0);
	});

	it("deletes expired usage in batches, past rows another replica holds", async () => {
		const tenantId = `retention-${randomUUID()}`;
		await store.pool.query("INSERT INTO tenants(id,name) VALUES($1,$1)", [
			tenantId,
		]);
		const add = (name: string, count: number, at: string) =>
			store.pool.query(
				`INSERT INTO usage_events
				   (tenant_id,id,idempotency_key,occurred_at,user_id,run_id,model_id,provider_id,source)
				 SELECT $1,gen_random_uuid(),$2||g,$4,'u','r','m','p','agent'
				   FROM generate_series(1,$3::int) g`,
				[tenantId, name, count, at],
			);
		// One more than a batch, and dated so only these rows are past the
		// retention set here: other tests share the database.
		await add("old-", 5_001, "1960-01-01T00:00:00Z");
		await add("held-", 1, "1960-01-02T00:00:00Z");
		await add("new-", 3, new Date().toISOString());
		const before = process.env.HITCHQUILL_USAGE_RETENTION_DAYS;
		process.env.HITCHQUILL_USAGE_RETENTION_DAYS = "20000";
		const other = await store.pool.connect();
		try {
			await other.query("BEGIN");
			await other.query(
				"SELECT 1 FROM usage_events WHERE tenant_id=$1 AND idempotency_key='held-1' FOR UPDATE",
				[tenantId],
			);
			expect((await store.reconcileMaintenance()).deletedUsage).toBe(5_001);
			await other.query("ROLLBACK");
			expect((await store.reconcileMaintenance()).deletedUsage).toBe(1);
			expect((await store.reconcileMaintenance()).deletedUsage).toBe(0);
		} finally {
			await other.query("ROLLBACK");
			other.release();
			if (before === undefined)
				delete process.env.HITCHQUILL_USAGE_RETENTION_DAYS;
			else process.env.HITCHQUILL_USAGE_RETENTION_DAYS = before;
		}
		const left = await store.pool.query(
			"SELECT count(*)::int AS n FROM usage_events WHERE tenant_id=$1",
			[tenantId],
		);
		expect(left.rows[0].n).toBe(3);
	});
});
