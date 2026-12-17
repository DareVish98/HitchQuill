import { describe, expect, it } from "vitest";
import {
	describeFatal,
	linger,
	lingerSeconds,
	UNSAVED_LINGER_SECONDS,
} from "./index.js";

describe("staying up after the task", () => {
	it("waits the given time, then returns", async () => {
		const lines: string[] = [];
		const started = Date.now();
		await linger(0.05, new AbortController().signal, (line) =>
			lines.push(line),
		);
		expect(Date.now() - started).toBeGreaterThanOrEqual(45);
		expect(lines[0]).toMatch(/staying up for 0.05s/);
	});

	it("ends at once on SIGTERM, and does nothing when not asked to", async () => {
		const stop = new AbortController();
		const started = Date.now();
		const waiting = linger(60, stop.signal, () => undefined);
		stop.abort();
		await waiting;
		expect(Date.now() - started).toBeLessThan(1_000);
		const lines: string[] = [];
		await linger(0, new AbortController().signal, (line) => lines.push(line));
		await linger(Number.NaN, new AbortController().signal, (line) =>
			lines.push(line),
		);
		expect(lines).toEqual([]);
	});
});

describe("how long the pod stays up", () => {
	const env = { HITCHQUILL_WORKER_LINGER_SECONDS: "900" };
	it("uses the configured time for a task whose work was saved", () => {
		expect(lingerSeconds({ status: "completed" }, env)).toBe(900);
		expect(lingerSeconds({ status: "failed" }, env)).toBe(900);
	});
	it("stays up for hours when the work could not be pushed, so it can be copied out", () => {
		expect(lingerSeconds({ status: "failed", unsaved: true }, env)).toBe(
			UNSAVED_LINGER_SECONDS,
		);
		expect(lingerSeconds({ status: "failed", unsaved: true }, {})).toBe(
			UNSAVED_LINGER_SECONDS,
		);
		expect(
			lingerSeconds(
				{ status: "failed", unsaved: true },
				{ HITCHQUILL_WORKER_UNSAVED_LINGER_SECONDS: "60" },
			),
		).toBe(60);
	});
});

describe("saying why the worker died", () => {
	it("adds the reason node keeps on the error's cause, and every address it tried", () => {
		const cause = Object.assign(new Error("connect ETIMEDOUT"), {
			code: "ETIMEDOUT",
			address: "10.100.1.2",
			port: 443,
		});
		const error = new TypeError("fetch failed", { cause });
		expect(describeFatal(error)).toBe(
			"fetch failed: ETIMEDOUT connect ETIMEDOUT 10.100.1.2:443",
		);
		const many = Object.assign(new Error("all failed"), {
			errors: [
				Object.assign(new Error("x"), {
					code: "ETIMEDOUT",
					address: "10.100.1.2",
					port: 443,
				}),
				Object.assign(new Error("y"), {
					code: "ECONNREFUSED",
					address: "10.253.1.3",
					port: 443,
				}),
			],
		});
		expect(
			describeFatal(new TypeError("fetch failed", { cause: many })),
		).toContain("tried 10.100.1.2:443 ETIMEDOUT, 10.253.1.3:443 ECONNREFUSED");
	});
	it("is the message alone when there is no cause, and a string for a non-error", () => {
		expect(describeFatal(new Error("boom"))).toBe("boom");
		expect(describeFatal("odd")).toBe("odd");
	});
});
