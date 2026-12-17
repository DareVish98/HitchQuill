import { describe, expect, it } from "vitest";
import {
	type LocalUsageEvent,
	needsFullPass,
	RECONCILE_VERSION,
	reconcileDue,
	UsageReconciler,
} from "../src/usage-reconciler.js";

const NOW = new Date("2026-10-25T12:00:00.000Z");

function event(key: string, occurredAt: string, tokens = 100): LocalUsageEvent {
	return {
		key,
		occurredAt,
		inputTokens: tokens,
		outputTokens: tokens / 10,
		body: { idempotencyKey: key, occurredAt },
	};
}

/** A stand-in server that holds some events and answers like the real one. */
function server(have: string[], options: { signedIn?: boolean } = {}) {
	const requests: Array<{ path: string; body: any }> = [];
	const poster = {
		signedIn: () => options.signedIn ?? true,
		post: async (path: string, body: any) => {
			requests.push({ path, body });
			if (path === "/v1/usage/reconcile") {
				// The server has the events in `have`; a bucket differs if the app has more.
				const held = new Map<string, number>();
				for (const key of have) {
					const bucket = key.split("@")[1] as string;
					held.set(bucket, (held.get(bucket) ?? 0) + 1);
				}
				return {
					differ: body.buckets
						.filter((b: any) => (held.get(b.bucket) ?? 0) < b.events)
						.map((b: any) => b.bucket),
				};
			}
			if (path === "/v1/usage/reconcile/keys")
				return {
					missing: body.events
						.map((e: any) => e.key)
						.filter((key: string) => !have.includes(key)),
					mismatched: [],
				};
			return { accepted: body.events.length, failed: 0 };
		},
	};
	return { poster, requests };
}

