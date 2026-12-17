import { beforeEach, describe, expect, it } from "vitest";
import {
	noteCall,
	noteRunStart,
	noteStall,
	resetCacheTtlPolicy,
	tailCanUseShortTtl,
} from "../src/cache-ttl-policy.js";

/**
 * What each way of choosing the cache lifetime costs on realistic usage, in
 * tokens at the base input price: a read costs 0.1x, a write 1.25x with the
 * 5-minute lifetime and 2x with the 1-hour one. A model call reads the cached
 * prefix if the previous call's cache is still alive, and otherwise writes the
 * whole prompt again; either way it writes what the call added.
 */

const MINUTE = 60_000;
const START = 1_000_000_000_000;

/** [start minute, minutes it runs, tokens each 30-second call adds] */
type Turn = [number, number, number];
type Usage = { turns: Turn[]; base?: number };
type Strategy = "always-1h" | "before" | "now";

function cost(strategy: Strategy, { turns, base = 15_000 }: Usage): number {
	resetCacheTtlPolicy();
	let tokens = base;
	let total = 0;
	let aliveUntil = -Infinity;
	let lastCall = -1;
	let gaps: number[] = [];
	for (const [startMinute, minutes, added] of turns) {
		const start = START + startMinute * MINUTE;
		noteRunStart("chat", start);
		if (lastCall >= 0) gaps = [...gaps, start - lastCall].slice(-3);
		for (let call = 0; call < minutes * 2; call++) {
			const at = start + call * 30_000;
			noteStall("chat", at);
			const short =
				strategy === "now"
					? tailCanUseShortTtl("chat", at)
					: strategy === "before"
						? gaps.length >= 3 && gaps.every((gap) => gap < 4 * MINUTE)
						: false;
			const write = short ? 1.25 : 2;
			total +=
				at <= aliveUntil
					? 0.1 * tokens + write * added
					: write * (tokens + added);
			tokens += added;
			aliveUntil = at + (short ? 5 : 60) * MINUTE;
			lastCall = at;
			noteCall("chat", at, tokens);
		}
	}
	return total;
}

const repeat = (count: number, make: (i: number) => Turn): Turn[] =>
	Array.from({ length: count }, (_, i) => make(i));

const usages: Record<string, Usage> = {
	"a 20-minute run, back after 10 minutes, then after 50": {
		turns: [
			[0, 20, 6000],
			[30, 10, 3000],
			[90, 10, 3000],
		],
	},
	"one short question that is never followed up": { turns: [[0, 3, 4000]] },
	"one 20-minute run that is never followed up": { turns: [[0, 20, 6000]] },
	"a big chat worked on continuously": {
		turns: repeat(15, (i) => [i * 4, 3, 4000]),
		base: 200_000,
	},
	"short turns with the person away between them": {
		turns: repeat(6, (i) => [i * 20, 3, 4000]),
		base: 100_000,
	},
	"seven-minute runs with the person watching": {
		turns: repeat(5, (i) => [i * 10, 7, 4000]),
		base: 100_000,
	},
	"seven-minute runs with the person away": {
		turns: repeat(5, (i) => [i * 37, 7, 4000]),
		base: 100_000,
	},
	"an orchestrator checking in every 30 seconds": {
		turns: repeat(240, (i) => [i * 0.5, 0.5, 2000]),
		base: 300_000,
	},
};

beforeEach(() => resetCacheTtlPolicy());

describe("what the lifetime choice costs on realistic usage", () => {
	for (const [name, usage] of Object.entries(usages)) {
		it(`is not worse than always using the long lifetime, or than before: ${name}`, () => {
			const long = cost("always-1h", usage);
			const before = cost("before", usage);
			const now = cost("now", usage);
			expect(now).toBeLessThanOrEqual(long * 1.02);
			expect(now).toBeLessThanOrEqual(before * 1.02);
		});
	}

	it("saves money on a short task and on a long unattended run", () => {
		for (const name of [
			"one short question that is never followed up",
			"one 20-minute run that is never followed up",
		]) {
			const usage = usages[name] as Usage;
			expect(cost("now", usage)).toBeLessThan(cost("always-1h", usage) * 0.95);
		}
	});

	it("keeps the cache alive for a person who comes back after a long run", () => {
		// 10:00 start, 20-minute run, back at 10:30: the last call of the run
		// must still have a live cache half an hour later.
		resetCacheTtlPolicy();
		let tokens = 15_000;
		noteRunStart("chat", START);
		let last = START;
		for (let call = 0; call < 40; call++) {
			last = START + call * 30_000;
			noteStall("chat", last);
			tokens += 6_000;
			noteCall("chat", last, tokens);
		}
		expect(tailCanUseShortTtl("chat", last + 30_000)).toBe(false);
	});
});
