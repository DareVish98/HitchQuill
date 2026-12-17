import assert from "node:assert/strict";
import test from "node:test";
import {
	bannerFor,
	defaultReason,
	dialogModel,
	formatUsd,
	levelTone,
	limitCardModel,
	limitPlaceholder,
	monthName,
	resetDay,
	resultMessage,
} from "../extension/media/budget-ui.mjs";

const usd = (dollars) => String(Math.round(dollars * 1_000_000));

/** The status the control plane sends, for a Developer at $400 unless said otherwise. */
function status(overrides = {}) {
	const limit = overrides.limit ?? 400;
	const used = overrides.used ?? 85;
	const percent = Math.floor(used);
	const base = {
		enabled: true,
		edition: "developer",
		limitMicros: usd(limit),
		startingLimitMicros: usd(400),
		usedMicros: usd((limit * used) / 100),
		usedPercent: percent,
		level:
			percent >= 100 ? 100 : percent >= 95 ? 95 : percent >= 85 ? 85 : null,
		dismissed: false,
		periodStart: "2026-11-01T00:00:00.000Z",
		resetsAt: "2026-12-01T00:00:00.000Z",
		showRequestAction: true,
		minRequestPercent: 40,
		pendingRequest: null,
		amounts: [100, 200, 400].map((amount) => ({
			amountMicros: usd(amount),
			newLimitMicros: usd(limit + amount),
			instant: limit + amount <= 800,
		})),
	};
	const { limit: _l, used: _u, ...rest } = overrides;
	return { ...base, ...rest };
}

test("money is whole dollars unless there are cents", () => {
	assert.equal(formatUsd(usd(400)), "$400");
	assert.equal(formatUsd(usd(1200)), "$1,200");
	assert.equal(formatUsd(usd(42.5)), "$42.50");
	assert.equal(formatUsd("0"), "$0");
	assert.equal(formatUsd("nonsense"), "$0");
});

test("the month and reset day come from the middle of the period", () => {
	assert.equal(monthName(status()), "November");
	assert.equal(resetDay(status()), "Dec 1");
	// A policy time zone ahead of UTC puts the period start on the last day of the
	// month before; it must still read as November.
	const ahead = status({
		periodStart: "2026-10-31T18:30:00.000Z",
		resetsAt: "2026-11-30T18:30:00.000Z",
	});
	assert.equal(monthName(ahead), "November");
	assert.equal(resetDay(ahead), "Dec 1");
	// And one behind UTC.
	const behind = status({
		periodStart: "2026-11-01T08:00:00.000Z",
		resetsAt: "2026-12-01T08:00:00.000Z",
	});
	assert.equal(monthName(behind), "November");
	assert.equal(resetDay(behind), "Dec 1");
	// December rolls into January.
	assert.equal(
		resetDay(
			status({
				periodStart: "2026-12-01T00:00:00.000Z",
				resetsAt: "2027-01-01T00:00:00.000Z",
			}),
		),
		"Jan 1",
	);
});

test("nothing shows below the first warning, when limits are off, or when unknown", () => {
	assert.equal(bannerFor(status({ used: 84 })), null);
	assert.equal(bannerFor(status({ used: 0 })), null);
	assert.equal(bannerFor({ enabled: false }), null);
	assert.equal(bannerFor(null), null);
	assert.equal(bannerFor(undefined), null);
});

test("the three banners say what the design says, with a Request button", () => {
	const first = bannerFor(status({ used: 85 }));
	assert.deepEqual(first, {
		tone: "notice",
		level: 85,
		text: "You have used 85% of your November usage limit.",
		canRequest: true,
		dismissible: true,
	});
	const second = bannerFor(status({ used: 96 }));
	assert.equal(second.tone, "warn");
	assert.equal(second.level, 95);
	assert.equal(
		second.text,
		"You have used 96% of your November usage limit. Runs will pause when you reach it.",
	);
	const atLimit = bannerFor(status({ used: 100 }));
	assert.equal(atLimit.tone, "limit");
	assert.equal(
		atLimit.text,
		"You have reached your November usage limit. New runs are paused until Dec 1, or until more is approved.",
	);
	assert.equal(atLimit.canRequest, true);
	assert.equal(atLimit.dismissible, false);
});

test("the percent in the text is the real one, not the level's", () => {
	assert.match(bannerFor(status({ used: 91 })).text, /used 91%/);
	assert.equal(bannerFor(status({ used: 91 })).level, 85);
	assert.match(bannerFor(status({ used: 99.9 })).text, /used 99%/);
});

test("an admin-moved warning still gets the right tone", () => {
	assert.equal(levelTone(null), "ok");
	assert.equal(levelTone(70), "notice");
	assert.equal(levelTone(89), "notice");
	assert.equal(levelTone(90), "warn");
	assert.equal(levelTone(99), "warn");
	assert.equal(levelTone(100), "limit");
	const early = bannerFor(status({ used: 72, level: 70 }));
	assert.equal(early.tone, "notice");
	assert.equal(early.text, "You have used 72% of your November usage limit.");
});

