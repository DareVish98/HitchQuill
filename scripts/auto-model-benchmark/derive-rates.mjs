#!/usr/bin/env node
/**
 * Derives what a workspace actually pays per model from billing. Databricks
 * bills DBUs x $0.07; this matches hourly billed DBUs (system.billing.usage)
 * to hourly gateway tokens (system.ai_gateway.usage) per model and user, then
 * solves for the input, cache-read, cache-write and output rates by
 * non-negative least squares. A model needs enough varied hours to be solved.
 *
 *   node derive-rates.mjs --warehouse=<id>                 # print a table
 *   node derive-rates.mjs --warehouse=<id> --write         # update prices.json
 *   options: --days=45  --min-hours=12  --min-r2=0.98  --models=a,b
 *
 * --write only replaces rows whose basis is "assumed" (or missing) or that
 * were "observed" before, and never overwrites a "card" or "public" rate.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const USD_PER_DBU = 0.07;

/** Non-negative least squares by dropping the most negative column and re-solving. */
export function nnls(rows, y) {
	const n = rows[0].length;
	let cols = [...Array(n).keys()];
	for (;;) {
		const m = cols.length;
		if (m === 0) return Array(n).fill(0);
		const M = cols.map((i) =>
			cols.map(
				(j) =>
					rows.reduce((s, r) => s + r[i] * r[j], 0) + (i === j ? 1e-12 : 0),
			),
		);
		const v = cols.map((i) => rows.reduce((s, r, k) => s + r[i] * y[k], 0));
		for (let i = 0; i < m; i++) {
			let p = i;
			for (let k = i + 1; k < m; k++)
				if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
			[M[i], M[p]] = [M[p], M[i]];
			[v[i], v[p]] = [v[p], v[i]];
			if (Math.abs(M[i][i]) < 1e-40) return undefined;
			for (let k = i + 1; k < m; k++) {
				const c = M[k][i] / M[i][i];
				for (let j = i; j < m; j++) M[k][j] -= c * M[i][j];
				v[k] -= c * v[i];
			}
		}
		const x = Array(m).fill(0);
		for (let i = m - 1; i >= 0; i--)
			x[i] =
				(v[i] -
					M[i].slice(i + 1).reduce((s, a, j) => s + a * x[i + 1 + j], 0)) /
				M[i][i];
		const neg = x.findIndex((value) => value < 0);
		if (neg < 0) {
			const out = Array(n).fill(0);
			cols.forEach((c, i) => {
				out[c] = x[i];
			});
			return out;
		}
		cols = cols.filter((_, i) => i !== neg);
	}
}

/** Rates in USD per million tokens, plus how well they explain the billing. */
export function fit(hours) {
	const A = hours.map((h) => [h.freshIn, h.cacheRead, h.cacheWrite, h.out]);
	const y = hours.map((h) => h.dbu);
	const solution = nnls(A, y);
	if (!solution) return undefined;
	const mean = y.reduce((a, b) => a + b, 0) / y.length;
	const total = y.reduce((s, t) => s + (t - mean) ** 2, 0);
	const residual = A.reduce(
		(s, r, k) =>
			s + (r.reduce((acc, a, i) => acc + a * solution[i], 0) - y[k]) ** 2,
		0,
	);
	const usd = (value) => Math.round(value * 1e6 * USD_PER_DBU * 1000) / 1000;
	return {
		inputPerMillion: usd(solution[0]),
		cacheReadPerMillion: usd(solution[1]),
		cacheWritePerMillion: usd(solution[2]),
		outputPerMillion: usd(solution[3]),
		r2: total > 0 ? 1 - residual / total : 0,
	};
}

const norm = (column) => `lower(regexp_replace(trim(${column}),'[ ._]+','-'))`;

