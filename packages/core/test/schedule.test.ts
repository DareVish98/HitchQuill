import { describe, expect, it } from "vitest";
import {
	describeSchedule,
	dueRun,
	nextRun,
	parseSchedule,
	previousRun,
	type Schedule,
} from "../src/schedule.js";

const at = (iso: string) => new Date(iso);
const utc = (rule: Record<string, unknown>): Schedule =>
	({ timezone: "UTC", ...rule }) as Schedule;

describe("working out the next run", () => {
	it("repeats every so many minutes from when the task was made", () => {
		const every30 = utc({
			kind: "interval",
			everyMinutes: 30,
			anchor: "2026-11-23T12:00:00Z",
		});
		expect(nextRun(every30, at("2026-11-23T12:10:00Z")).toISOString()).toBe(
			"2026-11-23T12:30:00.000Z",
		);
		// Exactly on a run, the next one is the following one.
		expect(nextRun(every30, at("2026-11-23T12:30:00Z")).toISOString()).toBe(
			"2026-11-23T13:00:00.000Z",
		);
		// Before it was made, the first run is the anchor itself.
		expect(nextRun(every30, at("2026-11-23T11:00:00Z")).toISOString()).toBe(
			"2026-11-23T12:00:00.000Z",
		);
	});

	it("keeps a wall-clock time across daylight saving", () => {
		const nineLondon: Schedule = {
			kind: "daily",
			time: "09:00",
			timezone: "Europe/London",
		};
		// In winter London is on UTC; in summer an hour ahead.
		expect(nextRun(nineLondon, at("2026-01-10T12:00:00Z")).toISOString()).toBe(
			"2026-01-11T09:00:00.000Z",
		);
		expect(nextRun(nineLondon, at("2026-07-10T12:00:00Z")).toISOString()).toBe(
			"2026-07-11T08:00:00.000Z",
		);
	});

	it("moves a time the clock skips forward by the gap, and runs a repeated time once", () => {
		const early: Schedule = {
			kind: "daily",
			time: "01:30",
			timezone: "Europe/London",
		};
		// Clocks go forward at 01:00 on 29 March 2026: 01:30 does not exist, so
		// the run moves on by the hour that was lost (02:30 local).
		expect(nextRun(early, at("2026-03-28T12:00:00Z")).toISOString()).toBe(
			"2026-03-29T01:30:00.000Z",
		);
		// Clocks go back on 25 October: 01:30 happens twice; the first counts.
		expect(nextRun(early, at("2026-10-24T12:00:00Z")).toISOString()).toBe(
			"2026-10-25T00:30:00.000Z",
		);
		expect(nextRun(early, at("2026-10-25T00:30:00Z")).toISOString()).toBe(
			"2026-10-26T01:30:00.000Z",
		);
	});

	it("skips weekends on weekdays, using the zone's own calendar", () => {
		const weekdays: Schedule = {
			kind: "weekdays",
			time: "09:00",
			timezone: "America/New_York",
		};
		// Friday 20 November, after 9am in New York: the next run is Monday.
		expect(nextRun(weekdays, at("2026-11-20T15:00:00Z")).toISOString()).toBe(
			"2026-11-23T14:00:00.000Z",
		);
		// 02:00 UTC on Saturday is still Friday evening in New York.
		expect(nextRun(weekdays, at("2026-11-21T02:00:00Z")).toISOString()).toBe(
			"2026-11-23T14:00:00.000Z",
		);
	});

	it("runs on chosen days of the week and on a day of the month", () => {
		const monWed = utc({ kind: "weekly", days: [1, 3], time: "09:30" });
		// 23 November 2026 is a Monday.
		expect(nextRun(monWed, at("2026-11-23T10:00:00Z")).toISOString()).toBe(
			"2026-11-25T09:30:00.000Z",
		);
		const last = utc({ kind: "monthly", day: 31, time: "09:00" });
		// February has no 31st: it runs on the 28th.
		expect(nextRun(last, at("2026-02-01T00:00:00Z")).toISOString()).toBe(
			"2026-02-28T09:00:00.000Z",
		);
		expect(nextRun(last, at("2026-03-01T00:00:00Z")).toISOString()).toBe(
			"2026-03-31T09:00:00.000Z",
		);
	});
});

describe("which run is due", () => {
	const daily = utc({ kind: "daily", time: "09:00" });

	it("is on time within a minute or so of the moment, and late after that", () => {
		const onTime = dueRun(
			daily,
			at("2026-11-22T09:00:00Z"),
			at("2026-11-23T09:00:30Z"),
		);
		expect(onTime?.slot.toISOString()).toBe("2026-11-23T09:00:00.000Z");
		expect(onTime).toMatchObject({ late: false, skipped: 0, expired: false });
		expect(
			dueRun(daily, at("2026-11-22T09:00:00Z"), at("2026-11-23T08:59:00Z")),
		).toBeUndefined();
	});

	it("after an absence starts only the latest missed run, and counts the rest", () => {
		const due = dueRun(
			daily,
			at("2026-11-20T09:00:00Z"),
			at("2026-11-23T20:00:00Z"),
		);
		expect(due?.slot.toISOString()).toBe("2026-11-23T09:00:00.000Z");
		expect(due).toMatchObject({ late: true, skipped: 2, expired: false });
	});

	it("passes over a missed run that is too old to be worth starting", () => {
		const monday = utc({ kind: "weekly", days: [1], time: "09:00" });
		const due = dueRun(
			monday,
			at("2026-11-16T09:00:00Z"),
			at("2026-11-25T10:00:00Z"),
		);
		expect(due?.slot.toISOString()).toBe("2026-11-23T09:00:00.000Z");
		expect(due?.expired).toBe(true);
	});

	it("finds nothing once everything up to now has been handled", () => {
		expect(
			previousRun(
				daily,
				at("2026-11-23T12:00:00Z"),
				at("2026-11-23T09:00:00Z"),
			),
		).toBeUndefined();
	});
});

