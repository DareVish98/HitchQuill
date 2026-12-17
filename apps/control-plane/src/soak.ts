import { createHash, randomUUID } from "node:crypto";
import { PostgresOperationalRepository } from "./operational-store.js";
import { UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
if (!databaseUrl)
	throw new Error(
		"HITCHQUILL_TEST_DATABASE_URL is required for the destructive test tenant",
	);

const runCount = positiveInteger(process.env.HITCHQUILL_SOAK_RUNS, 1_000);
const instanceCount = positiveInteger(process.env.HITCHQUILL_SOAK_INSTANCES, 4);
const database = new UsageStore(databaseUrl);
await database.migrate();
const repositories = Array.from(
	{ length: instanceCount },
	() => new PostgresOperationalRepository(database.pool),
);
const tenant = `soak-${randomUUID()}`;
const latencies: number[] = [];

try {
	for (let index = 0; index < instanceCount; index++)
		await repositories[index]?.registerWorker(tenant, {
			id: `worker-${index}`,
			labels: { runtime: "soak" },
			capacity: runCount,
			publicKey: `test-reference:${index}`,
		});

	const runIds = await Promise.all(
		Array.from({ length: runCount }, async (_, index) => {
			const id = randomUUID();
			await repositories[index % instanceCount]?.createRun(
				tenant,
				{
					idempotencyKey: `create-${index}`,
					repository: "https://example.invalid/soak.git",
					baseRef: "HEAD",
					owner: "soak",
					execution: "isolated-container",
				},
				{
					id,
					idempotencyKey: `create-${index}`,
					objectiveHash: createHash("sha256")
						.update(`synthetic-${index}`)
						.digest("hex"),
					status: "queued",
				},
				{},
				"soak",
			);
			return id;
		}),
	);

	const claims = await Promise.all(
		runIds.flatMap((id, index) =>
			repositories.map(async (repository, replica) => {
				const started = performance.now();
				try {
					await repository.claimRun(
						tenant,
						id,
						`claim-${index}-${replica}`,
						`worker-${replica}`,
						300,
						`worker-${replica}`,
					);
					return true;
				} catch {
					return false;
				} finally {
					latencies.push(performance.now() - started);
				}
			}),
		),
	);
	const assigned = (
		await database.pool.query(
			`SELECT count(*)::integer count,count(DISTINCT id)::integer distinct_count
			   FROM agent_runs WHERE tenant_id=$1 AND status='running'`,
			[tenant],
		)
	).rows[0];
	const winners = claims.filter(Boolean).length;
	if (
		winners !== runCount ||
		assigned.count !== runCount ||
		assigned.distinct_count !== runCount
	)
		throw new Error(
			`double/missing assignment: winners=${winners} rows=${assigned.count} distinct=${assigned.distinct_count}`,
		);
	latencies.sort((left, right) => left - right);
	process.stdout.write(
		`${JSON.stringify({
			tenant,
			runs: runCount,
			instances: instanceCount,
			attempts: claims.length,
			doubleAssignments: 0,
			claimLatencyMs: {
				p50: percentile(latencies, 0.5),
				p95: percentile(latencies, 0.95),
				p99: percentile(latencies, 0.99),
			},
			poolSize: Number(process.env.HITCHQUILL_DATABASE_POOL_SIZE ?? 10),
		})}\n`,
	);
} finally {
	await database.close();
}

function positiveInteger(value: string | undefined, fallback: number): number {
	const parsed = Number(value ?? fallback);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function percentile(values: number[], fraction: number): number {
	return Number(
		(
			values[
				Math.min(values.length - 1, Math.floor(values.length * fraction))
			] ?? 0
		).toFixed(2),
	);
}
