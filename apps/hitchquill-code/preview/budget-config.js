// Preview only: the PROPOSED per-edition usage-limit settings the mocks share.
// Dollars here; the server stores micros. `ceiling` is inclusive: a request is
// approved at once when the new limit is at most the ceiling, and goes to the
// approvers when it is above it.
export const EDITIONS = {
	developer: {
		label: "Developer",
		base: 400,
		amounts: [100, 200, 400],
		ceiling: 800,
		minUsagePercent: 40,
	},
	business: {
		label: "Business",
		base: 200,
		amounts: [50, 100, 200],
		ceiling: 500,
		minUsagePercent: 40,
	},
};

export const usd = (n) =>
	`$${Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

export function editionFromUrl() {
	const edition = new URLSearchParams(location.search).get("edition");
	return edition === "business" ? "business" : "developer";
}

/** What asking for `amount` does to a person whose limit is `limit`. */
export function outcome(config, limit, amount) {
	const next = limit + amount;
	return { next, instant: next <= config.ceiling };
}
