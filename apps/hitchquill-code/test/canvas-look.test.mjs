import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const file = (path) => new URL(`../extension/${path}`, import.meta.url);
const text = (path) => readFileSync(file(path), "utf8");

// HitchQuill takes the look of the agent-harness benchmark canvas: Hanken Grotesk,
// 13.5px rows, a warm light theme with one accent (ember, a setting).

test("every panel loads Hanken Grotesk and its page allows the font", () => {
	assert.ok(existsSync(file("media/fonts/HankenGrotesk.woff2")));
	const tokens = text("media/tokens.css");
	assert.match(
		tokens,
		/@font-face[^}]*Hanken Grotesk[^}]*fonts\/HankenGrotesk\.woff2/,
	);
	assert.match(tokens, /--t-font:\s*"Hanken Grotesk"/);
	assert.match(text("media/chat.css"), /--chat-font: var\(--t-font\)/);
	for (const page of [
		"chat",
		"library",
		"review",
		"dialogs",
		"canvas",
		"businessHome",
		"orchestrationView",
		"multiChat",
	]) {
		const policies = text(`src/${page}.ts`)
			.split("\n")
			.filter((line) => line.includes("Content-Security-Policy"));
		assert.ok(policies.length > 0, page);
		for (const line of policies)
			assert.match(line, /font-src \$\{webview\.cspSource\}/, page);
	}
});

test("HitchQuill Light is a registered theme in the canvas's warm palette", () => {
	const manifest = JSON.parse(text("package.json"));
	const theme = manifest.contributes.themes.find(
		(entry) => entry.label === "HitchQuill Light",
	);
	assert.equal(theme?.uiTheme, "vs");
	const light = JSON.parse(text("media/hitchquill-light.json"));
	assert.equal(light.type, "light");
	assert.equal(light.colors["editor.background"], "#fffefa");
	assert.equal(light.colors["button.background"], "#ff643e");
	// Accent text on the warm paper uses the deeper coral so it stays readable.
	assert.equal(light.colors["textLink.foreground"], "#982e14");
	assert.equal(light.colors.foreground, "#292825");
	// Dark stays the default.
	assert.equal(
		manifest.contributes.configurationDefaults["workbench.colorTheme"],
		"HitchQuill Soft Dark",
	);
});

test("HitchQuill Soft Dark is graphite with an ember accent, never teal", () => {
	const dark = JSON.parse(text("media/hitchquill-soft-dark.json")).colors;
	assert.equal(dark["editor.background"], "#151618");
	assert.equal(dark["button.background"], "#ff643e");
	// Dark text on the orange: white on #ff643e fails contrast.
	assert.equal(dark["button.foreground"], "#18110e");
	const teal = Object.entries(dark).filter(([, value]) =>
		/^#6dacc3|^#7db9cf/i.test(value),
	);
	assert.deepEqual(teal, []);
	// The panels' fallbacks (used when no theme variable is set) agree.
	assert.doesNotMatch(text("media/tokens.css"), /#6dacc3|#7db9cf/i);
});

test("the editor's own UI uses Hanken Grotesk too, not only HitchQuill's panels", () => {
	const vendor = "../../../vendor/code-oss/";
	const url = (path) => new URL(`${vendor}${path}`, import.meta.url);
	const read = (path) => readFileSync(url(path), "utf8");
	const style = read("src/vs/workbench/browser/media/style.css");
	assert.match(
		style,
		/@font-face[^}]*Hanken Grotesk[^}]*fonts\/HankenGrotesk\.woff2/,
	);
	assert.ok(
		existsSync(url("src/vs/workbench/browser/media/fonts/HankenGrotesk.woff2")),
	);
	// Every platform's workbench font list starts with it, CJK variants included.
	const lists = style
		.split("\n")
		.filter((line) =>
			/^\.monaco-workbench\.(mac|windows|linux)[^{]*\{ font-family:/.test(line),
		);
	assert.equal(lists.length, 15);
	for (const line of lists)
		assert.match(line, /font-family: "Hanken Grotesk", /);
	// The editor's build bundles the font file like it does codicon.ttf.
	// Both of its bundlers: the packaged app is built by build/next (the Mac
	// release failed on it), the older gulp path by build/lib/optimize.
	assert.match(read("build/lib/optimize.ts"), /'\.woff2': 'file'/);
	assert.match(read("build/next/index.ts"), /'\.woff2': 'file'/);
});
