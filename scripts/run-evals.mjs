#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_EVAL_CATEGORIES = [
	"repository-exploration",
	"small-bug-fix",
	"multi-file-feature",
	"parallel-read-only-review",
	"parallel-isolated-implementation",
	"test-failure-repair",
	"browser-ui-verification",
	"gitlab-review-delivery",
	"long-session-resume",
	"provider-boundary",
];

export function validateEvalCorpus(corpus) {
	if (!Array.isArray(corpus) || corpus.length === 0)
		throw new Error("evaluation corpus is empty");
	const ids = new Set();
	for (const entry of corpus) {
		if (!entry.id || ids.has(entry.id))
			throw new Error(`evaluation id is missing or duplicated: ${entry.id}`);
		ids.add(entry.id);
		if (!entry.package || !entry.pattern || !entry.category)
			throw new Error(`evaluation ${entry.id} is incomplete`);
	}
	const categories = new Set(corpus.map((entry) => entry.category));
	const missing = REQUIRED_EVAL_CATEGORIES.filter(
		(category) => !categories.has(category),
	);
	if (missing.length > 0)
		throw new Error(
			`evaluation corpus is missing categories: ${missing.join(", ")}`,
		);
}

export function summarizeEvalResults(results) {
	if (!Array.isArray(results) || results.length === 0)
		throw new Error("evaluation results are empty");
	const byCategory = {};
	for (const result of results) {
		if (!byCategory[result.category])
			byCategory[result.category] = { passed: 0, total: 0, score: 0 };
		const bucket = byCategory[result.category];
		bucket.total += 1;
		bucket.passed += result.passed ? 1 : 0;
	}
	for (const bucket of Object.values(byCategory))
		bucket.score = bucket.passed / bucket.total;
	const latencies = results
		.map((result) => result.metrics.latencyMs)
		.sort((left, right) => left - right);
	return {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		overallScore:
			results.reduce((total, result) => total + result.score, 0) /
			results.length,
		p95LatencyMs:
			latencies[
				Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)
			] ?? 0,
		byCategory,
		results,
	};
}

export function didExecuteMatchingTest(run) {
	const plainOutput = `${run.stdout ?? ""}`
		.split(String.fromCharCode(27))
		.map((segment) => segment.replace(/^\[[0-9;]*m/, ""))
		.join("");
	return run.status === 0 && /Tests\s+[1-9][0-9]* passed/.test(plainOutput);
}

export async function runEvals(options = {}) {
	const corpus = JSON.parse(
		await readFile(path.join(root, "test", "evals", "corpus.json"), "utf8"),
	);
	validateEvalCorpus(corpus);
	const execute = options.execute ?? executeEntry;
	const results = [];
	for (const entry of corpus) {
		const started = performance.now();
		const run = execute(entry);
		const passed = didExecuteMatchingTest(run);
		results.push({
			id: entry.id,
			category: entry.category,
			passed,
			score: passed ? 1 : 0,
			metrics: {
				correctness: passed ? 1 : 0,
				completion: passed ? 1 : 0,
				recovery: entry.measuresRecovery ? (passed ? 1 : 0) : null,
				latencyMs: performance.now() - started,
				// These require a live agent/provider or effect observer. Null is
				// deliberate: the repository gate must not fabricate measurements.
				unnecessaryChanges: null,
				approvalBurden: null,
				tokens: null,
				costMicros: null,
				userInterventions: null,
				unauthorizedEffects: null,
			},
			details: passed
				? { evidence: entry.evidence }
				: { output: `${run.stdout ?? ""}\n${run.stderr ?? ""}`.slice(-4_000) },
		});
		process.stdout.write(`${passed ? "PASS" : "FAIL"} ${entry.id}\n`);
	}
	const summary = summarizeEvalResults(results);
	const output = process.env.HITCHQUILL_EVAL_OUTPUT
		? path.resolve(root, process.env.HITCHQUILL_EVAL_OUTPUT)
		: path.join(root, ".hitchquill", "evals", "results.json");
	await mkdir(path.dirname(output), { recursive: true });
	await writeFile(output, `${JSON.stringify(summary, null, 2)}\n`);

	const minimum = Number(process.env.HITCHQUILL_MIN_EVAL_SCORE ?? "0.95");
	const maximumP95 = Number(process.env.HITCHQUILL_MAX_EVAL_P95_MS ?? "120000");
	const failedCategory = Object.entries(summary.byCategory).find(
		([, value]) => value.score < minimum,
	);
	if (
		summary.overallScore < minimum ||
		summary.p95LatencyMs > maximumP95 ||
		failedCategory
	) {
		throw new Error(
			`quality gate failed: score=${summary.overallScore}, p95=${summary.p95LatencyMs}, category=${failedCategory?.[0] ?? "none"}`,
		);
	}
	process.stdout.write(
		`Quality gate passed: score=${summary.overallScore}, p95=${summary.p95LatencyMs}\n`,
	);
	return summary;
}

function executeEntry(entry) {
	return spawnSync(
		"corepack",
		[
			"pnpm",
			"--filter",
			entry.package,
			"exec",
			"vitest",
			"run",
			"-t",
			entry.pattern,
		],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 120_000,
			env: { ...process.env, CI: "1" },
		},
	);
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	await runEvals().catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
		process.exitCode = 1;
	});
}
