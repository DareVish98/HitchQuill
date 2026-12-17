/**
 * When a scheduled task runs, in plain terms a person can pick from a menu:
 * every so many minutes, daily, on weekdays, on chosen days of the week, or on a
 * day of the month. Times are wall-clock times in a named time zone, so "9:00"
 * stays 9:00 across daylight-saving changes. The app and the server share this,
 * so a task fires at the same moments wherever it is worked out.
 */

export type ScheduleRule =
	| {
			kind: "interval";
			/** Minutes between runs, from `anchor`. At least MIN_INTERVAL_MINUTES. */
			everyMinutes: number;
			/** The moment the count starts from (ISO), normally when it was made. */
			anchor: string;
			/** Only the runs that fall inside these hours (and on weekdays, if
			 * set); the rest are skipped, so the count keeps its rhythm. */
			window?: RunWindow;
	  }
	| { kind: "daily"; time: string }
	| { kind: "weekdays"; time: string }
	| {
			kind: "weekly";
			/** 0 is Sunday, 6 is Saturday. */
			days: number[];
			time: string;
	  }
	| {
			kind: "monthly";
			/** 1 to 31; a month without that day runs on its last day. */
			day: number;
			time: string;
	  };

/** Hours of the day, in the schedule's time zone, that an interval runs in.
 * `from` is included and `to` is not; a `to` before `from` runs overnight. */
export interface RunWindow {
	from: string;
	to: string;
	/** Monday to Friday only. */
	weekdays?: boolean;
}

export type Schedule = ScheduleRule & {
	/** An IANA zone such as "Europe/London". */
	timezone: string;
};

/** A task never runs more often than this: a loop of model calls every few
 * minutes is a runaway, not a schedule. */
export const MIN_INTERVAL_MINUTES = 15;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WEEKDAY_NAMES = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];

