import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const src = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../extension/src",
);
const files = readdirSync(src).filter(
	(name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
);

test("every prompt opens a dialog tab, not the box at the top of the window", () => {
	const offenders = files
		.filter((name) => name !== "dialogs.ts")
		.filter((name) =>
			/vscode\.window\s*\.\s*(showInputBox|showQuickPick)\b/.test(
				readFileSync(path.join(src, name), "utf8"),
			),
		);
	assert.deepEqual(offenders, [], "use ./dialogs instead");
});

test("modal confirmations and custom pickers are dialog tabs too", () => {
	const offenders = files
		.filter((name) => name !== "dialogs.ts")
		.filter((name) => {
			const text = readFileSync(path.join(src, name), "utf8");
			// A modal message box, or a hand-built quick pick / input box.
			return (
				/vscode\.window\s*\.\s*(createQuickPick|createInputBox)\b/.test(text) ||
				/vscode\.window\s*\.\s*show(Warning|Information|Error)Message\s*\([^;]*?\bmodal:\s*true/s.test(
					text,
				)
			);
		});
	assert.deepEqual(offenders, [], "use showModal* / showWeightsDialog");
});

test("the dialog keeps the native signatures and falls back when it cannot open", () => {
	const dialogs = readFileSync(path.join(src, "dialogs.ts"), "utf8");
	assert.match(dialogs, /export function showInputBox\(/);
	assert.match(dialogs, /export function showQuickPick</);
	// A choice opens as a menu over the window first (never a form with
	// Filter and Select); only where that cannot open, the dialog tab.
	assert.match(
		dialogs,
		/const menu = await inWindowMenu\(list, options, token\);\s*if \(menu\.shown\) return menu\.value;/,
	);
	assert.match(dialogs, /"_hitchquill\.menu\.show"/);
	assert.match(dialogs, /onCancellationRequested\([\s\S]*?MENU_CLOSE/);
	// Not installed, multi-select or a webview failure: the native prompt.
	assert.match(dialogs, /if \(!extensionUri\) return native\(\)/);
	assert.match(dialogs, /options\.canPickMany\) return native\(\)/);
	assert.match(dialogs, /catch \{\s*return native\(\);/);
	// Closing the tab is a cancel, never a stuck promise.
	assert.match(dialogs, /panel\.onDidDispose\(\(\) => finish\(undefined\)\)/);
});

test("the dialog page sets text with textContent and validates through the host", () => {
	const page = readFileSync(path.join(src, "../media/dialog.js"), "utf8");
	// The only HTML is the Markdown editor's preview, drawn by the same
	// escaping renderer chat uses (the page's CSP blocks inline script).
	assert.equal(page.match(/innerHTML/g)?.length, 1);
	assert.match(page, /\.innerHTML = render\(text\)/);
	assert.match(page, /type: "validate"/);
	assert.match(page, /aria-invalid/);
	assert.match(page, /key === "Escape"/);
});

test("flows that asked several questions in a row are one form", () => {
	const read = (name) => readFileSync(path.join(src, name), "utf8");
	const flows = {
		"extension.ts": /title: "Add an MCP server"/,
		"library.ts": /title: "Publish canvas"/,
		"skills.ts": /title: "Create HitchQuill skill"/,
		"productSetup.ts": /title: "Connect Databricks"/,
		"agents.ts": /title: "Portable custom agent"/,
		"userMemory.ts": /title: "Remember a rule"/,
	};
	for (const [file, pattern] of Object.entries(flows)) {
		const text = read(file);
		assert.match(text, /showForm\(/, `${file} uses a form`);
		assert.match(text, pattern, `${file} keeps its form`);
	}
});

test("the form dialog validates through the host and hides fields that do not apply", () => {
	const dialogs = readFileSync(path.join(src, "dialogs.ts"), "utf8");
	const page = readFileSync(path.join(src, "../media/dialog.js"), "utf8");
	// The host checks values on every change and again before it closes.
	assert.match(dialogs, /type: "formValidation"/);
	assert.match(dialogs, /allowSubmit/);
	// Fields that do not apply are neither shown nor submitted.
	assert.match(page, /function visibleSpec/);
	assert.match(
		page,
		/if \(visibleSpec\(entry\.spec\)\) values\[entry\.spec\.id\]/,
	);
	assert.match(page, /showWhen\.notEquals/);
});

test("a short menu is a set of tiles that a click chooses, with no Select button", async () => {
	const { readFile } = await import("node:fs/promises");
	const page = await readFile(
		new URL("../extension/media/dialog.js", import.meta.url),
		"utf8",
	);
	const css = await readFile(
		new URL("../extension/media/dialog.css", import.meta.url),
		"utf8",
	);
	// Up to twelve choices: tiles, one click submits, the Select button and the
	// filter box are not shown.
	assert.match(page, /instant = choices <= 12/);
	assert.match(page, /list\.dataset\.tiles = "true"/);
	assert.match(page, /if \(instant\) submit\(\)/);
	assert.match(page, /ok\.hidden = true/);
	// A longer list keeps the filter and the Select button.
	assert.match(page, /instant = false/);
	assert.match(css, /\.dlg-list\[data-tiles="true"\]/);
	// A button hidden this way really hides (button styles set display).
	assert.match(css, /\.dlg-actions \[hidden\]/);
	// A colour option can carry real swatches and a tag, not a hex code.
	assert.match(page, /dlg-swatch/);
	assert.match(page, /dlg-badge/);
});

test("questions that ask for a word or a yes draw over the window, not as a page", () => {
	const dialogs = readFileSync(path.join(src, "dialogs.ts"), "utf8");
	// Input: over the window first, the dialog tab only when it cannot.
	assert.match(
		dialogs,
		/const prompt = await inWindowPrompt\(\s*\{\s*kind: "input"/,
	);
	assert.match(dialogs, /if \(!prompt\.shown\) return asTab\(\);/);
	// A refused answer comes back with its reason under the field.
	assert.match(dialogs, /error = result\.text;/);
	// Yes/no questions too, unless asked from a window with its own page.
	assert.match(dialogs, /kind: "choice",[\s\S]*?: inWindow\(\)/);
	assert.match(dialogs, /if \(!inline\) return overWindow\(\);/);
	const view = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/titlebar/hitchquillMenuView.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(view, /export function showHitchQuillPrompt\(/);
	// A slip of the mouse never loses what was typed.
	assert.match(view, /input && input\.value !== start/);
	const shell = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/titlebar/hitchquillShell.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(shell, /registerCommand\('_hitchquill\.prompt\.show'/);
});

test("every form draws over the window, attachments and the Markdown editor included", () => {
	const dialogs = readFileSync(path.join(src, "dialogs.ts"), "utf8");
	assert.doesNotMatch(dialogs, /formFitsWindow/);
	assert.match(
		dialogs,
		/const inline = await inWindowForm\(options, check\);\n\tif \(inline\.shown\) return inline\.value;/,
	);
	// Attachments stay with the extension: the window asks it, by form id, and
	// the list survives a refusal.
	assert.match(dialogs, /registerCommand\(FORM_ATTACH,/);
	assert.match(
		dialogs,
		/export const FORM_ATTACH = "hitchquill\._formAttach";/,
	);
	assert.match(
		dialogs,
		/formId, attached: openForms\.get\(formId\)\?\.items \?\? \[\]/,
	);
	assert.match(dialogs, /if \(formId\) openForms\.delete\(formId\);/);
	// A refused answer re-shows the form with what was typed and the reasons.
	assert.match(
		dialogs,
		/\{ \.\.\.field, value: answer\.values\[field\.id\] \}/,
	);
	assert.match(dialogs, /errors = result;/);
	const view = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/titlebar/hitchquillMenuView.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(view, /export function showHitchQuillForm\(/);
	// The main button waits for every required shown field.
	assert.match(view, /ok\.disabled = !ready;/);
	// A click beside a changed form never loses it.
	assert.match(
		view,
		/JSON\.stringify\(rows\.map\(row => row\.control\.value\)\) !== start/,
	);
	const shell = readFileSync(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/titlebar/hitchquillShell.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(shell, /registerCommand\('_hitchquill\.form\.show'/);
	assert.match(
		shell,
		/const HITCHQUILL_FORM_ATTACH = 'hitchquill\._formAttach';/,
	);
	// The preview is inert: no link opens and no picture is fetched.
	assert.match(shell, /actionHandler: \(\) => undefined/);
	assert.match(shell, /remoteImageIsAllowed: \(\) => false/);
	assert.match(view, /function markdownEditor\(/);
	assert.match(view, /function attachmentBox\(/);
	// Adding or removing a file counts as a change: a click beside keeps the form.
	assert.match(view, /if \(dirty \|\| JSON\.stringify/);
	// Without the extension's help the attachments field is left out, not broken.
	assert.match(view, /field\.type === 'attachments' && !formHost\.attach/);
});

test("a business user's message box asks in plain words", () => {
	const chat = readFileSync(path.join(src, "chat.ts"), "utf8");
	assert.match(
		chat,
		/"Ask HitchQuill anything, or ask it to draft something…"/,
	);
	const client = readFileSync(path.join(src, "..", "media", "chat.js"), "utf8");
	assert.match(
		client,
		/typeof BUSINESS !== "undefined" && BUSINESS\s*\? "Ask HitchQuill anything, or ask it to draft something…"/,
	);
});
