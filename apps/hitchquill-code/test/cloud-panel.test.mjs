import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const page = read("../extension/media/review.js");
const css = read("../extension/media/review.css");

function slice(source, from, to) {
	const start = source.indexOf(from);
	assert.ok(start >= 0, `missing ${from}`);
	const end = source.indexOf(to, start + from.length);
	assert.ok(end > start, `missing ${to}`);
	return source.slice(start, end);
}

// Arrays made inside the sandbox are another realm's; compare plain copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

const helpers = runInNewContext(
	`${slice(page, '/** "1950s" as', "/** Seconds, in the person's time")}\n({ spanText, cloudProgressLines })`,
	{ Number, Math },
);

test("a duration reads like a person would say it", () => {
	assert.equal(helpers.spanText(30), "30s");
	assert.equal(helpers.spanText(60), "1m");
	assert.equal(helpers.spanText(1950), "32m 30s");
	assert.equal(helpers.spanText(3_900), "1h 5m");
	assert.equal(helpers.spanText(-4), "0s");
});

test("the many 'N tool calls' counters become one latest line, the milestones stay", () => {
	const lines = helpers.cloudProgressLines([
		{ at: "2026-11-22T09:55:14Z", text: "Started on a worker" },
		{ at: "2026-11-22T09:55:20Z", text: "Working on branch x" },
		{ at: "2026-11-22T09:55:45Z", text: "15 tool calls, 30s" },
		{ at: "2026-11-22T09:56:15Z", text: "22 tool calls, 60s" },
		{ at: "2026-11-22T10:27:44Z", text: "44 tool calls, 1950s" },
	]);
	assert.deepEqual(plain(lines.map((line) => line.text)), [
		"Started on a worker",
		"Working on branch x",
		"44 tool calls so far, running for 32m 30s",
	]);
	// The time kept is when the count last changed: when it last did anything.
	assert.equal(lines.at(-1).at, "2026-11-22T10:27:44Z");
	assert.deepEqual(
		plain(
			helpers
				.cloudProgressLines([{ at: "t", text: "1 tool call, 5s" }])
				.map((l) => l.text),
		),
		["1 tool call so far, running for 5s"],
	);
	assert.equal(helpers.cloudProgressLines([]).length, 0);
});

test("the panel's lists scroll inside themselves and do not push or scroll the page", () => {
	const activity = slice(css, ".rv-cloud-log {", "}");
	assert.match(activity, /max-height: min\(10em, 30vh\)/);
	assert.match(activity, /overflow: auto/);
	assert.match(activity, /overscroll-behavior: contain/);
	const log = slice(css, ".rv-cloud-logtext {", "}");
	assert.match(log, /max-height: min\(16em, 40vh\)/);
	assert.match(log, /overscroll-behavior: contain/);
});

test("each task has a button that opens its progress and output in a tab", () => {
	assert.match(page, /"View progress & output"/);
	assert.match(page, /act\(\{ type: "cloudOpenDetail", id: task\.id \}\)/);
});
