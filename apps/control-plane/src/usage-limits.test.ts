import { describe, expect, it } from "vitest";
import {
	AT_LIMIT_PERCENT,
	currentLevel,
	DEFAULT_SHARED_LIMITS,
	decideRequest,
	defaultEditionLimits,
	EditionLimitsInput,
	editionLimitsFromRow,
	offeredAmounts,
	percentUsed,
	SharedLimitsInput,
	UsageLimitsInput,
	UsageRequestInput,
	warningLevels,
} from "./usage-limits.js";
import { approverNotice } from "./usage-store.js";

const usd = (dollars: number) => BigInt(dollars) * 1_000_000n;

describe("defaults", () => {
	it("starts Developer at $400 with $100/$200/$400, approved up to $800", () => {
		const limits = defaultEditionLimits("developer", {});
		expect(limits).toMatchObject({
			enabled: true,
			startingLimitMicros: usd(400),
			requestAmountsMicros: [usd(100), usd(200), usd(400)],
			autoApproveMaxLimitMicros: usd(800),
			minRequestPercent: 40,
		});
	});

	it("starts Business at $200 with $50/$100/$200, approved up to $500", () => {
		const limits = defaultEditionLimits("business", {});
		expect(limits).toMatchObject({
			startingLimitMicros: usd(200),
			requestAmountsMicros: [usd(50), usd(100), usd(200)],
			autoApproveMaxLimitMicros: usd(500),
		});
	});

	it("can ship switched off until an admin reviews the numbers", () => {
		expect(
			defaultEditionLimits("developer", {
				HITCHQUILL_USAGE_LIMITS_DEFAULT_ENABLED: "false",
			}).enabled,
		).toBe(false);
	});
});

describe("percentUsed", () => {
	it("rounds down and reads over-limit as 100 or more", () => {
		expect(percentUsed(usd(0), usd(400))).toBe(0);
		expect(percentUsed(usd(339), usd(400))).toBe(84);
		expect(percentUsed(usd(340), usd(400))).toBe(85);
		expect(percentUsed(usd(400), usd(400))).toBe(100);
		expect(percentUsed(usd(450), usd(400))).toBe(112);
	});
});

describe("decideRequest", () => {
	const developer = defaultEditionLimits("developer", {});
	const business = defaultEditionLimits("business", {});
	const atLimit = (limit: number) => ({
		limitMicros: usd(limit),
		usedMicros: usd(limit),
	});

	it("approves at once when the new limit is at most the ceiling", () => {
		for (const [amount, next] of [
			[100, 500],
			[200, 600],
			[400, 800],
		] as const)
			expect(decideRequest(developer, atLimit(400), usd(amount))).toEqual({
				ok: true,
				instant: true,
				newLimitMicros: usd(next),
			});
	});

	it("sends it to approvers once the new limit is above the ceiling", () => {
		expect(decideRequest(developer, atLimit(800), usd(100))).toEqual({
			ok: true,
			instant: false,
			newLimitMicros: usd(900),
		});
	});

	it("treats the ceiling as inclusive in both editions", () => {
		// Developer: $400 + $400 = $800 exactly. Business: $300 + $200 = $500 exactly.
		expect(decideRequest(developer, atLimit(400), usd(400))).toMatchObject({
			instant: true,
		});
		expect(decideRequest(business, atLimit(300), usd(200))).toMatchObject({
			ok: true,
			instant: true,
			newLimitMicros: usd(500),
		});
		// One step over the line.
		expect(decideRequest(business, atLimit(500), usd(50))).toMatchObject({
			instant: false,
			newLimitMicros: usd(550),
		});
		expect(decideRequest(business, atLimit(450), usd(100))).toMatchObject({
			instant: false,
			newLimitMicros: usd(550),
		});
	});

	it("stacks: the ceiling applies to the running limit, not each bump", () => {
		// $200 start, +$200 = $400, then +$100 = $500 still at once, +$50 more = $550 not.
		expect(decideRequest(business, atLimit(400), usd(100))).toMatchObject({
			instant: true,
		});
		expect(decideRequest(business, atLimit(500), usd(50))).toMatchObject({
			instant: false,
		});
	});

	it("refuses an amount the edition does not offer", () => {
		expect(decideRequest(developer, atLimit(400), usd(50))).toEqual({
			ok: false,
			refusal: { code: "amount_not_offered" },
		});
		// Business amounts are not Developer amounts.
		expect(decideRequest(business, atLimit(200), usd(400))).toEqual({
			ok: false,
			refusal: { code: "amount_not_offered" },
		});
	});

	it("refuses below 40% used, and allows from exactly 40%", () => {
		const base = { limitMicros: usd(400) };
		expect(
			decideRequest(developer, { ...base, usedMicros: usd(159) }, usd(100)),
		).toEqual({
			ok: false,
			refusal: {
				code: "usage_too_low",
				usedPercent: 39,
				minPercent: 40,
				remainingMicros: usd(241),
			},
		});
		expect(
			decideRequest(developer, { ...base, usedMicros: usd(160) }, usd(100)),
		).toMatchObject({ ok: true });
		expect(
			decideRequest(developer, { ...base, usedMicros: usd(161) }, usd(100)),
		).toMatchObject({ ok: true });
	});

	it("honours a different threshold, and 0 turns the rule off", () => {
		const strict = { ...developer, minRequestPercent: 90 };
		expect(
			decideRequest(
				strict,
				{ limitMicros: usd(400), usedMicros: usd(359) },
				usd(100),
			),
		).toMatchObject({ ok: false });
		const open = { ...developer, minRequestPercent: 0 };
		expect(
			decideRequest(open, { limitMicros: usd(400), usedMicros: 0n }, usd(100)),
		).toMatchObject({ ok: true });
	});

	it("refuses everything while limits are off", () => {
		expect(
			decideRequest({ ...developer, enabled: false }, atLimit(400), usd(100)),
		).toEqual({ ok: false, refusal: { code: "limits_off" } });
	});

	it("checks in order: off, then amount, then usage", () => {
		const off = { ...developer, enabled: false };
		expect(
			decideRequest(off, { limitMicros: usd(400), usedMicros: 0n }, usd(7)),
		).toMatchObject({ refusal: { code: "limits_off" } });
		expect(
			decideRequest(
				developer,
				{ limitMicros: usd(400), usedMicros: 0n },
				usd(7),
			),
		).toMatchObject({ refusal: { code: "amount_not_offered" } });
	});
});

