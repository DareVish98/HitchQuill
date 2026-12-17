/**
 * What the orchestrator is told about which model to give each child.
 *
 * Picking "by name" sent a whole audit to the cheapest model and left the
 * merge-and-review step no stronger than the rest. The parent now sees each
 * available model's rate and which models did well for which kind of step in
 * HitchQuill's own benchmark (scripts/auto-model-benchmark, run 2026-10-23: 18
 * models, 82 tasks, judged by claude-opus-5-5).
 */

export type ListedModel = {
	id: string;
	displayName?: string;
	pricePerMillion?: {
		input: number;
		output: number;
		/** "billing" is the workspace's rate card; "estimate" is a list rate. */
		basis: "billing" | "estimate";
	};
};

export type ChildModelPolicy = { mode: string; model?: string };

/**
 * Models that led the benchmark, best first, by kind of step. `review` is
 * Sonnet 5.5 alone: it had the best average quality (0.85) and Opus 5.5 and
 * Fable 5.1 scored no better at two to three times the cost.
 */
export const BENCHMARK_PICKS = {
	read: ["claude-haiku-5-5", "gpt-5-6-luna", "gpt-5-4-mini"],
	build: ["gpt-6-sol", "gpt-5-6-sol", "claude-sonnet-5-5"],
	review: ["claude-sonnet-5-5"],
} as const;

export type StepKind = keyof typeof BENCHMARK_PICKS;

const normalized = (id: string): string =>
	id.toLowerCase().replace(/[._]/g, "-");

/** The listed models that match a kind of step, best benchmark result first. */
export function picksFor(kind: StepKind, models: ListedModel[]): ListedModel[] {
	const found: ListedModel[] = [];
	for (const pattern of BENCHMARK_PICKS[kind]) {
		const match = models.find(
			(model) =>
				normalized(model.id).includes(pattern) && !found.includes(model),
		);
		if (match) found.push(match);
	}
	return found;
}

/** "id ($3/$15)", the rate in dollars per million tokens in and out; a list-rate
 * estimate is marked with a tilde. */
export function describeModel(model: ListedModel): string {
	const price = model.pricePerMillion;
	if (!price) return model.id;
	const number = (value: number): string =>
		Number.isInteger(value) ? String(value) : value.toFixed(2);
	return `${model.id} (${price.basis === "estimate" ? "~" : ""}$${number(price.input)}/$${number(price.output)})`;
}

export function orchestrationModelGuidance(
	policy: ChildModelPolicy,
	models: ListedModel[],
): string {
	if (policy.mode === "fixed")
		return `Every child runs on ${policy.model}; do not pass model.`;
	if (policy.mode === "same")
		return "Children run on your own model; do not pass model.";
	const names = (kind: StepKind): string =>
		picksFor(kind, models).map(describeModel).join(", ");
	const lines = [
		["Reading, searching, summarising, simple edits, tests and docs", "read"],
		["Implementation and bug fixes", "build"],
		[
			"Merge, review and verification, and any step that checks other children's work or decides whether it is correct",
			"review",
		],
	] as const;
	const advice = lines
		.map(([what, kind]) => {
			const picks = names(kind);
			return `${what}: ${picks || "no benchmarked model is listed, so judge by the rates below"}.`;
		})
		.join(" ");
	const listed = models.slice(0, 15).map(describeModel).join(", ");
	return `You choose each child's model by what the step needs. HitchQuill's benchmark (18 models, 82 tasks) and the rates (US dollars per million tokens in and out; ~ is a list-rate estimate) give this: ${advice} Put the review and merge step on the review pick above, not on the cheapest: a run of reviewers that all used a small model missed most of the hard bugs. The most expensive model is not the best reviewer: larger ones scored no higher than the review pick at two to three times the cost. A step that mostly reads, searches, surveys or runs read-only commands is a reading step however long it runs: give it the reading pick, never your own model by default. Do not give every child the most expensive model, and do not give every child the cheapest; say which model you chose for each child and why in your reply. Where the plan names a model for a stage, use it${listed ? `. Available: ${listed}` : ""}. Omit model only for a step that needs your own model: yours may be a costly one, and every child's spend counts.`;
}
