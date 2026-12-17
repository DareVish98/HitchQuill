#!/usr/bin/env node
/**
 * Auto-model benchmark: runs the business-style tasks in tasks.json across
 * chat models behind an OpenAI-compatible gateway, has a judge model score
 * each answer against its rubric, and records cost, latency and quality.
 *
 * Nothing is spent by default. Without --run this prints the plan and an
 * estimate. A paid run needs --run and --confirm-spend=<usd> that is at least
 * the estimate, and stops on its own if the running cost passes that figure.
 *
 *   node scripts/auto-model-benchmark/run.mjs --list-models
 *   node scripts/auto-model-benchmark/run.mjs --models a,b --judge j --prices prices.json
 *   node scripts/auto-model-benchmark/run.mjs --models a,b --judge j --prices prices.json \
 *        --run --confirm-spend=25 --out results.jsonl
 *
 * Environment: BENCH_BASE_URL (OpenAI-compatible root) and BENCH_API_KEY, or
 * --databricks to use the signed-in Databricks CLI profile (DATABRICKS_HOST and
 * DATABRICKS_CONFIG_PROFILE); its short-lived token is held in memory only.
 * prices.json: { "model": { "inputPerMillion": 3, "outputPerMillion": 15 } }
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseRouting, flagSpotChecks, summarise } from "./choose.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const args = Object.fromEntries(
	process.argv.slice(2).map((arg) => {
		const [key, ...rest] = arg.replace(/^--/, "").split("=");
		return [key, rest.length ? rest.join("=") : true];
	}),
);

const databricks = Boolean(args.databricks);
const base = databricks
	? `${(process.env.DATABRICKS_HOST ?? "").replace(/\/+$/, "")}/serving-endpoints`
	: (process.env.BENCH_BASE_URL ?? "").replace(/\/+$/, "");
let cachedToken;
/** A Databricks CLI token, refreshed every ten minutes so long runs outlive it. */
function apiKey() {
	if (!databricks) return process.env.BENCH_API_KEY ?? "";
	if (!cachedToken || Date.now() - cachedToken.at > 10 * 60_000) {
		const profile = process.env.DATABRICKS_CONFIG_PROFILE;
		const out = execFileSync(
			"databricks",
			[
				"auth",
				"token",
				...(profile ? ["--profile", profile] : []),
				"-o",
				"json",
			],
			{ encoding: "utf8" },
		);
		cachedToken = { at: Date.now(), value: JSON.parse(out).access_token };
	}
	return cachedToken.value;
}
const key = databricks
	? "databricks-profile"
	: (process.env.BENCH_API_KEY ?? "");

/** Synthetic long documents with planted facts, so quality can be judged. */
export function makeDocument(kind, sections = 40) {
	const lines = [];
	for (let i = 1; i <= sections; i++) {
		lines.push(
			`Section ${i}. ${kind === "contract" ? "Clause" : "Item"} ${i}.1 The ${i % 3 === 0 ? "Contractor" : "Company"} shall ${i % 4 === 0 ? "deliver the agreed outputs within 30 days of written request" : "maintain records for audit for 24 months"}. Reference ${kind}-${1000 + i} applies. Reviews take place in week ${(i % 12) + 1}.`,
		);
	}
	if (kind === "contract")
		lines.push(
			"Section 4. Payment is due net 45 days from invoice.",
			"Schedule A. Payment is due net 30 days from invoice.",
		);
	if (kind === "report")
		lines.push(
			"Summary table: Q1 revenue 4.2M, Q4 revenue 5.1M.",
			"Detail: Q4 revenue was 4.8M after adjustments.",
		);
	if (kind === "policy")
		lines.push(
			"Deadlines: submit forms by 3 March; training by 14 February; audit sign-off by 1 March; submit forms by 28 February.",
		);
	return lines.join("\n");
}

function buildPrompt(task) {
	return task.needs?.document
		? `${task.prompt}\n\n--- DOCUMENT ---\n${makeDocument(task.needs.document)}\n--- END ---`
		: task.prompt;
}

function textOf(content) {
	return Array.isArray(content)
		? content
				.filter((part) => part.type !== "reasoning")
				.map((part) => part.text ?? "")
				.join("")
		: (content ?? "");
}

/**
 * One chat call. Some newer models reject temperature, and reasoning models
 * spend part of the token budget on hidden thinking, so a rejected or empty
 * attempt is retried once with no sampling parameters and a larger budget.
 * Tokens from every attempt are counted, because every attempt is billed.
 */
