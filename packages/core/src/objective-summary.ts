/** A short, plain name for what a task was asked, from its objective. No
 * dependencies, so the cloud worker (and anything else) can share it.
 *
 * A plan handed over from a chat reads "Carry out this plan:" and then the
 * plan's markdown, whose first heading is usually a generic one ("Goal").
 * Naming the task after those would make every task read the same, so this
 * drops the lead-in and the generic headings and takes the goal sentence. */

/** Headings that say what kind of section follows, not what the task is. */
const GENERIC_HEADINGS = new Set([
	"goal",
	"goals",
	"objective",
	"objectives",
	"summary",
	"overview",
	"plan",
	"the plan",
	"task",
	"tasks",
	"the task",
	"background",
	"context",
	"problem",
	"purpose",
	"description",
	"introduction",
	"motivation",
	"scope",
	"why",
	"today",
]);

/** Generic words that can run straight into the sentence ("## Goal Make …"). */
const INLINE_LABELS = "goal|objective|summary|overview|context|background";

function plain(line: string): string {
	return line
		.replace(/^\s*>+\s*/, "")
		.replace(/^\s*#{1,6}\s*/, "")
		.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
		.replace(/[`*]/g, "")
		.replace(/(^|\s)_+|_+(?=\s|$)/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

function stripEnd(text: string): string {
	return text.replace(/[\s,:;.!?\-–—]+$/, "");
}

/** The first sentence, when the line holds more than one. */
function firstSentence(text: string): string {
	const match = /^(.{12,}?[a-z0-9)\]"'][.!?])\s+\S/i.exec(text);
	return match?.[1] ?? text;
}

/** Cuts at a word, with an ellipsis. */
export function cutAtWord(text: string, max: number): string {
	if (text.length <= max) return text;
	const room = text.slice(0, max - 1);
	const space = room.lastIndexOf(" ");
	const cut = space >= max * 0.5 ? room.slice(0, space) : room;
	return `${stripEnd(cut.trimEnd()) || cut.trimEnd()}…`;
}

/**
 * The goal of an objective in one line, at most `max` characters, or "" when
 * it says nothing. Never invents words: it only chooses and cuts.
 */
export function summarizeObjective(objective: string, max = 72): string {
	const body = objective.replace(/^\s*carry out this plan:?\s*/i, "");
	let inFence = false;
	for (const raw of body.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (trimmed.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !trimmed) continue;
		const heading =
			/^#{1,6}\s/.test(trimmed) || /^#{1,6}[A-Za-z]/.test(trimmed);
		let text = plain(trimmed);
		if (!text) continue;
		// "Goal: make it" and, under a heading, "Goal make it".
		const labelled = new RegExp(
			`^(?:${[...GENERIC_HEADINGS].join("|")})\\s*[:\\-–—]\\s*(.+)$`,
			"i",
		).exec(text);
		const inline = heading
			? new RegExp(`^(?:${INLINE_LABELS})\\s+(.+)$`, "i").exec(text)
			: null;
		const rest = labelled?.[1] ?? inline?.[1];
		if (rest) text = rest.trim();
		else if (GENERIC_HEADINGS.has(stripEnd(text).toLowerCase())) continue;
		const sentence = stripEnd(firstSentence(text));
		if (!sentence) continue;
		return cutAtWord(sentence, max);
	}
	return "";
}
