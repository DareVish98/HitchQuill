import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import type { Schedule } from "@hitchquill/core/schedule";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import type { KubeApi } from "./kube-client.js";
import type { RemoteJobConfig } from "./remote-job.js";
import { RemoteRunLauncher, StaticGitCredentials } from "./run-launcher.js";
import {
	PostgresScheduledTasks,
	type ScheduledClaim,
	type ScheduledTaskFields,
} from "./scheduled-task-store.js";
import { StoreError, UsageStore } from "./usage-store.js";

const databaseUrl = process.env.HITCHQUILL_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const REPO = "https://gitlab.example/g/p.git";
const DAILY_UTC: Schedule = { kind: "daily", time: "09:00", timezone: "UTC" };
const fields = (
	schedule: Schedule = DAILY_UTC,
	extra: Partial<ScheduledTaskFields> = {},
): ScheduledTaskFields => ({
	name: "Morning review",
	prompt: "Summarise yesterday.",
	repository: REPO,
	bundleId: null,
	emptyWorkspace: false,
	baseRef: "main",
	modelId: null,
	effort: null,
	profile: "default",
	permissions: "read-only",
	schedule,
	spendCapUsd: null,
	webhookFilter: "any",
	...extra,
});
const iso = (text: string) => new Date(text);

suite("scheduled tasks in PostgreSQL", () => {
	const usage = new UsageStore(databaseUrl as string);
	const store = new PostgresScheduledTasks(usage.pool as pg.Pool);
	const tenant = `sched-${randomUUID()}`;
	const owner = (userId: string, teams: string[] = []) => ({ userId, teams });
	/** Claims for this test's own tenant: the database may hold other tests'. */
	const mine = (claims: ScheduledClaim[]) =>
		claims.filter((claim) => claim.task.tenantId === tenant);
	const claim = async (now: Date) => mine(await store.claimDue(now, 1_000));

	beforeAll(async () => usage.migrate());
	afterAll(async () => usage.close());

	it("keeps every task to its owner", async () => {
		const t0 = iso("2026-01-01T00:00:00Z");
		const task = await store.create(tenant, owner("iso-alice"), fields(), t0);
		expect(await store.list(tenant, "iso-bob")).toEqual([]);
		expect(await store.get(tenant, "iso-bob", task.id)).toBeUndefined();
		await expect(
			store.update(tenant, owner("iso-bob"), task.id, 1, fields(), t0),
		).rejects.toMatchObject({ statusCode: 404 });
		await expect(
			store.setEnabled(tenant, owner("iso-bob"), task.id, false, t0),
		).rejects.toMatchObject({ statusCode: 404 });
		await expect(
			store.runNow(tenant, owner("iso-bob"), task.id, t0),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(await store.remove(tenant, "iso-bob", task.id, t0)).toBe(false);
		expect(
			await store.listRuns(tenant, "iso-bob", task.id, 10),
		).toBeUndefined();
		expect((await store.get(tenant, "iso-alice", task.id))?.version).toBe(1);
		// Nor across organisations.
		expect(
			await store.get(`${tenant}-other`, "iso-alice", task.id),
		).toBeUndefined();
	});

	it("refuses a change made to an older version", async () => {
		const t0 = iso("2026-01-01T00:00:00Z");
		const task = await store.create(tenant, owner("ver"), fields(), t0);
		const changed = await store.update(
			tenant,
			owner("ver"),
			task.id,
			1,
			fields(DAILY_UTC, { name: "New name" }),
			t0,
		);
		expect(changed.version).toBe(2);
		await expect(
			store.update(
				tenant,
				owner("ver"),
				task.id,
				1,
				fields(DAILY_UTC, { name: "Lost" }),
				t0,
			),
		).rejects.toMatchObject({ statusCode: 409 });
		expect((await store.get(tenant, "ver", task.id))?.name).toBe("New name");
	});

	it("holds a person to twenty-five tasks even when they are made at once", async () => {
		const t0 = iso("2026-01-01T00:00:00Z");
		const results = await Promise.allSettled(
			Array.from({ length: 31 }, () =>
				store.create(tenant, owner("limit"), fields(), t0),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(25);
		const refused = results.filter((r) => r.status === "rejected");
		expect(refused).toHaveLength(6);
		for (const result of refused)
			expect((result as PromiseRejectedResult).reason).toBeInstanceOf(
				StoreError,
			);
		expect(await store.list(tenant, "limit")).toHaveLength(25);
	});

	it("starts a moment once when several instances look at the same time", async () => {
		const t0 = iso("2026-02-01T00:00:00Z");
		const task = await store.create(tenant, owner("race"), fields(), t0);
		const due = iso("2026-02-01T09:00:30Z");
		const results = await Promise.all(
			Array.from({ length: 6 }, () => store.claimDue(due, 1_000)),
		);
		const claims = results.flatMap(mine).filter((c) => c.task.id === task.id);
		expect(claims).toHaveLength(1);
		expect(claims[0]?.run.slot).toBe("2026-02-01T09:00:00.000Z");
		expect(await store.listRuns(tenant, "race", task.id, 10)).toHaveLength(1);
		// Even if the task's own pointers were lost, the moment is unique.
		await usage.pool.query(
			"UPDATE scheduled_tasks SET handled_through=$3,next_run_at=$4 WHERE tenant_id=$1 AND id=$2",
			[tenant, task.id, t0, iso("2026-02-01T09:00:00Z")],
		);
		const again = (await claim(due)).filter((c) => c.task.id === task.id);
		expect(again).toEqual([]);
		expect(await store.listRuns(tenant, "race", task.id, 10)).toHaveLength(1);
		const row = (
			await usage.pool.query(
				"SELECT next_run_at FROM scheduled_tasks WHERE tenant_id=$1 AND id=$2",
				[tenant, task.id],
			)
		).rows[0];
		expect(new Date(row.next_run_at).toISOString()).toBe(
			"2026-02-02T09:00:00.000Z",
		);
	});

	it("refuses to write the same moment twice at the database", async () => {
		const t0 = iso("2026-02-01T00:00:00Z");
		const task = await store.create(tenant, owner("unique"), fields(), t0);
		const insert = () =>
			usage.pool.query(
				`INSERT INTO scheduled_task_runs (tenant_id,id,task_id,slot,status)
				 VALUES($1,$2,$3,$4,'skipped')`,
				[tenant, randomUUID(), task.id, t0],
			);
		await insert();
		await expect(insert()).rejects.toMatchObject({ code: "23505" });
	});

	it("after downtime starts the latest missed moment once and writes down the others", async () => {
		const task = await store.create(
			tenant,
			owner("catchup"),
			fields(),
			iso("2026-01-01T00:00:00Z"),
		);
		const back = iso("2026-01-04T10:00:00Z");
		const claims = (await claim(back)).filter((c) => c.task.id === task.id);
		expect(claims).toHaveLength(1);
		expect(claims[0]?.run.slot).toBe("2026-01-04T09:00:00.000Z");
		const runs = (await store.listRuns(tenant, "catchup", task.id, 20)) ?? [];
		expect(
			runs
				.filter((r) => r.status === "skipped")
				.map((r) => r.slot)
				.sort(),
		).toEqual([
			"2026-01-01T09:00:00.000Z",
			"2026-01-02T09:00:00.000Z",
			"2026-01-03T09:00:00.000Z",
		]);
		expect(runs.find((r) => r.status === "skipped")?.reason).toBe(
			"missed while the service was down",
		);
		// Nothing more is owed until tomorrow.
		expect(
			(await claim(iso("2026-01-04T10:05:00Z"))).filter(
				(c) => c.task.id === task.id,
			),
		).toEqual([]);
	});

	it("records a moment that is over a day old as skipped, and does not hand it out", async () => {
		const task = await store.create(
			tenant,
			owner("expired"),
			fields({ kind: "weekly", days: [1], time: "09:00", timezone: "UTC" }),
			iso("2026-03-07T15:00:00Z"),
		);
		const claims = (await claim(iso("2026-03-11T18:00:00Z"))).filter(
			(c) => c.task.id === task.id,
		);
		expect(claims).toEqual([]);
		const runs = (await store.listRuns(tenant, "expired", task.id, 10)) ?? [];
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			slot: "2026-03-09T09:00:00.000Z",
			status: "skipped",
			reason: "missed while the service was down",
		});
		expect((await store.get(tenant, "expired", task.id))?.nextRunAt).toBe(
			"2026-03-16T09:00:00.000Z",
		);
	});

	it("keeps 09:00 on the wall clock across daylight-saving changes", async () => {
		const ny: Schedule = {
			kind: "daily",
			time: "09:00",
			timezone: "America/New_York",
		};
		const task = await store.create(
			tenant,
			owner("dst"),
			fields(ny),
			iso("2026-03-07T15:00:00Z"),
		);
		// Winter time is UTC-5, summer time UTC-4.
		expect(task.nextRunAt).toBe("2026-03-08T13:00:00.000Z");
		const first = (await claim(iso("2026-03-08T13:00:10Z"))).filter(
			(c) => c.task.id === task.id,
		);
		expect(first[0]?.run.slot).toBe("2026-03-08T13:00:00.000Z");
		expect((await store.get(tenant, "dst", task.id))?.nextRunAt).toBe(
			"2026-03-09T13:00:00.000Z",
		);
		// And back again in the autumn.
		const fall = await store.create(
			tenant,
			owner("dst"),
			fields(ny),
			iso("2026-10-31T15:00:00Z"),
		);
		// 09:00 on the 1st is already winter time again (UTC-5).
		expect(fall.nextRunAt).toBe("2026-11-01T14:00:00.000Z");
		await store.claimDue(iso("2026-11-01T14:00:10Z"), 1_000);
		expect((await store.get(tenant, "dst", fall.id))?.nextRunAt).toBe(
			"2026-11-02T14:00:00.000Z",
		);
	});

	it("does not run while paused and owes nothing for the pause", async () => {
		const task = await store.create(
			tenant,
			owner("pause"),
			fields(),
			iso("2026-02-01T00:00:00Z"),
		);
		const paused = await store.setEnabled(
			tenant,
			owner("pause"),
			task.id,
			false,
			iso("2026-02-01T01:00:00Z"),
		);
		expect(paused).toMatchObject({ enabled: false, nextRunAt: null });
		expect(
			(await claim(iso("2026-02-05T10:00:00Z"))).filter(
				(c) => c.task.id === task.id,
			),
		).toEqual([]);
		const resumed = await store.setEnabled(
			tenant,
			owner("pause"),
			task.id,
			true,
			iso("2026-02-05T10:00:00Z"),
		);
		expect(resumed.nextRunAt).toBe("2026-02-06T09:00:00.000Z");
		expect(
			(await claim(iso("2026-02-05T10:30:00Z"))).filter(
				(c) => c.task.id === task.id,
			),
		).toEqual([]);
		expect(await store.listRuns(tenant, "pause", task.id, 10)).toEqual([]);
	});

	it("holds a run for the computer, hands it to the app once, and drops it after a day", async () => {
		const task = await store.create(
			tenant,
			owner("wait"),
			fields({ kind: "weekly", days: [1], time: "09:00", timezone: "UTC" }),
			iso("2026-03-07T15:00:00Z"),
		);
		const now = iso("2026-03-07T16:00:00Z");
		const manual = await store.runNow(tenant, owner("wait"), task.id, now);
		expect(manual.run).toMatchObject({ status: "waiting", reason: "starting" });
		// Two clicks in the same instant are one run.
		await expect(
			store.runNow(tenant, owner("wait"), task.id, now),
		).rejects.toMatchObject({ statusCode: 409 });
		await store.finishRun(
			tenant,
			manual.run.id,
			{ status: "waiting", reason: "needs your computer to start" },
			now,
		);
		const waiting = await store.listWaiting(tenant, "wait", now);
		expect(waiting.map((w) => w.run.id)).toEqual([manual.run.id]);
		expect(await store.listWaiting(tenant, "someone-else", now)).toEqual([]);
		// Not the same task as someone else's.
		await expect(
			store.markStarted(
				tenant,
				"someone-else",
				task.id,
				manual.run.id,
				"r",
				now,
			),
		).rejects.toMatchObject({ statusCode: 404 });
		const started = await store.markStarted(
			tenant,
			"wait",
			task.id,
			manual.run.id,
			"remote-1",
			now,
		);
		expect(started).toMatchObject({ status: "started", runId: "remote-1" });
		await expect(
			store.markStarted(
				tenant,
				"wait",
				task.id,
				manual.run.id,
				"remote-2",
				now,
			),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(await store.latestStartedRunId(tenant, task.id)).toBe("remote-1");

		// A newer one replaces an older one that is still waiting, and a day
		// later what is left is dropped.
		const a = await store.runNow(
			tenant,
			owner("wait"),
			task.id,
			iso("2026-03-07T17:00:00Z"),
		);
		await store.finishRun(
			tenant,
			a.run.id,
			{ status: "waiting", reason: "needs your computer to start" },
			now,
		);
		const b = await store.runNow(
			tenant,
			owner("wait"),
			task.id,
			iso("2026-03-07T18:00:00Z"),
		);
		await store.finishRun(
			tenant,
			b.run.id,
			{ status: "waiting", reason: "needs your computer to start" },
			now,
		);
		expect(
			(
				await store.listWaiting(tenant, "wait", iso("2026-03-07T19:00:00Z"))
			).map((w) => w.run.id),
		).toEqual([b.run.id]);
		expect(
			await store.tidy(iso("2026-03-08T19:00:01Z")),
		).toBeGreaterThanOrEqual(1);
		expect(
			await store.listWaiting(tenant, "wait", iso("2026-03-08T19:00:01Z")),
		).toEqual([]);
		const runs = (await store.listRuns(tenant, "wait", task.id, 10)) ?? [];
		expect(runs.find((r) => r.id === b.run.id)?.status).toBe("skipped");
	});

	it("deleting a task is soft, and skips what waited for the computer", async () => {
		const task = await store.create(
			tenant,
			owner("del"),
			fields(),
			iso("2026-02-01T00:00:00Z"),
		);
		const manual = await store.runNow(
			tenant,
			owner("del"),
			task.id,
			iso("2026-02-01T01:00:00Z"),
		);
		await store.finishRun(
			tenant,
			manual.run.id,
			{ status: "waiting", reason: "needs your computer to start" },
			iso("2026-02-01T01:00:00Z"),
		);
		expect(
			await store.remove(tenant, "del", task.id, iso("2026-02-01T02:00:00Z")),
		).toBe(true);
		expect(await store.list(tenant, "del")).toEqual([]);
		expect(
			await store.listWaiting(tenant, "del", iso("2026-02-01T03:00:00Z")),
		).toEqual([]);
		const row = (
			await usage.pool.query(
				"SELECT deleted_at FROM scheduled_tasks WHERE tenant_id=$1 AND id=$2",
				[tenant, task.id],
			)
		).rows[0];
		expect(row.deleted_at).not.toBeNull();
		expect(
			(await claim(iso("2026-02-03T10:00:00Z"))).filter(
				(c) => c.task.id === task.id,
			),
		).toEqual([]);
	});

	it("remembers the owner's teams for unattended runs", async () => {
		const task = await store.create(
			tenant,
			owner("teams", ["platform"]),
			fields(),
			iso("2026-02-01T00:00:00Z"),
		);
		await store.touchOwner(
			tenant,
			owner("teams", ["platform", "ml"]),
			iso("2026-02-01T02:00:00Z"),
		);
		const claims = (await claim(iso("2026-02-01T09:00:30Z"))).filter(
			(c) => c.task.id === task.id,
		);
		expect(claims[0]?.task.ownerTeams).toEqual(["platform", "ml"]);
		expect(claims[0]?.task.ownerSeenAt).toBe("2026-02-01T02:00:00.000Z");
	});

	it("keeps a spending cap, a webhook filter and a webhook's hash, never more", async () => {
		const t0 = iso("2026-02-01T00:00:00Z");
		const task = await store.create(
			tenant,
			owner("hooks"),
			fields(DAILY_UTC, {
				spendCapUsd: 2.5,
				webhookFilter: "gitlab-merge-request-opened",
			}),
			t0,
		);
		expect(task).toMatchObject({
			spendCapUsd: 2.5,
			webhookFilter: "gitlab-merge-request-opened",
			webhook: false,
			pausedReason: null,
		});
		const hash = `hash-${randomUUID()}`;
		await expect(
			store.setWebhook(tenant, "someone-else", task.id, hash, t0),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(
			(await store.setWebhook(tenant, "hooks", task.id, hash, t0)).webhook,
		).toBe(true);
		const found = await store.findByWebhook(hash);
		expect(found).toMatchObject({ id: task.id, webhookTokenHash: hash });
		expect(
			JSON.stringify(await store.get(tenant, "hooks", task.id)),
		).not.toContain(hash);
		// One webhook run a minute, with what was sent kept beside it.
		const first = await store.webhookRun(
			tenant,
			task.id,
			"payload",
			iso("2026-02-01T10:00:00Z"),
			60_000,
		);
		expect(first).toMatchObject({
			run: { trigger: "webhook", triggerContext: "payload" },
		});
		expect(
			await store.webhookRun(
				tenant,
				task.id,
				"again",
				iso("2026-02-01T10:00:30Z"),
				60_000,
			),
		).toBe("too-soon");
		// Stopping a run that waits drops it with the reason, and what was sent.
		const runId = (first as ScheduledClaim).run.id;
		await expect(
			store.stopRun(tenant, "someone-else", task.id, runId, t0),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(
			await store.stopRun(tenant, "hooks", task.id, runId, t0),
		).toMatchObject({
			status: "skipped",
			reason: "Stopped",
			triggerContext: null,
		});
		expect((await store.getRun(tenant, "hooks", task.id, runId))?.status).toBe(
			"skipped",
		);
		await store.setWebhook(tenant, "hooks", task.id, null, t0);
		expect(await store.findByWebhook(hash)).toBeUndefined();
	});

	it("says how runs started, retries a failed start once, and pauses after three failures", async () => {
		const task = await store.create(
			tenant,
			owner("settle"),
			fields(),
			iso("2026-03-01T00:00:00Z"),
		);
		const mineOf = (claims: ScheduledClaim[]) =>
			claims.filter((c) => c.task.id === task.id);
		const [onTime] = mineOf(await claim(iso("2026-03-01T09:00:30Z")));
		expect(onTime?.run.trigger).toBe("schedule");
		await store.finishRun(
			tenant,
			String(onTime?.run.id),
			{ status: "started", runId: "remote-1" },
			iso("2026-03-01T09:00:31Z"),
		);
		const unsettled = (
			await store.listUnsettled(iso("2026-03-01T09:05:00Z"), 10_000)
		).filter((item) => item.run.taskId === task.id);
		expect(unsettled).toHaveLength(1);
		expect(unsettled[0]).toMatchObject({
			tenantId: tenant,
			ownerUserId: "settle",
		});
		// The pod never started: one retry, five minutes on.
		expect(
			await store.settleRun(
				tenant,
				String(onTime?.run.id),
				"startup-failed",
				null,
				iso("2026-03-01T09:05:00Z"),
			),
		).toMatchObject({ settled: true, retry: true, paused: false });
		expect(
			(
				await store.settleRun(
					tenant,
					String(onTime?.run.id),
					"failed",
					null,
					iso("2026-03-01T09:05:01Z"),
				)
			).settled,
		).toBe(false);
		const retriesOf = async (at: string) =>
			mineOf(await store.claimRetries(iso(at), 10_000));
		expect(await retriesOf("2026-03-01T09:09:00Z")).toHaveLength(0);
		const [retry] = await retriesOf("2026-03-01T09:10:00Z");
		expect(retry?.run.trigger).toBe("retry");
		expect(await retriesOf("2026-03-01T09:20:00Z")).toHaveLength(0);
		// A failed retry is not retried: it failed for good, and says so.
		expect(
			await store.finishRun(
				tenant,
				String(retry?.run.id),
				{ status: "failed", reason: "no", retry: true },
				iso("2026-03-01T09:10:01Z"),
			),
		).toEqual({ failed: true, paused: false });
		expect(await retriesOf("2026-03-01T10:00:00Z")).toHaveLength(0);
		// Started late after an outage: a catch-up.
		const [late] = mineOf(await claim(iso("2026-03-02T09:20:00Z")));
		expect(late?.run.trigger).toBe("catch-up");
		// Three failures in a row pause the task, once, with the reason: the
		// retry that could not start counts, then two agent failures.
		const fail = async (day: string, n: number) => {
			const [c] =
				n === 0 && late ? [late] : mineOf(await claim(iso(`${day}T09:00:30Z`)));
			await store.finishRun(
				tenant,
				String(c?.run.id),
				{ status: "started", runId: `remote-${day}` },
				iso(`${day}T09:00:31Z`),
			);
			return store.settleRun(
				tenant,
				String(c?.run.id),
				"failed",
				1_000,
				iso(`${day}T10:00:00Z`),
			);
		};
		expect((await fail("2026-03-02", 0)).paused).toBe(false);
		expect((await fail("2026-03-03", 1)).paused).toBe(true);
		expect(await store.get(tenant, "settle", task.id)).toMatchObject({
			enabled: false,
			nextRunAt: null,
			pausedReason: "Paused after 3 failed runs in a row",
		});
		const resumed = await store.setEnabled(
			tenant,
			owner("settle"),
			task.id,
			true,
			iso("2026-03-05T00:00:00Z"),
		);
		expect(resumed.pausedReason).toBeNull();
		const runs = await store.listRuns(tenant, "settle", task.id, 10);
		expect(runs?.find((run) => run.id === late?.run.id)?.costMicros).toBe(
			1_000,
		);
	});

	it("adds up what runs cost over the last 30 days", async () => {
		const now = new Date();
		const task = await store.create(tenant, owner("cost"), fields(), now);
		const claimed = await store.runNow(tenant, owner("cost"), task.id, now);
		expect(claimed.run.trigger).toBe("manual");
		await store.finishRun(
			tenant,
			claimed.run.id,
			{ status: "started", runId: "remote-cost" },
			now,
		);
		await store.settleRun(tenant, claimed.run.id, "completed", 4_200, now);
		expect((await store.get(tenant, "cost", task.id))?.costMicros30d).toBe(
			4_200,
		);
		expect(
			(await store.list(tenant, "cost")).find((t) => t.id === task.id)
				?.costMicros30d,
		).toBe(4_200);
	});

	it("pauses a task once on the service's own decision", async () => {
		const t0 = iso("2026-02-01T00:00:00Z");
		const task = await store.create(tenant, owner("away"), fields(), t0);
		expect(await store.pause(tenant, task.id, "away", t0)).toBe(true);
		expect(await store.pause(tenant, task.id, "away", t0)).toBe(false);
		expect(await store.get(tenant, "away", task.id)).toMatchObject({
			enabled: false,
			pausedReason: "away",
		});
	});

	it("brings a run's result into one chat across places", async () => {
		const t0 = iso("2026-02-02T00:00:00Z");
		const task = await store.create(tenant, owner("deliver"), fields(), t0);
		const { run } = await store.runNow(tenant, owner("deliver"), task.id, t0);
		const say = (
			delivery: Parameters<typeof store.deliverRun>[4],
			at = t0,
			userId = "deliver",
		) => store.deliverRun(tenant, userId, task.id, run.id, delivery, at);
		expect(
			await say({ kind: "claim", place: "computer-1" }, t0, "other"),
		).toBeUndefined();
		expect((await say({ kind: "claim", place: "computer-1" }))?.claimed).toBe(
			true,
		);
		expect((await say({ kind: "claim", place: "computer-1" }))?.claimed).toBe(
			true,
		);
		expect((await say({ kind: "claim", place: "cloud" }))?.claimed).toBe(false);
		await say({ kind: "release", place: "cloud" });
		expect((await say({ kind: "claim", place: "cloud" }))?.claimed).toBe(false);
		// A claim with no chat that is old enough is taken over.
		const later = new Date(t0.getTime() + 11 * 60_000);
		expect((await say({ kind: "claim", place: "cloud" }, later))?.claimed).toBe(
			true,
		);
		await say({ kind: "release", place: "cloud" }, later);
		expect(
			(await say({ kind: "claim", place: "computer-1" }, later))?.claimed,
		).toBe(true);
		const done = await say(
			{ kind: "delivered", place: "computer-1", sessionId: "session-atlas" },
			later,
		);
		expect(done).toMatchObject({
			claimed: true,
			run: { deliveredSessionId: "session-atlas" },
		});
		expect(
			(
				await say(
					{ kind: "delivered", place: "cloud", sessionId: "session-other" },
					later,
				)
			)?.run.deliveredSessionId,
		).toBe("session-atlas");
		expect(
			(
				await say(
					{ kind: "claim", place: "cloud" },
					iso("2026-03-01T00:00:00Z"),
				)
			)?.claimed,
		).toBe(false);
		expect(
			(await store.listRuns(tenant, "deliver", task.id, 10))?.[0]
				?.deliveredSessionId,
		).toBe("session-atlas");
	});
});

// ---- The whole thing: HTTP, scheduler, two instances, real database --------

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const e2eTenant = `sched-e2e-${randomUUID()}`;
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: e2eTenant,
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};
function bearer(sub: string) {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: e2eTenant,
		preferred_username: `${sub}@example.test`,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return { authorization: `Bearer ${header}.${payload}.${signature}` };
}
const jobConfig: RemoteJobConfig = {
	namespace: "ns",
	image: "img",
	apiUrl: "http://cp",
	serviceAccountName: "hitchquill-worker",
	activeDeadlineSeconds: 1000,
	ttlSecondsAfterFinished: 60,
	cpuRequest: "1",
	cpuLimit: "1",
	memoryRequest: "1Gi",
	memoryLimit: "1Gi",
	ephemeralStorageLimit: "1Gi",
	gitHosts: ["gitlab.example"],
};

suite("scheduled tasks end to end on PostgreSQL", () => {
	const apps: FastifyInstance[] = [];
	afterEach(async () => {
		await Promise.all(apps.splice(0).map((app) => app.close()));
	});

	function instance(clock: { now: Date }, jobs: unknown[]) {
		const kube: KubeApi = {
			async createSecret() {},
			async createJob(_ns, job) {
				jobs.push(job);
				return { uid: "uid" };
			},
			async getJob() {
				return { uid: "uid", labels: {}, active: 1, succeeded: 0, failed: 0 };
			},
			async podFailure() {
				return undefined;
			},
			async patchSecret() {},
			async deleteJob() {},
			async deleteSecret() {},
		};
		const sealer = new OidcAuth(authOptions);
		const app = createApp({
			databaseUrl,
			authOptions,
			remoteRunLauncher: new RemoteRunLauncher({
				kube,
				config: jobConfig,
				git: new StaticGitCredentials("glpat-shared"),
				issueWorkerToken: (input) => sealer.issueWorkerToken(input),
			}),
			modelUpstream: {
				baseUrl: "https://dbc.example.test",
				authorization: async () => "Bearer upstream",
			},
			now: () => new Date(clock.now),
		});
		apps.push(app);
		return app;
	}

	it("runs a task once across two control-plane instances, as its owner", async () => {
		const clock = { now: new Date("2026-03-07T15:00:00Z") };
		const jobsA: unknown[] = [];
		const jobsB: unknown[] = [];
		const a = instance(clock, jobsA);
		const b = instance(clock, jobsB);
		await Promise.all([a.ready(), b.ready()]);
		// The scheduler looks at every organisation's tasks; park the ones the
		// store tests above left behind so only this test's task is due.
		const parking = new UsageStore(databaseUrl as string);
		await parking.pool.query(
			"UPDATE scheduled_tasks SET enabled=false,next_run_at=NULL WHERE tenant_id <> $1",
			[e2eTenant],
		);
		await parking.close();
		const api = (
			app: FastifyInstance,
			method: "GET" | "POST",
			url: string,
			user: string,
			payload?: unknown,
		) =>
			app.inject({
				method,
				url,
				headers: bearer(user),
				...(payload === undefined ? {} : { payload: payload as never }),
			});
		const created = await api(a, "POST", "/v1/scheduled-tasks", "erin", {
			name: "Nightly",
			prompt: "Look at what changed.",
			repository: REPO,
			schedule: { kind: "daily", time: "09:00", timezone: "America/New_York" },
		});
		expect(created.statusCode).toBe(201);
		const id = created.json().task.id;
		// Instance B sees it too: it is in the database, not in memory.
		expect(
			(await api(b, "GET", "/v1/scheduled-tasks", "erin")).json().tasks,
		).toHaveLength(1);
		expect(
			(await api(b, "GET", "/v1/scheduled-tasks", "frank")).json().tasks,
		).toEqual([]);

		clock.now = new Date("2026-03-08T13:00:20Z");
		const [ra, rb] = await Promise.all([
			a.dispatchScheduledTasks(clock.now),
			b.dispatchScheduledTasks(clock.now),
		]);
		expect((ra?.started ?? 0) + (rb?.started ?? 0)).toBe(1);
		expect(jobsA.length + jobsB.length).toBe(1);
		const runs = (
			await api(a, "GET", `/v1/scheduled-tasks/${id}/runs`, "erin")
		).json().runs;
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			status: "started",
			remote: { status: "queued" },
		});
		const remote = (await api(b, "GET", "/v1/remote-tasks", "erin")).json()
			.tasks;
		expect(remote).toHaveLength(1);
		expect(remote[0]).toMatchObject({
			createdBy: "erin",
			permissionMode: "read-only",
		});
		// Nothing more for the same moment.
		const again = await Promise.all([
			a.dispatchScheduledTasks(clock.now),
			b.dispatchScheduledTasks(clock.now),
		]);
		expect(again.reduce((sum, r) => sum + (r?.claimed ?? 0), 0)).toBe(0);
		expect(jobsA.length + jobsB.length).toBe(1);
	});
});

suite("Slack requests in PostgreSQL", () => {
	const usage = new UsageStore(databaseUrl as string);
	const store = new PostgresScheduledTasks(usage.pool as pg.Pool);
	const tenant = `slack-${randomUUID()}`;
	const owner = { userId: "slack-alice", teams: [] };
	const MR = "https://gitlab.example/g/p/-/merge_requests/1";
	const MR2 = "https://gitlab.example/g/p/-/merge_requests/2";
	const slack = {
		channel: "C0123ABCD",
		threadTs: "1700000000.000100",
		askedBy: { id: "U1", name: "Bob" },
		focus: null,
	};
	const askable = fields(DAILY_UTC, {
		onDemand: true,
		slackAsk: {
			enabled: true,
			description: "Reviews a merge request",
			mayComment: false,
			channels: [],
		},
	});

	beforeAll(async () => usage.migrate());
	afterAll(async () => usage.close());

	it("keeps an on-demand task off the timetable and lists it as askable", async () => {
		const at = iso("2026-03-07T15:00:00Z");
		const task = await store.create(tenant, owner, askable, at);
		expect(task.nextRunAt).toBeNull();
		expect(task.onDemand).toBe(true);
		expect(task.slackAsk?.description).toBe("Reviews a merge request");
		const later = await store.claimDue(iso("2026-04-07T15:00:00Z"), 1_000);
		expect(later.filter((claim) => claim.task.tenantId === tenant)).toEqual([]);
		const listed = await store.listSlackAsk(tenant);
		expect(listed.map((entry) => entry.id)).toEqual([task.id]);
	});

	it("runs one per merge request at a time, and a request once", async () => {
		const at = iso("2026-03-07T15:00:00Z");
		const task = await store.create(tenant, owner, askable, at);
		const ask = (mergeRequest: string, requestKey: string) =>
			store.slackRun(tenant, task.id, { mergeRequest, requestKey, slack }, at);
		const first = await ask(MR, "event:E1:a");
		expect(first.kind).toBe("claimed");
		if (first.kind !== "claimed") return;
		expect(first.claim.run).toMatchObject({
			trigger: "slack",
			mergeRequest: MR,
		});
		expect((await ask(MR, "event:E1:a")).kind).toBe("duplicate");
		expect((await ask(MR, "event:E2:a")).kind).toBe("going");
		const other = await ask(MR2, "event:E3:b");
		expect(other.kind).toBe("claimed");
		await store.finishRun(
			tenant,
			first.claim.run.id,
			{ status: "started", runId: "r1" },
			at,
		);
		await store.settleRun(tenant, first.claim.run.id, "completed", 0, at);
		expect((await ask(MR, "event:E4:a")).kind).toBe("claimed");
		expect(await store.markSlackReplied(tenant, first.claim.run.id, at)).toBe(
			true,
		);
		expect(await store.markSlackReplied(tenant, first.claim.run.id, at)).toBe(
			false,
		);
	});

	it("refuses a task that is not on demand", async () => {
		const at = iso("2026-03-07T15:00:00Z");
		const task = await store.create(tenant, owner, fields(), at);
		const result = await store.slackRun(
			tenant,
			task.id,
			{ mergeRequest: MR, requestKey: "event:E9:a", slack },
			at,
		);
		expect(result.kind).toBe("gone");
	});
});
