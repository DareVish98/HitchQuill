/** When a remote task must stop for its own spend budget. A task has no
 * token limit: dollars are the only measure. The usage limits of the person
 * (daily, monthly) are checked separately, by the usage store. */

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

export type TaskLimitInput = {
	/** What the task has cost so far in millionths of a dollar, including the
	 * report being counted. */
	spentMicros: number;
	/** The person's dollar budget for the task; 0 or missing means none. */
	spendBudgetUsd: number;
	/** The report was for a model call the usage store could not price. */
	unpriced: boolean;
	modelId?: string;
};

export function taskStopReason(input: TaskLimitInput): string | undefined {
	if (!(input.spendBudgetUsd > 0)) return undefined;
	const budgetMicros = input.spendBudgetUsd * 1_000_000;
	// A budget that cannot be counted against is not kept silently.
	if (input.unpriced)
		return `the task has a ${dollars(budgetMicros)} budget, but the cost of ${input.modelId ?? "its model"} is not known, so it cannot be kept to it`;
	if (input.spentMicros >= budgetMicros)
		return `the task reached its ${dollars(budgetMicros)} budget (spent ${dollars(input.spentMicros)})`;
	return undefined;
}

/** Whether a usage report could not be priced: it used a hosted model and the
 * usage store put no cost on it. */
export function isUnpriced(report: {
	localModel?: boolean;
	tokens: number;
	costMicros?: number;
}): boolean {
	return (
		!report.localModel &&
		report.tokens > 0 &&
		!(report.costMicros && report.costMicros > 0)
	);
}