describe("offeredAmounts", () => {
	it("marks which amounts are instant for the person's current limit", () => {
		const offers = offeredAmounts(
			defaultEditionLimits("developer", {}),
			usd(800),
		);
		expect(offers.map((o) => o.instant)).toEqual([false, false, false]);
		const fresh = offeredAmounts(
			defaultEditionLimits("developer", {}),
			usd(400),
		);
		expect(
			fresh.map((o) => [o.amountMicros, o.newLimitMicros, o.instant]),
		).toEqual([
			[usd(100), usd(500), true],
			[usd(200), usd(600), true],
			[usd(400), usd(800), true],
		]);
	});
});

describe("warning levels", () => {
	it("defaults to 85, 95 and at-limit", () => {
		expect(warningLevels(DEFAULT_SHARED_LIMITS)).toEqual([85, 95, 100]);
	});

	it("drops a warning that is switched off but never at-limit", () => {
		expect(
			warningLevels({
				...DEFAULT_SHARED_LIMITS,
				firstWarningPercent: null,
				secondWarningPercent: null,
			}),
		).toEqual([AT_LIMIT_PERCENT]);
	});

	it("shows only the highest level reached", () => {
		const levels = [85, 95, 100];
		expect(currentLevel(10, levels)).toBeNull();
		expect(currentLevel(84, levels)).toBeNull();
		expect(currentLevel(85, levels)).toBe(85);
		expect(currentLevel(94, levels)).toBe(85);
		// A run that jumps from 60% to 96% shows the 95% banner, not 85%.
		expect(currentLevel(96, levels)).toBe(95);
		expect(currentLevel(100, levels)).toBe(100);
		expect(currentLevel(130, levels)).toBe(100);
	});
});

