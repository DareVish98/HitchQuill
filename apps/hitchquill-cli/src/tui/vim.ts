// Vim mode for the prompt (`/vim`), like Claude Code's: Esc leaves insert
// mode for normal mode, where keys move and edit instead of typing. Enter
// still sends from either mode.
import type { LineEditor } from "./editor.js";

export type VimMode = "insert" | "normal";

export interface VimState {
	mode: VimMode;
	/** The first key of a two-key command (d, c, g), waiting for the second. */
	pending?: string;
}

/** What a key did in vim mode: handled here, or left to the usual keys. */
export type VimResult = "handled" | "pass";

const isWord = (char: string | undefined) =>
	char !== undefined && /\w/.test(char);

/** To the end of the current or next word (`e`). */
function wordEnd(editor: LineEditor): void {
	const { value } = editor;
	let at = editor.cursor + 1;
	while (at < value.length && /\s/.test(value[at] ?? "")) at += 1;
	const word = isWord(value[at]);
	while (
		at + 1 < value.length &&
		!/\s/.test(value[at + 1] ?? "") &&
		isWord(value[at + 1]) === word
	)
		at += 1;
	editor.cursor = Math.min(at, Math.max(0, value.length - 1));
}

/** To the start of the next word (`w`), past the spaces after this one. */
function nextWord(editor: LineEditor): void {
	editor.wordRight();
	while (/\s/.test(editor.value[editor.cursor] ?? "")) editor.cursor += 1;
}

/** Deletes from the cursor to where `motion` moves it. */
function deleteMotion(editor: LineEditor, motion: () => void): void {
	const start = editor.cursor;
	motion();
	const end = editor.cursor;
	const [from, to] = start <= end ? [start, end] : [end, start];
	editor.value = editor.value.slice(0, from) + editor.value.slice(to);
	editor.cursor = from;
}

function lineBounds(editor: LineEditor): { start: number; end: number } {
	const start = editor.value.lastIndexOf("\n", editor.cursor - 1) + 1;
	const newline = editor.value.indexOf("\n", editor.cursor);
	return { start, end: newline === -1 ? editor.value.length : newline };
}

/** In normal mode the cursor sits on a character, never past the line's end. */
function clampToLine(editor: LineEditor): void {
	const { start, end } = lineBounds(editor);
	if (editor.cursor >= end && end > start) editor.cursor = end - 1;
}

/**
 * One key in vim mode. Esc in insert mode goes to normal mode (handled);
 * Esc in normal mode is left to the usual Esc (interrupt, rewind). Enter,
 * Ctrl keys and arrows are always left to the usual keys.
 */
export function vimKey(
	editor: LineEditor,
	state: VimState,
	text: string | undefined,
	key: { name?: string; ctrl?: boolean; meta?: boolean },
): VimResult {
	// Node's readline reports a lone Esc with meta set, so only a meta key
	// other than Esc (Alt-x) is left alone.
	if (key.ctrl || (key.meta && key.name !== "escape")) return "pass";
	if (state.mode === "insert") {
		if (key.name !== "escape") return "pass";
		state.mode = "normal";
		state.pending = undefined;
		editor.move(-1);
		clampToLine(editor);
		return "handled";
	}
	if (
		key.name === "escape" ||
		key.name === "return" ||
		key.name === "enter" ||
		key.name === "up" ||
		key.name === "down" ||
		key.name === "left" ||
		key.name === "right" ||
		key.name === "tab" ||
		key.name === "backspace"
	) {
		state.pending = undefined;
		return "pass";
	}
	const char = text ?? "";
	const pending = state.pending;
	state.pending = undefined;
	if (pending === "d" || pending === "c") {
		const change = pending === "c";
		if (char === pending) {
			// dd / cc: the whole line.
			const { start, end } = lineBounds(editor);
			const stop = !change && end < editor.value.length ? end + 1 : end;
			editor.value = editor.value.slice(0, start) + editor.value.slice(stop);
			editor.cursor = start;
		} else if (char === "w")
			deleteMotion(editor, () => (change ? wordEnd(editor) : nextWord(editor)));
		else if (char === "b") deleteMotion(editor, () => editor.wordLeft());
		else if (char === "$") editor.killToLineEnd();
		else if (char === "0") editor.killToLineStart();
		if (change) {
			if (char === "w" && editor.cursor < editor.value.length)
				editor.value =
					editor.value.slice(0, editor.cursor) +
					editor.value.slice(editor.cursor + 1);
			state.mode = "insert";
		} else clampToLine(editor);
		return "handled";
	}
	if (pending === "g") {
		if (char === "g") editor.cursor = 0;
		return "handled";
	}
	switch (char) {
		case "i":
			state.mode = "insert";
			break;
		case "a":
			if (editor.cursor < lineBounds(editor).end) editor.move(1);
			state.mode = "insert";
			break;
		case "I":
			editor.lineStart();
			state.mode = "insert";
			break;
		case "A":
			editor.lineEnd();
			state.mode = "insert";
			break;
		case "o":
			editor.lineEnd();
			editor.insert("\n");
			state.mode = "insert";
			break;
		case "O":
			editor.lineStart();
			editor.insert("\n");
			editor.move(-1);
			state.mode = "insert";
			break;
		case "h":
			if (editor.cursor > lineBounds(editor).start) editor.move(-1);
			break;
		case "l":
			editor.move(1);
			clampToLine(editor);
			break;
		case "j":
			editor.lineDown();
			break;
		case "k":
			editor.lineUp();
			break;
		case "0":
			editor.lineStart();
			break;
		case "^": {
			editor.lineStart();
			const { end } = lineBounds(editor);
			while (
				editor.cursor < end &&
				/\s/.test(editor.value[editor.cursor] ?? "")
			)
				editor.cursor += 1;
			break;
		}
		case "$":
			editor.lineEnd();
			clampToLine(editor);
			break;
		case "w":
			nextWord(editor);
			clampToLine(editor);
			break;
		case "b":
			editor.wordLeft();
			break;
		case "e":
			wordEnd(editor);
			break;
		case "G":
			editor.cursor = Math.max(0, editor.value.length - 1);
			break;
		case "x":
			if (editor.cursor < lineBounds(editor).end) {
				editor.value =
					editor.value.slice(0, editor.cursor) +
					editor.value.slice(editor.cursor + 1);
				clampToLine(editor);
			}
			break;
		case "D":
			editor.killToLineEnd();
			clampToLine(editor);
			break;
		case "C":
			editor.killToLineEnd();
			state.mode = "insert";
			break;
		case "d":
		case "c":
		case "g":
			state.pending = char;
			break;
		default:
			// Any other key does nothing in normal mode: it never types.
			break;
	}
	return "handled";
}
