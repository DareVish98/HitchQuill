import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	installEscapedErrorHandlers,
	isClosedPipe,
	logFailure,
	reportEscapedError,
} from "../src/escaped-errors.js";
import { RunJournal } from "../src/run-journal.js";

afterEach(() => vi.restoreAllMocks());

describe("errors nothing caught", () => {
	it("are logged and survived, not rethrown", () => {
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		expect(() =>
			reportEscapedError("unhandled rejection", new Error("boom")),
		).not.toThrow();
		expect(String(write.mock.calls[0]?.[0])).toMatch(
			/\[hitchquill-daemon\] unhandled rejection: Error: boom/,
		);
		write.mockClear();
		logFailure("idle compaction")(new Error("store locked"));
		expect(String(write.mock.calls[0]?.[0])).toMatch(
			/idle compaction failed: Error: store locked/,
		);
	});

	it("a closed pipe only ends a daemon that has a single client", () => {
		const closed = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
		expect(isClosedPipe(closed)).toBe(true);
		const leave = vi.fn();
		reportEscapedError("uncaught exception", closed, leave);
		expect(leave).toHaveBeenCalledTimes(1);
		// Socket mode passes no callback: one client leaving ends nothing.
		expect(() =>
			reportEscapedError("uncaught exception", closed),
		).not.toThrow();
	});

	it("installs the process handlers once, for both modes", () => {
		const before = process.listenerCount("unhandledRejection");
		installEscapedErrorHandlers();
		installEscapedErrorHandlers();
		expect(process.listenerCount("unhandledRejection")).toBeLessThanOrEqual(
			before + 1,
		);
		expect(process.listenerCount("uncaughtException")).toBeGreaterThan(0);
	});
});

describe("two runs on one chat", () => {
	it("retire one run's journal calls without wiping the other's", async () => {
		const journal = new RunJournal(
			join(await mkdtemp(join(tmpdir(), "hitchquill-journal-")), "j"),
		);
		journal.record("s1", { runId: "rA", callId: "a1", phase: "running" });
		journal.record("s1", { runId: "rB", callId: "b1", phase: "approval" });
		journal.endRun("s1", "rA");
		const open = await journal.unfinished();
		// Run B is still mid-call: a crash now must still know its phase.
		expect([...(open.get("s1")?.keys() ?? [])]).toEqual(["b1"]);
		expect(open.get("s1")?.get("b1")?.phase).toBe("approval");
	});
});
