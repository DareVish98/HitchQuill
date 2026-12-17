import assert from "node:assert/strict";
import test from "node:test";
import {
	didExecuteMatchingTest,
	REQUIRED_EVAL_CATEGORIES,
	summarizeEvalResults,
	validateEvalCorpus,
} from "../scripts/run-evals.mjs";

test("eval corpus requires every roadmap journey and rejects duplicate ids", () => {
	const corpus = REQUIRED_EVAL_CATEGORIES.map((category, index) => ({
		id: `case-${index}`,
		category,
		package: "@hitchquill/core",
		pattern: "test",
	}));
	assert.doesNotThrow(() => validateEvalCorpus(corpus));
	assert.throws(
		() => validateEvalCorpus([...corpus, corpus[0]]),
		/missing or duplicated/,
	);
	assert.throws(
		() => validateEvalCorpus(corpus.slice(1)),
		/missing categories/,
	);
});

test("evals fail when a test filter silently matches no tests", () => {
	assert.equal(
		didExecuteMatchingTest({
			status: 0,
			stdout: "Test Files 10 skipped\nTests 100 skipped",
		}),
		false,
	);
	assert.equal(
		didExecuteMatchingTest({ status: 0, stdout: "Tests 1 passed (1)" }),
		true,
	);
});

test("eval summary keeps unavailable cost and effect metrics honest", () => {
	const summary = summarizeEvalResults([
		{
			id: "one",
			category: "recovery",
			passed: true,
			score: 1,
			metrics: {
				latencyMs: 10,
				costMicros: null,
				unauthorizedEffects: null,
			},
		},
	]);
	assert.equal(summary.overallScore, 1);
	assert.equal(summary.p95LatencyMs, 10);
	assert.equal(summary.results[0].metrics.costMicros, null);
	assert.equal(summary.results[0].metrics.unauthorizedEffects, null);
});
