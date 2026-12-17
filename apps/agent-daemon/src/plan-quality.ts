/** A plan is what the user approves, so it must hold decisions, not open
 * questions. A question left in the plan is one the user can only answer by
 * rejecting it. */

const QUESTION_HEADING =
	/^#{1,6}\s*\**\s*(?:(?:open|outstanding|remaining)\s+)?(?:questions?|unknowns?|clarifications?)\b|^#{1,6}\s*\**\s*(?:questions?\s+)?before\s+(?:i|we)\s+(?:start|begin|proceed)\b|^\**\s*(?:(?:open|outstanding)\s+)?questions?(?:\s+before\s+(?:i|we)\s+(?:start|begin))?\s*:?\**\s*$/i;

/** True when the plan has a questions section, or ends with a block of
 * questions addressed to the user. */
export function planHasOpenQuestions(plan: string): boolean {
	const lines = plan.split("\n").map((line) => line.trim());
	if (lines.some((line) => QUESTION_HEADING.test(line))) return true;
	// A closing run of numbered or bulleted lines that are all questions.
	const tail = lines.filter(Boolean).slice(-4);
	const questions = tail.filter((line) => /\?\**$/.test(line));
	return (
		questions.length >= 2 &&
		questions.every((line) => /^(?:[-*]|\d+[.)])\s/.test(line))
	);
}

export const PLAN_HAS_QUESTIONS_RESULT =
	"The plan was not shown to the user: it contains open questions. A plan is a set of decisions the user approves, not a list of things you still need to know. Put each question to the user with ask_user (all of them in one call, up to four, each with options and your recommendation), wait for the answers, then call propose_plan again with the questions settled and removed from the plan. For anything the user does not need to decide, pick the sensible default and state it in the plan.";

/** A plan longer than this is more than one screen of decisions. It is sent back
 * once, so a deliberate long plan still goes through on the second try. */
export const PLAN_LENGTH_LIMIT = 6_000;

export function planIsTooLong(plan: string): boolean {
	return plan.length > PLAN_LENGTH_LIMIT;
}

export const planTooLongResult = (length: number): string =>
	`The plan was not shown to the user: it is ${length} characters, more than one screen. Cut it to what the user needs to approve: Context in one or two sentences, the fewest ordered steps that carry it out (each naming the files it changes), and Verification. Remove research findings, background, rejected alternatives and restated requirements, then call propose_plan again. If every part is a decision the user must see, call it again unchanged and it will be shown.`;

/** Steps this long are paragraphs, not decisions: the card and the reader
 * cannot take them in at a glance. */
export const PLAN_STEP_LIMIT = 420;
export const PLAN_STEP_COUNT_LIMIT = 9;

const VERIFICATION_HEADING =
	/^#{1,6}\s*\**\s*(?:verif|test|validat|how (?:to|we|i) (?:verify|test|check|know)|acceptance|check)/im;

/** What is wrong with the shape of a plan, as sentences for the model: no way
 * to tell it worked, steps that are paragraphs, or too many of them. A short
 * plan is let through. */
export function planShapeProblems(plan: string): string[] {
	if (plan.trim().length < 500) return [];
	const problems: string[] = [];
	if (!VERIFICATION_HEADING.test(plan))
		problems.push(
			"it has no ## Verification section: say the exact commands and the end-to-end check that prove the change works",
		);
	const lines = plan.split("\n");
	const steps: string[] = [];
	for (const line of lines) {
		if (/^\d+[.)]\s+\S/.test(line)) steps.push(line);
		else if (
			/^#{1,6}\s/.test(line) &&
			steps.length &&
			!/approach|plan|steps/i.test(line)
		)
			break;
	}
	const long = steps.filter((step) => step.length > PLAN_STEP_LIMIT).length;
	if (long)
		problems.push(
			`${long === 1 ? "a step is" : `${long} steps are`} longer than ${PLAN_STEP_LIMIT} characters: a step is a bold lead-in, the files it touches, the code it reuses and the change, in one or two lines; move detail out or split it`,
		);
	if (steps.length > PLAN_STEP_COUNT_LIMIT)
		problems.push(
			`it has ${steps.length} numbered steps: merge them into at most ${PLAN_STEP_COUNT_LIMIT} that each leave the code working`,
		);
	return problems;
}

export const planShapeResult = (problems: string[]): string =>
	`The plan was not shown to the user: ${problems.join("; ")}. Fix ${problems.length === 1 ? "this" : "these"} and call propose_plan again (edits are fine). If the plan is right as it is, call it again unchanged and it will be shown.`;

export interface PlanEdit {
	oldText: string;
	newText: string;
}

export type PlanEditResult =
	| { ok: true; plan: string }
	| { ok: false; error: string };

/** Applies edits to the plan in order, each against the result of the one
 * before it. An edit must match exactly one place, as with edit_file. */
export function applyPlanEdits(
	plan: string,
	edits: PlanEdit[],
): PlanEditResult {
	let current = plan;
	for (const [index, edit] of edits.entries()) {
		const label = `Edit ${index + 1}`;
		if (!edit.oldText)
			return { ok: false, error: `${label}: oldText is empty.` };
		const first = current.indexOf(edit.oldText);
		if (first < 0)
			return {
				ok: false,
				error: `${label}: oldText was not found in the current plan. Copy it exactly from the current plan, or send the whole plan in "plan".`,
			};
		if (current.indexOf(edit.oldText, first + 1) >= 0)
			return {
				ok: false,
				error: `${label}: oldText matches more than one place. Include more of the surrounding text so it matches one.`,
			};
		current =
			current.slice(0, first) +
			edit.newText +
			current.slice(first + edit.oldText.length);
	}
	return { ok: true, plan: current };
}

/** What to tell the model when it edits a plan it no longer has a copy of. */
export const NO_PLAN_TO_EDIT_RESULT =
	'There is no plan proposed in this chat to edit. Send the whole plan in "plan".';
