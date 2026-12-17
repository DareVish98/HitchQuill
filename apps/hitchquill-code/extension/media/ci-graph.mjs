// The pipeline graph card in the Review panel: how a job's state reads (word,
// icon) and how a stage summarises itself. Kept free of the DOM so it can be
// tested; review.js draws it.

/** The word for each job state (also the hover text and the icon's label). */
export const CI_JOB_LABEL = Object.freeze({
	failed: "Failed",
	warning: "Failed (allowed to fail)",
	running: "Running",
	pending: "Pending",
	created: "Waiting for earlier stages",
	passed: "Passed",
	skipped: "Skipped",
	canceled: "Canceled",
	manual: "Manual: play to run",
});

/** The icon (from icons.mjs) for each job state. */
export const CI_JOB_ICON = Object.freeze({
	failed: "ci-failed",
	warning: "ci-warning",
	running: "ci-running",
	pending: "clock",
	created: "ci-none",
	passed: "ci-passed",
	skipped: "ci-skipped",
	canceled: "ci-canceled",
	manual: "ci-manual",
});

export function ciJobLabel(status) {
	return CI_JOB_LABEL[status] ?? String(status);
}

export function ciJobIcon(status) {
	return CI_JOB_ICON[status] ?? "circle";
}

/** 45s, 2m, 1h 5m: how long a job has run or took. */
export function ciDuration(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return "";
	if (seconds < 60) return `${Math.round(seconds)}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	const minutes = Math.floor((seconds % 3600) / 60);
	return `${Math.floor(seconds / 3600)}h${minutes ? ` ${minutes}m` : ""}`;
}

/** "2/5" for a stage with two of five jobs done; the person reads the state
 * from the header icon, this says how far along it is. */
export function ciStageProgress(stage) {
	return `${stage.passed ?? 0}/${stage.total ?? stage.jobs?.length ?? 0}`;
}

/** The stage as a sentence for assistive technology and the hover text:
 * "build: Running, 2 of 5 jobs passed". */
export function ciStageSummary(stage) {
	const total = stage.total ?? stage.jobs?.length ?? 0;
	return `${stage.name}: ${ciJobLabel(stage.status)}, ${stage.passed ?? 0} of ${total} ${total === 1 ? "job" : "jobs"} passed`;
}

/** The stages to draw, in the order given (the extension has already put them
 * in pipeline order), skipping any without jobs. Undefined when there is
 * nothing to graph, so the caller can fall back to the flat list. */
export function ciGraphStages(ci) {
	const stages = Array.isArray(ci?.stages)
		? ci.stages.filter((stage) => stage?.jobs?.length)
		: [];
	return stages.length ? stages : undefined;
}

/** What the person can do to a job from the card: start a failed (or
 * canceled) one again, or play a manual one. Nothing for the rest. */
export function ciJobAction(job) {
	if (!Number.isInteger(job?.id)) return undefined;
	if (
		job.status === "failed" ||
		job.status === "warning" ||
		job.status === "canceled"
	)
		return "retry";
	if (job.status === "manual") return "play";
	return undefined;
}

export const CI_ACTION_LABEL = Object.freeze({ retry: "Retry", play: "Play" });

/** The stages of a downstream pipeline's own graph, as for the main one. */
export function ciDownstreamsOf(stages) {
	const found = [];
	for (const stage of stages ?? [])
		for (const job of stage.jobs ?? [])
			if (job.downstream)
				found.push({ trigger: job, pipeline: job.downstream });
	return found;
}

/** How many columns the graph needs: its stages, plus one for downstream
 * pipelines when any job triggered one. */
export function ciGraphColumns(stages) {
	return (stages?.length ?? 0) + (ciDownstreamsOf(stages).length ? 1 : 0);
}
