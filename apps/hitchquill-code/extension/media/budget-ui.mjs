// Usage limit wording and rules for the webviews (chat banners, the Library
// "Your limit" card, the request dialog). Pure functions: no DOM, no network.
// The status comes from the control plane (GET /v1/budget/status) through the
// extension host; this file never computes a percent or decides what is
// approved at once, it only says it.

const MICROS = 1_000_000;

/** "$400", "$1,200", "$42.50": whole dollars unless there are cents. */
export function formatUsd(micros) {
	const dollars = Number(micros) / MICROS;
	if (!Number.isFinite(dollars)) return "$0";
	const whole = Math.abs(dollars - Math.round(dollars)) < 0.005;
	return `$${dollars.toLocaleString("en-US", {
		minimumFractionDigits: whole ? 0 : 2,
		maximumFractionDigits: whole ? 0 : 2,
	})}`;
}

function midpoint(status) {
	const start = Date.parse(status?.periodStart ?? "");
	const end = Date.parse(status?.resetsAt ?? "");
	if (Number.isFinite(start) && Number.isFinite(end))
		return new Date((start + end) / 2);
	return Number.isFinite(end) ? new Date(end - 86_400_000) : new Date();
}

/** The month a limit belongs to: "November". Taken from the middle of the
 * period so a time zone offset at the boundary cannot name the wrong month. */
export function monthName(status) {
	return new Intl.DateTimeFormat("en-US", {
		month: "long",
		timeZone: "UTC",
	}).format(midpoint(status));
}

/** When it resets: "Dec 1". The first of the month after the period's middle. */
export function resetDay(status) {
	const mid = midpoint(status);
	const next = new Date(
		Date.UTC(mid.getUTCFullYear(), mid.getUTCMonth() + 1, 1),
	);
	return new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(next);
}

/** Whether the control plane has limits on for this person. */
export function limitsOn(status) {
	return Boolean(status && status.enabled === true);
}

/** How loud a level is: the at-limit banner is red, the warnings from 90% up
 * amber, anything earlier neutral. */
export function levelTone(level) {
	if (level == null) return "ok";
	if (level >= 100) return "limit";
	return level >= 90 ? "warn" : "notice";
}

const wholePercent = (status) =>
	Math.max(0, Math.floor(Number(status.usedPercent) || 0));

/**
 * What the banner above the text box should say, or null for nothing.
 * `refused` is true when a run was just stopped at the limit: the at-limit
 * banner then shows whatever the percent says,
 * because the run did not go ahead and the person needs to know why. (The
 * check can refuse a hair before the status reads 100%: it counts what the
 * next request is expected to cost.)
 */
export function bannerFor(status, { refused = false } = {}) {
	if (!limitsOn(status)) return null;
	if (status.level == null && !refused) return null;
	const atLimit = refused || status.level >= 100;
	// The at-limit banner stays for as long as the limit is reached: it cannot be dismissed.
	if (status.dismissed && !refused && !atLimit) return null;
	const level = atLimit ? 100 : status.level;
	const month = monthName(status);
	if (status.pendingRequest)
		return {
			tone: "pending",
			level,
			text: `Your request to raise your limit to ${formatUsd(status.pendingRequest.newLimitMicros)} is with your approvers. You will see their answer here.`,
			canRequest: false,
			dismissible: !atLimit,
		};
	const canRequest = status.showRequestAction !== false;
	const percent = wholePercent(status);
	let text;
	if (atLimit)
		text = canRequest
			? `You have reached your ${month} usage limit. New runs are paused until ${resetDay(status)}, or until more is approved.`
			: `You have reached your ${month} usage limit. New runs are paused until ${resetDay(status)}.`;
	else if (level >= 90)
		text = `You have used ${percent}% of your ${month} usage limit. Runs will pause when you reach it.`;
	else text = `You have used ${percent}% of your ${month} usage limit.`;
	return {
		tone: levelTone(level),
		level,
		text,
		canRequest,
		dismissible: !atLimit,
	};
}

/** The composer placeholder while the limit is reached. */
export function limitPlaceholder(status) {
	if (!limitsOn(status) || status.level == null || status.level < 100)
		return undefined;
	return status.showRequestAction === false
		? `Usage limit reached. New runs resume on ${resetDay(status)}.`
		: `Usage limit reached. Request more or wait for ${resetDay(status)}.`;
}

