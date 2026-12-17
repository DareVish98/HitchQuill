import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { ArtifactClient } from "../../agent-daemon/src/artifacts.js";
import {
	BudgetExhaustedError,
	BudgetGate,
} from "../../agent-daemon/src/budget-gate.js";
import { createApp } from "./app.js";
import { type StoreError, UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const usd = (dollars: number) => (BigInt(dollars) * 1_000_000n).toString();

// Response bodies are checked field by field with toMatchObject, so they stay loose here.
// biome-ignore lint/suspicious/noExplicitAny: test response bodies
type Json = Record<string, any>;
type Status = {
	enabled: boolean;
	limitMicros: string;
	usedPercent: number;
	level: number | null;
	dismissed: boolean;
	periodStart: string;
	resetsAt: string;
	pendingRequest: { id: string; newLimitMicros: string } | null;
	amounts: { amountMicros: string; newLimitMicros: string; instant: boolean }[];
};
type Answer = { status: number; body: Json };

suite("PostgreSQL usage limits by edition", () => {
	const store = new UsageStore(databaseUrl as string);
	const tenant = `limits-${randomUUID()}`;
	let seq = 0;
	const newUser = () => `user-${++seq}-${randomUUID().slice(0, 8)}`;

	beforeAll(async () => {
		await store.migrate();
		// $1 per million input tokens: one token costs one micro-dollar.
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
	});
	afterAll(async () => store.close());

	const spend = async (userId: string, micros: string) =>
		store.ingest(tenant, {
			idempotencyKey: `spend-${randomUUID()}`,
			occurredAt: new Date().toISOString(),
			userId,
			runId: `run-${randomUUID()}`,
			modelId: "model",
			providerId: "provider",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: Number(micros),
			actualOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
	const status = async (userId: string, edition: "developer" | "business") =>
		(await store.budgetStatus(tenant, userId, edition)) as Status;
	const request = async (
		userId: string,
		edition: "developer" | "business",
		amountMicros: string,
	): Promise<Answer> =>
		(await store.requestUsageIncrease(
			tenant,
			userId,
			edition,
			{
				idempotencyKey: `req-${randomUUID()}`,
				amountMicros,
				reason: "Finishing the migration",
			},
			1,
		)) as Answer;
	const preflight = (
		userId: string,
		edition: "developer" | "business" | undefined,
	) =>
		store.preflight(
			tenant,
			{
				idempotencyKey: `pf-${randomUUID()}`,
				runId: `run-${randomUUID()}`,
				userId,
				providerId: "provider",
				modelId: "model",
				localModel: false,
				estimatedInputTokens: 1,
				estimatedOutputTokens: 0,
				reservationSeconds: 300,
			},
			edition ? { edition } : {},
		) as Promise<Json>;

	it("gives everyone their edition's starting limit with no admin action", async () => {
		const dev = await status(newUser(), "developer");
		expect(dev).toMatchObject({
			enabled: true,
			limitMicros: usd(400),
			usedPercent: 0,
			level: null,
		});
		expect(
			dev.amounts.map((a) => [a.amountMicros, a.newLimitMicros, a.instant]),
		).toEqual([
			[usd(100), usd(500), true],
			[usd(200), usd(600), true],
			[usd(400), usd(800), true],
		]);
		const business = await status(newUser(), "business");
		expect(business.limitMicros).toBe(usd(200));
		expect(business.amounts.map((a) => a.amountMicros)).toEqual([
			usd(50),
			usd(100),
			usd(200),
		]);
	});

	it("shows the highest warning level reached, and remembers a dismissal", async () => {
		const user = newUser();
		await spend(user, usd(339));
		expect((await status(user, "developer")).level).toBeNull();
		await spend(user, usd(1));
		expect(await status(user, "developer")).toMatchObject({
			usedPercent: 85,
			level: 85,
		});
		await spend(user, usd(46));
		expect(await status(user, "developer")).toMatchObject({
			usedPercent: 96,
			level: 95,
			dismissed: false,
		});
		await store.dismissBudgetAlert(tenant, user, "developer", 95);
		expect(await status(user, "developer")).toMatchObject({
			level: 95,
			dismissed: true,
		});
		await spend(user, usd(14));
		expect(await status(user, "developer")).toMatchObject({
			usedPercent: 100,
			level: 100,
			dismissed: false,
		});
		await expect(
			store.dismissBudgetAlert(tenant, user, "developer", 90),
		).rejects.toMatchObject({ statusCode: 400 } satisfies Partial<StoreError>);
	});

	it("refuses below 40% used, with no request row and an audit record", async () => {
		const user = newUser();
		await spend(user, usd(159));
		const refused = await request(user, "developer", usd(100));
		expect(refused.status).toBe(422);
		expect(refused.body).toMatchObject({
			error: "usage_too_low",
			usedPercent: 39,
			minPercent: 40,
			remainingMicros: usd(241),
		});
		expect(await store.listRequesterBumps(tenant, user)).toEqual([]);
		const audit = await store.pool.query(
			`SELECT count(*)::int AS n FROM audit_events
			  WHERE tenant_id=$1 AND actor_id=$2 AND action='budget-bump.refused'`,
			[tenant, user],
		);
		expect(audit.rows[0].n).toBe(1);
		await spend(user, usd(1));
		expect((await request(user, "developer", usd(100))).status).toBe(201);
	});

	it("refuses an amount the edition does not offer", async () => {
		const user = newUser();
		await spend(user, usd(400));
		expect((await request(user, "developer", usd(50))).body).toEqual({
			error: "amount_not_offered",
		});
		// A Business amount is not a Developer amount, and the reverse.
		const other = newUser();
		await spend(other, usd(200));
		expect((await request(other, "business", usd(400))).body).toEqual({
			error: "amount_not_offered",
		});
	});

	it("approves at once up to the Developer ceiling, then sends the rest to approvers", async () => {
		const user = newUser();
		await spend(user, usd(400));
		const first = await request(user, "developer", usd(200));
		expect(first).toMatchObject({
			status: 201,
			body: { instant: true, newLimitMicros: usd(600) },
		});
		expect(first.body.request).toMatchObject({
			status: "approved",
			edition: "developer",
			scope_type: "user",
			period_type: "monthly",
			permanent: false,
		});
		const after = await status(user, "developer");
		expect(after.limitMicros).toBe(usd(600));
		// The bump ends with the month.
		expect(new Date(String(first.body.request.expires_at)).toISOString()).toBe(
			after.resetsAt,
		);
		await spend(user, usd(200));
		const second = await request(user, "developer", usd(200));
		expect(second.body.newLimitMicros).toBe(usd(800));
		expect(second.body.instant).toBe(true);
		await spend(user, usd(200));
		// $800 + $100 = $900 is above the line.
		const third = await request(user, "developer", usd(100));
		expect(third).toMatchObject({
			status: 201,
			body: { instant: false, newLimitMicros: usd(900) },
		});
		expect(third.body.request).toMatchObject({ status: "pending" });
		expect((await status(user, "developer")).pendingRequest).toMatchObject({
			newLimitMicros: usd(900),
		});
		// A second request while one waits returns the first, never a duplicate.
		const again = await request(user, "developer", usd(200));
		expect(again.body).toMatchObject({
			duplicate: true,
			existingPending: true,
		});
		expect((again.body.request as { id: string }).id).toBe(
			(third.body.request as { id: string }).id,
		);
		// An approver sees where the person stands and what they were already given.
		const queue = (await store.listBumpQueue(tenant, "pending")) as Json[];
		const row = queue.find((entry) => entry.id === third.body.request.id);
		expect(row).toMatchObject({
			edition: "developer",
			scope_id: user,
			context: {
				limitMicros: usd(800),
				startingLimitMicros: usd(400),
				newLimitMicros: usd(900),
				earlierApprovedMicros: [usd(200), usd(200)],
				limitsEnabled: true,
			},
		});
		expect(row?.context.usedPercent).toBeGreaterThanOrEqual(100);
		// History is capped, newest first after anything still waiting.
		const history = (await store.listBumpQueue(tenant, "all")) as Json[];
		expect(history[0].status).toBe("pending");
		expect(history.length).toBeLessThanOrEqual(200);
		// Only the owner can withdraw it, against the version they saw.
		const pendingRequest = third.body.request as {
			id: string;
			version: number;
		};
		await expect(
			store.actOnBump(
				tenant,
				pendingRequest.id,
				newUser(),
				"cancel",
				undefined,
				pendingRequest.version,
				false,
				false,
			),
		).rejects.toMatchObject({ statusCode: 403 } satisfies Partial<StoreError>);
		await expect(
			store.actOnBump(
				tenant,
				pendingRequest.id,
				user,
				"cancel",
				undefined,
				pendingRequest.version + 1,
				false,
				false,
			),
		).rejects.toMatchObject({ statusCode: 409 } satisfies Partial<StoreError>);
		await store.actOnBump(
			tenant,
			pendingRequest.id,
			user,
			"cancel",
			undefined,
			pendingRequest.version,
			false,
			false,
		);
		expect((await status(user, "developer")).pendingRequest).toBeNull();
		// The auto-approvals are recorded as the service, with the rule.
		const approvals = await store.pool.query(
			`SELECT actor_id,metadata FROM budget_bump_actions
			  WHERE tenant_id=$1 AND action='approve' AND request_id=$2`,
			[tenant, first.body.request.id],
		);
		expect(approvals.rows[0].actor_id).toBe("service:usage-limits");
		expect(approvals.rows[0].metadata).toMatchObject({
			automatic: true,
			ruleId: "edition-ceiling",
		});
	});

	it("uses Business amounts and an inclusive $500 ceiling", async () => {
		const user = newUser();
		await spend(user, usd(200));
		expect(await request(user, "business", usd(200))).toMatchObject({
			status: 201,
			body: { instant: true, newLimitMicros: usd(400) },
		});
		await spend(user, usd(200));
		// $400 + $100 = $500 exactly: still at once.
		expect(await request(user, "business", usd(100))).toMatchObject({
			body: { instant: true, newLimitMicros: usd(500) },
		});
		await spend(user, usd(100));
		// $500 + $50 = $550: above the line.
		expect(await request(user, "business", usd(50))).toMatchObject({
			body: { instant: false, newLimitMicros: usd(550) },
		});
	});

	it("tells approvers only about a request that is waiting for them", async () => {
		const before = process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL;
		process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL =
			"https://hooks.test/x";
		try {
			const user = newUser();
			await spend(user, usd(380));
			const instant = await request(user, "developer", usd(400));
			expect(instant.body.instant).toBe(true);
			const told = async (id: string) =>
				(
					await store.pool.query(
						`SELECT payload FROM outbox_events
						  WHERE tenant_id=$1 AND event_type='budget-bump.requested'
						    AND payload->>'requestId'=$2`,
						[tenant, id],
					)
				).rows;
			// Approved at once: nothing for approvers to do, so nobody is told.
			expect(await told(instant.body.request.id)).toHaveLength(0);

			const waiting = await request(user, "developer", usd(100));
			expect(waiting.body.instant).toBe(false);
			const rows = await told(waiting.body.request.id);
			expect(rows).toHaveLength(1);
			expect(rows[0].payload).toMatchObject({
				actorId: user,
				edition: "developer",
				amountMicros: usd(100),
				limitMicros: usd(800),
				newLimitMicros: usd(900),
				usedPercent: 47,
				reason: "Finishing the migration",
			});
			expect(rows[0].payload.text).toContain("asks for $100 more usage");
		} finally {
			if (before === undefined)
				delete process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL;
			else process.env.HITCHQUILL_BUDGET_NOTIFICATION_WEBHOOK_URL = before;
		}
	});

	describe("when the month turns over", () => {
		afterEach(() => vi.useRealTimers());
		const at = (iso: string) =>
			vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });

		it("starts again from zero at 00:00 UTC, with no warning left", async () => {
			const user = newUser();
			at("2026-11-30T23:59:30Z");
			await spend(user, usd(400));
			expect(await status(user, "developer")).toMatchObject({
				usedPercent: 100,
				level: 100,
				resetsAt: "2026-12-01T00:00:00.000Z",
			});
			expect(await preflight(user, "developer")).toMatchObject({
				allowed: false,
			});
			// The same person, thirty seconds later.
			at("2026-12-01T00:00:01Z");
			const next = await status(user, "developer");
			expect(next).toMatchObject({
				usedMicros: "0",
				usedPercent: 0,
				level: null,
				dismissed: false,
				limitMicros: usd(400),
				periodStart: "2026-12-01T00:00:00.000Z",
			});
			// And a run is allowed again.
			expect(await preflight(user, "developer")).toMatchObject({
				allowed: true,
			});
		});

		it("does not carry a dismissal into the new month", async () => {
			const user = newUser();
			at("2026-11-30T12:00:00Z");
			await spend(user, usd(340));
			await store.dismissBudgetAlert(tenant, user, "developer", 85);
			expect(await status(user, "developer")).toMatchObject({
				level: 85,
				dismissed: true,
			});
			at("2026-12-01T00:00:01Z");
			await spend(user, usd(340));
			expect(await status(user, "developer")).toMatchObject({
				level: 85,
				dismissed: false,
			});
		});

		it("counts an unsettled hold only in the month it was made", async () => {
			const user = newUser();
			const hold = async (createdAt: string) =>
				store.pool.query(
					`INSERT INTO budget_reservations
					 (tenant_id,id,idempotency_key,run_id,user_id,provider_id,model_id,
					  reserved_micros,status,expires_at,created_at)
					 VALUES($1,$2,$3,$4,$5,'provider','model',$6,'active',$7,$8)`,
					[
						tenant,
						randomUUID(),
						`hold-${randomUUID()}`,
						`run-${randomUUID()}`,
						user,
						usd(50),
						"2026-12-01T03:00:00Z",
						createdAt,
					],
				);
			// A call started at 23:59, whose usage has not been recorded yet.
			await hold("2026-11-30T23:59:00Z");
			at("2026-11-30T23:59:30Z");
			expect((await status(user, "developer")).usedMicros).toBe(usd(50));
			at("2026-12-01T00:00:30Z");
			expect((await status(user, "developer")).usedMicros).toBe("0");
			// One made after midnight does count.
			await hold("2026-12-01T00:00:10Z");
			expect((await status(user, "developer")).usedMicros).toBe(usd(50));
		});
	});

	it("keeps an idempotent retry on the original request", async () => {
		const user = newUser();
		await spend(user, usd(400));
		const input = {
			idempotencyKey: `same-${randomUUID()}`,
			amountMicros: usd(100),
			reason: "Finishing the migration",
		};
		const first = (await store.requestUsageIncrease(
			tenant,
			user,
			"developer",
			input,
			1,
		)) as Answer;
		const retry = (await store.requestUsageIncrease(
			tenant,
			user,
			"developer",
			input,
			1,
		)) as Answer;
		expect(retry.status).toBe(200);
		expect(retry.body.duplicate).toBe(true);
		expect((retry.body.request as { id: string }).id).toBe(
			(first.body.request as { id: string }).id,
		);
		// Someone else cannot reuse the key.
		await expect(
			store.requestUsageIncrease(tenant, newUser(), "developer", input, 1),
		).rejects.toMatchObject({ statusCode: 409 } satisfies Partial<StoreError>);
	});

	it("enforces the starting limit in preflight, and an approved bump lifts it", async () => {
		const user = newUser();
		await spend(user, usd(400));
		const denied = await preflight(user, "developer");
		expect(denied).toMatchObject({
			allowed: false,
			reason: "hard_cap",
			error: "budget_exhausted",
			budget: { scopeType: "user", limitMicros: usd(400) },
		});
		expect(denied.budget.usedPercent).toBeGreaterThanOrEqual(100);
		await request(user, "developer", usd(100));
		expect(await preflight(user, "developer")).toMatchObject({ allowed: true });
		// Without an edition (an operator checking for someone else), only
		// database policies apply, so there is no starting limit.
		const other = newUser();
		await spend(other, usd(900));
		expect(await preflight(other, undefined)).toMatchObject({ allowed: true });
	});

	it("turns limits off per edition, records it, and keeps the settings", async () => {
		const offTenant = `limits-off-${randomUUID()}`;
		const user = newUser();
		const businessUser = newUser();
		// Same price in this tenant.
		await store.addPrice(offTenant, "admin", {
			providerId: "provider",
			modelId: "model",
			currency: "USD",
			inputMicrosPerMillion: "1000000",
			outputMicrosPerMillion: "1000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		const ingest = (userId: string, micros: string) =>
			store.ingest(offTenant, {
				idempotencyKey: `s-${randomUUID()}`,
				occurredAt: new Date().toISOString(),
				userId,
				runId: `r-${randomUUID()}`,
				modelId: "model",
				providerId: "provider",
				source: "provider" as const,
				localModel: false,
				estimatedInputTokens: 0,
				estimatedOutputTokens: 0,
				actualInputTokens: Number(micros),
				actualOutputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			});
		await ingest(user, usd(450));
		await ingest(businessUser, usd(450));
		const pf = (userId: string, edition: "developer" | "business") =>
			store.preflight(
				offTenant,
				{
					idempotencyKey: `p-${randomUUID()}`,
					runId: `r-${randomUUID()}`,
					userId,
					providerId: "provider",
					modelId: "model",
					localModel: false,
					estimatedInputTokens: 1,
					estimatedOutputTokens: 0,
					reservationSeconds: 300,
				},
				{ edition },
			) as Promise<Json>;
		expect(await pf(user, "developer")).toMatchObject({ allowed: false });

		const current = (await store.getUsageLimits(offTenant)) as Json;
		await store.putUsageLimits(offTenant, "admin-1", {
			developer: {
				enabled: false,
				startingLimitMicros: current.developer.startingLimitMicros,
				requestAmountsMicros: current.developer.requestAmountsMicros,
				autoApproveMaxLimitMicros: current.developer.autoApproveMaxLimitMicros,
				minRequestPercent: current.developer.minRequestPercent,
				timezone: "UTC",
				expectedVersion: 0,
			},
		});
		expect(await pf(user, "developer")).toMatchObject({ allowed: true });
		// Business is untouched: still capped.
		expect(await pf(businessUser, "business")).toMatchObject({
			allowed: false,
		});
		expect(await store.budgetStatus(offTenant, user, "developer")).toEqual({
			enabled: false,
			edition: "developer",
		});
		const refused = (await store.requestUsageIncrease(
			offTenant,
			user,
			"developer",
			{ idempotencyKey: "k", amountMicros: usd(100), reason: "Need more" },
			1,
		)) as Answer;
		expect(refused).toEqual({ status: 422, body: { error: "limits_off" } });
		const saved = (await store.getUsageLimits(offTenant)) as Json;
		expect(saved.developer).toMatchObject({
			enabled: false,
			startingLimitMicros: usd(400),
			version: 1,
		});
		const audit = await store.pool.query(
			`SELECT action FROM audit_events WHERE tenant_id=$1 AND action LIKE 'usage-limits.%' ORDER BY action`,
			[offTenant],
		);
		expect(audit.rows.map((row) => row.action)).toEqual([
			"usage-limits.disabled",
			"usage-limits.updated",
		]);
		// Back on: capped again.
		await store.putUsageLimits(offTenant, "admin-1", {
			developer: {
				...current.developer,
				enabled: true,
				timezone: "UTC",
				expectedVersion: 1,
			},
		});
		expect(await pf(user, "developer")).toMatchObject({ allowed: false });
	});

	it("rejects a stale settings write and saves shared warnings", async () => {
		const staleTenant = `limits-stale-${randomUUID()}`;
		const body = {
			enabled: true,
			startingLimitMicros: usd(300),
			requestAmountsMicros: [usd(50), usd(100)],
			autoApproveMaxLimitMicros: usd(500),
			minRequestPercent: 50,
			timezone: "UTC",
		};
		await store.putUsageLimits(staleTenant, "admin-1", {
			business: { ...body, expectedVersion: 0 },
		});
		await expect(
			store.putUsageLimits(staleTenant, "admin-2", {
				business: { ...body, expectedVersion: 0 },
			}),
		).rejects.toMatchObject({ statusCode: 409 } satisfies Partial<StoreError>);
		await store.putUsageLimits(staleTenant, "admin-2", {
			shared: {
				firstWarningPercent: 70,
				secondWarningPercent: null,
				showRequestAction: false,
			},
		});
		expect(await store.getUsageLimits(staleTenant)).toMatchObject({
			business: { startingLimitMicros: usd(300), version: 1 },
			developer: { startingLimitMicros: usd(400), version: 0 },
			shared: {
				firstWarningPercent: 70,
				secondWarningPercent: null,
				showRequestAction: false,
			},
		});
	});

	describe("a person's own limit", () => {
		const person = (userId: string) =>
			store.personLimit(tenant, userId, "developer") as Promise<Json>;
		const setLimit = (
			userId: string,
			dollars: number | null,
			expectedVersion?: number,
		) =>
			store.setPersonLimit(
				tenant,
				"admin-1",
				userId,
				"developer",
				dollars === null ? null : usd(dollars),
				expectedVersion,
			) as Promise<Json>;
		const policyRow = async (userId: string) =>
			(
				await store.pool.query(
					`SELECT * FROM budget_policies
					  WHERE tenant_id=$1 AND scope_type='user' AND scope_id=$2 AND period_type='monthly'`,
					[tenant, userId],
				)
			).rows[0];

		it("follows the edition until someone gives them their own", async () => {
			const user = newUser();
			expect(await person(user)).toMatchObject({
				edition: "developer",
				limitsEnabled: true,
				personalLimitMicros: null,
				editionStartingLimitMicros: usd(400),
				limitMicros: usd(400),
				approvedBumpMicros: "0",
				autoApproveMaxLimitMicros: usd(800),
				version: 0,
			});
			const set = await setLimit(user, 1000);
			expect(set).toMatchObject({
				personalLimitMicros: usd(1000),
				limitMicros: usd(1000),
				editionStartingLimitMicros: usd(400),
				version: 1,
			});
			// It is the limit the app is told, too.
			expect(((await status(user, "developer")) as Status).limitMicros).toBe(
				usd(1000),
			);
		});

		it("uses the edition the person was last seen under", async () => {
			const user = newUser();
			await store.ingest(tenant, {
				idempotencyKey: `seen-${randomUUID()}`,
				occurredAt: new Date().toISOString(),
				userId: user,
				runId: `run-${randomUUID()}`,
				modelId: "model",
				providerId: "provider",
				source: "provider" as const,
				localModel: false,
				estimatedInputTokens: 0,
				estimatedOutputTokens: 0,
				actualInputTokens: 1,
				actualOutputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				edition: "business",
			});
			expect(await person(user)).toMatchObject({
				edition: "business",
				editionStartingLimitMicros: usd(200),
				limitMicros: usd(200),
				autoApproveMaxLimitMicros: usd(500),
			});
			// Never seen: the fallback the route passes (the deployment's default).
			expect(
				await store.personLimit(tenant, newUser(), "business"),
			).toMatchObject({ edition: "business", limitMicros: usd(200) });
		});

		it("changes only the limit, and counts approved bumps on top of it", async () => {
			const user = newUser();
			await setLimit(user, 500);
			await spend(user, usd(500));
			// $500 + $100 is within the $800 line: approved at once.
			expect((await request(user, "developer", usd(100))).body).toMatchObject({
				instant: true,
				newLimitMicros: usd(600),
			});
			expect(await person(user)).toMatchObject({
				personalLimitMicros: usd(500),
				approvedBumpMicros: usd(100),
				limitMicros: usd(600),
			});
		});

		it("keeps a version, and refuses a change made against a stale one", async () => {
			const user = newUser();
			// Nothing yet: version 0. A change against version 1 is stale.
			await expect(setLimit(user, 700, 1)).rejects.toMatchObject({
				statusCode: 409,
			} satisfies Partial<StoreError>);
			expect(await setLimit(user, 700, 0)).toMatchObject({ version: 1 });
			expect(await setLimit(user, 900, 1)).toMatchObject({
				version: 2,
				personalLimitMicros: usd(900),
			});
			await expect(setLimit(user, 950, 1)).rejects.toMatchObject({
				statusCode: 409,
			} satisfies Partial<StoreError>);
			await expect(setLimit(user, null, 1)).rejects.toMatchObject({
				statusCode: 409,
			} satisfies Partial<StoreError>);
			expect(await person(user)).toMatchObject({
				personalLimitMicros: usd(900),
			});
		});

		it("puts a person back on the edition's limit, removing a policy that held nothing else", async () => {
			const user = newUser();
			await setLimit(user, 1000);
			expect(await policyRow(user)).toBeDefined();
			expect(await setLimit(user, null)).toMatchObject({
				personalLimitMicros: null,
				limitMicros: usd(400),
				version: 0,
			});
			expect(await policyRow(user)).toBeUndefined();
			// Clearing again, with nothing to clear, is fine.
			expect(await setLimit(user, null)).toMatchObject({
				personalLimitMicros: null,
			});
		});

		it("keeps everything else on their policy when the limit is set or cleared", async () => {
			const user = newUser();
			await store.upsertPolicy(tenant, "admin", {
				scopeType: "user",
				scopeId: user,
				periodType: "monthly",
				timezone: "UTC",
				softLimitMicros: usd(300),
				hardLimitMicros: usd(500),
				requestsPerMinute: 30,
				approvedModels: ["model"],
				blockLocalModels: false,
				enabled: true,
			});
			await setLimit(user, 650);
			let row = await policyRow(user);
			expect(row).toMatchObject({
				hard_limit_micros: usd(650),
				soft_limit_micros: usd(300),
				requests_per_minute: 30,
				approved_models: ["model"],
			});
			await setLimit(user, null);
			row = await policyRow(user);
			// The policy stays, without a hard limit; the person follows the edition.
			expect(row).toMatchObject({
				hard_limit_micros: null,
				soft_limit_micros: usd(300),
				requests_per_minute: 30,
				approved_models: ["model"],
			});
			expect(await person(user)).toMatchObject({
				personalLimitMicros: null,
				limitMicros: usd(400),
			});
		});

		it("turns a switched-off policy back on when a limit is set", async () => {
			const user = newUser();
			await store.upsertPolicy(tenant, "admin", {
				scopeType: "user",
				scopeId: user,
				periodType: "monthly",
				timezone: "UTC",
				hardLimitMicros: usd(250),
				approvedModels: [],
				blockLocalModels: false,
				enabled: false,
			});
			// Disabled, so it did not apply.
			expect(await person(user)).toMatchObject({ personalLimitMicros: null });
			expect(await setLimit(user, 250)).toMatchObject({
				personalLimitMicros: usd(250),
			});
		});

		it("lists everyone who has their own, and no one who does not", async () => {
			const own = newUser();
			const cleared = newUser();
			await setLimit(own, 1200);
			await setLimit(cleared, 300);
			await setLimit(cleared, null);
			const people = (await store.listPersonLimits(tenant)) as Json[];
			const ids = people.map((entry) => entry.userId);
			expect(ids).toContain(own);
			expect(ids).not.toContain(cleared);
			expect(people.find((entry) => entry.userId === own)).toMatchObject({
				limitMicros: usd(1200),
				version: 1,
			});
		});

		it("records who changed whose limit, and what it was", async () => {
			const user = newUser();
			await setLimit(user, 600);
			await setLimit(user, 800);
			await setLimit(user, null);
			const rows = (
				await store.pool.query(
					`SELECT action,actor_id,metadata FROM audit_events
					  WHERE tenant_id=$1 AND resource_id=$2 AND action LIKE 'usage-limits.person-limit-%'
					  ORDER BY occurred_at`,
					[tenant, user],
				)
			).rows;
			expect(rows.map((row) => row.action)).toEqual([
				"usage-limits.person-limit-set",
				"usage-limits.person-limit-set",
				"usage-limits.person-limit-cleared",
			]);
			expect(rows.every((row) => row.actor_id === "admin-1")).toBe(true);
			expect(rows[0].metadata).toMatchObject({ limitMicros: usd(600) });
			expect(rows[1].metadata).toMatchObject({
				limitMicros: usd(800),
				previousLimitMicros: usd(600),
			});
			expect(rows[2].metadata).toMatchObject({
				previousLimitMicros: usd(800),
			});
		});
	});

	it("honours an admin's own limit for a person over the edition default", async () => {
		const user = newUser();
		await store.upsertPolicy(tenant, "admin", {
			scopeType: "user",
			scopeId: user,
			periodType: "monthly",
			timezone: "UTC",
			hardLimitMicros: usd(1000),
			approvedModels: [],
			blockLocalModels: false,
			enabled: true,
		});
		const own = await status(user, "developer");
		expect(own.limitMicros).toBe(usd(1000));
		// $1000 + $100 is above the Developer ceiling, so it needs approval.
		await spend(user, usd(500));
		expect(await request(user, "developer", usd(100))).toMatchObject({
			body: { instant: false, newLimitMicros: usd(1100) },
		});
	});
});

suite("usage limits over HTTP", () => {
	let app: FastifyInstance | undefined;
	afterEach(async () => app?.close());

	it("shows status, files a request, and refuses with a body the app can read", async () => {
		const store = new UsageStore(databaseUrl as string);
		await store.migrate();
		// The development identity is tenant "local", user "local-user": start clean.
		for (const table of [
			"budget_bump_actions",
			"budget_bump_requests",
			"budget_alert_dismissals",
			"budget_reservations",
			"usage_events",
		])
			await store.pool.query(`DELETE FROM ${table} WHERE tenant_id='local'`);
		await store
			.addPrice("local", "admin", {
				providerId: "http-provider",
				modelId: "http-model",
				currency: "USD",
				inputMicrosPerMillion: "1000000",
				outputMicrosPerMillion: "1000000",
				cacheReadMicrosPerMillion: "0",
				cacheWriteMicrosPerMillion: "0",
				effectiveAt: "2026-01-01T00:00:00.000Z",
			})
			.catch(() => undefined);
		await store.close();

		app = createApp({
			databaseUrl,
			authOptions: { allowDevelopmentBypass: true },
		});
		await app.ready();
		const json = async (
			method: "GET" | "POST",
			url: string,
			payload?: unknown,
		) => {
			const response = await (app as FastifyInstance).inject({
				method,
				url,
				...(payload === undefined ? {} : { payload }),
			});
			return { status: response.statusCode, body: response.json() as Json };
		};

		expect(await json("GET", "/v1/budget/status")).toMatchObject({
			status: 200,
			body: {
				enabled: true,
				edition: "developer",
				limitMicros: usd(400),
				level: null,
			},
		});

		// Below 40%: refused, readable.
		const tooEarly = await json("POST", "/v1/budget/requests", {
			idempotencyKey: `h-${randomUUID()}`,
			amountMicros: usd(100),
			reason: "Finishing the migration",
		});
		expect(tooEarly).toMatchObject({
			status: 422,
			body: { error: "usage_too_low", minPercent: 40 },
		});

		const spendStore = new UsageStore(databaseUrl as string);
		await spendStore.migrate();
		const ingest = (micros: string) =>
			spendStore.ingest("local", {
				idempotencyKey: `http-spend-${randomUUID()}`,
				occurredAt: new Date().toISOString(),
				userId: "local-user",
				runId: `run-${randomUUID()}`,
				modelId: "http-model",
				providerId: "http-provider",
				source: "provider" as const,
				localModel: false,
				estimatedInputTokens: 0,
				estimatedOutputTokens: 0,
				actualInputTokens: Number(micros),
				actualOutputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			});
		await ingest(usd(360));
		expect((await json("GET", "/v1/budget/status")).body).toMatchObject({
			usedPercent: 90,
			level: 85,
		});

		// The app's own route: approved at once.
		const first = await json("POST", "/v1/budget/requests", {
			idempotencyKey: `h-${randomUUID()}`,
			amountMicros: usd(100),
			reason: "Finishing the migration",
		});
		expect(first).toMatchObject({
			status: 201,
			body: { instant: true, newLimitMicros: usd(500) },
		});

		// The older route (the CLI) gets the same rules for the caller's own usage.
		const legacy = await json("POST", "/v1/budget-bumps", {
			idempotencyKey: `h-${randomUUID()}`,
			scopeType: "user",
			scopeId: "local-user",
			amountMicros: usd(200),
			periodType: "monthly",
			reason: "More headroom",
			permanent: true,
		});
		expect(legacy).toMatchObject({
			status: 201,
			body: { instant: true, newLimitMicros: usd(700) },
		});
		expect(legacy.body.request).toMatchObject({ permanent: false });
		expect(
			(
				await json("POST", "/v1/budget-bumps", {
					idempotencyKey: `h-${randomUUID()}`,
					scopeType: "user",
					scopeId: "local-user",
					amountMicros: usd(75),
					periodType: "monthly",
					reason: "An amount nobody offered",
				})
			).body,
		).toEqual({ error: "amount_not_offered" });

		// Spend to the new limit: preflight refuses with the budget in the body.
		await ingest(usd(340));
		await spendStore.close();
		// Asked the way the app asks: no user id (the server uses the caller's), and
		// how much of the prompt is expected to come from the cache.
		const refused = await json("POST", "/v1/usage/preflight", {
			idempotencyKey: `h-${randomUUID()}`,
			runId: `run-${randomUUID()}`,
			providerId: "http-provider",
			modelId: "http-model",
			localModel: false,
			estimatedInputTokens: 1,
			estimatedOutputTokens: 0,
			estimatedCachedInputTokens: 0,
			reservationSeconds: 300,
		});
		expect(refused.status).toBe(429);
		expect(refused.body).toMatchObject({
			reason: "hard_cap",
			error: "budget_exhausted",
			budget: { scopeType: "user", limitMicros: usd(700) },
		});
		expect(refused.body.budget.usedPercent).toBeGreaterThanOrEqual(100);

		// The person dismisses the at-limit banner; status remembers.
		expect(await json("POST", "/v1/budget/alerts/100/dismiss")).toMatchObject({
			status: 200,
			body: { dismissed: true, level: 100 },
		});
		expect((await json("GET", "/v1/budget/status")).body).toMatchObject({
			level: 100,
			dismissed: true,
		});
	});
});

suite("preflight as the app uses it", () => {
	const store = new UsageStore(databaseUrl as string);
	const tenant = `gate-${randomUUID()}`;
	let seq = 0;
	const newUser = () => `gate-user-${++seq}-${randomUUID().slice(0, 8)}`;

	beforeAll(async () => {
		await store.migrate();
		// Priced as `claude-opus-5-5`; the app asks as `databricks-claude-opus-5-5`.
		await store.addPrice(tenant, "admin", {
			providerId: "databricks",
			modelId: "claude-opus-5-5",
			currency: "USD",
			inputMicrosPerMillion: "5000000",
			outputMicrosPerMillion: "25000000",
			cacheReadMicrosPerMillion: "500000",
			cacheWriteMicrosPerMillion: "6250000",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
	});
	afterAll(async () => store.close());

	const ask = (
		userId: string,
		over: {
			modelId?: string;
			input?: number;
			output?: number;
			cached?: number;
			runId?: string;
			key?: string;
			seconds?: number;
			edition?: "developer" | "business";
		} = {},
	) =>
		store.preflight(
			tenant,
			{
				idempotencyKey: over.key ?? `gate-${randomUUID()}`,
				runId: over.runId ?? `run-${randomUUID()}`,
				userId,
				providerId: "databricks",
				modelId: over.modelId ?? "databricks-claude-opus-5-5",
				localModel: false,
				estimatedInputTokens: over.input ?? 100_000,
				estimatedOutputTokens: over.output ?? 2_000,
				estimatedCachedInputTokens: over.cached ?? 0,
				reservationSeconds: over.seconds ?? 300,
			},
			over.edition === undefined && "edition" in over
				? {}
				: { edition: over.edition ?? "developer" },
		) as Promise<Json>;
	const spend = (userId: string, runId: string, micros: number) =>
		store.ingest(tenant, {
			idempotencyKey: `gate-spend-${randomUUID()}`,
			occurredAt: new Date().toISOString(),
			userId,
			runId,
			modelId: "databricks-claude-opus-5-5",
			providerId: "databricks",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			// $5 per million input tokens: one token is 5 micros.
			actualInputTokens: Math.round(micros / 5),
			actualOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});

	it("prices a model by the same name ingestion uses, not only its exact id", async () => {
		const user = newUser();
		// 100k input at $5/M + 2k output at $25/M = $0.55.
		const answer = await ask(user);
		expect(answer.allowed).toBe(true);
		expect(answer.unpriced).toBeUndefined();
		expect(answer.reservation.reserved_micros).toBe("550000");
	});

	it("counts the cached part of the prompt at the cache rate", async () => {
		const user = newUser();
		// 20k new at $5/M + 80k cached at $0.5/M + 2k output at $25/M = $0.19.
		const answer = await ask(user, { cached: 80_000 });
		expect(answer.reservation.reserved_micros).toBe("190000");
		// More cached than the whole prompt is read as the whole prompt.
		const all = await ask(user, { input: 10_000, cached: 99_999, output: 0 });
		expect(all.reservation.reserved_micros).toBe("5000");
	});

	it("lets a model with no price through when asked for a person, and refuses it otherwise", async () => {
		const user = newUser();
		const unpriced = await ask(user, { modelId: "brand-new-model-1" });
		expect(unpriced).toMatchObject({ allowed: true, unpriced: true });
		expect(unpriced.reservation.reserved_micros).toBe("0");
		// An older caller (no edition) still fails closed on an unpriced model.
		await expect(
			ask(newUser(), { modelId: "brand-new-model-1", edition: undefined }),
		).rejects.toMatchObject({ statusCode: 503 } satisfies Partial<StoreError>);
	});

	it("stops a call whose estimate would pass the limit, and allows one that fits", async () => {
		const user = newUser();
		// $399.50 spent of $400: $0.50 of room.
		await spend(user, `seed-${randomUUID()}`, 399_500_000);
		const tooBig = await ask(user); // $0.55
		expect(tooBig).toMatchObject({
			allowed: false,
			reason: "hard_cap",
			error: "budget_exhausted",
			budget: { scopeType: "user", limitMicros: "400000000" },
		});
		// The same call with most of the prompt cached costs $0.19 and fits.
		const fits = await ask(user, { cached: 80_000 });
		expect(fits.allowed).toBe(true);
	});

	it("turns the limit off per edition for the app too", async () => {
		const offTenant = `gate-off-${randomUUID()}`;
		await store.addPrice(offTenant, "admin", {
			providerId: "databricks",
			modelId: "claude-opus-5-5",
			currency: "USD",
			inputMicrosPerMillion: "5000000",
			outputMicrosPerMillion: "25000000",
			cacheReadMicrosPerMillion: "0",
			cacheWriteMicrosPerMillion: "0",
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		const user = newUser();
		await store.ingest(offTenant, {
			idempotencyKey: `off-${randomUUID()}`,
			occurredAt: new Date().toISOString(),
			userId: user,
			runId: "r1",
			modelId: "databricks-claude-opus-5-5",
			providerId: "databricks",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: 90_000_000,
			actualOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		const call = (edition: "developer" | "business") =>
			store.preflight(
				offTenant,
				{
					idempotencyKey: `off-${randomUUID()}`,
					runId: `run-${randomUUID()}`,
					userId: user,
					providerId: "databricks",
					modelId: "databricks-claude-opus-5-5",
					localModel: false,
					estimatedInputTokens: 1_000,
					estimatedOutputTokens: 100,
					reservationSeconds: 300,
				},
				{ edition },
			) as Promise<Json>;
		expect((await call("developer")).allowed).toBe(false);
		const current = (await store.getUsageLimits(offTenant)) as Json;
		await store.putUsageLimits(offTenant, "admin", {
			developer: {
				enabled: false,
				startingLimitMicros: current.developer.startingLimitMicros,
				requestAmountsMicros: current.developer.requestAmountsMicros,
				autoApproveMaxLimitMicros: current.developer.autoApproveMaxLimitMicros,
				minRequestPercent: current.developer.minRequestPercent,
				timezone: "UTC",
			},
		});
		expect((await call("developer")).allowed).toBe(true);
	});

	it("consumes a run's reservations when its usage arrives, so nothing is counted twice", async () => {
		const user = newUser();
		const runId = `run-${randomUUID()}`;
		// Three calls of one run each reserve $0.55.
		for (let step = 0; step < 3; step++) await ask(user, { runId });
		const before = (await store.budgetStatus(
			tenant,
			user,
			"developer",
		)) as Json;
		expect(before.usedMicros).toBe("1650000");
		// The run ends and reports $1.00 of real spend: the reservations are
		// consumed and only the spend counts.
		await spend(user, runId, 1_000_000);
		const after = (await store.budgetStatus(tenant, user, "developer")) as Json;
		expect(after.usedMicros).toBe("1000000");
		const rows = await store.pool.query(
			`SELECT status,count(*)::int AS n FROM budget_reservations
			  WHERE tenant_id=$1 AND run_id=$2 GROUP BY status`,
			[tenant, runId],
		);
		expect(rows.rows).toEqual([{ status: "consumed", n: 3 }]);
	});

	// 100k prompt tokens (80k read from the cache) and 1k out, at $5 / $0.5 / $25
	// per million: 20k x 5 + 80k x 0.5 + 1k x 25 = $0.165.
	const used = {
		inputTokens: 100_000,
		outputTokens: 1_000,
		cachedInputTokens: 80_000,
		cacheWriteTokens: 0,
	};
	const settle = (
		userId: string,
		key: string,
		over: Partial<{
			modelId: string;
			providerId: string;
			inputTokens: number;
			outputTokens: number;
			cachedInputTokens: number;
		}> = {},
	) =>
		store.settleReservation(tenant, userId, {
			idempotencyKey: key,
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			...used,
			...over,
		});
	const usedOf = async (userId: string) =>
		((await store.budgetStatus(tenant, userId, "developer")) as Json)
			.usedMicros;

	it("replaces the estimate with what the call really used", async () => {
		const user = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(user, { key }); // estimated $0.55
		expect(await usedOf(user)).toBe("550000");
		expect(await settle(user, key)).toEqual({
			settled: true,
			reservedMicros: "165000",
		});
		expect(await usedOf(user)).toBe("165000");
	});

	it("prices real usage exactly as the run's own report will, so the two agree", async () => {
		const user = newUser();
		const runId = `run-${randomUUID()}`;
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, runId });
		const settled = await settle(user, key);
		const ingested = (await store.ingest(tenant, {
			idempotencyKey: `agree-${randomUUID()}`,
			occurredAt: new Date().toISOString(),
			userId: user,
			runId,
			modelId: "databricks-claude-opus-5-5",
			providerId: "databricks",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			actualInputTokens: used.inputTokens,
			actualOutputTokens: used.outputTokens,
			cacheReadTokens: used.cachedInputTokens,
			cacheWriteTokens: used.cacheWriteTokens,
		})) as Json;
		expect(settled.reservedMicros).toBe(String(ingested.cost_micros));
	});

	it("corrects an estimate that was too low, not only too high", async () => {
		const user = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, input: 1_000, output: 100 }); // $0.0075
		expect(await usedOf(user)).toBe("7500");
		await settle(user, key, { cachedInputTokens: 0 }); // 100k new + 1k out = $0.525
		expect(await usedOf(user)).toBe("525000");
	});

	it("gives the same answer when settled again", async () => {
		const user = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(user, { key });
		const first = await settle(user, key);
		expect(await settle(user, key)).toEqual(first);
		expect(await usedOf(user)).toBe("165000");
	});

	it("settles only the caller's own reservation", async () => {
		const owner = newUser();
		const other = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(owner, { key });
		expect(await settle(other, key)).toEqual({ settled: false });
		expect(await settle(owner, `${key}-nope`)).toEqual({ settled: false });
		expect(await usedOf(owner)).toBe("550000");
	});

	it("leaves a reservation alone once the run has reported", async () => {
		const user = newUser();
		const runId = `run-${randomUUID()}`;
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, runId });
		await spend(user, runId, 1_000_000); // the run's report consumes it
		expect(await settle(user, key)).toEqual({ settled: false });
		// Only the spend counts: the settle did not bring a reservation back.
		expect(await usedOf(user)).toBe("1000000");
	});

	it("keeps real spend counted for the length of a long run, not just the first minutes", async () => {
		const user = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, seconds: 30 }); // a 30 second hold
		const hold = async () =>
			(
				await store.pool.query<{ left: number }>(
					`SELECT extract(epoch FROM (expires_at - now()))::float AS left
					   FROM budget_reservations WHERE tenant_id=$1 AND idempotency_key=$2`,
					[tenant, key],
				)
			).rows[0]?.left ?? 0;
		expect(await hold()).toBeLessThan(60);
		await settle(user, key);
		// Real spend, not yet reported: held for hours.
		expect(await hold()).toBeGreaterThan(2.9 * 3600);
	});

	it("settles a model with no price to nothing, as it was reserved", async () => {
		const user = newUser();
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, modelId: "brand-new-model-2" });
		expect(await settle(user, key, { modelId: "brand-new-model-2" })).toEqual({
			settled: true,
			reservedMicros: "0",
		});
	});

	it("lets a call through that the estimates alone would have refused", async () => {
		const user = newUser();
		// $398 spent of $400: $2 of room. Three earlier calls of one run reserved
		// $0.55 each ($1.65), leaving $0.35, so the next $0.55 call is refused...
		await spend(user, `seed-${randomUUID()}`, 398_000_000);
		const runId = `run-${randomUUID()}`;
		const keys = [1, 2, 3].map(() => `settle-${randomUUID()}`);
		for (const key of keys) await ask(user, { key, runId });
		const refused = await ask(user, { runId });
		expect(refused).toMatchObject({ allowed: false, reason: "hard_cap" });
		// ...but they really cost $0.165 each ($0.495 together), so after settling
		// there is room for it.
		for (const key of keys) await settle(user, key);
		expect(await usedOf(user)).toBe("398495000");
		expect((await ask(user, { runId })).allowed).toBe(true);
	});

	it("still refuses when the real spend is what fills the limit", async () => {
		const user = newUser();
		await spend(user, `seed-${randomUUID()}`, 399_000_000);
		const runId = `run-${randomUUID()}`;
		const key = `settle-${randomUUID()}`;
		await ask(user, { key, runId, cached: 80_000 }); // allowed: estimated $0.19
		// It really cost $0.60 (nothing cached): now only $0.40 of room remains.
		await settle(user, key, { cachedInputTokens: 0, outputTokens: 4_000 });
		expect(await usedOf(user)).toBe("399600000");
		expect(await ask(user, { runId })).toMatchObject({
			allowed: false,
			reason: "hard_cap",
		});
	});

	it("keeps a repeated request idempotent", async () => {
		const user = newUser();
		const key = `idem-${randomUUID()}`;
		const input = {
			idempotencyKey: key,
			runId: `run-${randomUUID()}`,
			userId: user,
			providerId: "databricks",
			modelId: "databricks-claude-opus-5-5",
			localModel: false,
			estimatedInputTokens: 1_000,
			estimatedOutputTokens: 100,
			reservationSeconds: 300,
		};
		const first = (await store.preflight(tenant, input, {
			edition: "developer",
		})) as Json;
		const again = (await store.preflight(tenant, input, {
			edition: "developer",
		})) as Json;
		expect(again).toMatchObject({ allowed: true, duplicate: true });
		expect(again.reservation.id).toBe(first.reservation.id);
	});
});

