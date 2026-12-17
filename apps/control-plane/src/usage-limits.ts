/**
 * Usage limits by edition: the starting limit, the amounts a person may ask
 * for, the line between "approved at once" and "needs approval", the warning
 * levels, and the rules for a request. Pure functions and schemas only; the
 * database lives in usage-store.ts.
 *
 * Money is whole micros (1 USD = 1_000_000) held as bigint.
 */
import { z } from "zod";

export type Edition = "developer" | "business";
export const EDITIONS: readonly Edition[] = ["developer", "business"];

const USD = 1_000_000n;

export type EditionLimits = {
	/** False means unlimited usage for everyone in the edition. */
	enabled: boolean;
	/** The monthly limit for a person with no limit of their own. */
	startingLimitMicros: bigint;
	/** The only amounts a person may ask for, ascending. */
	requestAmountsMicros: bigint[];
	/** A request whose new limit is at most this is approved at once. */
	autoApproveMaxLimitMicros: bigint;
	/** Requests open once a person has used this percent of their limit. */
	minRequestPercent: number;
	timezone: string;
};

export type SharedLimits = {
	/** Null turns that warning off. */
	firstWarningPercent: number | null;
	secondWarningPercent: number | null;
	showRequestAction: boolean;
};

/** The at-limit banner. Always on. */
export const AT_LIMIT_PERCENT = 100;

/**
 * Built-in defaults, used until an admin saves settings. Limits start on;
 * `HITCHQUILL_USAGE_LIMITS_DEFAULT_ENABLED=false` ships them switched off so a
 * deploy does not cap anyone before an admin has reviewed the numbers.
 */
export function defaultEditionLimits(
	edition: Edition,
	env: NodeJS.ProcessEnv = process.env,
): EditionLimits {
	const enabled = env.HITCHQUILL_USAGE_LIMITS_DEFAULT_ENABLED !== "false";
	return edition === "business"
		? {
				enabled,
				startingLimitMicros: 200n * USD,
				requestAmountsMicros: [50n * USD, 100n * USD, 200n * USD],
				autoApproveMaxLimitMicros: 500n * USD,
				minRequestPercent: 40,
				timezone: "UTC",
			}
		: {
				enabled,
				startingLimitMicros: 400n * USD,
				requestAmountsMicros: [100n * USD, 200n * USD, 400n * USD],
				autoApproveMaxLimitMicros: 800n * USD,
				minRequestPercent: 40,
				timezone: "UTC",
			};
}

export const DEFAULT_SHARED_LIMITS: SharedLimits = {
	firstWarningPercent: 85,
	secondWarningPercent: 95,
	showRequestAction: true,
};

/** Whole-number percent of the limit used, rounded down. Over the limit reads
 * as more than 100, so callers can treat >= 100 as "at the limit". */
export function percentUsed(usedMicros: bigint, limitMicros: bigint): number {
	if (limitMicros <= 0n) return usedMicros > 0n ? 100 : 0;
	if (usedMicros <= 0n) return 0;
	return Number((usedMicros * 100n) / limitMicros);
}

export type RequestRefusal =
	| { code: "limits_off" }
	| { code: "amount_not_offered" }
	| {
			code: "usage_too_low";
			usedPercent: number;
			minPercent: number;
			remainingMicros: bigint;
	  };

export type RequestDecision =
	| { ok: false; refusal: RequestRefusal }
	| { ok: true; instant: boolean; newLimitMicros: bigint };

/**
 * The rules for a request, in order: limits on, an offered amount, enough used
 * already, then whether the new limit is within the auto-approve line.
 */
export function decideRequest(
	settings: EditionLimits,
	state: { limitMicros: bigint; usedMicros: bigint },
	amountMicros: bigint,
): RequestDecision {
	if (!settings.enabled) return { ok: false, refusal: { code: "limits_off" } };
	if (!settings.requestAmountsMicros.includes(amountMicros))
		return { ok: false, refusal: { code: "amount_not_offered" } };
	// used < min% of limit, kept in integers: used*100 < min*limit.
	if (
		state.usedMicros * 100n <
		BigInt(settings.minRequestPercent) * state.limitMicros
	)
		return {
			ok: false,
			refusal: {
				code: "usage_too_low",
				usedPercent: percentUsed(state.usedMicros, state.limitMicros),
				minPercent: settings.minRequestPercent,
				remainingMicros:
					state.limitMicros > state.usedMicros
						? state.limitMicros - state.usedMicros
						: 0n,
			},
		};
	const newLimitMicros = state.limitMicros + amountMicros;
	return {
		ok: true,
		instant: newLimitMicros <= settings.autoApproveMaxLimitMicros,
		newLimitMicros,
	};
}

