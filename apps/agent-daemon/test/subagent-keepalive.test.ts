import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withKeepAlive } from "../src/subagent-keepalive.js";

// A sub-agent was stopped with "made no progress for 5 minutes" while a test
// gate ran silently. A tool call in flight must keep the run alive, but never
// past a cancel or the cap.

describe("withKeepAlive", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("beats while the work is pending and returns its result", async () => {
		const beats = vi.fn();
		let finish: (value: string) => void = () => undefined;
		const work = new Promise<string>((resolve) => {
			finish = resolve;
		});
		const done = withKeepAlive(work, beats, new AbortController().signal, {
			intervalMs: 1_000,
		});
		await vi.advanceTimersByTimeAsync(3_500);
		expect(beats).toHaveBeenCalledTimes(3);
		finish("ok");
		await expect(done).resolves.toBe("ok");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(beats).toHaveBeenCalledTimes(3);
	});

	it("stops beating once the run is cancelled", async () => {
		const beats = vi.fn();
		const controller = new AbortController();
		const work = new Promise<string>(() => undefined);
		void withKeepAlive(work, beats, controller.signal, { intervalMs: 1_000 });
		await vi.advanceTimersByTimeAsync(2_500);
		controller.abort();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(beats).toHaveBeenCalledTimes(2);
	});

	it("stops beating after the cap, so a hung command is still cut off", async () => {
		const beats = vi.fn();
		const work = new Promise<string>(() => undefined);
		void withKeepAlive(work, beats, new AbortController().signal, {
			intervalMs: 1_000,
			maxMs: 3_000,
		});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(beats.mock.calls.length).toBeLessThanOrEqual(3);
	});

	it("passes the work's failure through and stops beating", async () => {
		const beats = vi.fn();
		let fail: (error: Error) => void = () => undefined;
		const work = new Promise<string>((_resolve, reject) => {
			fail = reject;
		});
		const done = withKeepAlive(work, beats, new AbortController().signal, {
			intervalMs: 1_000,
		});
		const caught = expect(done).rejects.toThrow("boom");
		await vi.advanceTimersByTimeAsync(1_500);
		fail(new Error("boom"));
		await caught;
		const seen = beats.mock.calls.length;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(beats).toHaveBeenCalledTimes(seen);
	});
});
