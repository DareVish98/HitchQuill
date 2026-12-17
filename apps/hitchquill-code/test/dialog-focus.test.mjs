import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

/** The host class, bundled so it can be run here (it only needs node:crypto). */
async function inlineConfirm() {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-inline-confirm-"));
	const out = join(dir, "inline-confirm.mjs");
	await build({
		entryPoints: [
			new URL("../extension/src/inlineConfirm.ts", import.meta.url).pathname,
		],
		outfile: out,
		bundle: true,
		platform: "node",
		format: "esm",
		logLevel: "silent",
	});
	const loaded = await import(pathToFileURL(out).href);
	await rm(dir, { recursive: true, force: true });
	return loaded;
}

test("a question asked in a page is answered by the button chosen there", async () => {
	const { InlineConfirm } = await inlineConfirm();
	const sent = [];
	const host = new InlineConfirm(async (message) => {
		sent.push(message);
		return true;
	});
	const answer = host.ask({
		title: "Delete “A. B.”?",
		detail: "The link stops working.",
		buttons: ["Delete Artifact"],
		tone: "warning",
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].type, "inlineConfirm");
	assert.equal(sent[0].title, "Delete “A. B.”?");
	assert.equal(
		host.handle({ type: "inlineConfirmResult", id: sent[0].id, index: 0 }),
		true,
	);
	assert.equal(await answer, 0);
});

test("Cancel, a page that went away, and a page that cannot take the question", async () => {
	const { InlineConfirm } = await inlineConfirm();
	const sent = [];
	const host = new InlineConfirm(async (message) => {
		sent.push(message);
		return true;
	});
	const cancelled = host.ask({ title: "x", buttons: ["Yes"], tone: "info" });
	await new Promise((resolve) => setImmediate(resolve));
	host.handle({ type: "inlineConfirmResult", id: sent[0].id });
	assert.equal(await cancelled, undefined);

	const gone = host.ask({ title: "y", buttons: ["Yes"], tone: "info" });
	await new Promise((resolve) => setImmediate(resolve));
	host.dispose();
	assert.equal(await gone, undefined);

	// A page that is not there refuses the question, so the caller can fall back.
	const closed = new InlineConfirm(async () => false);
	await assert.rejects(
		closed.ask({ title: "z", buttons: ["Yes"], tone: "info" }),
	);
	const failing = new InlineConfirm(async () => {
		throw new Error("disposed");
	});
	await assert.rejects(
		failing.ask({ title: "z", buttons: ["Yes"], tone: "info" }),
	);
});

test("only an answer is taken from the page's messages", async () => {
	const { InlineConfirm } = await inlineConfirm();
	const host = new InlineConfirm(async () => true);
	assert.equal(host.handle({ type: "action", action: "x" }), false);
	assert.equal(host.handle(undefined), false);
	// An answer to a question nobody is waiting for is swallowed, not acted on.
	assert.equal(
		host.handle({ type: "inlineConfirmResult", id: "old", index: 0 }),
		true,
	);
});

test("confirmations in the Library, a popped-out chat and the Grid are asked in their own page", async () => {
	const dialogs = await read("src/dialogs.ts");
	assert.match(
		dialogs,
		/export function inOwnWindow<T>\(\s*work: \(\) => Promise<T>,\s*hooks: OwnWindowHooks = \{\},\s*\)/,
	);
	// A confirmation goes to the page's hook; a failure falls back to a window.
	assert.match(
		dialogs,
		/const inline = fromOwnWindow\.getStore\(\)\?\.confirm;/,
	);
	assert.match(dialogs, /\.then\(chosen, \(\) => inWindow\(\)\)/);
	for (const [file, page] of [
		["src/library.ts", "media/library.js"],
		["src/chat.ts", "media/chat.js"],
		["src/multiChat.ts", "media/workspace.js"],
	]) {
		const host = await read(file);
		assert.match(host, /new InlineConfirm\(/, file);
		assert.match(host, /\.handle\(message\)\) return;/, file);
		assert.match(
			host,
			/confirm: \(question\) => this\.(workspaceC|c)onfirm\.ask\(question\)/,
			file,
		);
		assert.match(await read(page), /mountInlineConfirm\(vscode\)/, page);
	}
});

test("a dialog that still needs a window gives the focus back to the window that asked", async () => {
	const dialogs = await read("src/dialogs.ts");
	// Called as the dialog window is disposed, overriding the editor's choice
	// of the main window to focus next.
	assert.match(
		dialogs,
		/resolve\(value\);\s*panel\.dispose\(\);\s*own\?\.afterDialog\?\.\(\);/,
	);
	assert.match(
		await read("src/library.ts"),
		/afterDialog: \(\) => void this\.focusWindow\(\)/,
	);
	assert.match(
		await read("src/chat.ts"),
		/afterDialog: \(\) => this\.focusOwnWindow\?\.\(\)/,
	);
	const multi = await read("src/multiChat.ts");
	assert.match(multi, /controller\.focusOwnWindow = windowed/);
	assert.match(
		multi,
		/afterDialog: \(\) =>\s*void showInWindow\(\s*gridWindow\(/,
	);
});

test("a quoted name with a full stop does not split a confirmation's title", async () => {
	const dialogs = await read("src/dialogs.ts");
	const body = dialogs.match(/function firstSentence[\s\S]*?\n\}/)?.[0] ?? "";
	assert.match(body, /char === "“"/);
	assert.match(body, /char === "”"/);
	assert.match(body, /!quoted &&/);
	// The body holds only what the title leaves out, never the question again.
	assert.match(dialogs, /message\.slice\(title\.length\)\.trim\(\)/);
});

test("the in-page question is accessible and cancels with Escape", async () => {
	const page = await read("media/inline-confirm.mjs");
	assert.match(page, /setAttribute\("role", "alertdialog"\)/);
	assert.match(page, /setAttribute\("aria-modal", "true"\)/);
	assert.match(page, /aria-labelledby/);
	assert.match(page, /event\.key === "Escape"/);
	// Text is set as text, never as markup.
	assert.doesNotMatch(page, /innerHTML/);
	// The page carries on where the person was.
	assert.match(page, /back\.focus\(\)/);
});
