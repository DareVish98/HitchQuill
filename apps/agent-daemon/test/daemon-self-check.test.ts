import { describe, expect, it } from "vitest";
import {
	daemonMaxAgeMs,
	daemonRetirement,
	shellFailure,
} from "../src/supervisor.js";

const base = {
	outdated: false,
	shellBroken: false,
	ageMs: 0,
	maxAgeMs: 24 * 3_600_000,
	windows: 0,
	idle: true,
};

describe("when a daemon retires", () => {
	it("stays while it is busy, whatever the reason", () => {
		expect(
			daemonRetirement({
				...base,
				idle: false,
				shellBroken: true,
				outdated: true,
			}),
		).toBeUndefined();
	});

	it("goes at once, windows or not, when it can no longer look up its user", () => {
		expect(
			daemonRetirement({ ...base, shellBroken: true, windows: 3 }),
		).toMatch(/look up its user/);
	});

	it("goes when outdated or too old, but only with nobody on it", () => {
		expect(daemonRetirement({ ...base, outdated: true })).toMatch(
			/older build/,
		);
		expect(
			daemonRetirement({ ...base, outdated: true, windows: 1 }),
		).toBeUndefined();
		expect(daemonRetirement({ ...base, ageMs: 25 * 3_600_000 })).toMatch(
			/longer than/,
		);
		expect(
			daemonRetirement({ ...base, ageMs: 25 * 3_600_000, windows: 1 }),
		).toBeUndefined();
	});

	it("is not retired for age when the limit is off, or when it is young", () => {
		expect(
			daemonRetirement({ ...base, ageMs: 23 * 3_600_000 }),
		).toBeUndefined();
		expect(
			daemonRetirement({ ...base, ageMs: 999 * 3_600_000, maxAgeMs: 0 }),
		).toBeUndefined();
		expect(daemonMaxAgeMs({})).toBe(24 * 3_600_000);
		expect(daemonMaxAgeMs({ HITCHQUILL_DAEMON_MAX_HOURS: "0" })).toBe(0);
		expect(daemonMaxAgeMs({ HITCHQUILL_DAEMON_MAX_HOURS: "x" })).toBe(
			24 * 3_600_000,
		);
	});
});

describe("the shell self-check", () => {
	it("passes when the system names the user", async () => {
		expect(await shellFailure(async () => "jane.doe\n")).toBeUndefined();
	});

	it("fails with the reason when the lookup fails or returns nothing", async () => {
		expect(
			await shellFailure(async () => {
				throw new Error("id: 502: no such user");
			}),
		).toMatch(/no such user/);
		expect(await shellFailure(async () => "  \n")).toBe("no user name");
	});

	it("really runs on this machine", async () => {
		expect(await shellFailure()).toBeUndefined();
	});
});