test("a warning can be dismissed, but the at-limit banner cannot and stays", () => {
	assert.equal(bannerFor(status({ used: 96, dismissed: true })), null);
	assert.equal(bannerFor(status({ used: 86 })).dismissible, true);
	assert.equal(bannerFor(status({ used: 96 })).dismissible, true);
	// At the limit it is there whatever was stored as dismissed, with no Dismiss.
	for (const dismissed of [false, true]) {
		const limit = bannerFor(status({ used: 100, dismissed }));
		assert.equal(limit.tone, "limit", `dismissed=${dismissed}`);
		assert.equal(limit.dismissible, false);
		assert.equal(limit.canRequest, true);
	}
	// Waiting for approvers at the limit: still there, still no Dismiss.
	const waiting = bannerFor(
		status({
			used: 100,
			pendingRequest: { id: "r1", newLimitMicros: "800000000" },
		}),
	);
	assert.equal(waiting.tone, "pending");
	assert.equal(waiting.dismissible, false);
	// A stopped run shows the limit banner even if it was dismissed.
	const stopped = bannerFor(status({ used: 100, dismissed: true }), {
		refused: true,
	});
	assert.equal(stopped.tone, "limit");
	assert.equal(stopped.level, 100);
	assert.match(stopped.text, /reached your November usage limit/);
	assert.equal(stopped.canRequest, true);
});

test("a stop can come a hair before the status reads 100%, and still says so", () => {
	// The check counts what the next request is expected to cost, so it can refuse
	// at 88% or 96%; the banner must not call that "used 96%".
	for (const used of [88, 96]) {
		const banner = bannerFor(status({ used, dismissed: true }), {
			refused: true,
		});
		assert.equal(banner.tone, "limit", `${used}%`);
		assert.match(banner.text, /reached your November usage limit/);
	}
	// Even before the first warning, a stop is explained rather than hidden.
	assert.equal(
		bannerFor(status({ used: 40 }), { refused: true }).tone,
		"limit",
	);
	// Not stopped: nothing changes.
	assert.equal(bannerFor(status({ used: 40 }), { refused: false }), null);
	// Limits off or unknown: nothing, whatever happened.
	assert.equal(bannerFor({ enabled: false }, { refused: true }), null);
	assert.equal(bannerFor(null, { refused: true }), null);
});

test("a stopped run with a request already waiting shows the status line, not a second Request button", () => {
	const waiting = status({
		used: 100,
		pendingRequest: {
			id: "r1",
			amountMicros: usd(200),
			newLimitMicros: usd(1000),
			createdAt: "",
			version: 1,
		},
	});
	const banner = bannerFor(waiting, { refused: true });
	assert.equal(banner.tone, "pending");
	assert.equal(banner.canRequest, false);
});

test("with a request waiting, the banner is a status line with no Request button", () => {
	const waiting = status({
		used: 100,
		pendingRequest: {
			id: "r1",
			amountMicros: usd(200),
			newLimitMicros: usd(1000),
			createdAt: "2026-11-17T10:00:00.000Z",
			version: 1,
		},
	});
	assert.deepEqual(bannerFor(waiting), {
		tone: "pending",
		level: 100,
		text: "Your request to raise your limit to $1,000 is with your approvers. You will see their answer here.",
		canRequest: false,
		dismissible: false,
	});
});

test("an admin can hide the Request button and the text stops offering it", () => {
	const hidden = bannerFor(status({ used: 100, showRequestAction: false }));
	assert.equal(hidden.canRequest, false);
	assert.equal(
		hidden.text,
		"You have reached your November usage limit. New runs are paused until Dec 1.",
	);
	assert.equal(
		limitPlaceholder(status({ used: 100, showRequestAction: false })),
		"Usage limit reached. New runs resume on Dec 1.",
	);
});

test("the text box says why a run will not start, only at the limit", () => {
	assert.equal(
		limitPlaceholder(status({ used: 100 })),
		"Usage limit reached. Request more or wait for Dec 1.",
	);
	assert.equal(limitPlaceholder(status({ used: 96 })), undefined);
	assert.equal(limitPlaceholder(null), undefined);
	assert.equal(limitPlaceholder({ enabled: false }), undefined);
});

test("the Usage card shows the limit and offers a request, always", () => {
	assert.equal(limitCardModel(null), null);
	assert.equal(limitCardModel({ enabled: false }), null);
	const low = limitCardModel(status({ used: 12 }));
	assert.deepEqual(
		{ ...low, summary: undefined },
		{
			title: "Your limit, November",
			summary: undefined,
			percent: 12,
			tone: "ok",
			resets: "Resets Dec 1",
			pending: null,
			canRequest: true,
		},
	);
	assert.equal(low.summary, "$48 of $400 · 12%");
	const over = limitCardModel(status({ used: 100 }));
	assert.equal(over.tone, "limit");
	assert.equal(over.percent, 100);
	// Over the limit never draws past the end of the bar.
	assert.equal(limitCardModel(status({ used: 130 })).percent, 100);
	const waiting = limitCardModel(
		status({
			used: 100,
			pendingRequest: {
				id: "r1",
				amountMicros: usd(200),
				newLimitMicros: usd(1000),
				createdAt: "",
				version: 3,
			},
		}),
	);
	assert.deepEqual(waiting.pending, {
		text: "Limit to $1,000 requested",
		id: "r1",
		version: 3,
	});
});