describe("admin input", () => {
	const good = {
		enabled: true,
		startingLimitMicros: "400000000",
		requestAmountsMicros: ["100000000", "200000000", "400000000"],
		autoApproveMaxLimitMicros: "800000000",
		minRequestPercent: 40,
	};

	it("accepts the default settings and fills the time zone", () => {
		expect(EditionLimitsInput.parse(good).timezone).toBe("UTC");
	});

	it("requires ascending, distinct amounts, 1 to 6 of them", () => {
		expect(() =>
			EditionLimitsInput.parse({
				...good,
				requestAmountsMicros: ["200000000", "100000000"],
			}),
		).toThrow(/ascending/);
		expect(() =>
			EditionLimitsInput.parse({
				...good,
				requestAmountsMicros: ["100000000", "100000000"],
			}),
		).toThrow(/ascending/);
		expect(() =>
			EditionLimitsInput.parse({ ...good, requestAmountsMicros: [] }),
		).toThrow();
		expect(() =>
			EditionLimitsInput.parse({
				...good,
				requestAmountsMicros: ["1", "2", "3", "4", "5", "6", "7"],
			}),
		).toThrow();
	});

	it("rejects a zero limit, a bad percent and an unknown time zone", () => {
		expect(() =>
			EditionLimitsInput.parse({ ...good, startingLimitMicros: "0" }),
		).toThrow();
		expect(() =>
			EditionLimitsInput.parse({ ...good, minRequestPercent: 100 }),
		).toThrow();
		expect(() =>
			EditionLimitsInput.parse({ ...good, timezone: "Mars/Olympus" }),
		).toThrow(/time zone/);
	});

	it("keeps the warnings ascending and below 100", () => {
		const shared = {
			firstWarningPercent: 85,
			secondWarningPercent: 95,
			showRequestAction: true,
		};
		expect(SharedLimitsInput.parse(shared)).toEqual(shared);
		expect(() =>
			SharedLimitsInput.parse({ ...shared, secondWarningPercent: 85 }),
		).toThrow(/above the first/);
		expect(() =>
			SharedLimitsInput.parse({ ...shared, secondWarningPercent: 100 }),
		).toThrow();
		expect(
			SharedLimitsInput.parse({
				...shared,
				firstWarningPercent: null,
				secondWarningPercent: null,
			}).firstWarningPercent,
		).toBeNull();
	});

	it("needs something to change and rejects unknown fields", () => {
		expect(() => UsageLimitsInput.parse({})).toThrow(/nothing to change/);
		expect(() =>
			UsageLimitsInput.parse({ developer: good, extra: 1 }),
		).toThrow();
	});
});

describe("request input", () => {
	it("takes only an amount and a reason, never a duration", () => {
		expect(
			UsageRequestInput.parse({
				idempotencyKey: "k1",
				amountMicros: "200000000",
				reason: "Finishing the migration",
			}),
		).toMatchObject({ amountMicros: "200000000" });
		expect(() =>
			UsageRequestInput.parse({
				idempotencyKey: "k1",
				amountMicros: "200000000",
				reason: "Finishing the migration",
				expiresAt: "2026-12-01T00:00:00Z",
			}),
		).toThrow();
		expect(() =>
			UsageRequestInput.parse({
				idempotencyKey: "k1",
				amountMicros: "0",
				reason: "Finishing the migration",
			}),
		).toThrow();
		expect(() =>
			UsageRequestInput.parse({
				idempotencyKey: "k1",
				amountMicros: "100",
				reason: "ab",
			}),
		).toThrow();
	});
});

describe("rows", () => {
	it("reads database rows into limits, sorting the amounts", () => {
		expect(
			editionLimitsFromRow({
				enabled: false,
				starting_limit_micros: "400000000",
				request_amounts_micros: ["400000000", "100000000"],
				auto_approve_max_limit_micros: "800000000",
				min_request_percent: 40,
				timezone: "UTC",
			}),
		).toMatchObject({
			enabled: false,
			requestAmountsMicros: [usd(100), usd(400)],
		});
	});
});

describe("what approvers are told", () => {
	const input = {
		requestId: "req-1",
		userId: "dev@example.com",
		edition: "developer",
		amountMicros: "400000000",
		limitMicros: "800000000",
		newLimitMicros: "1200000000",
		usedMicros: "720000000",
		reason: "  Launch week  ",
	};

	it("gives the facts and a line a chat webhook can show", () => {
		delete process.env.HITCHQUILL_ADMIN_URL;
		const notice = approverNotice(input);
		expect(notice).toMatchObject({
			requestId: "req-1",
			actorId: "dev@example.com",
			edition: "developer",
			usedPercent: 90,
			reason: "Launch week",
		});
		expect(notice.text).toBe(
			'dev@example.com (developer) asks for $400 more usage: $800 limit, 90% used, would become $1,200. "Launch week"',
		);
		expect(notice.link).toBeUndefined();
	});

	it("links to the queue when the admin address is set", () => {
		process.env.HITCHQUILL_ADMIN_URL = "https://admin.example.com/";
		try {
			const notice = approverNotice(input);
			expect(notice.link).toBe("https://admin.example.com/admin/budgets");
			expect(String(notice.text).endsWith("/admin/budgets")).toBe(true);
		} finally {
			delete process.env.HITCHQUILL_ADMIN_URL;
		}
	});

	it("uses no field name the control plane refuses", () => {
		expect(Object.keys(approverNotice(input)).join(",")).not.toMatch(
			/prompt|response|message|content|body/i,
		);
	});
});
