import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAdminUsage, resolveAdminRange } from "./admin-usage.js";
import { PostgresClientEvents } from "./client-events.js";
import { PostgresOperationalRepository } from "./operational-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite("admin usage queries on PostgreSQL", () => {
	const store = new UsageStore(databaseUrl as string);
	const tenant = `admin-${randomUUID()}`;

	beforeAll(async () => store.migrate());
	afterAll(async () => store.close());

	it("stores business usage and answers every admin view", async () => {
		const now = new Date();
		await store.ingest(tenant, {
			idempotencyKey: "event-1",
			occurredAt: now.toISOString(),
			userId: "user-1",
			runId: "run-1",
			modelId: "claude-sonnet-5-5",
			providerId: "databricks",
			source: "agent",
			localModel: false,
			estimatedInputTokens: 10,
			estimatedOutputTokens: 5,
			actualInputTokens: 10,
			actualOutputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			edition: "business",
			taskCategory: "presentation",
			autoRouted: true,
		});
		// A connector call is a feature event, not a model call.
		await store.ingest(tenant, {
			idempotencyKey: "event-2",
			occurredAt: now.toISOString(),
			userId: "user-1",
			runId: "run-1",
			modelId: "claude-sonnet-5-5",
			providerId: "databricks",
			source: "agent",
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			edition: "business",
			toolId: "slack",
			featureKind: "mcp",
		});
		const reader = new PostgresAdminUsage(store.pool);
		const range = resolveAdminRange({}, new Date(now.getTime() + 60_000));
		expect(
			(await reader.overview(tenant, range)) as {
				totals: { requests: number };
			},
		).toMatchObject({ totals: { requests: 1 } });
		const users = (await reader.users(tenant, range, "cost")) as Array<{
			userId: string;
			edition: string;
		}>;
		expect(users[0]).toMatchObject({ userId: "user-1", edition: "business" });
		// The model has no price, so its cost is unknown (not zero): every view says so.
		expect(
			(
				(await reader.overview(tenant, range)) as {
					totals: { unpricedRequests: number };
				}
			).totals.unpricedRequests,
		).toBe(1);
		expect(users[0]).toMatchObject({ unpricedRequests: 1 });
		const dashboard = (await store.dashboard(tenant, "user-1")) as {
			totals: { unpriced_requests: string };
			breakdown: Array<{ unpriced_requests: string }>;
		};
		expect(dashboard.totals.unpriced_requests).toBe("1");
		expect(dashboard.breakdown[0]?.unpriced_requests).toBe("1");
		const feed = (await reader.activity(tenant, range, {
			limit: 10,
		})) as Array<{
			kind: string;
			priceUnavailable?: boolean;
		}>;
		expect(feed.find((row) => row.kind === "model")?.priceUnavailable).toBe(
			true,
		);
		// Connector and tool calls are counted under Features, not listed as activity.
		expect(feed.some((row) => row.kind === "mcp")).toBe(false);
		const models = (await reader.models(tenant, range)) as Array<{
			unpricedRequests: number;
		}>;
		expect(models[0]?.unpricedRequests).toBe(1);
		const detail = (await reader.user(tenant, "user-1", range)) as {
			categories: Array<{ category: string; requests: number }>;
			features: Array<{ kind: string; id: string; calls: number }>;
			activity: Array<{ kind: string; name?: string }>;
		};
		expect(detail.categories[0]).toMatchObject({
			category: "presentation",
			requests: 1,
		});
		expect(detail.features[0]).toMatchObject({
			kind: "mcp",
			id: "slack",
			calls: 1,
		});
		expect(detail.activity.map((entry) => entry.kind)).toEqual(["model"]);
		expect(await reader.models(tenant, range)).toBeTruthy();
		const everyone = (await reader.activity(tenant, range, {
			limit: 10,
		})) as Array<{
			userId: string;
			kind: string;
		}>;
		expect(everyone).toHaveLength(1);
		expect(everyone.every((row) => row.userId === "user-1")).toBe(true);
		expect(
			await reader.activity(tenant, range, { userId: "nobody", limit: 10 }),
		).toHaveLength(0);
		expect(await reader.features(tenant, range)).toBeTruthy();
	});

	it("health summary and the new directory and feedback records work", async () => {
		const events = new PostgresClientEvents(store.pool);
		const health = await events.health(
			tenant,
			resolveAdminRange({}, new Date()),
		);
		expect(health).toBeTruthy();
		const repository = new PostgresOperationalRepository(store.pool);
		await repository.putResource(
			tenant,
			"user-directory",
			"user-1",
			{ userId: "user-1", name: "pat@example.test" },
			"service",
		);
		await repository.putResource(
			tenant,
			"feedback",
			"f-1",
			{ id: "f-1", userId: "user-1", text: "Nice" },
			"user-1",
		);
		expect(
			await repository.listResources(tenant, "user-directory"),
		).toHaveLength(1);
		expect(await repository.listResources(tenant, "feedback")).toHaveLength(1);
	});

	it("counts a cloud run's calls on their own, inside the person's total", async () => {
		const cloudTenant = `cloud-${randomUUID()}`;
		const call = (key: string, cloudRunId?: string) =>
			store.ingest(cloudTenant, {
				idempotencyKey: key,
				occurredAt: new Date().toISOString(),
				userId: "user-1",
				runId: `run-${key}`,
				modelId: "claude-sonnet-5-5",
				providerId: "databricks",
				source: "agent",
				localModel: false,
				estimatedInputTokens: 10,
				estimatedOutputTokens: 5,
				actualInputTokens: 10,
				actualOutputTokens: 5,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				reportedCostMicros: 2_000_000,
				...(cloudRunId ? { cloudRunId } : {}),
			});
		await call("mine");
		await call("cloud-a1", "agent-run-a");
		await call("cloud-a2", "agent-run-a");
		await call("cloud-b1", "agent-run-b");
		const dashboard = (await store.dashboard(cloudTenant, "user-1")) as {
			totals: {
				cost_micros: string;
				cloud_cost_micros: string;
				cloud_requests: string;
				cloud_runs: string;
			};
		};
		expect(dashboard.totals.cloud_runs).toBe("2");
		expect(dashboard.totals.cloud_requests).toBe("3");
		expect(Number(dashboard.totals.cloud_cost_micros)).toBeGreaterThan(0);
		expect(Number(dashboard.totals.cloud_cost_micros)).toBeLessThan(
			Number(dashboard.totals.cost_micros),
		);
	});
});