function sql(profile, warehouse, statement) {
	const body = {
		warehouse_id: warehouse,
		wait_timeout: "50s",
		statement,
		row_limit: 200000,
	};
	const out = execFileSync(
		"databricks",
		[
			"api",
			"post",
			"/api/2.0/sql/statements",
			...(profile ? ["--profile", profile] : []),
			"--json",
			JSON.stringify(body),
		],
		{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
	);
	const parsed = JSON.parse(out);
	if (parsed.status?.state !== "SUCCEEDED")
		throw new Error(
			`query ${parsed.status?.state}: ${parsed.status?.error?.message ?? ""}`,
		);
	return parsed.result?.data_array ?? [];
}

export function joinHours(billing, usage) {
	const used = new Map(
		usage.map((r) => [`${r[0]}|${r[1]}|${r[2]}`, r.slice(3).map(Number)]),
	);
	const byModel = new Map();
	for (const r of billing) {
		const tokens = used.get(`${r[0]}|${r[1]}|${r[2]}`);
		if (!tokens) continue;
		const list = byModel.get(r[1]) ?? [];
		list.push({
			freshIn: tokens[0],
			cacheRead: tokens[1],
			cacheWrite: tokens[2],
			out: tokens[3],
			dbu: Number(r[3]),
		});
		byModel.set(r[1], list);
	}
	return byModel;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = Object.fromEntries(
		process.argv
			.slice(2)
			.filter((a) => a.startsWith("--"))
			.map((a) => {
				const [k, ...v] = a.slice(2).split("=");
				return [k, v.length ? v.join("=") : true];
			}),
	);
	const profile = process.env.DATABRICKS_CONFIG_PROFILE;
	const days = Number(args.days ?? 45);
	const warehouse = String(args.warehouse ?? "");
	if (!warehouse) throw new Error("pass --warehouse=<sql warehouse id>");
	const billing = sql(
		profile,
		warehouse,
		`SELECT date_trunc('hour',usage_start_time), ${norm("usage_metadata.ai_gateway.destination_model")}, CAST(identity_metadata.run_as AS STRING), sum(usage_quantity)
FROM system.billing.usage WHERE billing_origin_product='MODEL_SERVING' AND usage_metadata.ai_gateway.destination_model IS NOT NULL AND usage_date >= current_date() - ${days} GROUP BY 1,2,3`,
	);
	const usage = sql(
		profile,
		warehouse,
		`SELECT date_trunc('hour',event_time), ${norm("destination_model")}, CAST(requester AS STRING),
 sum(input_tokens - coalesce(token_details.cache_read_input_tokens,0) - coalesce(token_details.cache_creation_input_tokens,0)),
 sum(coalesce(token_details.cache_read_input_tokens,0)), sum(coalesce(token_details.cache_creation_input_tokens,0)), sum(output_tokens)
FROM system.ai_gateway.usage WHERE destination_type='PAY_PER_TOKEN_FOUNDATION_MODEL' AND event_time >= current_date() - ${days} AND status_code=200 GROUP BY 1,2,3`,
	);
	const wanted = args.models ? String(args.models).split(",") : undefined;
	const minHours = Number(args["min-hours"] ?? 12);
	const minR2 = Number(args["min-r2"] ?? 0.98);
	const pricesPath = join(here, "prices.json");
	const prices = JSON.parse(readFileSync(pricesPath, "utf8"));
	let changed = 0;
	console.log(
		"model | hours | input / cache-read / cache-write / output ($ per 1M) | R2 | note",
	);
	for (const [model, hours] of [...joinHours(billing, usage)].sort()) {
		if (wanted && !wanted.some((w) => model.includes(w))) continue;
		if (hours.length < minHours) continue;
		const result = fit(hours);
		if (!result) continue;
		const good =
			result.r2 >= minR2 &&
			result.inputPerMillion > 0 &&
			result.outputPerMillion > 0;
		const key = Object.keys(prices)
			.filter((k) => !k.startsWith("_") && model.includes(k))
			.sort((a, b) => b.length - a.length)[0];
		const basis = key ? prices[key].basis : "none";
		const writable =
			good &&
			(!key ||
				basis === "assumed" ||
				basis === "observed" ||
				basis === undefined);
		console.log(
			`${model} | ${hours.length} | ${result.inputPerMillion} / ${result.cacheReadPerMillion} / ${result.cacheWritePerMillion} / ${result.outputPerMillion} | ${result.r2.toFixed(2)} | ${good ? "solid" : "weak"}; current basis ${basis}${writable ? "; can update" : ""}`,
		);
		if (args.write && writable) {
			prices[model] = {
				inputPerMillion: result.inputPerMillion,
				outputPerMillion: result.outputPerMillion,
				...(result.cacheReadPerMillion
					? { cacheReadPerMillion: result.cacheReadPerMillion }
					: {}),
				...(result.cacheWritePerMillion
					? { cacheWritePerMillion: result.cacheWritePerMillion }
					: {}),
				basis: "observed",
			};
			changed++;
		}
	}
	if (args.write) {
		writeFileSync(pricesPath, `${JSON.stringify(prices, null, 1)}\n`);
		console.log(
			`${changed} rows written to prices.json. Run make-price-seed.mjs next.`,
		);
	}
}
