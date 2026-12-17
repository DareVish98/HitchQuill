import { beforeEach, describe, expect, it, vi } from "vitest";
import { primeBudgetPrices, resetBudgetPrices } from "../src/run-budget.js";

beforeEach(() => resetBudgetPrices());

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("loading the rate table", () => {
	it("tries again after a failed load, but not on every run", async () => {
		const load = vi
			.fn()
			.mockRejectedValueOnce(new Error("workspace unreachable"))
			.mockResolvedValue([]);
		const start = Date.now();
		primeBudgetPrices(load, start);
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		// Right after the failure: no hammering of an unreachable workspace.
		primeBudgetPrices(load, start + 5_000);
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		// A minute later it asks again. Before: never, until the daemon restarted.
		primeBudgetPrices(load, start + 61_000);
		await settle();
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("stops asking once a load has worked, and while one is under way", async () => {
		let release!: (value: never[]) => void;
		const slow = vi.fn(
			() =>
				new Promise<never[]>((resolve) => {
					release = resolve;
				}),
		);
		primeBudgetPrices(slow);
		primeBudgetPrices(slow);
		expect(slow).toHaveBeenCalledTimes(1);
		release([]);
		await settle();
		primeBudgetPrices(slow, Date.now() + 10 * 60_000);
		expect(slow).toHaveBeenCalledTimes(1);
	});
});
