import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";
import { scheduleModule } from "./schedule-module.mjs";

const require = createRequire(import.meta.url);
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(
		await readFile(
			new URL("../extension/src/scheduledTasks.ts", import.meta.url),
			"utf8",
		),
		{ loader: "ts", format: "cjs", target: "node20" },
	).code,
)(
	(name) =>
		name === "@hitchquill/core/schedule" ? scheduleModule : require(name),
	module,
	module.exports,
);
const {
	ScheduledTaskStore,
	Scheduler,
	ScheduledTaskError,
	validateTaskInput,
	taskSummary,
	RUNS_KEPT_PER_TASK,
	MAX_TASKS,
} = module.exports;

const daily9 = { kind: "daily", time: "09:00", timezone: "UTC" };
const input = (over = {}) => ({
	name: "Morning review",
	prompt: "Summarise what changed overnight",
	folder: "/work/app",
	schedule: daily9,
	...over,
});

/** A store on a temporary file, with a clock the test moves. */
async function fixture(start = "2026-11-20T10:00:00Z") {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-scheduled-"));
	const clock = { now: new Date(start) };
	const now = () => new Date(clock.now);
	const path = join(dir, "scheduled-tasks.json");
	return {
		dir,
		path,
		clock,
		now,
		store: new ScheduledTaskStore(path, now),
		cleanup: () => rm(dir, { recursive: true, force: true }),
		launcher: () => {
			const launched = [];
			return {
				launched,
				launch: async (task, run) => {
					launched.push({ task: task.name, run: run.id, kind: run.kind });
					return { sessionId: `chat-${launched.length}` };
				},
			};
		},
	};
}

test("a task needs a name, a prompt, a folder and a usable schedule", () => {
	assert.throws(() => validateTaskInput(input({ name: " " })), /name/);
	assert.throws(
		() => validateTaskInput(input({ prompt: "" })),
		/what the task/,
	);
	// No project is needed: not on this computer, and not in the cloud, where a
	// task with none brings the files the person chooses.
	assert.equal(validateTaskInput(input({ folder: "" })).folder, "");
	assert.equal(
		validateTaskInput(input({ folder: "", place: "cloud" })).place,
		"cloud",
	);
	// A thinking effort is kept when it is one of the list, and refused otherwise.
	assert.equal(validateTaskInput(input({ effort: "high" })).effort, "high");
	assert.equal(validateTaskInput(input({ effort: " " })).effort, undefined);
	assert.throws(
		() => validateTaskInput(input({ effort: "extreme" })),
		/thinking effort/,
	);
	assert.throws(
		() =>
			validateTaskInput(
				input({
					schedule: {
						kind: "interval",
						everyMinutes: 5,
						anchor: "2026-11-20T00:00:00Z",
						timezone: "UTC",
					},
				}),
			),
		/every 15 minutes/,
	);
	assert.throws(
		() => validateTaskInput(input({ permissions: "root" })),
		/read-only or trusted/,
	);
	const good = validateTaskInput(input());
	assert.equal(
		good.permissions,
		"read-only",
		"read-only unless chosen otherwise",
	);
	assert.equal(good.place, "computer");
});

test("a new task runs from now on, never for moments before it was made", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		assert.equal(task.handledThrough, "2026-11-20T10:00:00.000Z");
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		// 09:00 on the 20th has gone by; nothing is due.
		assert.deepEqual(await scheduler.tick(), []);
		assert.equal(launched.length, 0);
	} finally {
		await f.cleanup();
	}
});

test("a task runs once at its time, and not again", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		const started = await scheduler.tick();
		assert.equal(started.length, 1);
		assert.equal(started[0].kind, "scheduled");
		assert.equal(started[0].slot, "2026-11-21T09:00:00.000Z");
		await scheduler.tick();
		f.clock.now = new Date("2026-11-21T09:05:00Z");
		await scheduler.tick();
		assert.equal(launched.length, 1);
		// The chat the run started is on its record.
		const { runs } = await f.store.list();
		assert.equal(runs[0].sessionId, "chat-1");
		assert.equal(runs[0].taskId, task.id);
		// The next day it runs again (once that run has finished).
		await f.store.finishBySession("chat-1", "completed");
		f.clock.now = new Date("2026-11-22T09:00:05Z");
		await scheduler.tick();
		assert.equal(launched.length, 2);
	} finally {
		await f.cleanup();
	}
});

