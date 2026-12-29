import { describe, expect, it } from "vitest";
import { LineEditor } from "./editor.js";
import { type VimState, vimKey } from "./vim.js";

function setup(value: string, cursor = value.length) {
	const editor = new LineEditor([]);
	editor.set(value);
	editor.cursor = cursor;
	const state: VimState = { mode: "insert" };
	const press = (text: string) => {
		for (const char of text) vimKey(editor, state, char, { name: char });
	};
	const esc = () => vimKey(editor, state, undefined, { name: "escape" });
	return { editor, state, press, esc };
}

describe("vim mode", () => {
	it("leaves typing to the editor in insert mode", () => {
		const { editor, state } = setup("hi");
		expect(vimKey(editor, state, "x", { name: "x" })).toBe("pass");
	});

	it("Esc goes to normal mode, one left like vim", () => {
		const { editor, state, esc } = setup("hello");
		expect(esc()).toBe("handled");
		expect(state.mode).toBe("normal");
		expect(editor.cursor).toBe(4);
	});

	it("moves and deletes in normal mode", () => {
		const { editor, press, esc } = setup("one two three");
		esc();
		press("0");
		expect(editor.cursor).toBe(0);
		press("w");
		expect(editor.cursor).toBe(4);
		press("dw");
		expect(editor.value).toBe("one three");
		press("x");
		expect(editor.value).toBe("one hree");
		press("$");
		expect(editor.cursor).toBe(editor.value.length - 1);
	});

	it("dd clears the line, and i goes back to typing", () => {
		const { editor, state, press, esc } = setup("text");
		esc();
		press("dd");
		expect(editor.value).toBe("");
		press("i");
		expect(state.mode).toBe("insert");
	});

	it("cw changes a word and enters insert mode", () => {
		const { editor, state, press, esc } = setup("fix bug", 0);
		esc();
		press("0cw");
		expect(state.mode).toBe("insert");
		expect(editor.value).toBe(" bug");
	});

	it("takes Esc as readline reports it, with meta set", () => {
		const { editor, state } = setup("hello");
		expect(
			vimKey(editor, state, "\u001b", { name: "escape", meta: true }),
		).toBe("handled");
		expect(state.mode).toBe("normal");
		expect(vimKey(editor, state, "x", { name: "x", meta: true })).toBe("pass");
	});

	it("passes Enter through in normal mode so it still sends", () => {
		const { editor, state, esc } = setup("go");
		esc();
		expect(vimKey(editor, state, "\r", { name: "return" })).toBe("pass");
	});
});
