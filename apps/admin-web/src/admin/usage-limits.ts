/**
 * The admin's usage-limit settings, as the Budgets page edits them. Plain data
 * and pure functions: the form works in dollars, the control plane in micros
 * (1 USD = 1,000,000). The server validates again; this only keeps people from
 * sending something it will refuse, and says so in words.
 */

export type Edition = "developer" | "business";
export const EDITION_LABEL: Record<Edition, string> = {
	developer: "Developer",
	business: "Business",
};

export type EditionSettings = {
	enabled: boolean;
	startingLimitMicros: string;
	requestAmountsMicros: string[];
	autoApproveMaxLimitMicros: string;
	minRequestPercent: number;
	timezone: string;
	version: number;
};

export type SharedSettings = {
	firstWarningPercent: number | null;
	secondWarningPercent: number | null;
	showRequestAction: boolean;
	version: number;
};

export type UsageLimitsDoc = {
	developer: EditionSettings;
	business: EditionSettings;
	shared: SharedSettings;
};

/** What the edition form holds while it is being edited (everything as text). */
export type EditionForm = {
	enabled: boolean;
	startingLimit: string;
	ceiling: string;
	amounts: string[];
	minPercent: string;
};

const MICROS = 1_000_000n;

/** "400" or "42.50" for display and editing; whole dollars have no decimals. */
export function microsToDollars(micros: string): string {
	let value: bigint;
	try {
		value = BigInt(micros);
	} catch {
		return "";
	}
	const whole = value / MICROS;
	const cents = (value % MICROS) / 10_000n;
	return cents === 0n
		? whole.toString()
		: `${whole}.${cents.toString().padStart(2, "0")}`;
}

/** Dollars typed by a person ("400", "$1,200", "42.5") to micros, or undefined. */
export function dollarsToMicros(text: string): string | undefined {
	const cleaned = text.trim().replace(/^\$/, "").replaceAll(",", "");
	const match = cleaned.match(/^(\d+)(?:\.(\d{1,2}))?$/);
	if (!match) return undefined;
	const whole = BigInt(match[1] as string);
	const cents = BigInt((match[2] ?? "").padEnd(2, "0") || "0");
	return (whole * MICROS + cents * 10_000n).toString();
}

export function toForm(settings: EditionSettings): EditionForm {
	return {
		enabled: settings.enabled,
		startingLimit: microsToDollars(settings.startingLimitMicros),
		ceiling: microsToDollars(settings.autoApproveMaxLimitMicros),
		amounts: settings.requestAmountsMicros.map(microsToDollars),
		minPercent: String(settings.minRequestPercent),
	};
}

export type EditionPayload = {
	enabled: boolean;
	startingLimitMicros: string;
	requestAmountsMicros: string[];
	autoApproveMaxLimitMicros: string;
	minRequestPercent: number;
	timezone: string;
	expectedVersion: number;
};

export type FormCheck = {
	errors: Partial<
		Record<"startingLimit" | "ceiling" | "amounts" | "minPercent", string>
	>;
	/** Allowed, but probably not what the admin meant. */
	warnings: string[];
	/** Present only when there are no errors. */
	payload?: EditionPayload;
};

export const MAX_AMOUNTS = 6;

/** Checks the form the way the server will, and builds what to send. */
export function checkForm(
	form: EditionForm,
	current: EditionSettings,
): FormCheck {
	const errors: FormCheck["errors"] = {};
	const warnings: string[] = [];

	const starting = dollarsToMicros(form.startingLimit);
	if (starting === undefined || BigInt(starting) <= 0n)
		errors.startingLimit = "Enter a dollar amount above zero.";

	const ceiling = dollarsToMicros(form.ceiling);
	if (ceiling === undefined)
		errors.ceiling =
			"Enter a dollar amount, or 0 to send every request to approvers.";

	const amounts: string[] = [];
	for (const text of form.amounts) {
		const micros = dollarsToMicros(text);
		if (micros === undefined || BigInt(micros) <= 0n) {
			errors.amounts = `"${text}" is not a dollar amount above zero.`;
			break;
		}
		amounts.push(micros);
	}
	if (!errors.amounts) {
		if (amounts.length === 0) errors.amounts = "Offer at least one amount.";
		else if (amounts.length > MAX_AMOUNTS)
			errors.amounts = `Offer at most ${MAX_AMOUNTS} amounts.`;
		else
			for (let index = 1; index < amounts.length; index++)
				if (
					BigInt(amounts[index] as string) <=
					BigInt(amounts[index - 1] as string)
				) {
					errors.amounts =
						"List the amounts from smallest to largest, with no repeats.";
					break;
				}
	}

	const percent = /^\d{1,2}$/.test(form.minPercent.trim())
		? Number(form.minPercent.trim())
		: Number.NaN;
	if (!Number.isInteger(percent) || percent < 0 || percent > 99)
		errors.minPercent = "Enter a whole number from 0 to 99.";

	if (
		starting !== undefined &&
		ceiling !== undefined &&
		BigInt(starting) > BigInt(ceiling)
	)
		warnings.push(
			"The starting limit is above the approve-at-once line, so every request will go to approvers.",
		);
	if (!errors.minPercent && percent === 0)
		warnings.push(
			"With 0%, anyone can ask for more before using any of their limit.",
		);

	if (Object.keys(errors).length > 0) return { errors, warnings };
	return {
		errors,
		warnings,
		payload: {
			enabled: form.enabled,
			startingLimitMicros: starting as string,
			requestAmountsMicros: amounts,
			autoApproveMaxLimitMicros: ceiling as string,
			minRequestPercent: percent,
			timezone: current.timezone,
			expectedVersion: current.version,
		},
	};
}

