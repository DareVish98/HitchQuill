import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const {
	FinishedRuns,
	IdleStreaks,
	isLateEventForFinishedRun,
	needsDaemonCheck,
	settledOutcome,
	STALE_RUN_MS,
} = await import("../extension/src/runReconcile.ts");

const source = (name) =>
	readFile(new URL(`../extension/src/${name}`, import.meta.url), "utf8");

test("a late event for a run that already ended is ignored, a new run is not", () => {
	const finished = new FinishedRuns();
	finished.add("run-1");
	for (const type of ["text", "tool_request", "message_started", "tool_result"])
		assert.equal(
			isLateEventForFinishedRun(type, "run-1", finished),
			true,
			type,
		);
	// The end itself, and a start (always a new id), are never "late".
	assert.equal(isLateEventForFinishedRun("done", "run-1", finished), false);
	assert.equal(isLateEventForFinishedRun("error", "run-1", finished), false);
	assert.equal(
		isLateEventForFinishedRun("run_started", "run-1", finished),
		false,
	);
	// A run that has not ended is untouched.
	assert.equal(isLateEventForFinishedRun("text", "run-2", finished), false);
});

test("the finished-run set stays bounded and forgets the oldest", () => {
	const finished = new FinishedRuns(3);
	for (const id of ["a", "b", "c", "d"]) finished.add(id);
	assert.equal(finished.has("a"), false);
	assert.equal(finished.has("d"), true);
});

test("only a running chat that has gone quiet is checked against the daemon", () => {
	const now = 100_000;
	const quiet = now - STALE_RUN_MS - 1;
	assert.equal(
		needsDaemonCheck({ status: "running", updatedAt: quiet }, now),
		true,
	);
	assert.equal(
		needsDaemonCheck({ status: "running", updatedAt: now - 1_000 }, now),
		false,
	);
	// "Starting…" is just a running chat with no further events yet.
	assert.equal(
		needsDaemonCheck(
			{ status: "running", activity: "Starting…", updatedAt: quiet },
			now,
		),
		true,
	);
	for (const status of ["waiting", "needs_input", "completed", "failed"])
		assert.equal(
			needsDaemonCheck({ status, updatedAt: quiet }, now),
			false,
			status,
		);
});

test("a stuck chat settles to what the saved session says happened", () => {
	assert.equal(
		settledOutcome({ runs: [{ status: "completed" }] }),
		"completed",
	);
	assert.equal(
		settledOutcome({ runs: [{ status: "completed" }, { status: "failed" }] }),
		"failed",
	);
	assert.equal(settledOutcome({ runs: [] }), "completed");
	assert.equal(settledOutcome(undefined), "completed");
});

test("one 'not running' answer never settles a chat that may be starting", () => {
	const streaks = new IdleStreaks();
	assert.equal(streaks.note("s", false), false);
	assert.equal(streaks.note("s", true), false); // it was starting after all
	assert.equal(streaks.note("s", false), false);
	assert.equal(streaks.note("s", false), true);
	// After a reconnect the chat list asks once and one answer is enough.
	assert.equal(streaks.note("t", false, 1), true);
});

test("the chat list and each open chat are wired to the daemon's answer", async () => {
	const squash = (text) => text.replace(/\s+/g, " ");
	const manager = squash(await source("multiChat.ts"));
	assert.ok(
		manager.includes(
			"this.reconcileTimer = setInterval( () => void this.reconcileRunning(), 10_000, );",
		) ||
			manager.includes(
				"this.reconcileTimer = setInterval(() => void this.reconcileRunning(), 10_000);",
			),
	);
	assert.ok(
		manager.includes(
			'if (status === "connected") void this.reconcileRunning(true)',
		),
	);
	assert.ok(
		manager.includes(
			"if (isLateEventForFinishedRun(event.type, runId, this.finishedRuns)) return;",
		),
	);
	assert.ok(manager.includes("controller.settleIfDaemonIdle(sessionId)"));
	assert.ok(manager.includes("clearInterval(this.reconcileTimer)"));
	const chat = squash(await source("chat.ts"));
	assert.ok(chat.includes("settleIfDaemonIdle(sessionId: string): void"));
	assert.ok(chat.includes("if (this.endedRuns.has(runId)) return;"));
	assert.ok(
		chat.includes("setInterval(() => void this.checkStillRunning(), 8_000)"),
	);
});