test("two windows sharing the file start a run exactly once", async () => {
	const f = await fixture();
	try {
		await f.store.create(input());
		const one = f.launcher();
		const two = f.launcher();
		const windowOne = new Scheduler({
			store: f.store,
			launch: one.launch,
			handles: () => true,
			now: f.now,
		});
		const windowTwo = new Scheduler({
			store: new ScheduledTaskStore(f.path, f.now),
			launch: two.launch,
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await Promise.all([windowOne.tick(), windowTwo.tick()]);
		assert.equal(one.launched.length + two.launched.length, 1);
		assert.equal((await f.store.list()).runs.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("after the computer was off, the latest missed run starts once", async () => {
	const f = await fixture();
	try {
		await f.store.create(input());
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		// Opened at 20:00 on the 23rd: the 21st, 22nd and 23rd were all missed.
		f.clock.now = new Date("2026-11-23T20:00:00Z");
		const started = await scheduler.tick();
		assert.equal(started.length, 1);
		assert.equal(started[0].kind, "catch-up");
		assert.equal(started[0].slot, "2026-11-23T09:00:00.000Z");
		await scheduler.tick();
		assert.equal(launched.length, 1);
	} finally {
		await f.cleanup();
	}
});

for (const [policy, asked] of [
	["skip", false],
	["ask", true],
]) {
	test(`missed runs set to "${policy}" are recorded as skipped, not started`, async () => {
		const f = await fixture();
		try {
			await f.store.create(input());
			const { launched, launch } = f.launcher();
			const told = [];
			const scheduler = new Scheduler({
				store: f.store,
				launch,
				handles: () => true,
				now: f.now,
				missed: () => policy,
				onMissed: (_task, ask) => told.push(ask),
			});
			f.clock.now = new Date("2026-11-23T20:00:00Z");
			assert.deepEqual(await scheduler.tick(), []);
			assert.equal(launched.length, 0);
			const { runs } = await f.store.list();
			assert.equal(runs.length, 1);
			assert.equal(runs[0].status, "skipped");
			assert.deepEqual(told, [asked]);
			// A run only a little late (a slow tick) still starts.
			f.clock.now = new Date("2026-11-24T09:03:00Z");
			assert.equal((await scheduler.tick()).length, 1);
		} finally {
			await f.cleanup();
		}
	});
}

test("a run missed by more than a day is recorded as skipped, not started", async () => {
	const f = await fixture();
	try {
		await f.store.create(
			input({
				schedule: { kind: "weekly", days: [1], time: "09:00", timezone: "UTC" },
			}),
		);
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		// Monday 23 November 09:00 passes with the computer off; it is Wednesday.
		f.clock.now = new Date("2026-11-25T10:00:00Z");
		assert.deepEqual(await scheduler.tick(), []);
		assert.equal(launched.length, 0);
		const { runs } = await f.store.list();
		assert.equal(runs.length, 1);
		assert.equal(runs[0].status, "skipped");
		assert.match(runs[0].reason, /off for more than a day/);
	} finally {
		await f.cleanup();
	}
});

test("a due run waits while nothing can start a chat, then starts", async () => {
	const f = await fixture();
	try {
		await f.store.create(input());
		const { launched, launch } = f.launcher();
		let ready = false;
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			canRun: async () => ready,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 0);
		assert.equal((await f.store.list()).runs.length, 0, "nothing is used up");
		ready = true;
		f.clock.now = new Date("2026-11-21T09:30:00Z");
		await scheduler.tick();
		assert.equal(launched.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("only the window with the task's project open starts it", async () => {
	const f = await fixture();
	try {
		await f.store.create(input({ folder: "/work/other" }));
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: (task) => task.folder === "/work/app",
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 0);
		// Opened later, within the day, it catches up.
		const opened = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T15:00:00Z");
		await opened.tick();
		assert.equal(launched.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("a paused task does not run, and resuming does not replay what it missed", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		await f.store.setEnabled(task.id, false);
		f.clock.now = new Date("2026-11-22T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 0);
		await f.store.setEnabled(task.id, true);
		await scheduler.tick();
		assert.equal(launched.length, 0, "the paused days are not replayed");
		f.clock.now = new Date("2026-11-23T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 1);
	} finally {
		await f.cleanup();
	}
});

test("changing the schedule starts it afresh from now", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		f.clock.now = new Date("2026-11-22T12:00:00Z");
		const changed = await f.store.update(
			task.id,
			input({ schedule: { kind: "daily", time: "08:00", timezone: "UTC" } }),
		);
		assert.equal(changed.handledThrough, "2026-11-22T12:00:00.000Z");
		const same = await f.store.update(
			task.id,
			input({
				name: "Renamed",
				schedule: { kind: "daily", time: "08:00", timezone: "UTC" },
			}),
		);
		assert.equal(same.handledThrough, "2026-11-22T12:00:00.000Z");
		assert.equal(same.name, "Renamed");
	} finally {
		await f.cleanup();
	}
});

test("a run that cannot start is recorded as failed with the reason, and not retried", async () => {
	const f = await fixture();
	try {
		await f.store.create(input());
		let attempts = 0;
		const scheduler = new Scheduler({
			store: f.store,
			launch: async () => {
				attempts++;
				throw new Error("Sign in to Databricks first.");
			},
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		await scheduler.tick();
		assert.equal(attempts, 1);
		const { runs } = await f.store.list();
		assert.equal(runs[0].status, "failed");
		assert.equal(runs[0].reason, "Sign in to Databricks first.");
	} finally {
		await f.cleanup();
	}
});

test("run now starts a chat without touching the schedule", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-20T11:00:00Z");
		const run = await scheduler.runNow(task.id);
		assert.equal(run.kind, "manual");
		assert.equal(launched.length, 1);
		const { tasks } = await f.store.list();
		assert.equal(tasks[0].handledThrough, "2026-11-20T10:00:00.000Z");
		// The 21st still runs on schedule.
		await f.store.finishBySession("chat-1", "completed");
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 2);
	} finally {
		await f.cleanup();
	}
});

test("a chat finishing marks its run, and old runs are pruned", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const { launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		const first = await scheduler.runNow(task.id);
		const finished = await f.store.finishBySession("chat-1", "completed");
		assert.equal(finished.id, first.id);
		assert.equal(finished.status, "completed");
		for (let i = 0; i < RUNS_KEPT_PER_TASK + 5; i++) {
			f.clock.now = new Date(f.clock.now.getTime() + 60_000);
			await scheduler.runNow(task.id);
		}
		const { runs } = await f.store.list();
		assert.equal(runs.length, RUNS_KEPT_PER_TASK);
	} finally {
		await f.cleanup();
	}
});

test("several windows creating tasks at once lose none, and the count is limited", async () => {
	const f = await fixture();
	try {
		const stores = Array.from(
			{ length: 6 },
			() => new ScheduledTaskStore(f.path, f.now),
		);
		await Promise.all(
			stores.map((store, i) => store.create(input({ name: `Task ${i}` }))),
		);
		assert.equal((await f.store.list()).tasks.length, 6);
		for (let i = 6; i < MAX_TASKS; i++)
			await f.store.create(input({ name: `Task ${i}` }));
		await assert.rejects(
			f.store.create(input({ name: "One too many" })),
			(error) =>
				error instanceof ScheduledTaskError &&
				/25 scheduled tasks/.test(error.message),
		);
	} finally {
		await f.cleanup();
	}
});

test("a lock left by a window that crashed does not block the others", async () => {
	const f = await fixture();
	try {
		const { mkdir, utimes } = await import("node:fs/promises");
		await mkdir(`${f.path}.lock`, { recursive: true });
		const old = new Date(Date.now() - 120_000);
		await utimes(`${f.path}.lock`, old, old);
		const task = await f.store.create(input());
		assert.ok(task.id);
	} finally {
		await f.cleanup();
	}
});

test("the Library row says the schedule in words and when it next runs", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const row = taskSummary(task, [], new Date("2026-11-20T10:00:00Z"));
		assert.equal(row.when, "Every day at 9:00 AM");
		assert.equal(row.next, "2026-11-21T09:00:00.000Z");
		const paused = await f.store.setEnabled(task.id, false);
		assert.equal(taskSummary(paused, [], new Date()).next, undefined);
	} finally {
		await f.cleanup();
	}
});

test("a task runs in a new chat each time, or always in one chosen chat", () => {
	assert.equal(validateTaskInput(input()).chatMode, "new");
	const existing = validateTaskInput(
		input({ chatMode: "existing", chatId: " chat-7 " }),
	);
	assert.equal(existing.chatMode, "existing");
	assert.equal(existing.chatId, "chat-7");
	// No chat yet: the first run starts one and keeps it.
	const unpicked = validateTaskInput(input({ chatMode: "existing" }));
	assert.equal(unpicked.chatMode, "existing");
	assert.equal(unpicked.chatId, undefined);
	assert.throws(
		() => validateTaskInput(input({ chatMode: "sideways" })),
		/new chat each time/,
	);
	// A cloud task's results can go to one chat, or stay in the Library.
	assert.equal(
		validateTaskInput(
			input({ chatMode: "existing", chatId: "c", place: "cloud" }),
		).chatMode,
		"existing",
	);
	assert.equal(
		validateTaskInput(input({ chatMode: "existing", place: "cloud" })).chatMode,
		"existing",
	);
	assert.equal(
		validateTaskInput(input({ chatMode: "none", place: "cloud" })).chatMode,
		"none",
	);
	assert.throws(
		() => validateTaskInput(input({ chatMode: "none" })),
		/new chat each time/,
	);
	// Where new chats are filed means nothing for a chat that already exists.
	assert.equal(
		validateTaskInput(
			input({ chatMode: "existing", chatId: "c", filingFolderId: "f" }),
		).filingFolderId,
		undefined,
	);
	assert.equal(
		validateTaskInput(input({ filingFolderId: "f1" })).filingFolderId,
		"f1",
	);
});

test("switching a task back to a new chat forgets the old chat, and a cleared model is gone", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(
			input({ chatMode: "existing", chatId: "chat-7", model: "m1" }),
		);
		assert.equal(task.chatId, "chat-7");
		const changed = await f.store.update(task.id, input());
		assert.equal(changed.chatMode, "new");
		assert.equal(changed.chatId, undefined);
		assert.equal(changed.model, undefined);
		assert.ok(!("chatId" in (await f.store.list()).tasks[0]));
	} finally {
		await f.cleanup();
	}
});

test("a task that keeps running in one chat finishes the right run each time", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(
			input({ chatMode: "existing", chatId: "chat-7" }),
		);
		const a = await f.store.recordManual(task.id);
		await f.store.updateRun(a.id, { sessionId: "chat-7", runId: "run-a" });
		f.clock.now = new Date(f.clock.now.getTime() + 60_000);
		const b = await f.store.recordManual(task.id);
		await f.store.updateRun(b.id, { sessionId: "chat-7", runId: "run-b" });
		// The second run ends first: it is the second that finishes.
		const finished = await f.store.finishBySession(
			"chat-7",
			"completed",
			undefined,
			"run-b",
		);
		assert.equal(finished.id, b.id);
		const { runs } = await f.store.list();
		assert.deepEqual(
			runs.map((run) => [run.runId, run.status]),
			[
				["run-a", "running"],
				["run-b", "completed"],
			],
		);
	} finally {
		await f.cleanup();
	}
});

test("one run at a time: a run due while the last is going is skipped", async () => {
	const f = await fixture();
	try {
		await f.store.create(input());
		const { launched, launch } = f.launcher();
		const scheduler = new Scheduler({
			store: f.store,
			launch,
			handles: () => true,
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		f.clock.now = new Date("2026-11-22T09:00:10Z");
		await scheduler.tick();
		assert.equal(launched.length, 1);
		const { runs } = await f.store.list();
		const skipped = runs.find((run) => run.status === "skipped");
		assert.match(skipped.reason, /still going/);
	} finally {
		await f.cleanup();
	}
});

test("a run that stopped without saying so is failed, and one that could not start is tried again once", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const ended = [];
		let fail = true;
		let calls = 0;
		const scheduler = new Scheduler({
			store: f.store,
			launch: async () => {
				calls += 1;
				if (fail) throw new Error("the agent is not running");
				return { sessionId: "chat-r" };
			},
			handles: () => true,
			active: async () => false,
			onEnded: (_task, run, then) => ended.push([run.status, then]),
			now: f.now,
		});
		f.clock.now = new Date("2026-11-21T09:00:10Z");
		await scheduler.tick();
		assert.deepEqual(ended, [["failed", "retry"]]);
		let { tasks } = await f.store.list();
		assert.ok(tasks[0].retryAt);
		// Five minutes on, it is tried once more.
		fail = false;
		f.clock.now = new Date("2026-11-21T09:05:20Z");
		await scheduler.tick();
		assert.equal(calls, 2);
		({ tasks } = await f.store.list());
		assert.equal(tasks[0].retryAt, undefined);
		let { runs } = await f.store.list();
		assert.equal(runs.at(-1).kind, "retry");
		// Its chat goes quiet with no word: ten minutes on, it is failed.
		f.clock.now = new Date("2026-11-21T09:20:00Z");
		await scheduler.tick();
		({ runs } = await f.store.list());
		const retried = runs.find((run) => run.kind === "retry");
		assert.equal(retried.status, "failed");
		assert.match(retried.reason, /stopped without finishing/);
		assert.equal(ended.length, 2);
		assert.equal(task.id, tasks[0].id);
	} finally {
		await f.cleanup();
	}
});

test("three failed runs in a row pause the task, and resuming clears why", async () => {
	const f = await fixture();
	try {
		const task = await f.store.create(input());
		const ended = [];
		const scheduler = new Scheduler({
			store: f.store,
			launch: async () => {
				throw new Error("no agent");
			},
			handles: () => true,
			onEnded: (_task, _run, then) => ended.push(then),
			now: f.now,
		});
		// Run now never retries; three manual failures pause it.
		await scheduler.runNow(task.id).catch(() => undefined);
		await scheduler.runNow(task.id).catch(() => undefined);
		await scheduler.runNow(task.id).catch(() => undefined);
		assert.deepEqual(ended, [undefined, undefined, "paused"]);
		let { tasks } = await f.store.list();
		assert.equal(tasks[0].enabled, false);
		assert.match(tasks[0].pausedReason, /3 failed runs in a row/);
		await f.store.setEnabled(task.id, true);
		({ tasks } = await f.store.list());
		assert.equal(tasks[0].pausedReason, undefined);
	} finally {
		await f.cleanup();
	}
});

test("an on-demand cloud task may be asked for in Slack, with its settings checked", () => {
	const slackAsk = {
		enabled: true,
		description: "  Reviews a merge request  ",
		mayComment: false,
		channels: ["c0123abcd", "C0123ABCD"],
	};
	const saved = validateTaskInput(
		input({ place: "cloud", onDemand: true, slackAsk }),
	);
	assert.equal(saved.onDemand, true);
	assert.deepEqual(saved.slackAsk, {
		enabled: true,
		description: "Reviews a merge request",
		mayComment: false,
		channels: ["C0123ABCD"],
	});
	// Slack asks only for a task that runs when asked, and on this computer
	// neither applies.
	assert.throws(
		() => validateTaskInput(input({ place: "cloud", slackAsk })),
		/runs when asked/,
	);
	const local = validateTaskInput(input({ onDemand: true, slackAsk }));
	assert.equal(local.onDemand, undefined);
	assert.equal(local.slackAsk, undefined);
	assert.throws(
		() =>
			validateTaskInput(
				input({
					place: "cloud",
					onDemand: true,
					slackAsk: { ...slackAsk, description: " " },
				}),
			),
		/what the task does/,
	);
	assert.throws(
		() =>
			validateTaskInput(
				input({
					place: "cloud",
					onDemand: true,
					slackAsk: { ...slackAsk, channels: ["#general"] },
				}),
			),
		/not a Slack channel ID/,
	);
});

test("an on-demand task has no next run", () => {
	const task = {
		...validateTaskInput(input({ place: "cloud", onDemand: true })),
		id: "t1",
		createdAt: "2026-11-20T10:00:00Z",
	};
	const summary = taskSummary(task, [], new Date("2026-11-20T10:00:00Z"));
	assert.equal(summary.when, "When asked");
	assert.equal(summary.next, undefined);
});
