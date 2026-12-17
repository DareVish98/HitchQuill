#!/usr/bin/env node
/**
 * Writes apps/control-plane/seed/model-prices.json: the price of every ready
 * chat endpoint in the signed-in Databricks workspace, from prices.json. The
 * control plane loads it once for models that have no price (see
 * apps/control-plane/src/price-admin.ts). Endpoints with no price are listed
 * on stderr and left out, so their usage counts but their cost shows as zero.
 *
 *   node scripts/auto-model-benchmark/make-price-seed.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { priceFor } from "./run.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const prices = JSON.parse(readFileSync(join(here, "prices.json"), "utf8"));
const profile = process.env.DATABRICKS_CONFIG_PROFILE;
const endpoints = JSON.parse(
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

export function seedFor(names, table) {
	const items = [];
	const missing = [];
	for (const name of names) {
		const price = priceFor(table, name);
		if (!price) {
			missing.push(name);
			continue;
		}
		items.push({
			providerId: "databricks",
			modelId: name,
			inputPerMillion: price.inputPerMillion,
			outputPerMillion: price.outputPerMillion,
			...(price.cacheReadPerMillion !== undefined
				? { cacheReadPerMillion: price.cacheReadPerMillion }
				: {}),
			...(price.cacheWritePerMillion !== undefined
				? { cacheWritePerMillion: price.cacheWritePerMillion }
				: {}),
			basis: price.basis ?? "card",
		});
	}
	return { items, missing };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const names = endpoints
		.filter((e) => e.task === "llm/v1/chat" && e.state?.ready === "READY")
		.map((e) => e.name)
		.sort();
	const { items, missing } = seedFor(names, prices);
	writeFileSync(
		join(here, "../../apps/control-plane/seed/model-prices.json"),
		`${JSON.stringify({ source: prices._source, prices: items }, null, 1)}\n`,
	);
	// Keep the file in the repository's JSON style so the lint check passes.
	execFileSync("node", [
		join(here, "../../node_modules/@biomejs/biome/bin/biome"),
		"format",
		"--write",
		join(here, "../../apps/control-plane/seed/model-prices.json"),
	]);
	console.log(`${items.length} priced endpoints written.`);
	console.error(
		`${missing.length} chat endpoints have no price:\n${missing.join("\n")}`,
	);
}
