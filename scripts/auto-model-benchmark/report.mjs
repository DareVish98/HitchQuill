#!/usr/bin/env node
/**
 * Turns benchmark rows into the routing chains and a results document.
 *
 *   node report.mjs --results=results.jsonl --prices=prices.json --out=report.md
 *        [--old-prices=prices.old.json --judge=<model>]   re-cost rows first
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseRouting, summarise } from "./choose.mjs";
import { recostRows } from "./recost.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
	process.argv
		.slice(2)
		.filter((a) => a.startsWith("--"))
		.map((a) => {
			const [k, ...v] = a.slice(2).split("=");
			return [k, v.join("=")];
		}),
);

const short = (model) => model.replace(/^databricks-/, "");
const money = (n) => (n === undefined ? "unpriced" : `$${n.toFixed(4)}`);

export function buildReport({ rows, prices, tasks }) {
	const ok = rows.filter((r) => !r.error && typeof r.quality === "number");
	const types = summarise(ok);
	const general = summarise(
		ok.map((r) => ({ ...r, category: r.general ?? r.category })),
	);
	const options = args["final-fallback"]
		? { finalFallback: args["final-fallback"] }
		: {};
	const chains = {
		...chooseRouting(general, options),
		...chooseRouting(types, options),
	};
	const categories = [...new Set(types.map((r) => r.category))].sort();
	const lines = [];
	lines.push("# Auto model benchmark: results", "");
	lines.push(
		`${ok.length} scored answers from ${new Set(ok.map((r) => r.model)).size} models over ${new Set(ok.map((r) => r.id)).size} tasks. ${rows.length - ok.length} runs produced no scored answer (rate limits or empty replies after retries). Quality is a judge model's 0 to 1 score against each task's rubric; cost is per task, from \`prices.json\`.`,
		"",
	);
	lines.push("## Recommended chains", "");
	lines.push(
		"The first model is tried first; later ones are the escalation order when a run fails. Rule: cheapest model within 5% of the best quality for that type, then the next cheapest" +
			(args["final-fallback"]
				? `, and always ${short(args["final-fallback"])} as the last resort`
				: ", then the best-quality model") +
			".",
		"",
	);
	lines.push("| Type | Chain | Why |", "|---|---|---|");
	for (const c of [
		...categories,
		"planning",
		"implementation",
		"documentation",
		"exploration",
	]) {
		if (!chains[c]?.length) continue;
		lines.push(
			`| ${c} | ${chains[c].map(short).join(" → ")} | ${chains[`${c}:why`]?.replace(/databricks-/g, "") ?? ""} |`,
		);
	}
	const unpriced = Object.entries(chains).filter(([k]) =>
		k.endsWith(":unpriced"),
	);
	if (unpriced.length) {
		lines.push(
			"",
			"Models within 5% of the best but without a price (so not chosen):",
			"",
		);
		for (const [k, v] of unpriced)
			lines.push(`- ${k.replace(":unpriced", "")}: ${v.map(short).join(", ")}`);
	}
	for (const category of categories) {
		const rowsFor = types
			.filter((r) => r.category === category)
			.sort((a, b) => b.quality - a.quality);
		lines.push(
			"",
			`## ${category}`,
			"",
			"| Model | Quality | Cost / task | Latency | Tasks |",
			"|---|---|---|---|---|",
		);
		for (const r of rowsFor)
			lines.push(
				`| ${short(r.model)} | ${r.quality.toFixed(2)} | ${money(r.costPerTaskUsd)} | ${(r.latencyMs / 1000).toFixed(1)} s | ${r.tasks} |`,
			);
	}
	const overall = new Map();
	for (const r of types) {
		const e = overall.get(r.model) ?? {
			q: 0,
			c: 0,
			l: 0,
			n: 0,
			unpriced: false,
		};
		e.q += r.quality * r.tasks;
		e.c += (r.costPerTaskUsd ?? 0) * r.tasks;
		e.l += r.latencyMs * r.tasks;
		e.n += r.tasks;
		e.unpriced ||= r.costPerTaskUsd === undefined;
		overall.set(r.model, e);
	}
	lines.push(
		"",
		"## Overall",
		"",
		"| Model | Quality | Cost / task | Latency |",
		"|---|---|---|---|",
	);
	for (const [m, e] of [...overall].sort(
		(a, b) => b[1].q / b[1].n - a[1].q / a[1].n,
	))
		lines.push(
			`| ${short(m)} | ${(e.q / e.n).toFixed(2)} | ${e.unpriced ? "unpriced" : money(e.c / e.n)} | ${(e.l / e.n / 1000).toFixed(1)} s |`,
		);
	const flagged = rows.filter(
		(r) =>
			r.needsHuman ||
			(typeof r.judgeConfidence === "number" && r.judgeConfidence < 0.6),
	);
	lines.push(
		"",
		"## For a person to check",
		"",
		`${flagged.length} answers had a judge confidence below 0.6 or an unparseable judge reply. The list, with the judge's reasons, is in \`results/spot-checks.json\`. Read a sample before trusting a close call.`,
	);
	return { markdown: lines.join("\n"), chains, flagged };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const prices = JSON.parse(readFileSync(args.prices, "utf8"));
	let rows = readFileSync(args.results, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	if (args["old-prices"])
		rows = recostRows(
			rows,
			JSON.parse(readFileSync(args["old-prices"], "utf8")),
			prices,
			args.judge,
		);
	const tasks = JSON.parse(
		readFileSync(join(here, "tasks.json"), "utf8"),
	).tasks;
	const { markdown, chains, flagged } = buildReport({ rows, prices, tasks });
	writeFileSync(args.out, `${markdown}\n`);
	writeFileSync(
		args.out.replace(/[^/]*$/, "chains.json"),
		`${JSON.stringify(chains, null, 1)}\n`,
	);
	writeFileSync(
		args.out.replace(/[^/]*$/, "spot-checks.json"),
		`${JSON.stringify(
			flagged.map((r) => ({
				id: r.id,
				model: r.model,
				quality: r.quality,
				confidence: r.judgeConfidence,
				reason: r.judgeReason,
			})),
			null,
			1,
		)}\n`,
	);
	console.log(markdown.split("\n").slice(0, 24).join("\n"));
}
