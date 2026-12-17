#!/usr/bin/env node
/**
 * Re-prices benchmark rows after the price file changed mid-run. Rows record
 * cost but not tokens, so each row is scaled by the ratio of the model's new
 * price to its old one, assuming about 1,500 input to 700 output tokens per
 * answer (exact when the input and output rates moved by the same factor,
 * close otherwise). Writes <results>.recosted.jsonl and prints the factors.
 *
 *   node recost.mjs --old=prices.old.json --new=prices.json --judge=<model> results.jsonl
 */
import { readFileSync, writeFileSync } from "node:fs";
import { priceFor } from "./run.mjs";

export function factor(
	oldPrices,
	newPrices,
	model,
	mix = { input: 1500, output: 700 },
) {
	const before = priceFor(oldPrices, model);
	const after = priceFor(newPrices, model);
	if (!before || !after) return after && !before ? undefined : 1;
	const weigh = (p) =>
		p.inputPerMillion * mix.input + p.outputPerMillion * mix.output;
	return weigh(after) / weigh(before);
}

export function recostRows(rows, oldPrices, newPrices, judgeModel) {
	const judge =
		factor(oldPrices, newPrices, judgeModel, { input: 1800, output: 120 }) ?? 1;
	return rows.map((row) => {
		const scale = factor(oldPrices, newPrices, row.model);
		const next = { ...row };
		if (row.costUsd !== undefined && scale !== undefined)
			next.costUsd = row.costUsd * scale;
		else if (row.costUsd === undefined) {
			// Previously unpriced: nothing to scale from, so it stays unpriced.
		}
		if (row.judgeCostUsd !== undefined)
			next.judgeCostUsd = row.judgeCostUsd * judge;
		return next;
	});
}

if (process.argv[1]?.endsWith("recost.mjs")) {
	const args = Object.fromEntries(
		process.argv
			.slice(2)
			.filter((a) => a.startsWith("--"))
			.map((a) => {
				const [k, ...v] = a.slice(2).split("=");
				return [k, v.join("=")];
			}),
	);
	const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
	const oldPrices = JSON.parse(readFileSync(args.old, "utf8"));
	const newPrices = JSON.parse(readFileSync(args.new, "utf8"));
	const rows = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const out = recostRows(rows, oldPrices, newPrices, args.judge);
	writeFileSync(
		file.replace(/\.jsonl$/, "") + ".recosted.jsonl",
		out.map((r) => `${JSON.stringify(r)}\n`).join(""),
	);
	for (const model of [...new Set(rows.map((r) => r.model))])
		console.log(
			model,
			(factor(oldPrices, newPrices, model) ?? "was-unpriced")
				?.toString?.()
				.slice(0, 6),
		);
}
