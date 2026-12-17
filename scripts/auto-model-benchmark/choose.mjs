/**
 * Picks the routing chain per task category from benchmark results: the
 * cheapest model within `tolerance` (default 5%) of the best quality goes
 * first. Cheaper-but-weaker models are left out; stronger and dearer ones
 * follow, so a failed run escalates upward.
 */
export function summarise(results) {
	const byKey = new Map();
	for (const r of results) {
		if (r.error || typeof r.quality !== "number") continue;
		const key = `${r.category}\u0000${r.model}`;
		const entry = byKey.get(key) ?? {
			category: r.category,
			model: r.model,
			scores: [],
			cost: 0,
			unpriced: false,
			latency: 0,
			count: 0,
		};
		entry.scores.push(r.quality);
		entry.cost += r.costUsd ?? 0;
		entry.unpriced = entry.unpriced || r.costUsd === undefined;
		entry.latency += r.latencyMs ?? 0;
		entry.count += 1;
		byKey.set(key, entry);
	}
	return [...byKey.values()].map((entry) => ({
		category: entry.category,
		model: entry.model,
		tasks: entry.count,
		quality: entry.scores.reduce((a, b) => a + b, 0) / entry.count,
		costPerTaskUsd: entry.unpriced ? undefined : entry.cost / entry.count,
		latencyMs: entry.latency / entry.count,
	}));
}

export function chooseRouting(
	summary,
	{ tolerance = 0.05, minTasks = 3, finalFallback } = {},
) {
	const table = {};
	const categories = [...new Set(summary.map((row) => row.category))];
	for (const category of categories) {
		const rows = summary.filter(
			(row) => row.category === category && row.tasks >= minTasks,
		);
		if (rows.length === 0) continue;
		const best = Math.max(...rows.map((row) => row.quality));
		// A model with no known price can't be judged on cost, so it can't be picked.
		const unpriced = rows.filter(
			(row) =>
				row.costPerTaskUsd === undefined &&
				row.quality >= best * (1 - tolerance),
		);
		if (unpriced.length)
			table[`${category}:unpriced`] = unpriced.map((row) => row.model);
		const eligible = rows
			.filter((row) => row.costPerTaskUsd !== undefined)
			.filter((row) => row.quality >= best * (1 - tolerance))
			.sort(
				(a, b) => a.costPerTaskUsd - b.costPerTaskUsd || b.quality - a.quality,
			);
		const first = eligible[0];
		if (!first) continue;
		// Cheapest eligible, the next cheapest, then the best-quality priced
		// model as the last resort: three steps is as long as a chain is useful.
		const bestPriced = rows
			.filter((row) => row.costPerTaskUsd !== undefined)
			.sort(
				(a, b) => b.quality - a.quality || a.costPerTaskUsd - b.costPerTaskUsd,
			)[0];
		// Cheapest eligible, the next cheapest, then the best-quality priced model
		// as the last resort: three steps is as long as a chain is useful. A fixed
		// last resort (a reliable model from another provider) takes the place of
		// the best-quality step.
		const cheapest = [eligible[0], eligible[1]]
			.filter(Boolean)
			.map((row) => row.model);
		table[category] = finalFallback
			? [
					...new Set([
						...cheapest.filter((model) => model !== finalFallback),
						finalFallback,
					]),
				]
			: [...new Set([...cheapest, bestPriced.model])];
		table[`${category}:why`] =
			`${first.model} scores ${first.quality.toFixed(2)} against a best of ${best.toFixed(2)} at $${first.costPerTaskUsd.toFixed(4)} per task`;
	}
	return table;
}

/** Spot checks for a person: low judge confidence, judge failures, plus a random sample. */
export function flagSpotChecks(
	results,
	{ sample = 0.1, random = Math.random } = {},
) {
	return results.filter(
		(r) => r.needsHuman || (typeof r.quality === "number" && random() < sample),
	);
}
