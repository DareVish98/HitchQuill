/**
 * The usage limit as the control plane reports it (GET /v1/budget/status).
 * Plain data and pure functions, so they can be tested without the editor.
 * The host fetches and forwards this; the webviews draw it. Nothing here
 * computes a percent or decides what is approved at once: the server does.
 */

export type BudgetAmount = {
	amountMicros: string;
	newLimitMicros: string;
	/** True when asking for this amount is approved without anyone reviewing it. */
	instant: boolean;
};

export type PendingBudgetRequest = {
	id: string;
	amountMicros: string;
	newLimitMicros: string;
	createdAt: string;
	version: number;
};

export type BudgetStatus = {
	enabled: true;
	edition: "business" | "developer";
	limitMicros: string;
	startingLimitMicros: string;
	usedMicros: string;
	usedPercent: number;
	/** The highest warning reached (85, 95 or 100 by default), or null. */
	level: number | null;
	/** The person dismissed that level this month. */
	dismissed: boolean;
	periodStart: string;
	resetsAt: string;
	showRequestAction: boolean;
	minRequestPercent: number;
	pendingRequest: PendingBudgetRequest | null;
	amounts: BudgetAmount[];
};

/** A request's HTTP answer, passed to the webview as it came back. */
export type BudgetRequestResult = {
	status: number;
	body: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const microsText = (value: unknown): value is string =>
	typeof value === "string" && /^\d+$/.test(value);

function parsePending(value: unknown): PendingBudgetRequest | null {
	if (!isRecord(value)) return null;
	const { id, amountMicros, newLimitMicros, createdAt, version } = value;
	if (
		typeof id !== "string" ||
		!microsText(amountMicros) ||
		!microsText(newLimitMicros) ||
		typeof version !== "number"
	)
		return null;
	return {
		id,
		amountMicros,
		newLimitMicros,
		createdAt: typeof createdAt === "string" ? createdAt : "",
		version,
	};
}

/**
 * Reads the server's answer. Returns undefined when limits are off for this
 * person (`{enabled:false}`), or when the answer is not what we expect (an
 * older server, a proxy error page). Undefined means "show nothing".
 */
export function parseBudgetStatus(value: unknown): BudgetStatus | undefined {
	if (!isRecord(value) || value.enabled !== true) return undefined;
	const {
		edition,
		limitMicros,
		startingLimitMicros,
		usedMicros,
		usedPercent,
		level,
		dismissed,
		periodStart,
		resetsAt,
		showRequestAction,
		minRequestPercent,
		pendingRequest,
		amounts,
	} = value;
	if (
		!microsText(limitMicros) ||
		!microsText(usedMicros) ||
		typeof usedPercent !== "number" ||
		typeof periodStart !== "string" ||
		typeof resetsAt !== "string" ||
		!Array.isArray(amounts)
	)
		return undefined;
	const offers: BudgetAmount[] = [];
	for (const offer of amounts) {
		if (
			!isRecord(offer) ||
			!microsText(offer.amountMicros) ||
			!microsText(offer.newLimitMicros)
		)
			return undefined;
		offers.push({
			amountMicros: offer.amountMicros,
			newLimitMicros: offer.newLimitMicros,
			instant: offer.instant === true,
		});
	}
	return {
		enabled: true,
		edition: edition === "business" ? "business" : "developer",
		limitMicros,
		startingLimitMicros: microsText(startingLimitMicros)
			? startingLimitMicros
			: limitMicros,
		usedMicros,
		usedPercent,
		level: typeof level === "number" ? level : null,
		dismissed: dismissed === true,
		periodStart,
		resetsAt,
		showRequestAction: showRequestAction !== false,
		minRequestPercent:
			typeof minRequestPercent === "number" ? minRequestPercent : 0,
		pendingRequest: parsePending(pendingRequest),
		amounts: offers,
	};
}

/**
 * When to ask the server again. Status is cheap but not free, and it changes
 * only when the person spends, so it is read after a run finishes, when the
 * window comes back to the front, and on a slow timer, never on every message.
 */
export const BUDGET_REFRESH = {
	/** Never closer together than this, whatever asks. */
	minGapMs: 15_000,
	/** A window that came back after at least this long asks again. */
	focusAfterMs: 60_000,
	/** While the window is in front. */
	intervalMs: 10 * 60_000,
} as const;

/** How long after the reset moment to ask again, so the server has certainly turned over. */
export const RESET_GRACE_MS = 2_000;
/** If the reset moment has passed but the answer still says the old month, try again after this. */
export const RESET_RETRY_MS = 60_000;
/** The longest a timer can wait (about 24.8 days); a later reset is waited for in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Milliseconds until the app should ask for the status again because the
 * period ends, or undefined when the status has no usable reset time.
 */
export function msUntilReset(
	resetsAt: string | undefined,
	now: number,
): number | undefined {
	const at = Date.parse(resetsAt ?? "");
	if (!Number.isFinite(at)) return undefined;
	const wait = at + RESET_GRACE_MS - now;
	return wait <= 0 ? RESET_RETRY_MS : Math.min(wait, MAX_TIMER_MS);
}

export function shouldRefresh(
	now: number,
	lastAskedAt: number | undefined,
	reason: "start" | "run-finished" | "focus" | "timer" | "forced",
): boolean {
	if (reason === "start" || reason === "forced") return true;
	if (lastAskedAt === undefined) return true;
	const since = now - lastAskedAt;
	if (since < BUDGET_REFRESH.minGapMs) return false;
	if (reason === "focus") return since >= BUDGET_REFRESH.focusAfterMs;
	return true;
}