export function isValidTimezone(zone: unknown): zone is string {
	if (typeof zone !== "string" || !zone) return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

/** A schedule checked and tidied, or the reason it cannot be used. */
export function parseSchedule(
	input: unknown,
): { ok: true; schedule: Schedule } | { ok: false; error: string } {
	if (typeof input !== "object" || input === null)
		return { ok: false, error: "A schedule is needed." };
	const raw = input as Record<string, unknown>;
	if (!isValidTimezone(raw.timezone))
		return { ok: false, error: "The time zone is not one HitchQuill knows." };
	const timezone = raw.timezone;
	const time = (): string | undefined =>
		typeof raw.time === "string" && TIME.test(raw.time) ? raw.time : undefined;
	switch (raw.kind) {
		case "interval": {
			const every = Number(raw.everyMinutes);
			if (!Number.isInteger(every) || every < MIN_INTERVAL_MINUTES)
				return {
					ok: false,
					error: `A task can run at most every ${MIN_INTERVAL_MINUTES} minutes.`,
				};
			if (every > 60 * 24 * 31)
				return { ok: false, error: "Every month is the longest interval." };
			const anchor = new Date(String(raw.anchor));
			if (Number.isNaN(anchor.getTime()))
				return { ok: false, error: "The schedule has no start time." };
			let window: RunWindow | undefined;
			if (raw.window !== undefined && raw.window !== null) {
				const w = raw.window as Record<string, unknown>;
				const from =
					typeof w.from === "string" && TIME.test(w.from) ? w.from : "";
				const to = typeof w.to === "string" && TIME.test(w.to) ? w.to : "";
				if (!from || !to)
					return { ok: false, error: "The hours must look like 09:00." };
				if (from === to)
					return {
						ok: false,
						error: "The hours must not start and end together.",
					};
				window = {
					from,
					to,
					...(w.weekdays === true ? { weekdays: true } : {}),
				};
			}
			const schedule: Schedule = {
				kind: "interval",
				everyMinutes: every,
				anchor: anchor.toISOString(),
				...(window ? { window } : {}),
				timezone,
			};
			if (window) {
				try {
					nextRun(schedule, anchor);
				} catch {
					return {
						ok: false,
						error:
							"At that interval it never lands inside those hours. Pick a shorter interval or wider hours.",
					};
				}
			}
			return { ok: true, schedule };
		}
		case "daily":
		case "weekdays": {
			const at = time();
			if (!at) return { ok: false, error: "The time must look like 09:30." };
			return { ok: true, schedule: { kind: raw.kind, time: at, timezone } };
		}
		case "weekly": {
			const at = time();
			if (!at) return { ok: false, error: "The time must look like 09:30." };
			const days = Array.isArray(raw.days)
				? [...new Set(raw.days.map(Number))].sort((a, b) => a - b)
				: [];
			if (
				days.length === 0 ||
				days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
			)
				return { ok: false, error: "Pick at least one day of the week." };
			return {
				ok: true,
				schedule: { kind: "weekly", days, time: at, timezone },
			};
		}
		case "monthly": {
			const at = time();
			if (!at) return { ok: false, error: "The time must look like 09:30." };
			const day = Number(raw.day);
			if (!Number.isInteger(day) || day < 1 || day > 31)
				return { ok: false, error: "The day of the month is 1 to 31." };
			return {
				ok: true,
				schedule: { kind: "monthly", day, time: at, timezone },
			};
		}
		default:
			return { ok: false, error: "That kind of schedule is not available." };
	}
}

// ---- Wall-clock time in a zone ---------------------------------------------

type Zoned = {
	year: number;
	month: number; // 1-12
	day: number;
	hour: number;
	minute: number;
	weekday: number; // 0 = Sunday
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
	let found = formatters.get(zone);
	if (!found) {
		found = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			weekday: "short",
		});
		formatters.set(zone, found);
	}
	return found;
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The wall-clock reading in `zone` at the instant `at`. */
export function zonedParts(at: Date, zone: string): Zoned {
	const parts: Record<string, string> = {};
	for (const part of formatter(zone).formatToParts(at))
		parts[part.type] = part.value;
	return {
		year: Number(parts.year),
		month: Number(parts.month),
		day: Number(parts.day),
		hour: Number(parts.hour) % 24,
		minute: Number(parts.minute),
		weekday: WEEKDAY_SHORT.indexOf(parts.weekday ?? ""),
	};
}

/** How far `zone` is ahead of UTC at `at`, in milliseconds. */
function offsetAt(at: Date, zone: string): number {
	const p = zonedParts(at, zone);
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
	// `at` has seconds; the zoned reading does not.
	return asUtc - (at.getTime() - (at.getTime() % MINUTE));
}

/**
 * The instant at which `zone`'s clock reads the given date and time. A time the
 * clock skips (the hour lost when daylight saving starts) moves forward by the
 * length of the gap, as cron does; a time it repeats (when it ends) runs the
 * first time round.
 */
export function zonedToInstant(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	zone: string,
): Date {
	const wall = Date.UTC(year, month - 1, day, hour, minute);
	// The zone's offset a day before and a day after: the two it could be on
	// this date, which differ only when the clocks change that day.
	const before = offsetAt(new Date(wall - DAY), zone);
	const after = offsetAt(new Date(wall + DAY), zone);
	const reads = (instant: number) => {
		const p = zonedParts(new Date(instant), zone);
		return (
			p.year === year &&
			p.month === month &&
			p.day === day &&
			p.hour === hour &&
			p.minute === minute
		);
	};
	const candidates = [wall - before, wall - after].filter(reads);
	// Repeated time: the first time round. Skipped time: the offset from before
	// the change, which lands the run an hour (the gap) later on the clock.
	return new Date(
		candidates.length > 0 ? Math.min(...candidates) : wall - before,
	);
}

const daysInMonth = (year: number, month: number): number =>
	new Date(Date.UTC(year, month, 0)).getUTCDate();

function splitTime(time: string): [number, number] {
	return [Number(time.slice(0, 2)), Number(time.slice(3, 5))];
}