async function chat(model, messages) {
	const started = Date.now();
	const attempts = [{ temperature: 0, max_tokens: 2000 }, { max_tokens: 8000 }];
	let inputTokens = 0;
	let outputTokens = 0;
	let lastError = "no attempt";
	const finishCall = async (res) => {
		const body = await res.json();
		inputTokens += body.usage?.prompt_tokens ?? 0;
		outputTokens += body.usage?.completion_tokens ?? 0;
		const text = textOf(body.choices?.[0]?.message?.content);
		if (!text.trim()) throw new Error(`${model}: empty answer`);
		return { text, inputTokens, outputTokens, latencyMs: Date.now() - started };
	};
	for (const params of attempts) {
		const response = await fetch(`${base}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${apiKey()}`,
			},
			body: JSON.stringify({ model, messages, ...params }),
			signal: AbortSignal.timeout(300_000),
		});
		if (!response.ok) {
			lastError = `${model}: HTTP ${response.status}`;
			if (response.status === 400) continue;
			// Rate limits and gateway hiccups: back off and try this attempt again.
			if (response.status === 429 || response.status >= 500) {
				for (let wait = 1; wait <= 4; wait++) {
					await new Promise((resolve) => setTimeout(resolve, wait * 8_000));
					const again = await fetch(`${base}/chat/completions`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${apiKey()}`,
						},
						body: JSON.stringify({ model, messages, ...params }),
						signal: AbortSignal.timeout(300_000),
					});
					if (again.ok) return finishCall(again);
					if (again.status !== 429 && again.status < 500) break;
				}
			}
			throw new Error(lastError);
		}
		const body = await response.json();
		inputTokens += body.usage?.prompt_tokens ?? 0;
		outputTokens += body.usage?.completion_tokens ?? 0;
		const text = textOf(body.choices?.[0]?.message?.content);
		if (text.trim()) {
			return {
				text,
				inputTokens,
				outputTokens,
				latencyMs: Date.now() - started,
			};
		}
		lastError = `${model}: empty answer`;
	}
	throw new Error(lastError);
}

/** The longest price key contained in the model name, or undefined when unpriced. */
export function priceFor(prices, model) {
	// The rate card reads "_", "." and spaces as "-".
	const wanted = model.toLowerCase().replace(/[ ._]+/g, "-");
	const key = Object.keys(prices)
		.filter((name) => !name.startsWith("_") && wanted.includes(name))
		.sort((a, b) => b.length - a.length)[0];
	return key ? prices[key] : undefined;
}

const cost = (prices, model, call) => {
	const price = priceFor(prices, model);
	if (!price) return undefined;
	return (
		(call.inputTokens * price.inputPerMillion +
			call.outputTokens * price.outputPerMillion) /
		1_000_000
	);
};

async function judge(judgeModel, task, answer) {
	const prompt = `You are grading an assistant's answer to a business task.\n\nTask:\n${task.prompt.slice(0, 4000)}\n\nWhat a good answer contains:\n${task.rubric}\n\nAnswer to grade:\n${answer.slice(0, 6000)}\n\nScore from 1 (useless or wrong) to 10 (excellent). Penalise invented facts and wrong numbers heavily. Reply as JSON: {"score": <1-10>, "confidence": <0-1>, "reason": "<one sentence>"}`;
	const result = await chat(judgeModel, [{ role: "user", content: prompt }]);
	try {
		const parsed = JSON.parse(/\{[\s\S]*\}/.exec(result.text)?.[0] ?? "");
		return { ...parsed, call: result };
	} catch {
		return {
			score: null,
			confidence: 0,
			reason: "judge reply was not JSON",
			call: result,
		};
	}
}

async function main() {
	const { tasks } = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8"));
	if (args["list-models"]) {
		if (databricks) {
			const profile = process.env.DATABRICKS_CONFIG_PROFILE;
			const list = JSON.parse(
				execFileSync(
					"databricks",
					[
						"serving-endpoints",
						"list",
						...(profile ? ["--profile", profile] : []),
						"-o",
						"json",
					],
					{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
				),
			);
			for (const e of list)
				if (e.task === "llm/v1/chat" && e.state?.ready === "READY")
					console.log(e.name);
			return;
		}
		const response = await fetch(`${base}/models`, {
			headers: { authorization: `Bearer ${key}` },
		});
		const body = await response.json();
		for (const model of body.data ?? []) console.log(model.id);
		return;
	}
	const models = String(args.models ?? "")
		.split(",")
		.filter(Boolean);
	const judgeModel = String(args.judge ?? "");
	const prices = args.prices
		? JSON.parse(readFileSync(String(args.prices), "utf8"))
		: {};
	const limit = Number(args.limit ?? tasks.length);
	const subset = tasks.slice(0, limit);
	if (!models.length || !judgeModel) {
		console.error(
			"Need --models=a,b and --judge=model (and --prices for costs).",
		);
		process.exit(2);
	}
	// Rough estimate: ~900 input and ~700 output tokens per answer, plus a judge call.
	const estimate =
		subset.length *
			models.reduce((sum, model) => {
				const p = prices[model] ?? { inputPerMillion: 5, outputPerMillion: 25 };
				return (
					sum +
					(1500 * p.inputPerMillion + 700 * p.outputPerMillion) / 1_000_000
				);
			}, 0) +
		subset.length *
			models.length *
			(cost(prices, judgeModel, { inputTokens: 1800, outputTokens: 120 }) ||
				0.01);
	console.log(
		`${subset.length} tasks x ${models.length} models, judge ${judgeModel}`,
	);
	console.log(
		`Estimated cost: about $${estimate.toFixed(2)} (tokens are estimated; prices default to $5/$25 per million when missing).`,
	);
	if (!args.run) {
		console.log(
			"Dry run only. Nothing was sent. Add --run --confirm-spend=<usd> to spend.",
		);
		return;
	}
	const ceiling = Number(args["confirm-spend"]);
	if (!Number.isFinite(ceiling) || ceiling < estimate) {
		console.error(
			`Refusing to run: --confirm-spend must be a number of at least $${estimate.toFixed(2)}.`,
		);
		process.exit(2);
	}
	if (!base || !key || base.startsWith("/")) {
		console.error(
			"Set BENCH_BASE_URL and BENCH_API_KEY, or pass --databricks.",
		);
		process.exit(2);
	}
	const out = String(args.out ?? "results.jsonl");
	const results = [];
	const done = new Set();
	if (args.resume) {
		// Keep finished rows; only errors and missing pairs are run again.
		for (const line of readFileSync(out, "utf8").split("\n").filter(Boolean)) {
			const row = JSON.parse(line);
			if (row.error) continue;
			results.push(row);
			done.add(`${row.id}\u0000${row.model}`);
		}
		writeFileSync(
			out,
			results.map((row) => `${JSON.stringify(row)}\n`).join(""),
		);
	} else writeFileSync(out, "");
	let spent = results.reduce(
		(sum, row) => sum + (row.costUsd ?? 0) + (row.judgeCostUsd ?? 0.01),
		0,
	);
	const jobs = subset
		.flatMap((task) => models.map((model) => ({ task, model })))
		.filter(({ task, model }) => !done.has(`${task.id}\u0000${model}`));
	const concurrency = Math.max(1, Number(args.concurrency ?? 6));
	let next = 0;
	let stopped = false;
	const worker = async () => {
		while (!stopped) {
			const job = jobs[next++];
			if (!job) return;
			if (spent >= ceiling) {
				stopped = true;
				console.error(
					`Stopped: spent $${spent.toFixed(2)}, the confirmed ceiling.`,
				);
				return;
			}
			const { task, model } = job;
			const row = {
				id: task.id,
				category: task.category,
				general: task.general,
				model,
			};
			try {
				const answer = await chat(model, [
					{ role: "user", content: buildPrompt(task) },
				]);
				const graded = await judge(judgeModel, task, answer.text);
				row.latencyMs = answer.latencyMs;
				row.costUsd = cost(prices, model, answer);
				row.priced = row.costUsd !== undefined;
				row.quality =
					typeof graded.score === "number" ? graded.score / 10 : undefined;
				row.judgeConfidence = graded.confidence;
				row.judgeReason = graded.reason;
				row.needsHuman =
					graded.score === null || (graded.confidence ?? 0) < 0.6;
				row.judgeCostUsd = cost(prices, judgeModel, graded.call) ?? 0.02;
				spent +=
					(row.costUsd ?? 5e-5 * (answer.inputTokens + answer.outputTokens)) +
					row.judgeCostUsd;
			} catch (error) {
				row.error = String(error.message ?? error);
			}
			results.push(row);
			appendFileSync(out, `${JSON.stringify(row)}\n`);
		}
	};
	await Promise.all(Array.from({ length: concurrency }, worker));
	finish(results, out);
}

function finish(results, out) {
	const summary = summarise(results);
	// Task types route on their own results; the general chains use the same
	// answers grouped by the general category each task also informs.
	const general = summarise(
		results.map((row) => ({ ...row, category: row.general ?? row.category })),
	);
	const routing = { ...chooseRouting(general), ...chooseRouting(summary) };
	const spot = flagSpotChecks(results);
	writeFileSync(
		out.replace(/\.jsonl$/, "") + ".summary.json",
		JSON.stringify(
			{
				summary,
				routing,
				spotChecks: spot.map((r) => ({
					id: r.id,
					model: r.model,
					reason: r.judgeReason,
				})),
			},
			null,
			2,
		),
	);
	console.log(JSON.stringify(routing, null, 2));
	console.log(
		`${spot.length} answers are flagged for a person to spot-check (see the summary file).`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