describe("usage reconciliation", () => {
	it("looks again at a day confirmed before 1-hour cache writes were counted, and re-sends a call the server stored without them", async () => {
		const long: LocalUsageEvent = {
			...event("c1@2026-10-20", "2026-10-20T09:00:00.000Z"),
			cacheWrite1hTokens: 40,
		};
		const sent: unknown[] = [];
		const poster = {
			signedIn: () => true,
			post: async (path: string, body: any) => {
				if (path === "/v1/usage/reconcile/keys") {
					// The server has the call but with no 1-hour split.
					expect(body.events[0].cacheWrite1hTokens).toBe(40);
					return { missing: [], mismatched: ["c1@2026-10-20"] };
				}
				sent.push(...body.events);
				return { accepted: body.events.length, failed: 0 };
			},
		};
		const reconciler = new UsageReconciler(poster, {
			now: () => NOW,
			paceMs: 0,
		});
		// "1:100:10" is how this day was remembered before the 1-hour part existed.
		const result = await reconciler.run(
			[long],
			{ recent: true },
			{
				"2026-10-20": "1:100:10",
			},
		);
		expect(result).toMatchObject({ differing: 1, sent: 1 });
		expect(result.confirmed["2026-10-20"]).toBe("1:100:10:40:0");
		expect(sent).toHaveLength(1);
	});

	it("checks each day once by its keys, then remembers it and asks nothing more", async () => {
		const events = Array.from({ length: 3000 }, (_, i) => {
			const day = `2026-10-${String(1 + (i % 24)).padStart(2, "0")}`;
			return event(`k${i}@${day}`, `${day}T10:00:00.000Z`);
		});
		const { poster, requests } = server(events.map((e) => e.key));
		const reconciler = new UsageReconciler(poster, {
			now: () => NOW,
			paceMs: 0,
		});
		const first = await reconciler.run(events, { recent: true });
		// 3000 keys at 500 a request; nothing was missing, so nothing was sent.
		expect(requests.map((r) => r.path)).toEqual(
			Array(6).fill("/v1/usage/reconcile/keys"),
		);
		expect(first).toMatchObject({ checked: 3000, differing: 24, sent: 0 });
		expect(Object.keys(first.confirmed)).toHaveLength(24);
		// Next time those days are known to be complete: no request at all.
		requests.length = 0;
		const second = await reconciler.run(
			events,
			{ recent: true },
			first.confirmed,
		);
		expect(requests).toHaveLength(0);
		expect(second).toMatchObject({ differing: 0, sent: 0 });
	});

	it("finds a day's missing calls even when the server holds plenty from elsewhere", async () => {
		// The server's per-day total adds up every repository, so this computer's
		// two calls on the 20th look 'covered' by other repositories' calls.
		const events = [
			event("a1@2026-10-20", "2026-10-20T09:00:00.000Z"),
			event("a2@2026-10-20", "2026-10-20T09:05:00.000Z"),
		];
		const { poster, requests } = server([
			"a1@2026-10-20",
			...Array.from({ length: 10 }, (_, i) => `other${i}@2026-10-20`),
		]);
		const result = await new UsageReconciler(poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(events, { recent: true });
		expect(requests.map((r) => r.path)).toEqual([
			"/v1/usage/reconcile/keys",
			"/v1/usage/events/batch",
		]);
		expect(requests[1]?.body.events).toEqual([events[1]?.body]);
		expect(result).toMatchObject({ sent: 1, failed: 0 });
	});

	it("only looks at days that changed since they were confirmed", async () => {
		const events = [
			event("a1@2026-10-20", "2026-10-20T09:00:00.000Z"),
			event("b1@2026-10-21", "2026-10-21T09:00:00.000Z"),
		];
		const held = ["a1@2026-10-20", "b1@2026-10-21"];
		const reconciler = new UsageReconciler(server(held).poster, {
			now: () => NOW,
			paceMs: 0,
		});
		const first = await reconciler.run(events, { recent: true });
		// A new call arrives on the 21st only.
		const more = [
			...events,
			event("b2@2026-10-21", "2026-10-21T09:05:00.000Z"),
		];
		const next = server(held);
		const result = await new UsageReconciler(next.poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(more, { recent: true }, first.confirmed);
		expect(next.requests[0]?.body.events.map((e: any) => e.key)).toEqual([
			"b1@2026-10-21",
			"b2@2026-10-21",
		]);
		expect(result.sent).toBe(1);
	});

	it("does not confirm a day whose calls could not all be sent", async () => {
		const events = [event("c1@2026-10-22", "2026-10-22T10:00:00.000Z")];
		const poster = {
			signedIn: () => true,
			post: async (path: string) => {
				if (path === "/v1/usage/reconcile/keys")
					return { missing: ["c1@2026-10-22"], mismatched: [] };
				throw new Error("offline");
			},
		};
		const result = await new UsageReconciler(poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(events, { recent: true });
		expect(result.failed).toBe(1);
		expect(result.confirmed["2026-10-22"]).toBeUndefined();
	});

	it("tells the server how long a call took, so a time it never got can be filled in", async () => {
		const timed = {
			...event("t1@2026-10-22", "2026-10-22T10:00:00.000Z"),
			latencyMs: 2300,
		};
		const { poster, requests } = server(["t1@2026-10-22"]);
		await new UsageReconciler(poster, { now: () => NOW, paceMs: 0 }).run(
			[timed],
			{ recent: true },
		);
		expect(requests[0]?.body.events[0]).toMatchObject({
			key: "t1@2026-10-22",
			latencyMs: 2300,
		});
	});

	it("sends catch-up events 100 to a request", async () => {
		const events = Array.from({ length: 250 }, (_, i) =>
			event(`c${i}@2026-10-22`, "2026-10-22T10:00:00.000Z"),
		);
		const { poster, requests } = server([]);
		const result = await new UsageReconciler(poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(events, { recent: true });
		const batches = requests.filter((r) => r.path === "/v1/usage/events/batch");
		expect(batches.map((b) => b.body.events.length)).toEqual([100, 100, 50]);
		expect(result.sent).toBe(250);
	});

	it("looks at old history by month, and only when asked for a full pass", async () => {
		const events = [
			event("old1@2026-03", "2026-03-04T10:00:00.000Z"),
			event("old2@2026-03", "2026-03-20T10:00:00.000Z"),
			event("new1@2026-10-24", "2026-10-24T10:00:00.000Z"),
		];
		const recent = server(["new1@2026-10-24"]);
		const recentResult = await new UsageReconciler(recent.poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(events, { recent: true });
		expect(recentResult.sent).toBe(0);
		expect(
			recent.requests.some((r) => r.path === "/v1/usage/events/batch"),
		).toBe(false);
		const full = server(["new1@2026-10-24"]);
		const result = await new UsageReconciler(full.poster, {
			now: () => NOW,
			paceMs: 0,
		}).run(events, { recent: false });
		expect(result).toMatchObject({ checked: 3, differing: 2, sent: 2 });
		expect(Object.keys(result.confirmed).sort()).toEqual([
			"2026-03",
			"2026-10-24",
		]);
	});

	it("does nothing while signed out", async () => {
		const { poster, requests } = server([], { signedIn: false });
		const result = await new UsageReconciler(poster).run(
			[event("x@2026-10-24", "2026-10-24T10:00:00.000Z")],
			{ recent: true },
		);
		expect(result.signedOut).toBe(true);
		expect(requests).toHaveLength(0);
	});

	it("runs at most once a day", () => {
		expect(reconcileDue({}, NOW)).toBe(true);
		expect(
			reconcileDue(
				{
					lastRunAt: "2026-10-25T01:00:00.000Z",
					confirmed: {},
					version: RECONCILE_VERSION,
				},
				NOW,
			),
		).toBe(false);
		// A pass from before days were remembered is due again at once.
		expect(reconcileDue({ lastRunAt: "2026-10-25T01:00:00.000Z" }, NOW)).toBe(
			true,
		);
		expect(reconcileDue({ lastRunAt: "2026-10-24T11:00:00.000Z" }, NOW)).toBe(
			true,
		);
	});

	it("goes through all saved history again when the pricing rules change, not only the last 35 days", () => {
		// A computer that finished its full pass under older rules.
		const before = {
			lastRunAt: "2026-10-25T01:00:00.000Z",
			fullDoneAt: "2026-09-01T00:00:00.000Z",
			confirmed: { "2026-09-01": "1:100:10" },
		};
		expect(needsFullPass(before)).toBe(true);
		// Due at once, though it ran a few hours ago, and in full.
		expect(reconcileDue(before, NOW)).toBe(true);
		// After a full pass under the current rules it is back to recent days only.
		const after = { ...before, version: RECONCILE_VERSION };
		expect(needsFullPass(after)).toBe(false);
		expect(reconcileDue(after, NOW)).toBe(false);
	});
});