test("the dialog lists the admin's amounts with what each does", () => {
	const model = dialogModel(status({ used: 96 }), 1, "Finishing the migration");
	assert.equal(model.title, "Request more usage");
	assert.equal(model.sub, "Your November limit is $400. You have used 96%.");
	assert.deepEqual(
		model.rows.map((row) => [row.label, row.detail, row.tag, row.selected]),
		[
			["+$100", "New limit $500", "Approved at once", false],
			["+$200", "New limit $600", "Approved at once", true],
			["+$400", "New limit $800", "Approved at once", false],
		],
	);
	assert.equal(model.note, "Takes effect now and lasts until Dec 1.");
	assert.equal(model.primaryLabel, "Raise my limit");
	assert.equal(model.canSubmit, true);
});

test("above the auto-approve line, the dialog says approvers decide", () => {
	const model = dialogModel(
		status({ limit: 800, used: 100 }),
		0,
		"More headroom",
	);
	assert.deepEqual(
		model.rows.map((row) => row.tag),
		["Needs approval", "Needs approval", "Needs approval"],
	);
	assert.equal(model.primaryLabel, "Send for approval");
	assert.match(model.note, /your approvers decide/);
	assert.match(model.note, /until Dec 1 if approved/);
});

test("a reason is required, and one request waits at a time", () => {
	assert.equal(dialogModel(status(), 0, "").canSubmit, false);
	assert.equal(dialogModel(status(), 0, "  ab ").canSubmit, false);
	assert.equal(dialogModel(status(), 0, "abc").canSubmit, true);
	const waiting = dialogModel(
		status({
			pendingRequest: {
				id: "r1",
				amountMicros: usd(200),
				newLimitMicros: usd(1000),
				createdAt: "",
				version: 1,
			},
		}),
		0,
		"A good reason",
	);
	assert.equal(waiting.waiting, true);
	assert.equal(waiting.canSubmit, false);
	assert.match(waiting.note, /already asked to raise your limit to \$1,000/);
});

test("the selected amount is kept inside the list", () => {
	assert.equal(dialogModel(status(), 99, "x y z").selectedIndex, 2);
	assert.equal(dialogModel(status(), -3, "x y z").selectedIndex, 0);
	const none = dialogModel(status({ amounts: [] }), 0, "reason");
	assert.deepEqual(none.rows, []);
	assert.equal(none.canSubmit, false);
});

test("each answer from the server becomes a plain sentence", () => {
	const s = status({ used: 96 });
	assert.deepEqual(
		resultMessage(
			{ status: 201, body: { instant: true, newLimitMicros: usd(600) } },
			s,
		),
		{
			kind: "approved",
			text: "Approved. Your limit is now $600 until the end of November.",
		},
	);
	assert.deepEqual(
		resultMessage(
			{ status: 201, body: { instant: false, newLimitMicros: usd(900) } },
			s,
		),
		{
			kind: "pending",
			text: "Sent for approval. You will see the answer here.",
		},
	);
	assert.equal(
		resultMessage({ status: 200, body: { existingPending: true } }, s).kind,
		"pending",
	);
	assert.match(
		resultMessage({ status: 200, body: { existingPending: true } }, s).text,
		/already have a request waiting/,
	);
	assert.deepEqual(
		resultMessage(
			{
				status: 422,
				body: {
					error: "usage_too_low",
					usedPercent: 12,
					minPercent: 40,
					remainingMicros: usd(352),
				},
			},
			s,
		),
		{
			kind: "refused",
			text: "Not yet. You have used 12% of your November limit. Requests open once you have used 40%, so you still have about $352 to work with.",
		},
	);
	assert.equal(
		resultMessage({ status: 422, body: { error: "limits_off" } }, s).kind,
		"refused",
	);
	assert.equal(
		resultMessage({ status: 422, body: { error: "amount_not_offered" } }, s)
			.kind,
		"refused",
	);
	// No answer at all (status 0), a server error, a proxy page: try again.
	for (const result of [
		{ status: 0, body: {} },
		{ status: 500, body: {} },
		{ status: 401, body: { error: "not signed in" } },
		undefined,
	])
		assert.equal(resultMessage(result, s).kind, "error");
});

test("a chat opens the dialog with a reason the person can edit", () => {
	assert.equal(
		defaultReason("Rename LinkPath"),
		"Need more usage to finish “Rename LinkPath”.",
	);
	assert.equal(defaultReason("New chat"), "");
	assert.equal(defaultReason(""), "");
	assert.equal(defaultReason(undefined), "");
	assert.ok(defaultReason("x".repeat(500)).length < 160);
});
