// Decides what to do with a new user message that arrives while a run is
// already active on the same session: `steer` (queue it to run after the
// active turn) or `parallel` (leave the active turn running in the background
// and start the independent prompt in an isolated foreground run). Heuristic
// only — no model call — so it is cheap enough to run on every message. An ambiguous-case
// model fallback remains a separate follow-up.
export type FollowUpClassification = {
	mode: "steer" | "parallel";
	isolate: boolean;
};

const STEER_PATTERNS = [
	/^(actually|wait|no,?\s|hold on|scratch that|nevermind|never mind)\b/i,
	/\b(i meant|instead of that|not that|undo that)\b/i,
	/^(use|make it|change it to|rename it to)\b/i,
];

const READ_ONLY_PATTERNS = [
	/\b(check|look into|investigate|find out|see if|figure out|what does|why does|explain|review)\b/i,
];

export function classifyFollowUp(prompt: string): FollowUpClassification {
	const trimmed = prompt.trim();
	if (STEER_PATTERNS.some((pattern) => pattern.test(trimmed))) {
		return { mode: "steer", isolate: false };
	}
	const readOnly = READ_ONLY_PATTERNS.some((pattern) => pattern.test(trimmed));
	return { mode: "parallel", isolate: !readOnly };
}