/** The "Your limit" card at the top of the Library Usage tab. */
export function limitCardModel(status) {
	if (!limitsOn(status)) return null;
	const percent = wholePercent(status);
	const pending = status.pendingRequest;
	return {
		title: `Your limit, ${monthName(status)}`,
		summary: `${formatUsd(status.usedMicros)} of ${formatUsd(status.limitMicros)} · ${percent}%`,
		percent: Math.min(100, percent),
		tone: levelTone(status.level),
		resets: `Resets ${resetDay(status)}`,
		pending: pending
			? {
					text: `Limit to ${formatUsd(pending.newLimitMicros)} requested`,
					id: pending.id,
					version: pending.version,
				}
			: null,
		canRequest: status.showRequestAction !== false,
	};
}

/** What the request dialog shows for the chosen amount. */
export function dialogModel(status, selected = 0, reason = "") {
	const amounts = Array.isArray(status?.amounts) ? status.amounts : [];
	const index = Math.min(
		Math.max(0, selected),
		Math.max(0, amounts.length - 1),
	);
	const rows = amounts.map((offer, position) => ({
		index: position,
		amountMicros: String(offer.amountMicros),
		label: `+${formatUsd(offer.amountMicros)}`,
		detail: `New limit ${formatUsd(offer.newLimitMicros)}`,
		instant: Boolean(offer.instant),
		tag: offer.instant ? "Approved at once" : "Needs approval",
		selected: position === index,
	}));
	const chosen = rows[index];
	const instant = Boolean(chosen?.instant);
	const reset = resetDay(status);
	// One request at a time: with one waiting, the dialog says so and holds off.
	const waiting = Boolean(status?.pendingRequest);
	return {
		title: "Request more usage",
		sub: `Your ${monthName(status)} limit is ${formatUsd(status.limitMicros)}. You have used ${wholePercent(status)}%.`,
		rows,
		selectedIndex: index,
		waiting,
		note: waiting
			? `You already asked to raise your limit to ${formatUsd(status.pendingRequest.newLimitMicros)}. It is with your approvers, and you will see their answer here.`
			: instant
				? `Takes effect now and lasts until ${reset}.`
				: `This is more than HitchQuill raises on its own, so your approvers decide. It lasts until ${reset} if approved.`,
		primaryLabel: instant ? "Raise my limit" : "Send for approval",
		canSubmit: !waiting && Boolean(chosen) && reason.trim().length >= 3,
	};
}

/**
 * What to tell the person after the control plane answers a request.
 * `result` is `{ status, body }` (the HTTP status and parsed JSON).
 */
export function resultMessage(result, status) {
	const body = result?.body ?? {};
	const code = result?.status ?? 0;
	if (code === 201 || code === 200) {
		if (body.existingPending)
			return {
				kind: "pending",
				text: "You already have a request waiting for approval. You will see the answer here.",
			};
		if (body.instant)
			return {
				kind: "approved",
				text: body.newLimitMicros
					? `Approved. Your limit is now ${formatUsd(body.newLimitMicros)} until the end of ${monthName(status)}.`
					: `Approved. Your limit is raised until the end of ${monthName(status)}.`,
			};
		return {
			kind: "pending",
			text: "Sent for approval. You will see the answer here.",
		};
	}
	if (code === 422 && body.error === "usage_too_low")
		return {
			kind: "refused",
			text: `Not yet. You have used ${Math.floor(Number(body.usedPercent) || 0)}% of your ${monthName(status)} limit. Requests open once you have used ${Math.floor(Number(body.minPercent) || 0)}%, so you still have about ${formatUsd(body.remainingMicros ?? 0)} to work with.`,
		};
	if (code === 422 && body.error === "limits_off")
		return {
			kind: "refused",
			text: "Usage limits are off, so there is nothing to request.",
		};
	if (code === 422 && body.error === "amount_not_offered")
		return {
			kind: "refused",
			text: "That amount is not offered any more. Close this and try again.",
		};
	return {
		kind: "error",
		text: "Couldn't send the request. Check your connection and try again.",
	};
}

/** The reason a chat opens the dialog with. The person can edit it. */
export function defaultReason(chatTitle) {
	const title = String(chatTitle ?? "").trim();
	return title && title !== "New chat"
		? `Need more usage to finish “${title.slice(0, 120)}”.`
		: "";
}
