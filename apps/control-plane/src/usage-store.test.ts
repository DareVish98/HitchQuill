import { describe, expect, it, vi } from "vitest";
import { usageMathForTesting } from "./usage-store.js";

describe("usage money and periods", () => {
	it("uses integer micro-units and rounds provider cost up", () => {
		expect(
			usageMathForTesting.tokenCost(1, 0, 0, 0, {
				input_micros_per_million: "1500000",
				output_micros_per_million: "2000000",
				cache_read_micros_per_million: "0",
				cache_write_micros_per_million: "0",
			}),
		).toBe(2n);
	});

	it("charges cached tokens at their own rates, not again as plain input", () => {
		// 1M prompt tokens of which 800k were read from the cache, 100k out.
		expect(
			usageMathForTesting.tokenCost(1_000_000, 100_000, 800_000, 0, {
				input_micros_per_million: "5000000",
				output_micros_per_million: "25000000",
				cache_read_micros_per_million: "500000",
				cache_write_micros_per_million: "6250000",
			}),
		).toBe(3_900_000n); // 200k x $5 + 800k x $0.50 + 100k x $25, per million
		// A cached part larger than the prompt never makes the input negative.
		expect(
			usageMathForTesting.tokenCost(100, 0, 500, 0, {
				input_micros_per_million: "5000000",
				output_micros_per_million: "0",
				cache_read_micros_per_million: "0",
				cache_write_micros_per_million: "0",
			}),
		).toBe(0n);
	});

	it("bills 1-hour cache writes at 1.6x the stored write rate, as the app does", () => {
		const price = {
			input_micros_per_million: "5000000",
			output_micros_per_million: "25000000",
			cache_read_micros_per_million: "500000",
			cache_write_micros_per_million: "6250000",
		};
		// 1M prompt: 400k cache writes, 600k reads; no output.
		const fiveMinute = usageMathForTesting.tokenCost(
			1_000_000,
			0,
			600_000,
			400_000,
			price,
		);
		expect(fiveMinute).toBe(2_800_000n); // 600k x $0.50 + 400k x $6.25
		// All writes 1-hour: 400k x $6.25 x 1.6.
		expect(
			usageMathForTesting.tokenCost(
				1_000_000,
				0,
				600_000,
				400_000,
				price,
				400_000,
			),
		).toBe(4_300_000n);
		// A 1-hour part is never more than the writes, and never negative.
		expect(
			usageMathForTesting.tokenCost(
				1_000_000,
				0,
				600_000,
				400_000,
				price,
				9_000_000,
			),
		).toBe(4_300_000n);
		expect(
			usageMathForTesting.tokenCost(1_000_000, 0, 600_000, 400_000, price, -5),
		).toBe(fiveMinute);
	});

	it("honors budget timezone across a daylight-saving boundary", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-03-08T16:00:00.000Z"));
		const bounds = usageMathForTesting.periodBoundsSql({
			period_type: "daily",
			timezone: "America/Los_Angeles",
		});
		expect(bounds).toEqual({
			start: "2026-03-08T08:00:00.000Z",
			end: "2026-03-09T07:00:00.000Z",
		});
		vi.useRealTimers();
	});

	it("uses exact configured custom boundaries", () => {
		expect(
			usageMathForTesting.periodBoundsSql({
				period_type: "custom",
				period_start: "2026-01-15T00:00:00.000Z",
				period_end: "2026-02-03T12:00:00.000Z",
			}),
		).toEqual({
			start: "2026-01-15T00:00:00.000Z",
			end: "2026-02-03T12:00:00.000Z",
		});
	});
});
