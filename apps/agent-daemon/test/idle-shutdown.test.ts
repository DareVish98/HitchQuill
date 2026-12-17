import { existsSync } from "node:fs";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	idleMinutesFromEnv,
	idleShutdown,
	pruneStoppedRegistries,
} from "../src/supervisor.js";

describe("idle shutdown", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("stops a daemon nobody uses after the limit, and only then", () => {
		const stopped = vi.fn();
		idleShutdown(() => true, 30).start(stopped);
		vi.advanceTimersByTime(29 * 60_000);
		expect(stopped).not.toHaveBeenCalled();
		vi.advanceTimersByTime(2 * 60_000);
		expect(stopped).toHaveBeenCalledTimes(1);
	});

	it("starts counting again when a window connects or work starts", () => {
		let idle = true;
		const stopped = vi.fn();
		idleShutdown(() => idle, 30).start(stopped);
		vi.advanceTimersByTime(20 * 60_000);
		idle = false;
		vi.advanceTimersByTime(15 * 60_000);
		idle = true;
		vi.advanceTimersByTime(25 * 60_000);
		expect(stopped).not.toHaveBeenCalled();
		vi.advanceTimersByTime(10 * 60_000);
		expect(stopped).toHaveBeenCalledTimes(1);
	});

	it("0 turns it off; unset means 30 minutes", () => {
		const stopped = vi.fn();
		idleShutdown(() => true, 0).start(stopped);
		vi.advanceTimersByTime(24 * 3_600_000);
		expect(stopped).not.toHaveBeenCalled();
		expect(idleMinutesFromEnv({})).toBe(30);
		expect(idleMinutesFromEnv({ HITCHQUILL_DAEMON_IDLE_MINUTES: "0" })).toBe(0);
		expect(idleMinutesFromEnv({ HITCHQUILL_DAEMON_IDLE_MINUTES: "2" })).toBe(2);
		expect(idleMinutesFromEnv({ HITCHQUILL_DAEMON_IDLE_MINUTES: "x" })).toBe(
			30,
		);
	});
});

describe("old registries", () => {
	it("removes week-old ones of gone daemons, never a live or recent one", async () => {
		const dir = await mkdtemp(join(tmpdir(), "reg-"));
		const old = new Date(Date.now() - 8 * 24 * 3_600_000);
		const make = async (name: string, pid: number, aged: boolean) => {
			await writeFile(join(dir, `${name}.json`), JSON.stringify({ pid }));
			await writeFile(join(dir, `${name}.log`), "");
			if (aged) await utimes(join(dir, `${name}.json`), old, old);
		};
		await make("gone", 0, true);
		await make("live", process.pid, true);
		await make("recent", 0, false);
		await make("own", 0, true);
		const removed = await pruneStoppedRegistries(dir, join(dir, "own.json"));
		expect(removed).toBe(1);
		expect(existsSync(join(dir, "gone.json"))).toBe(false);
		expect(existsSync(join(dir, "gone.log"))).toBe(false);
		expect(existsSync(join(dir, "live.json"))).toBe(true);
		expect(existsSync(join(dir, "recent.json"))).toBe(true);
		expect(existsSync(join(dir, "own.json"))).toBe(true);
	});
});
