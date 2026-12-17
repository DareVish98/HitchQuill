import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(
	new URL("../extension/src/userMemory.ts", import.meta.url),
	"utf8",
);
const edit = source.slice(
	source.indexOf("export async function openUserMemory"),
	source.indexOf("/** Chat content is only a draft."),
);

test("editing memory is a dialog with a Save button, not a file in an editor tab", () => {
	assert.match(edit, /showForm\(/);
	assert.match(edit, /accept: "Save"/);
	assert.match(edit, /type: "textarea"/);
	assert.doesNotMatch(edit, /showTextDocument|openTextDocument/);
});

test("saving swaps the file in whole and does nothing when nothing changed", () => {
	assert.match(edit, /rename\(temporary, path\)/);
	assert.match(edit, /if \(text === current\) return;/);
	// Cancelling the dialog leaves the file alone.
	assert.match(edit, /if \(form === undefined\) return;/);
});

test("memory is edited as raw Markdown beside a rendered preview with a 4,000 character count", () => {
	const memory = readFileSync(
		new URL("../extension/src/userMemory.ts", import.meta.url),
		"utf8",
	);
	assert.match(memory, /editor: \{ limit: MEMORY_READ_LIMIT \}/);
	const dialog = readFileSync(
		new URL("../extension/media/dialog.js", import.meta.url),
		"utf8",
	);
	assert.match(dialog, /function buildEditor\(/);
	assert.match(dialog, /inside = text\.slice\(0, limit\)/);
	assert.match(
		dialog,
		/class(Name)? = "dlg-over"|mark\.className = "dlg-over"/,
	);
	const css = readFileSync(
		new URL("../extension/media/dialog.css", import.meta.url),
		"utf8",
	);
	assert.match(css, /\.dlg-over \{[^}]*var\(--t-fail\)/);
});
