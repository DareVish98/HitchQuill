import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	CI_JOB_ICON,
	CI_JOB_LABEL,
	ciDuration,
	ciGraphStages,
	ciJobIcon,
	ciJobLabel,
	ciStageProgress,
	ciStageSummary,
} from "../extension/media/ci-graph.mjs";
import { ICON_NAMES } from "../extension/media/icons.mjs";

const source = (file) =>
	readFileSync(new URL(`../extension/media/${file}`, import.meta.url), "utf8");

test("every job state has a word and an icon that exists", () => {
	assert.deepEqual(Object.keys(CI_JOB_LABEL), Object.keys(CI_JOB_ICON));
	for (const [status, name] of Object.entries(CI_JOB_ICON))
		assert.ok(ICON_NAMES.includes(name), `${status}: icon ${name}`);
	assert.equal(ciJobLabel("pending"), "Pending");
	assert.equal(ciJobLabel("odd"), "odd");
	assert.equal(ciJobIcon("odd"), "circle");
});

test("a stage reads as progress and as a sentence", () => {
	const stage = {
		name: "build",
		status: "running",
		passed: 2,
		total: 5,
		jobs: [],
	};
	assert.equal(ciStageProgress(stage), "2/5");
	assert.equal(ciStageSummary(stage), "build: Running, 2 of 5 jobs passed");
	assert.equal(
		ciStageSummary({ name: "x", status: "passed", passed: 1, total: 1 }),
		"x: Passed, 1 of 1 job passed",
	);
});

test("the graph draws stages with jobs, else falls back to the flat list", () => {
	const job = { name: "a", status: "passed" };
	const stages = [
		{ name: "one", jobs: [job] },
		{ name: "empty", jobs: [] },
	];
	assert.deepEqual(ciGraphStages({ stages }), [stages[0]]);
	assert.equal(ciGraphStages({ stages: [] }), undefined);
	assert.equal(ciGraphStages({}), undefined);
	assert.equal(ciGraphStages(undefined), undefined);
});

test("durations are short", () => {
	assert.equal(ciDuration(45), "45s");
	assert.equal(ciDuration(120), "2m");
	assert.equal(ciDuration(3900), "1h 5m");
	assert.equal(ciDuration(-1), "");
});

test("the card draws the graph accessibly", () => {
	const review = source("ci-graph-ui.mjs");
	const css = source("review.css");
	assert.match(review, /from "\.\/ci-graph\.mjs"/);
	assert.match(source("review.js"), /createCiGraph/);
	assert.match(source("pipeline.js"), /createCiGraph/);
	// Full names, no ellipsis; status icons carry a label; jobs link out.
	assert.match(
		review,
		/icon\(ciJobIcon\(job\.status\), \{ size: "sm", label \}\)/,
	);
	assert.match(review, /el\("a", "rv-ci-gjob"\)/);
	assert.match(review, /"aria-label", "Pipeline stages"/);
	const name = css.match(/\.rv-ci-gjob-name \{[^}]*\}/)?.[0] ?? "";
	assert.doesNotMatch(name, /ellipsis|nowrap/);
	assert.match(name, /overflow-wrap: anywhere/);
	// The spinner stops for people who ask for less motion.
	assert.match(
		css,
		/prefers-reduced-motion: reduce\) \{\s*\.rv-ci-gjob\[data-status="running"\] \.t-icon:first-child \{\s*animation: none;/,
	);
});

test("failed jobs offer retry, manual ones play, the rest nothing", async () => {
	const { ciJobAction, ciDownstreamsOf, ciGraphColumns } = await import(
		"../extension/media/ci-graph.mjs"
	);
	assert.equal(ciJobAction({ id: 1, status: "failed" }), "retry");
	assert.equal(ciJobAction({ id: 1, status: "warning" }), "retry");
	assert.equal(ciJobAction({ id: 1, status: "canceled" }), "retry");
	assert.equal(ciJobAction({ id: 1, status: "manual" }), "play");
	assert.equal(ciJobAction({ id: 1, status: "passed" }), undefined);
	assert.equal(ciJobAction({ status: "failed" }), undefined);
	const stages = [
		{ name: "a", jobs: [{ name: "x", downstream: { id: 2, stages: [] } }] },
		{ name: "b", jobs: [{ name: "y" }] },
	];
	assert.equal(ciDownstreamsOf(stages).length, 1);
	assert.equal(ciGraphColumns(stages), 3);
	assert.equal(ciGraphColumns([{ name: "a", jobs: [] }]), 1);
});
