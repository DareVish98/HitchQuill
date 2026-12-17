/**
 * How an orchestration step says it ended. A step that "completed" can still
 * have done nothing: three steps of one orchestration finished in minutes
 * asking for a branch that did not exist, and the tab counted them as done.
 * Every step ends its report with one line:
 *
 *   Result: done
 *   Result: partial: <what remains>
 *   Result: blocked: <what it needs>
 */
export type StepResult = {
	kind: "done" | "partial" | "blocked";
	/** What remains, or what it needs. Empty for done. */
	detail: string;
};

const LINE =
	/^[\s>*_`#-]*result[\s*_`]*:[\s*_`]*(done|partial|blocked)\b[\s*_`]*(?:[:\-–—][\s*_`]*)?(.*)$/i;

/** The step's own account of how it ended, from the last `Result:` line of its
 * final report; undefined when it gave none (older steps, or a model that
 * did not follow the instruction). */
export function parseStepResult(
	report: string | undefined | null,
): StepResult | undefined {
	if (!report) return undefined;
	const lines = report.split(/\r?\n/);
	for (let index = lines.length - 1; index >= 0; index--) {
		const match = LINE.exec(lines[index] ?? "");
		if (!match) continue;
		const kind = (match[1] ?? "").toLowerCase() as StepResult["kind"];
		const detail = (match[2] ?? "")
			.replace(/[\s*_`]+$/g, "")
			.trim()
			.slice(0, 300);
		return { kind, detail: kind === "done" ? "" : detail };
	}
	return undefined;
}

/** True when a step that finished did not finish its job. */
export function stepFellShort(result: StepResult | undefined): boolean {
	return result?.kind === "blocked" || result?.kind === "partial";
}

/** A step's outcome with a later follow-up that fell short, kept apart. */
export type StepOutcome = StepResult & {
	followUp?: StepResult;
	/** What the step said before the person accepted it as done anyway. */
	accepted?: StepResult;
};

/**
 * How a step ended, from all its reports (oldest first). The newest report
 * decides, except when it fell short and an earlier report said `done`: then
 * the step did its job and a later request (an extra task the orchestrator
 * sent it afterwards) did not work out. The step stays done, so what waits for
 * it starts, and the follow-up's result is kept in `followUp` to be reported.
 */
export function stepOutcome(
	messages: ReadonlyArray<{ role: string; content?: string | null }>,
	/** The person accepted its latest report as done, though it said partial or
	 * blocked: it counts as done, and what it said is kept in `accepted`. */
	accepted = false,
): StepOutcome | undefined {
	const results = messages
		.filter((message) => message.role === "assistant")
		.map((message) => parseStepResult(message.content))
		.filter((result): result is StepResult => result !== undefined);
	const latest = results.at(-1);
	if (!latest || !stepFellShort(latest)) return latest;
	if (accepted) return { kind: "done", detail: "", accepted: latest };
	return results.slice(0, -1).some((result) => result.kind === "done")
		? { kind: "done", detail: "", followUp: latest }
		: latest;
}

/**
 * What an orchestrator is told about work that turns up after the plan. A step
 * that has finished (or is partway) should not be handed new scope: it works
 * inside its own folder, cannot see steps still running, and its report then
 * mixes two jobs.
 */
export const EXTRA_WORK_GUIDANCE =
	"Work that turns up after the plan is a step of its own, not an addition to a step that has finished or is under way: create it with ChatTask create, with `after` naming every step whose output it needs (metric names, files or branches another step has not written yet), and put in its prompt what it needs: the exact paths, branch names and commit SHAs of earlier steps. If the work belongs in a different repository than the plan's, say so in its prompt, with the repository's path or https address, and tell it to clone or open that repository and work there. Use ChatTask message only for corrections to what a step is already doing.";
