import { randomUUID } from "node:crypto";
import { type ModelPrice, priceCall } from "@hitchquill/core/pricing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresAdminUsage, resolveAdminRange } from "./admin-usage.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

// Opus-like rates, per million tokens: $5 in, $25 out, $0.50 cache read, $6.25
// write. Its long-context row doubles input and 1.5x's output.
suite("what the server charges for a call", () => {
	const store = new UsageStore(databaseUrl as string);
	beforeAll(async () => store.migrate());
	afterAll(async () => store.close());

	const price = (
		overrides: Record<string, unknown> = {},
		modelId = "claude-opus-5-5",
	) => ({
		providerId: "databricks",
		modelId,
		currency: "USD",
		inputMicrosPerMillion: "5000000",
		outputMicrosPerMillion: "25000000",
		cacheReadMicrosPerMillion: "500000",
		cacheWriteMicrosPerMillion: "6250000",
		effectiveAt: "2020-01-01T00:00:00.000Z",
		...overrides,
	});
	const event = (key: string, extra: Record<string, unknown> = {}) => ({
		idempotencyKey: key,
		occurredAt: new Date().toISOString(),
		userId: "user-1",
		runId: `run-${key}`,
		modelId: "claude-opus-5-5",
		providerId: "databricks",
		source: "agent" as const,
		localModel: false,
		estimatedInputTokens: 0,
		estimatedOutputTokens: 0,
		actualInputTokens: 100_000,
		actualOutputTokens: 10_000,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		...extra,
	});
	const cost = async (tenant: string, key: string, extra = {}) =>
		(
			(await store.ingest(tenant, event(key, extra))) as {
				cost_micros: string;
			}
		).cost_micros;
	/** A long-context or tiered rate row, added the way an import adds one. */
	const importRow = (
		tenant: string,
		row: Record<string, unknown>,
		inputPerMillion: number,
		outputPerMillion: number,
	) =>
		store.importPrices(
			tenant,
			"admin",
			[
				{
					providerId: "databricks",
					modelId: "claude-opus-5-5",
					inputPerMillion,
					outputPerMillion,
					cacheReadPerMillion: 0.5,
					cacheWritePerMillion: 6.25,
					contextLength: "short",
					serviceTier: "standard",
					...row,
				} as never,
			],
			"replace",
		);

	it("charges a prompt over 272,000 tokens at the long-context rates, and one under at the ordinary rates", async () => {
		const tenant = `long-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		await importRow(tenant, { contextLength: "long" }, 10, 37.5);
		// 100K in + 10K out at the ordinary rates: 0.5 + 0.25 dollars.
		expect(await cost(tenant, "short")).toBe("750000");
		// 300K in + 10K out at the long rates: 3 + 0.375 dollars.
		expect(await cost(tenant, "long", { actualInputTokens: 300_000 })).toBe(
			"3375000",
		);
	});

	it("uses the ordinary rate for a long prompt when the model has no long-context row, and takes the app's figure instead when it sent one", async () => {
		const tenant = `flat-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		// 300K in + 10K out at the flat rates: 1.5 + 0.25 dollars.
		expect(await cost(tenant, "flat", { actualInputTokens: 300_000 })).toBe(
			"1750000",
		);
		// The app priced the same call from its full rate card, at long rates.
		expect(
			await cost(tenant, "app", {
				actualInputTokens: 300_000,
				reportedCostMicros: 3_375_000,
			}),
		).toBe("3375000");
	});

	it("charges a call at the tier it ran at", async () => {
		const tenant = `tier-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		await importRow(tenant, { serviceTier: "priority" }, 10, 50);
		expect(await cost(tenant, "standard")).toBe("750000");
		// 100K in + 10K out at the priority rates: 1 + 0.5 dollars.
		expect(await cost(tenant, "priority", { serviceTier: "priority" })).toBe(
			"1500000",
		);
	});

	it("prices a call the same however many times, and in what order, it is reported", async () => {
		const tenant = `resend-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		const call = {
			actualInputTokens: 120_000,
			cacheReadTokens: 100_000,
			cacheWriteTokens: 10_000,
			cacheWrite1hTokens: 10_000,
		};
		// 10K plain in $0.05 + 100K read $0.05 + 10K out $0.25 + a 10K write at
		// $6.25 ($0.0625), or at 1.6 x that when it was a 1-hour write ($0.10).
		const expected = "450000";
		// The first report did not know about the 1-hour part.
		const first = await cost(tenant, "same", {
			...call,
			cacheWrite1hTokens: 0,
		});
		expect(first).toBe("412500");
		// The same call again, with it: the dearer, correct figure.
		expect(await cost(tenant, "same", call)).toBe(expected);
		// And once more without it (an older app): the stored figure holds.
		expect(await cost(tenant, "same", { ...call, cacheWrite1hTokens: 0 })).toBe(
			expected,
		);
	});

	it("never leaves a call at $0 when the table has no rate for its model", async () => {
		const tenant = `list-${randomUUID()}`;
		// 100K in + 10K out of an unknown Opus-family model: list rates.
		expect(await cost(tenant, "unknown", { modelId: "claude-opus-9-9" })).toBe(
			"750000",
		);
		// Local models stay free.
		expect(await cost(tenant, "local", { localModel: true })).toBe("0");
	});

	it("shows how the app's price compares with the server's", async () => {
		const tenant = `check-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		await cost(tenant, "agree", { reportedCostMicros: 750_000 });
		await cost(tenant, "differ", { reportedCostMicros: 900_000 });
		await cost(tenant, "silent");
		const reader = new PostgresAdminUsage(store.pool);
		const overview = (await reader.overview(
			tenant,
			resolveAdminRange({}, new Date(Date.now() + 60_000)),
		)) as {
			totals: {
				costCheck: {
					comparedCalls: number;
					differingCalls: number;
					differenceMicros: string;
				};
			};
		};
		expect(overview.totals.costCheck).toEqual({
			comparedCalls: 2,
			differingCalls: 1,
			differenceMicros: "150000",
		});
	});

	it("asks for a call again when the server lacks its 1-hour split or the app's price", async () => {
		const tenant = `recon-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		await cost(tenant, "old");
		const answer = await store.reconcile(tenant, "user-1", [
			{ key: "old", inputTokens: 100_000, outputTokens: 10_000 },
			{
				key: "old",
				inputTokens: 100_000,
				outputTokens: 10_000,
				cacheWrite1hTokens: 5_000,
			},
			{
				key: "old",
				inputTokens: 100_000,
				outputTokens: 10_000,
				reportedCostMicros: 750_000,
			},
			{ key: "never-sent", inputTokens: 1, outputTokens: 1 },
		]);
		// The same key three times: a plain check finds nothing wrong; the second
		// and third carry what the server lacks.
		expect(answer.mismatched).toEqual(["old", "old"]);
		expect(answer.missing).toEqual(["never-sent"]);
	});

	it("charges every call exactly what the app prices it at, across sizes, tiers and cache writes", async () => {
		const tenant = `same-${randomUUID()}`;
		const rows = [
			["short", "standard", 5, 25, 0.5, 6.25],
			["long", "standard", 10, 37.5, 1, 12.5],
			["short", "priority", 10, 50, 1, 12.5],
		] as const;
		const table: ModelPrice[] = [];
		for (const [
			contextLength,
			serviceTier,
			input,
			output,
			read,
			write,
		] of rows) {
			await importRow(
				tenant,
				{
					contextLength,
					serviceTier,
					cacheReadPerMillion: read,
					cacheWritePerMillion: write,
				},
				input,
				output,
			);
			table.push({
				modelPattern: "claude-opus-5",
				serviceTier,
				contextLength,
				inputPerMillion: input,
				cachedInputPerMillion: read,
				cacheWritePerMillion: write,
				outputPerMillion: output,
				priority: 1,
				source: "test",
			});
		}
		const calls = [
			{ inputTokens: 1, outputTokens: 0 },
			{ inputTokens: 999, outputTokens: 1 },
			{
				inputTokens: 120_000,
				outputTokens: 2_000,
				cachedInputTokens: 100_000,
				cacheWriteTokens: 10_000,
			},
			{
				inputTokens: 60_000,
				outputTokens: 900,
				cacheWriteTokens: 50_000,
				cacheWrite1hTokens: 30_000,
			},
			{ inputTokens: 300_000, outputTokens: 4_000, cachedInputTokens: 250_000 },
			{
				inputTokens: 500_000,
				outputTokens: 1_000,
				cacheWriteTokens: 40_000,
				cacheWrite1hTokens: 40_000,
			},
			{ inputTokens: 80_000, outputTokens: 3_000, serviceTier: "priority" },
		];
		for (const [index, call] of calls.entries()) {
			const app = priceCall(
				call,
				"claude-opus-5-5",
				table,
				new Date().toISOString(),
			);
			expect(app.basis).toBe("table");
			const stored = await cost(tenant, `c${index}`, {
				actualInputTokens: call.inputTokens,
				actualOutputTokens: call.outputTokens,
				cacheReadTokens: call.cachedInputTokens ?? 0,
				cacheWriteTokens: call.cacheWriteTokens ?? 0,
				cacheWrite1hTokens: call.cacheWrite1hTokens ?? 0,
				...(call.serviceTier ? { serviceTier: call.serviceTier } : {}),
				reportedCostMicros: Number(app.micros),
			});
			expect(stored, `call ${index}`).toBe(app.micros.toString());
		}
		const overview = (await new PostgresAdminUsage(store.pool).overview(
			tenant,
			resolveAdminRange({}, new Date(Date.now() + 60_000)),
		)) as {
			totals: { costCheck: { comparedCalls: number; differingCalls: number } };
		};
		expect(overview.totals.costCheck).toMatchObject({
			comparedCalls: calls.length,
			differingCalls: 0,
		});
	});

	const stored = async (tenant: string, key: string) =>
		(
			await store.pool.query<{
				cost_micros: string;
				server_cost_micros: string;
			}>(
				`SELECT cost_micros::text, server_cost_micros::text FROM usage_events
				  WHERE tenant_id=$1 AND idempotency_key=$2`,
				[tenant, key],
			)
		).rows[0];

	it("stores the app's price from the rate card as the cost, and keeps the server's own beside it", async () => {
		const tenant = `card-${randomUUID()}`;
		// The server's row says $0.75 for this call; the app's rate card says $0.90.
		await store.addPrice(tenant, "admin", price());
		expect(
			await cost(tenant, "card", {
				reportedCostMicros: 900_000,
				reportedCostBasis: "table",
			}),
		).toBe("900000");
		expect(await stored(tenant, "card")).toEqual({
			cost_micros: "900000",
			server_cost_micros: "750000",
		});
		// Reported again with nothing new, the figure holds.
		expect(
			await cost(tenant, "card", {
				reportedCostMicros: 900_000,
				reportedCostBasis: "table",
			}),
		).toBe("900000");
	});

	it("does not prefer a list-rate figure, or an absurd one, over the server's own rows", async () => {
		const tenant = `ignore-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		// The app had no rate card loaded: its list-rate guess does not replace the row.
		expect(
			await cost(tenant, "list", {
				reportedCostMicros: 5,
				reportedCostBasis: "list",
			}),
		).toBe("750000");
		// A figure hundreds of times the server's is a bug or tampering.
		expect(
			await cost(tenant, "absurd", {
				reportedCostMicros: 900_000_000_000,
				reportedCostBasis: "table",
			}),
		).toBe("750000");
	});

	it("prices an event whose model the server has no row for at the app's figure, and moves to the server's row only for its own comparison", async () => {
		const tenant = `late-${randomUUID()}`;
		expect(
			await cost(tenant, "early", {
				modelId: "claude-opus-5-5",
				reportedCostMicros: 900_000,
				reportedCostBasis: "table",
			}),
		).toBe("900000");
		// A row arrives later: the call keeps the app's cost; the server's own
		// figure is now the row's.
		await store.addPrice(tenant, "admin", price());
		await store.repriceUnpriced(tenant);
		expect(await stored(tenant, "early")).toEqual({
			cost_micros: "900000",
			server_cost_micros: "750000",
		});
	});

	it("settles a reservation at the figure the app prices the call at", async () => {
		const tenant = `settle-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		await store.preflight(tenant, {
			idempotencyKey: "reserve",
			runId: "run-settle",
			userId: "user-1",
			providerId: "databricks",
			modelId: "claude-opus-5-5",
			localModel: false,
			estimatedInputTokens: 100_000,
			estimatedOutputTokens: 10_000,
			reservationSeconds: 300,
		});
		expect(
			await store.settleReservation(tenant, "user-1", {
				idempotencyKey: "reserve",
				providerId: "databricks",
				modelId: "claude-opus-5-5",
				inputTokens: 100_000,
				outputTokens: 10_000,
				cachedInputTokens: 0,
				cacheWriteTokens: 0,
				reportedCostMicros: 900_000,
				reportedCostBasis: "table",
			}),
		).toEqual({ settled: true, reservedMicros: "900000" });
	});

	it("corrects an event stored by an older version when the app sends it again", async () => {
		const tenant = `old-${randomUUID()}`;
		await store.addPrice(tenant, "admin", price());
		// How an older app reported it: no 1-hour split, no price of its own. The
		// server priced it alone, at the 5-minute write rate (10K write = $0.0625).
		const call = {
			actualInputTokens: 120_000,
			cacheReadTokens: 100_000,
			cacheWriteTokens: 10_000,
		};
		expect(await cost(tenant, "old-call", call)).toBe("412500");
		// The newer app asks which calls the server is missing details for.
		const wanted = {
			key: "old-call",
			inputTokens: 120_000,
			outputTokens: 10_000,
			cacheWrite1hTokens: 10_000,
			reportedCostMicros: 450_000,
		};
		expect(
			(await store.reconcile(tenant, "user-1", [wanted])).mismatched,
		).toEqual(["old-call"]);
		// It sends the call again, with the 1-hour part and its own price.
		expect(
			await cost(tenant, "old-call", {
				...call,
				cacheWrite1hTokens: 10_000,
				reportedCostMicros: 450_000,
				reportedCostBasis: "table",
			}),
		).toBe("450000");
		// Stored once, now right: nothing more to send, and the total is the
		// corrected one, not both.
		expect(
			(await store.reconcile(tenant, "user-1", [wanted])).mismatched,
		).toEqual([]);
		const total = await store.pool.query(
			"SELECT count(*)::int n, sum(cost_micros)::text c FROM usage_events WHERE tenant_id=$1",
			[tenant],
		);
		expect(total.rows[0]).toEqual({ n: 1, c: "450000" });
	});
});
