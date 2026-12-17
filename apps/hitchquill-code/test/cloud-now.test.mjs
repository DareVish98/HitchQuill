import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	describeStep,
	feedChunk,
	newTimeline,
	nowSummary,
} from "../extension/media/cloud-task-parse.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const T0 = Date.parse("2026-11-22T10:30:00Z");
const at = (minutes) => new Date(T0 - minutes * 60_000).toISOString();

function summary(chunks, nowMs = T0) {
	const timeline = newTimeline();
	chunks.forEach((text, index) => {
		const [minutes, body] = Array.isArray(text) ? text : [60 - index, text];
		feedChunk(timeline, { seq: index + 1, at: at(minutes), text: body });
	});
	return nowSummary(timeline, nowMs);
}

test("says what it is doing now, what it has done, what it last said, and its last step", () => {
	const view = summary([
		[30, "Reading the audit report first.\n"],
		[29, "▶ $ git status\n◀ done in 0.1s\n"],
		[29, "▶ readFile docs/audit.md\n◀ done in 0.0s\n"],
		[28, "Handing seven findings to sub-agents.\n"],
		[27, "▶ task start check\n"],
		[27, "▶ task start check\n"],
		[20, "▶ waitFor task task-673\n"],
	]);
	assert.equal(view.now.text, "Waiting for a sub-agent to finish (task-673)");
	assert.equal(view.now.verb, "waiting");
	assert.equal(view.now.ms, 20 * 60_000);
	// task-673 and the two earlier starts are all still running.
	assert.equal(view.now.more, 2);
	assert.match(view.soFar, /ran a command/i);
	assert.match(view.soFar, /read a file/i);
	assert.equal(view.lastSaid, "Handing seven findings to sub-agents.");
	assert.deepEqual(
		{
			text: view.lastStep.text,
			code: view.lastStep.code,
			failed: view.lastStep.failed,
		},
		{ text: "readFile docs/audit.md", code: false, failed: false },
	);
});

test("with no step running it says it is working out what to do next, and for how long", () => {
	const view = summary([[10, "▶ $ pnpm test\n◀ done in 2.0s\n"]]);
	assert.equal(view.now.text, "Working out what to do next");
	assert.equal(view.now.verb, "for");
	assert.equal(view.now.ms, 10 * 60_000);
	assert.equal(view.lastStep.text, "$ pnpm test");
	assert.equal(view.lastStep.code, true);
});

test("a command that failed is the last step, marked failed, and counted", () => {
	const view = summary(["▶ $ make\nboom\n◀ failed: exited with 2 in 1.5s\n"]);
	assert.equal(view.lastStep.failed, true);
	assert.equal(view.failed, 1);
	assert.match(view.soFar, /1 failed/);
});

test("an empty log has nothing to say", () => {
	const view = summary([]);
	assert.equal(view.now, undefined);
	assert.equal(view.soFar, "");
	assert.equal(view.lastSaid, "");
	assert.equal(view.lastStep, undefined);
});

test("a long thing the agent said is cut, and steps are described in words", () => {
	const view = summary([`${"word ".repeat(80)}\n`]);
	assert.ok(view.lastSaid.length <= 160);
	assert.ok(view.lastSaid.endsWith("…"));
	assert.equal(
		describeStep({ tool: "task", title: "task start" }),
		"Running a sub-agent",
	);
	assert.equal(describeStep({ tool: "run", title: "$ ls" }), "$ ls");
});

test("an open row asks the app to read what its task is doing, and the app adds to it", () => {
	const page = read("../extension/media/review.js");
	const host = read("../extension/src/cloudTasks.ts");
	// The row asks when opened and says when it is closed.
	assert.match(page, /act\(\{ type: "cloudWatch", id: task\.id, on: true \}\)/);
	assert.match(
		page,
		/act\(\{ type: "cloudWatch", id: task\.id, on: false \}\)/,
	);
	assert.match(
		page,
		/import \{ feedChunk, newTimeline, nowSummary \} from "\.\/cloud-task-parse\.mjs"/,
	);
	// The block shows the four facts, from the activity log.
	for (const label of ['"Now"', '"So far"', '"Last said"', '"Last step"'])
		assert.ok(page.includes(label), label);
	// The host reads the whole activity log once, then only what is after it.
	assert.match(host, /case "cloudWatch":/);
	assert.match(host, /private async refreshNow\(id: string\)/);
	assert.match(host, /stream: "activity",/);
	assert.match(
		host,
		/this\.nowWatch\.has\(task\.id\) && this\.nowLogs\.get\(task\.id\)/,
	);
	// Polling runs only while a log or a watched row needs it.
	assert.match(host, /this\.logsOpen\.size > 0 \|\| this\.nowWatch\.size > 0/);
});
