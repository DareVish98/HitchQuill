// The HQ mascot in the terminal: three rows of block characters, from the
// brand pack (branding/source/hq/cli). Only the eyes change with the mood and
// only they are colored, in the brand red-orange (#FF3915).
import type { Palette } from "./text.js";

export type Mood =
	| "ready"
	| "thinking"
	| "working"
	| "happy"
	| "alert"
	| "resting";

const TOP = "▗█  █▖▟▛▀▀▜▙";
const LEFT = "███████▌";
const RIGHT = "▐█";
const BOTTOM = "██  ██▜▙▄▄▟█▄";

/** The two eye cells for each mood. */
export const EYES: Record<Mood, string> = {
	ready: "▌▐",
	thinking: "▝▝",
	working: "╸╺",
	happy: "^^",
	alert: "!!",
	resting: "⌣⌣",
};

/** How wide the mascot is, in terminal columns. */
export const MASCOT_WIDTH = 13;

/** The mascot's three rows, each padded to MASCOT_WIDTH. */
export function mascotRows(mood: Mood, paint: Palette): string[] {
	return [
		TOP.padEnd(MASCOT_WIDTH),
		`${LEFT}${paint.eyes(EYES[mood])}${RIGHT} `,
		BOTTOM,
	];
}

/** The mascot with up to three lines of text beside it. */
export function besideMascot(
	mood: Mood,
	paint: Palette,
	text: readonly string[],
): string[] {
	const rows = mascotRows(mood, paint);
	return rows.map((row, index) => {
		const beside = text[index];
		return beside ? `${row}  ${beside}` : row;
	});
}

/** Which mood fits what the chat is doing. */
export function moodFor(state: {
	verb?: string;
	interrupting?: boolean;
	waiting?: boolean;
}): Mood {
	if (state.waiting || state.interrupting) return "alert";
	if (!state.verb || state.verb === "Thinking") return "thinking";
	return "working";
}