/** Whether the form differs from what is saved. */
export function isDirty(form: EditionForm, saved: EditionSettings): boolean {
	return JSON.stringify(form) !== JSON.stringify(toForm(saved));
}

export type OfferRow = {
	fromMicros: string;
	amountMicros: string;
	newLimitMicros: string;
	instant: boolean;
};

/**
 * What a person is offered, from the settings in the form: first at the
 * starting limit, then at the highest limit that is still approved at once.
 * Empty when the form is not valid yet.
 */
export function offerRows(form: EditionForm): OfferRow[] {
	const starting = dollarsToMicros(form.startingLimit);
	const ceiling = dollarsToMicros(form.ceiling);
	const amounts = form.amounts.map(dollarsToMicros);
	if (
		starting === undefined ||
		ceiling === undefined ||
		amounts.length === 0 ||
		amounts.some((amount) => amount === undefined || BigInt(amount) <= 0n)
	)
		return [];
	const sizes = amounts as string[];
	const base = BigInt(starting);
	const line = BigInt(ceiling);
	// biome-ignore lint/complexity/useMathMinMax: BigInt values; Math.min throws on them.
	const step = sizes.map(BigInt).reduce((a, b) => (a < b ? a : b));
	// The highest limit reachable in whole steps that is still at most the line.
	const top = line >= base ? base + ((line - base) / step) * step : base;
	const froms = top > base ? [base, top] : [base];
	return froms.flatMap((from) =>
		sizes.map((amount) => {
			const next = from + BigInt(amount);
			return {
				fromMicros: from.toString(),
				amountMicros: amount,
				newLimitMicros: next.toString(),
				instant: next <= line,
			};
		}),
	);
}

// ---- warnings shared by both editions -------------------------------------

export type SharedForm = {
	first: string;
	second: string;
	showRequestAction: boolean;
};

export function toSharedForm(shared: SharedSettings): SharedForm {
	return {
		first:
			shared.firstWarningPercent === null
				? ""
				: String(shared.firstWarningPercent),
		second:
			shared.secondWarningPercent === null
				? ""
				: String(shared.secondWarningPercent),
		showRequestAction: shared.showRequestAction,
	};
}

export type SharedCheck = {
	errors: Partial<Record<"first" | "second", string>>;
	payload?: {
		firstWarningPercent: number | null;
		secondWarningPercent: number | null;
		showRequestAction: boolean;
		expectedVersion: number;
	};
};

/** A blank warning is off. The at-limit banner is always on. */
export function checkShared(
	form: SharedForm,
	current: SharedSettings,
): SharedCheck {
	const errors: SharedCheck["errors"] = {};
	const read = (
		text: string,
		min: number,
		max: number,
		key: "first" | "second",
	) => {
		const trimmed = text.trim();
		if (trimmed === "") return null;
		const value = /^\d{1,3}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
		if (!Number.isInteger(value) || value < min || value > max) {
			errors[key] =
				`Enter a whole number from ${min} to ${max}, or leave it blank to turn it off.`;
			return undefined;
		}
		return value;
	};
	const first = read(form.first, 50, 94, "first");
	const second = read(form.second, 51, 99, "second");
	if (
		typeof first === "number" &&
		typeof second === "number" &&
		first >= second &&
		!errors.first &&
		!errors.second
	)
		errors.second = "The second warning must be above the first.";
	if (Object.keys(errors).length > 0) return { errors };
	return {
		errors,
		payload: {
			firstWarningPercent: first as number | null,
			secondWarningPercent: second as number | null,
			showRequestAction: form.showRequestAction,
			expectedVersion: current.version,
		},
	};
}

export function sharedDirty(form: SharedForm, saved: SharedSettings): boolean {
	return JSON.stringify(form) !== JSON.stringify(toSharedForm(saved));
}

// ---- one person's own limit -------------------------------------------------

/** No more than this a month for one person: $1,000,000, in micros. */
export const MAX_PERSON_LIMIT_MICROS = 1_000_000_000_000n;

export type PersonLimitCheck = {
	/** Something wrong that stops Save. */
	error?: string;
	/** Allowed, but probably not what the admin meant. */
	warnings: string[];
	/** What to send; present only when there is no error. */
	limitMicros?: string;
};

/** "$800" or "$42.50" (with thousands separators), for a sentence. */
export function formatDollars(micros: string): string {
	const text = microsToDollars(micros);
	if (text === "") return "$0";
	const [whole = "0", cents] = text.split(".");
	let grouped = "";
	for (let index = 0; index < whole.length; index++) {
		if (index > 0 && (whole.length - index) % 3 === 0) grouped += ",";
		grouped += whole[index];
	}
	return `$${grouped}${cents ? `.${cents}` : ""}`;
}

/**
 * Checks the dollars typed for a person's own monthly limit. `ceilingMicros` is
 * their edition's approve-at-once line: a limit at or above it means none of
 * their requests can be approved at once.
 */
export function checkPersonLimit(
	text: string,
	ceilingMicros: string,
): PersonLimitCheck {
	const micros = dollarsToMicros(text);
	if (micros === undefined || BigInt(micros) <= 0n)
		return { error: "Enter a dollar amount above zero.", warnings: [] };
	if (BigInt(micros) > MAX_PERSON_LIMIT_MICROS)
		return { error: "Enter $1,000,000 or less.", warnings: [] };
	let ceiling: bigint;
	try {
		ceiling = BigInt(ceilingMicros);
	} catch {
		ceiling = 0n;
	}
	return {
		limitMicros: micros,
		warnings:
			BigInt(micros) >= ceiling
				? [
						`This is at or above the approve-at-once line (${formatDollars(ceilingMicros)}), so every request from this person will go to approvers.`,
					]
				: [],
	};
}
