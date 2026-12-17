import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	offlineLine,
	QUIET_MINUTES,
	quietLine,
	quietMinutes,
} from "../extension/media/cloud-quiet.mjs";

const at = (iso) => new Date(iso).toISOString();
const now = Date.parse("2026-11-21T13:08:00Z");

test("a running task quiet for five minutes or more is called out, with the minutes", () => {
	assert.equal(QUIET_MINUTES, 5);
	const task = (last) => ({
		live: true,
		activity: [{ at: at(last), text: "3 tool calls, 30s" }],
	});
	assert.equal(quietMinutes(task("2026-11-21T12:56:07Z"), now), 11);
	assert.equal(quietMinutes(task("2026-11-21T13:03:00Z"), now), 5);
	// Not yet.
	assert.equal(quietMinutes(task("2026-11-21T13:03:01Z"), now), 0);
	assert.equal(quietLine(11), "No activity for 11 min");
});

test("a task that is not running, is being cancelled, or has no usable time says nothing", () => {
	const old = [{ at: "2026-11-21T10:00:00Z", text: "x" }];
	assert.equal(quietMinutes({ live: false, activity: old }, now), 0);
	assert.equal(
		quietMinutes({ live: true, cancelling: true, activity: old }, now),
		0,
	);
	assert.equal(quietMinutes({ live: true, activity: [] }, now), 0);
	assert.equal(
		quietMinutes({ live: true, activity: [{ at: "nope", text: "x" }] }, now),
		0,
	);
	// With no activity yet, the task's own times are used.
	assert.equal(
		quietMinutes(
			{ live: true, activity: [], createdAt: "2026-11-21T12:50:00Z" },
			now,
		),
		18,
	);
});

test("the Review row shows it in the subtitle and as a line in the open row", () => {
	const review = readFileSync(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	assert.match(
		review,
		/import \{\s*offlineLine,\s*quietExplanation,\s*quietLine,\s*quietMinutes,\s*subAgentLine,?\s*\} from "\.\/cloud-quiet\.mjs"/,
	);
	assert.match(review, /const quiet = quietMinutes\(task\);/);
	assert.match(review, /quiet\s*\?\s*quietLine\(quiet\)/);
	assert.match(review, /rv-cloud-quiet rv-cloud-stalled/);
});

test("the Cloud tab says when its list is from the last time the server answered", () => {
	const since = "2026-11-21T12:50:00Z";
	assert.equal(
		offlineLine(since, now),
		"Can't reach the HitchQuill server. This list is from 18 min ago; it keeps trying.",
	);
	// Just now, or no usable time: still said, without a number.
	assert.match(offlineLine("2026-11-21T13:07:40Z", now), /may be out of date/);
	assert.match(offlineLine(undefined, now), /may be out of date/);
});

test("the service marks itself offline only when the server is unreachable, and clears it when it answers", () => {
	const cloud = readFileSync(
		new URL("../extension/src/cloudTasks.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		cloud,
		/this\.tasks = await agent\.listCloudTasks\(\);\s*this\.offlineSince = undefined;/,
	);
	assert.match(
		cloud,
		/if \(problem\.kind === "unreachable"\) this\.offlineSince \?\?= Date\.now\(\);/,
	);
	assert.match(
		cloud,
		/offline: \{ since: new Date\(this\.offlineSince\)\.toISOString\(\) \}/,
	);
	const review = readFileSync(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	assert.match(review, /if \(cloud\.offline\)\s*panel\.append\(/);
});