/** What each offered amount would do to a person's limit right now. */
export function offeredAmounts(
	settings: EditionLimits,
	limitMicros: bigint,
): { amountMicros: bigint; newLimitMicros: bigint; instant: boolean }[] {
	return settings.requestAmountsMicros.map((amountMicros) => {
		const newLimitMicros = limitMicros + amountMicros;
		return {
			amountMicros,
			newLimitMicros,
			instant: newLimitMicros <= settings.autoApproveMaxLimitMicros,
		};
	});
}

/** The warning levels in force, ascending, always ending with at-limit. */
export function warningLevels(shared: SharedLimits): number[] {
	return [
		...(shared.firstWarningPercent === null
			? []
			: [shared.firstWarningPercent]),
		...(shared.secondWarningPercent === null
			? []
			: [shared.secondWarningPercent]),
		AT_LIMIT_PERCENT,
	];
}

/** The highest level the person has reached, or null below the first. */
export function currentLevel(percent: number, levels: number[]): number | null {
	let reached: number | null = null;
	for (const level of levels) if (percent >= level) reached = level;
	return reached;
}

// ---- admin input ----------------------------------------------------------

const wholeMicros = z
	.string()
	.regex(/^[1-9]\d*$/, "must be a whole number of micros");

function validTimezone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en-CA", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

export const EditionLimitsInput = z
	.object({
		enabled: z.boolean(),
		startingLimitMicros: wholeMicros,
		requestAmountsMicros: z.array(wholeMicros).min(1).max(6),
		autoApproveMaxLimitMicros: z.string().regex(/^\d+$/),
		minRequestPercent: z.number().int().min(0).max(99),
		timezone: z
			.string()
			.min(1)
			.refine(validTimezone, "unknown time zone")
			.default("UTC"),
		expectedVersion: z.number().int().min(0).optional(),
	})
	.strict()
	.superRefine((value, context) => {
		const amounts = value.requestAmountsMicros.map((amount) => BigInt(amount));
		for (let index = 1; index < amounts.length; index++)
			if ((amounts[index] as bigint) <= (amounts[index - 1] as bigint))
				context.addIssue({
					code: "custom",
					path: ["requestAmountsMicros"],
					message: "amounts must be ascending and distinct",
				});
	});

export const SharedLimitsInput = z
	.object({
		firstWarningPercent: z.number().int().min(50).max(94).nullable(),
		secondWarningPercent: z.number().int().min(51).max(99).nullable(),
		showRequestAction: z.boolean(),
		expectedVersion: z.number().int().min(0).optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (
			value.firstWarningPercent !== null &&
			value.secondWarningPercent !== null &&
			value.firstWarningPercent >= value.secondWarningPercent
		)
			context.addIssue({
				code: "custom",
				path: ["secondWarningPercent"],
				message: "the second warning must be above the first",
			});
	});

export const UsageLimitsInput = z
	.object({
		developer: EditionLimitsInput.optional(),
		business: EditionLimitsInput.optional(),
		shared: SharedLimitsInput.optional(),
	})
	.strict()
	.refine(
		(value) => Boolean(value.developer || value.business || value.shared),
		"nothing to change",
	);
export type UsageLimitsInput = z.infer<typeof UsageLimitsInput>;

/** A person's request for more usage. The amount must be one the edition offers. */
export const UsageRequestInput = z
	.object({
		idempotencyKey: z.string().min(1).max(200),
		amountMicros: wholeMicros,
		reason: z.string().trim().min(3).max(2_000),
	})
	.strict();
export type UsageRequestInput = z.infer<typeof UsageRequestInput>;

// ---- rows -----------------------------------------------------------------

export function editionLimitsFromRow(row: {
	enabled: boolean;
	starting_limit_micros: string | bigint;
	request_amounts_micros: (string | bigint)[];
	auto_approve_max_limit_micros: string | bigint;
	min_request_percent: number;
	timezone: string;
}): EditionLimits {
	return {
		enabled: row.enabled,
		startingLimitMicros: BigInt(row.starting_limit_micros),
		requestAmountsMicros: row.request_amounts_micros
			.map((amount) => BigInt(amount))
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
		autoApproveMaxLimitMicros: BigInt(row.auto_approve_max_limit_micros),
		minRequestPercent: row.min_request_percent,
		timezone: row.timezone,
	};
}

/** JSON-safe form of the settings (bigint becomes a string). */
export function serializeEditionLimits(limits: EditionLimits): {
	enabled: boolean;
	startingLimitMicros: string;
	requestAmountsMicros: string[];
	autoApproveMaxLimitMicros: string;
	minRequestPercent: number;
	timezone: string;
} {
	return {
		enabled: limits.enabled,
		startingLimitMicros: limits.startingLimitMicros.toString(),
		requestAmountsMicros: limits.requestAmountsMicros.map(String),
		autoApproveMaxLimitMicros: limits.autoApproveMaxLimitMicros.toString(),
		minRequestPercent: limits.minRequestPercent,
		timezone: limits.timezone,
	};
}