describe("checking a schedule", () => {
	it("accepts a good schedule and tidies it", () => {
		const parsed = parseSchedule({
			kind: "weekly",
			days: [3, 1, 3],
			time: "09:30",
			timezone: "Europe/London",
		});
		expect(parsed).toEqual({
			ok: true,
			schedule: {
				kind: "weekly",
				days: [1, 3],
				time: "09:30",
				timezone: "Europe/London",
			},
		});
	});

	it("refuses a runaway interval, a bad time, an unknown zone and no days", () => {
		const bad = (rule: Record<string, unknown>) => {
			const parsed = parseSchedule({ timezone: "UTC", ...rule });
			return parsed.ok ? "ok" : parsed.error;
		};
		expect(
			bad({
				kind: "interval",
				everyMinutes: 5,
				anchor: "2026-11-23T00:00:00Z",
			}),
		).toMatch(/at most every 15 minutes/);
		expect(bad({ kind: "daily", time: "9am" })).toMatch(/09:30/);
		expect(bad({ kind: "weekly", days: [], time: "09:00" })).toMatch(/day/);
		expect(
			bad({ kind: "daily", time: "09:00", timezone: "Mars/Base" }),
		).toMatch(/time zone/);
		expect(bad({ kind: "yearly", time: "09:00" })).toMatch(/not available/);
	});

	it("says a schedule in words", () => {
		expect(describeSchedule(utc({ kind: "weekdays", time: "09:00" }))).toBe(
			"Every weekday at 9:00 AM",
		);
		expect(
			describeSchedule(utc({ kind: "weekly", days: [1, 3, 5], time: "17:30" })),
		).toBe("Every Monday, Wednesday and Friday at 5:30 PM");
		expect(
			describeSchedule(utc({ kind: "monthly", day: 22, time: "00:00" })),
		).toBe("On the 22nd of each month at 12:00 AM");
		expect(
			describeSchedule(
				utc({
					kind: "interval",
					everyMinutes: 120,
					anchor: "2026-11-23T00:00:00Z",
				}),
			),
		).toBe("Every 2 hours");
	});
});

describe("an interval limited to certain hours", () => {
	// 2026-12-04 is a Friday; London is on UTC in December.
	const london = (window: Record<string, unknown>) =>
		parseSchedule({
			kind: "interval",
			everyMinutes: 30,
			anchor: "2026-12-04T08:00:00Z",
			window,
			timezone: "Europe/London",
		});

	it("runs only inside the hours, and on weekdays when asked", () => {
		const parsed = london({ from: "09:00", to: "18:00", weekdays: true });
		if (!parsed.ok) throw new Error(parsed.error);
		const s = parsed.schedule;
		expect(nextRun(s, at("2026-12-04T07:10:00Z")).toISOString()).toBe(
			"2026-12-04T09:00:00.000Z",
		);
		expect(nextRun(s, at("2026-12-04T12:10:00Z")).toISOString()).toBe(
			"2026-12-04T12:30:00.000Z",
		);
		// 18:00 is the end, not a run; the weekend is skipped.
		expect(nextRun(s, at("2026-12-04T17:30:00Z")).toISOString()).toBe(
			"2026-12-07T09:00:00.000Z",
		);
		expect(
			previousRun(
				s,
				at("2026-12-05T10:00:00Z"),
				at("2026-12-01T00:00:00Z"),
			)?.toISOString(),
		).toBe("2026-12-04T17:30:00.000Z");
		expect(describeSchedule(s)).toBe(
			"Every 30 minutes on weekdays, 9:00 AM to 6:00 PM",
		);
	});

	it("runs overnight when the hours wrap past midnight", () => {
		const parsed = london({ from: "22:00", to: "02:00" });
		if (!parsed.ok) throw new Error(parsed.error);
		expect(
			nextRun(parsed.schedule, at("2026-12-04T02:10:00Z")).toISOString(),
		).toBe("2026-12-04T22:00:00.000Z");
		expect(
			nextRun(parsed.schedule, at("2026-12-04T23:40:00Z")).toISOString(),
		).toBe("2026-12-05T00:00:00.000Z");
	});

	it("refuses hours it can never run in, and bad times", () => {
		expect(london({ from: "9", to: "18:00" })).toMatchObject({ ok: false });
		expect(london({ from: "09:00", to: "09:00" })).toMatchObject({
			ok: false,
		});
		const never = parseSchedule({
			kind: "interval",
			everyMinutes: 24 * 60,
			anchor: "2026-12-04T20:00:00Z",
			window: { from: "09:00", to: "18:00" },
			timezone: "UTC",
		});
		expect(never).toMatchObject({ ok: false });
		if (!never.ok) expect(never.error).toMatch(/never lands inside/);
	});
});