/** Whether the rule runs on the local calendar day. */
function runsOn(
	rule: Exclude<ScheduleRule, { kind: "interval" }>,
	year: number,
	month: number,
	day: number,
	weekday: number,
): boolean {
	switch (rule.kind) {
		case "daily":
			return true;
		case "weekdays":
			return weekday >= 1 && weekday <= 5;
		case "weekly":
			return rule.days.includes(weekday);
		case "monthly":
			return day === Math.min(rule.day, daysInMonth(year, month));
	}
}

/** Calendar day `offset` days after the one `at` falls on in `zone`. */
function dayAfter(
	at: Date,
	zone: string,
	offset: number,
): { year: number; month: number; day: number; weekday: number } {
	const p = zonedParts(at, zone);
	const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
	return {
		year: shifted.getUTCFullYear(),
		month: shifted.getUTCMonth() + 1,
		day: shifted.getUTCDate(),
		weekday: shifted.getUTCDay(),
	};
}

const SEARCH_DAYS = 400;

/** Interval slots looked through for one inside its hours: a year of
 * 15-minute slots. */
const WINDOW_SEARCH = (366 * DAY) / (15 * MINUTE);

/** Whether `at` falls inside the window's hours (and days) in `zone`. */
export function inWindow(at: Date, window: RunWindow, zone: string): boolean {
	const p = zonedParts(at, zone);
	if (window.weekdays && (p.weekday === 0 || p.weekday === 6)) return false;
	const minutes = p.hour * 60 + p.minute;
	const [fh, fm] = splitTime(window.from);
	const [th, tm] = splitTime(window.to);
	const from = fh * 60 + fm;
	const to = th * 60 + tm;
	return from < to
		? minutes >= from && minutes < to
		: minutes >= from || minutes < to;
}

/** The first run strictly after `after`. */
export function nextRun(schedule: Schedule, after: Date): Date {
	if (schedule.kind === "interval") {
		const anchor = new Date(schedule.anchor).getTime();
		const step = schedule.everyMinutes * MINUTE;
		let n =
			after.getTime() < anchor
				? 0
				: Math.floor((after.getTime() - anchor) / step) + 1;
		if (!schedule.window) return new Date(anchor + n * step);
		for (let guard = 0; guard < WINDOW_SEARCH; guard++, n++) {
			const slot = new Date(anchor + n * step);
			if (inWindow(slot, schedule.window, schedule.timezone)) return slot;
		}
		throw new Error("The schedule has no run within a year.");
	}
	const [hour, minute] = splitTime(schedule.time);
	for (let offset = 0; offset <= SEARCH_DAYS; offset++) {
		const d = dayAfter(after, schedule.timezone, offset);
		if (!runsOn(schedule, d.year, d.month, d.day, d.weekday)) continue;
		const slot = zonedToInstant(
			d.year,
			d.month,
			d.day,
			hour,
			minute,
			schedule.timezone,
		);
		if (slot.getTime() > after.getTime()) return slot;
	}
	throw new Error("The schedule has no run within a year.");
}

/** The latest run at or before `at`, or undefined if there is none since `since`. */
export function previousRun(
	schedule: Schedule,
	at: Date,
	since: Date,
): Date | undefined {
	if (schedule.kind === "interval") {
		const anchor = new Date(schedule.anchor).getTime();
		const step = schedule.everyMinutes * MINUTE;
		if (at.getTime() < anchor) return undefined;
		let n = Math.floor((at.getTime() - anchor) / step);
		for (let guard = 0; guard < WINDOW_SEARCH && n >= 0; guard++, n--) {
			const slot = anchor + n * step;
			if (slot <= since.getTime()) return undefined;
			if (
				!schedule.window ||
				inWindow(new Date(slot), schedule.window, schedule.timezone)
			)
				return new Date(slot);
		}
		return undefined;
	}
	const [hour, minute] = splitTime(schedule.time);
	for (let offset = 0; offset >= -SEARCH_DAYS; offset--) {
		const d = dayAfter(at, schedule.timezone, offset);
		if (!runsOn(schedule, d.year, d.month, d.day, d.weekday)) continue;
		const slot = zonedToInstant(
			d.year,
			d.month,
			d.day,
			hour,
			minute,
			schedule.timezone,
		);
		if (slot.getTime() <= at.getTime())
			return slot.getTime() > since.getTime() ? slot : undefined;
		if (at.getTime() - slot.getTime() > DAY * (SEARCH_DAYS + 1)) break;
	}
	return undefined;
}