// These two suites share the development identity (tenant "local", user
// "local-user"), so they live in one file: vitest runs files in parallel, and
// tests within a file in order.

const WORKSPACE = "https://workspace.example.com";
// Development identity: tenant "local", user "local-user", Developer edition ($400).
const TENANT = "local";
const USER = "local-user";
const MODEL = "databricks-claude-opus-5-5";

/**
 * The daemon's own gate and its own authenticated client, talking over real
 * HTTP to the real control plane and a real database: what a run does before
 * and after each model request.
 */
suite("the daemon's usage check against the real control plane", () => {
	let app: FastifyInstance;
	let store: UsageStore;
	let gate: BudgetGate;
	let sent: string[];
	let fetchThroughGate: typeof globalThis.fetch;

	const money = (dollars: number) => Math.round(dollars * 1_000_000);

	const spend = (runId: string, micros: number) =>
		store.ingest(TENANT, {
			idempotencyKey: `gate-e2e-${randomUUID()}`,
			occurredAt: new Date().toISOString(),
			userId: USER,
			runId,
			modelId: MODEL,
			providerId: "databricks",
			source: "provider" as const,
			localModel: false,
			estimatedInputTokens: 0,
			estimatedOutputTokens: 0,
			// $5 per million input tokens: one token is 5 micros.
			actualInputTokens: Math.round(micros / 5),
			actualOutputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});

	/** A completion request the way the provider makes one for a run. */
	const request = (runId: string, callId: string, promptChars = 7_000) => ({
		url: `${WORKSPACE}/serving-endpoints/${MODEL}/invocations`,
		init: {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				messages: [{ role: "user", content: "x".repeat(promptChars) }],
				max_tokens: 1_000,
				client_request_id: callId,
				usage_context: {
					application: "hitchquill",
					hitchquill_run_id: runId,
					hitchquill_call_id: callId,
				},
			}),
		} satisfies RequestInit,
	});

	const reservation = async (runId: string, callId: string) =>
		(
			await store.pool.query<{ reserved_micros: string; status: string }>(
				`SELECT reserved_micros::text, status FROM budget_reservations
				  WHERE tenant_id=$1 AND idempotency_key=$2`,
				[TENANT, `gate:${runId}:${callId}`],
			)
		).rows[0];

	const settled = (runId: string, callId: string, micros: number) => ({
		callId,
		model: "claude-opus-5-5-20260101",
		// $5 per million input tokens, nothing cached: one token is 5 micros.
		inputTokens: Math.round(micros / 5),
		outputTokens: 0,
		cachedInputTokens: 0,
		cacheWriteTokens: 0,
		runId,
	});
	const flush = () => new Promise((resolve) => setTimeout(resolve, 150));

	beforeAll(async () => {
		store = new UsageStore(databaseUrl as string);
		await store.migrate();
		for (const table of [
			"budget_bump_actions",
			"budget_bump_requests",
			"budget_alert_dismissals",
			"budget_reservations",
			"usage_events",
		])
			await store.pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [
				TENANT,
			]);
		await store
			.addPrice(TENANT, "admin", {
				providerId: "databricks",
				modelId: "claude-opus-5-5",
				currency: "USD",
				inputMicrosPerMillion: "5000000",
				outputMicrosPerMillion: "25000000",
				cacheReadMicrosPerMillion: "500000",
				cacheWriteMicrosPerMillion: "6250000",
				effectiveAt: "2026-01-01T00:00:00.000Z",
			})
			.catch(() => undefined);
		app = createApp({
			databaseUrl,
			authOptions: { allowDevelopmentBypass: true },
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		// The daemon's own client; the development server needs no token.
		const client = new ArtifactClient(
			`http://127.0.0.1:${port}`,
			undefined,
			globalThis.fetch,
			() => undefined,
		);
		gate = new BudgetGate({
			poster: {
				signedIn: () => true,
				preflight: (body, timeoutMs) =>
					client.postWithStatus("/v1/usage/preflight", body, timeoutMs),
				settle: (body, timeoutMs) =>
					client.postWithStatus(
						"/v1/usage/reservations/settle",
						body,
						timeoutMs,
					),
			},
			isHosted: () => true,
			providerId: () => "databricks",
		});
		sent = [];
		fetchThroughGate = gate.wrap(async (input) => {
			sent.push(String(input));
			return new Response("{}", { status: 200 });
		});
	});
	afterAll(async () => {
		await app?.close();
		await store?.close();
	});

	it("counts a run at what its calls really cost, not at the larger estimates", async () => {
		// Runs first, while this person is far from the limit. Estimates alone
		// would count three small calls at many times what they cost.
		const runId = `run-${randomUUID()}`;
		const used = async () =>
			Number(
				(
					(await store.budgetStatus(TENANT, USER, "developer")) as {
						usedMicros: string;
					}
				).usedMicros,
			);
		const start = await used();
		const calls = ["a", "b", "c"].map((name) => `call-${name}`);
		for (const callId of calls) {
			const next = request(runId, callId, 700); // a small prompt
			await fetchThroughGate(next.url, next.init);
		}
		// Every one of them went out: none was refused.
		expect(sent).toHaveLength(calls.length);
		const estimated = (await used()) - start;
		expect(estimated).toBeGreaterThan(30_000);
		gate.settle(runId, {
			calls: calls.map((callId) => settled(runId, callId, 1_000)),
		});
		await flush();
		// Now each counts as $0.001, exactly what it cost.
		expect((await used()) - start).toBe(3_000);
		// The run ends and reports its usage: the reservations are consumed, and
		// the same $0.003 remains as spend.
		await spend(runId, 3_000);
		expect((await used()) - start).toBe(3_000);
		sent.length = 0;
		gate.forget(runId);
	});

	it("reserves before a request, replaces the estimate with real usage, and stops at the limit", async () => {
		const runId = `run-${randomUUID()}`;
		// $398 more is spent, leaving about $2 of the $400.
		await spend(`earlier-${randomUUID()}`, money(398));
		const base = Number(
			(
				(await store.budgetStatus(TENANT, USER, "developer")) as {
					usedMicros: string;
				}
			).usedMicros,
		);

		// 1. A request that fits: it goes out, and its estimate is held.
		const first = request(runId, "call-1");
		await fetchThroughGate(first.url, first.init);
		expect(sent).toEqual([first.url]);
		const held = await reservation(runId, "call-1");
		expect(held?.status).toBe("active");
		const estimate = Number(held?.reserved_micros);
		expect(estimate).toBeGreaterThan(0);

		// 2. It finishes having cost $0.10: the estimate is replaced by that.
		gate.settle(runId, { calls: [settled(runId, "call-1", money(0.1))] });
		await flush();
		expect((await reservation(runId, "call-1"))?.reserved_micros).toBe(
			String(money(0.1)),
		);
		const status = (await store.budgetStatus(TENANT, USER, "developer")) as {
			usedMicros: string;
		};
		expect(status.usedMicros).toBe(String(base + money(0.1)));

		// 3. A second call, and then real spend that takes the person to the limit.
		const second = request(runId, "call-2");
		await fetchThroughGate(second.url, second.init);
		expect(sent).toHaveLength(2);
		gate.settle(runId, {
			calls: [
				settled(runId, "call-1", money(0.1)),
				settled(runId, "call-2", money(1.95)),
			],
		});
		await flush();
		expect((await reservation(runId, "call-2"))?.reserved_micros).toBe(
			String(money(1.95)),
		);

		// 4. The next request is refused before it is sent, with the figures the
		// control plane gave (they come through the daemon's own client).
		const third = request(runId, "call-3");
		const failure = await fetchThroughGate(third.url, third.init).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(BudgetExhaustedError);
		expect((failure as BudgetExhaustedError).budget).toMatchObject({
			limitMicros: String(money(400)),
		});
		expect(
			(failure as BudgetExhaustedError).budget?.usedPercent,
		).toBeGreaterThanOrEqual(99);
		expect(sent).toHaveLength(2);
		expect(await reservation(runId, "call-3")).toBeUndefined();

		// 5. The run ends and reports its real usage: the reservations are consumed
		// and exactly the spend remains, with nothing counted twice.
		await spend(runId, money(0.1) + money(1.95));
		expect((await reservation(runId, "call-1"))?.status).toBe("consumed");
		expect((await reservation(runId, "call-2"))?.status).toBe("consumed");
		const after = (await store.budgetStatus(TENANT, USER, "developer")) as {
			usedMicros: string;
		};
		expect(after.usedMicros).toBe(String(base + money(0.1) + money(1.95)));
		gate.forget(runId);
	});
});
