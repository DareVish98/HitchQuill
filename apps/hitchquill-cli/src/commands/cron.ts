import {
	isValidTimezone,
	MIN_INTERVAL_MINUTES,
	parseSchedule,
	type Schedule,
} from "@hitchquill/core/schedule";

/**
 * Turns what a person types for `--cron` into a HitchQuill schedule. HitchQuill's
 * schedules are the ones its menu offers (every so many minutes, daily,
 * weekdays, chosen weekdays, a day of the month), so this accepts a five-field
 * cron line that means one of those, and plain phrases such as "weekdays at
 * 9:30" or "every 2 hours". Anything else is refused with the reason, never
 * guessed at.
 */

const DAY_NAMES: Record<string, number> = {
	sun: 0,
	sunday: 0,
	mon: 1,
	monday: 1,
	tue: 2,
	tues: 2,
	tuesday: 2,
	wed: 3,
	wednesday: 3,
	thu: 4,
	thur: 4,
	thurs: 4,
	thursday: 4,
	fri: 5,
	friday: 5,
	sat: 6,
	saturday: 6,
};

export class ScheduleTextError extends Error {}

export function localTimezone(): string {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return isValidTimezone(zone) ? zone : "UTC";
}

const pad = (value: number) => String(value).padStart(2, "0");

function clock(hour: number, minute: number): string {
	if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59))
		throw new ScheduleTextError("That time of day does not exist.");
	return `${pad(hour)}:${pad(minute)}`;
}

/** "9", "9:30", "9am", "9:30 pm", "21:05" -> "HH:MM". */
export function parseTimeOfDay(text: string): string {
	const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(text.trim());
	if (!match) throw new ScheduleTextError(`"${text}" is not a time of day.`);
	let hour = Number(match[1]);
	const minute = Number(match[2] ?? 0);
	const meridiem = match[3]?.toLowerCase();
	if (meridiem) {
		if (hour < 1 || hour > 12)
			throw new ScheduleTextError("That time of day does not exist.");
		hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
	}
	return clock(hour, minute);
}

function days(text: string): number[] {
	const found = new Set<number>();
	for (const part of text.toLowerCase().split(/[\s,]+|\band\b/)) {
		if (!part) continue;
		const range = /^([a-z]+|\d)-([a-z]+|\d)$/.exec(part);
		const one = (name: string): number => {
			const value = /^\d$/.test(name) ? Number(name) % 7 : DAY_NAMES[name];
			if (value === undefined)
				throw new ScheduleTextError(`"${name}" is not a day of the week.`);
			return value;
		};
		if (range) {
			const from = one(range[1] as string);
			const to = one(range[2] as string);
			for (let day = from; ; day = (day + 1) % 7) {
				found.add(day);
				if (day === to) break;
			}
		} else found.add(one(part));
	}
	return [...found].sort((a, b) => a - b);
}

type Raw = Record<string, unknown>;

function fromCron(fields: string[]): Raw {
	const [minute, hour, dom, month, dow] = fields as [
		string,
		string,
		string,
		string,
		string,
	];
	if (month !== "*")
		throw new ScheduleTextError(
			"HitchQuill schedules cannot pick a month. Use every day, week or month.",
		);
	if (minute.includes("/") || hour.includes("/"))
		throw new ScheduleTextError(
			"Cron step expressions are not supported. Use a fixed time, or an interval phrase such as every 2 hours (measured from creation).",
		);
	if (minute === "*" || hour === "*")
		throw new ScheduleTextError(
			`A task runs at most every ${MIN_INTERVAL_MINUTES} minutes. Use every ${MIN_INTERVAL_MINUTES} minutes or a time of day.`,
		);
	if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour))
		throw new ScheduleTextError(
			"Give one minute and one hour, for example 30 9 * * 1-5.",
		);
	const time = clock(Number(hour), Number(minute));
	if (dom !== "*") {
		if (dow !== "*")
			throw new ScheduleTextError(
				"Pick a day of the month or days of the week, not both.",
			);
		return { kind: "monthly", day: Number(dom), time };
	}
	if (dow === "*") return { kind: "daily", time };
	const picked = days(dow);
	if (picked.join() === "1,2,3,4,5") return { kind: "weekdays", time };
	if (picked.length === 7) return { kind: "daily", time };
	return { kind: "weekly", days: picked, time };
}

function fromPhrase(text: string, now: Date): Raw {
	const phrase = text.trim().toLowerCase().replace(/\s+/g, " ");
	if (phrase === "hourly" || phrase === "every hour")
		return { kind: "interval", everyMinutes: 60, anchor: now.toISOString() };
	const every =
		/^every (?:(\d+) )?(minutes?|mins?|hours?|hrs?)$/.exec(phrase) ??
		/^every (\d+)(m|h)$/.exec(phrase);
	if (every) {
		const count = Number(every[1] ?? 1);
		const hours = /^h/.test(every[2] as string);
		return {
			kind: "interval",
			everyMinutes: count * (hours ? 60 : 1),
			anchor: now.toISOString(),
		};
	}
	const at = (value: string | undefined) =>
		value ? parseTimeOfDay(value) : "09:00";
	let match = /^(?:every day|daily|each day)(?: at (.+))?$/.exec(phrase);
	if (match) return { kind: "daily", time: at(match[1]) };
	match = /^(?:every )?(?:weekdays?|work ?days?)(?: at (.+))?$/.exec(phrase);
	if (match) return { kind: "weekdays", time: at(match[1]) };
	match =
		/^(?:weekly|every week)(?: on (.+?))?(?: at (.+))?$/.exec(phrase) ??
		/^every ((?:[a-z]+day|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)(?:(?:,| and|, and) ?(?:[a-z]+day|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun))*)(?: at (.+))?$/.exec(
			phrase,
		);
	if (match)
		return {
			kind: "weekly",
			days: match[1] ? days(match[1]) : [1],
			time: at(match[2]),
		};
	match =
		/^(?:monthly|every month)(?: on (?:the )?(\d{1,2})(?:st|nd|rd|th)?)?(?: at (.+))?$/.exec(
			phrase,
		);
	if (match)
		return {
			kind: "monthly",
			day: Number(match[1] ?? 1),
			time: at(match[2]),
		};
	throw new ScheduleTextError(
		`Could not read "${text}" as a schedule. Try "weekdays at 9:30", "every 2 hours" or a cron line such as "30 9 * * 1-5".`,
	);
}

/** A schedule from a cron line or a phrase, in `timezone` (default: this computer's). */
export function parseScheduleText(
	text: string,
	options: { timezone?: string; now?: Date } = {},
): Schedule {
	const now = options.now ?? new Date();
	const timezone = options.timezone ?? localTimezone();
	if (!isValidTimezone(timezone))
		throw new ScheduleTextError(`"${timezone}" is not a time zone.`);
	const trimmed = text.trim();
	if (!trimmed) throw new ScheduleTextError("Say when it should run.");
	const fields = trimmed.split(/\s+/);
	const cronLike = (field: string | undefined) =>
		/^[\d*/,-]+$/.test(field ?? "");
	const raw =
		fields.length === 5 && cronLike(fields[0]) && cronLike(fields[1])
			? fromCron(fields)
			: fromPhrase(trimmed, now);
	const parsed = parseSchedule({ ...raw, timezone });
	if (!parsed.ok) throw new ScheduleTextError(parsed.error);
	return parsed.schedule;
}