/** How long after its moment a missed run is still worth starting. */
export const CATCH_UP_MS = 24 * 60 * MINUTE;

export type DueRun = {
	/** The moment the run was meant for. */
	slot: Date;
	/** True when the app was not running at that moment and is catching up. */
	late: boolean;
	/** Earlier runs between the last handled moment and this one, passed over. */
	skipped: number;
	/** True when this run is itself too old to start: record it as skipped. */
	expired: boolean;
};

/**
 * Which run is due now, given that everything up to `handledThrough` has been
 * dealt with (started or deliberately skipped). At most one run is returned:
 * after a long absence the latest missed run starts, not one for every missed
 * moment. A missed run older than the catch-up window comes back `expired`: it
 * is recorded as skipped, not started.
 */
export function dueRun(
	schedule: Schedule,
	handledThrough: Date,
	now: Date,
	catchUpMs: number = CATCH_UP_MS,
): DueRun | undefined {
	const latest = previousRun(schedule, now, handledThrough);
	if (!latest) return undefined;
	const lateBy = now.getTime() - latest.getTime();
	// Within a minute and a half of its moment it is on time, not late.
	const late = lateBy > 90_000;
	let skipped = 0;
	// Count the runs between the last handled moment and this one.
	let cursor = handledThrough;
	for (let guard = 0; guard < 1000; guard++) {
		const next = nextRun(schedule, cursor);
		if (next.getTime() >= latest.getTime()) break;
		skipped++;
		cursor = next;
	}
	return { slot: latest, late, skipped, expired: lateBy > catchUpMs };
}

// ---- In words ---------------------------------------------------------------

function clock12(time: string): string {
	const [hour, minute] = splitTime(time);
	const suffix = hour >= 12 ? "PM" : "AM";
	const h = hour % 12 === 0 ? 12 : hour % 12;
	return `${h}:${String(minute).padStart(2, "0")} ${suffix}`;
}

const ordinal = (n: number): string => {
	const rest = n % 100;
	if (rest >= 11 && rest <= 13) return `${n}th`;
	return `${n}${["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10] ?? "th"}`;
};

/** The schedule as a sentence: "Every weekday at 9:00 AM". */
export function describeSchedule(schedule: Schedule): string {
	switch (schedule.kind) {
		case "interval": {
			const m = schedule.everyMinutes;
			if (m % (60 * 24) === 0)
				return m === 60 * 24 ? "Every day" : `Every ${m / (60 * 24)} days`;
			const every =
				m % 60 === 0
					? m === 60
						? "Every hour"
						: `Every ${m / 60} hours`
					: `Every ${m} minutes`;
			const w = schedule.window;
			if (!w) return every;
			return `${every}${w.weekdays ? " on weekdays" : ""}, ${clock12(w.from)} to ${clock12(w.to)}`;
		}
		case "daily":
			return `Every day at ${clock12(schedule.time)}`;
		case "weekdays":
			return `Every weekday at ${clock12(schedule.time)}`;
		case "weekly": {
			const names = schedule.days.map((day) => WEEKDAY_NAMES[day]);
			const list =
				names.length > 1
					? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
					: (names[0] ?? "");
			return `Every ${list} at ${clock12(schedule.time)}`;
		}
		case "monthly":
			return `On the ${ordinal(schedule.day)} of each month at ${clock12(schedule.time)}`;
	}
}
