import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const file = (path) => new URL(`../extension/${path}`, import.meta.url);
const text = (path) => readFileSync(file(path), "utf8");
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(text("src/themeColors.ts"), {
		loader: "ts",
		format: "cjs",
		target: "node20",
	}).code,
)(require, module, module.exports);
const t = module.exports;
const dark = JSON.parse(text("media/hitchquill-soft-dark.json")).colors;
const light = JSON.parse(text("media/hitchquill-light.json")).colors;
const bases = { dark, light };
const defaults = { accent: t.DEFAULT_ACCENT, grey: t.DEFAULT_GREY };

// The grey stays; the accent is no longer green, and both are choices.

test("the shipped themes are the default accent on the grey that was already there", () => {
	assert.notEqual(t.DEFAULT_ACCENT, "green");
	for (const [mode, colors] of Object.entries(bases)) {
		const accent = t.ACCENTS[t.DEFAULT_ACCENT][mode];
		assert.equal(colors["button.background"], accent.base, mode);
		assert.equal(colors["button.hoverBackground"], accent.hover, mode);
		assert.equal(colors["textLink.foreground"], accent.link, mode);
		assert.equal(colors["list.activeSelectionBackground"], accent.selection);
		assert.equal(colors["button.foreground"], accent.onAccent, mode);
		const grey = t.GREYS[t.DEFAULT_GREY][mode];
		assert.equal(colors["editor.background"], grey.editor, mode);
		assert.equal(colors["sideBar.background"], grey.side, mode);
		assert.equal(colors.foreground, grey.fg, mode);
	}
	// Semantic colours are not the accent: git added stays green whatever is chosen.
	assert.match(dark["gitDecoration.addedResourceForeground"], /^#80d8ad/i);
});

test("choosing the defaults changes nothing", () => {
	for (const mode of ["dark", "light"])
		assert.deepEqual(t.themeDifferences(bases[mode], mode, defaults), {});
});

test("a different accent changes the accent keys and no surface", () => {
	for (const mode of ["dark", "light"]) {
		const changes = t.themeDifferences(bases[mode], mode, {
			...defaults,
			accent: "coral",
		});
		const coral = t.ACCENTS.coral[mode];
		assert.equal(changes["button.background"], coral.base);
		assert.equal(changes["textLink.foreground"], coral.link);
		assert.equal(changes["list.activeSelectionBackground"], coral.selection);
		for (const key of ["editor.background", "sideBar.background", "foreground"])
			assert.equal(changes[key], undefined, `${mode} ${key} stays`);
	}
});

test("a different grey moves every surface and keeps the accent", () => {
	const changes = t.themeDifferences(dark, "dark", {
		...defaults,
		grey: "slate",
	});
	assert.equal(changes["editor.background"], t.GREYS.slate.dark.editor);
	assert.equal(changes["sideBar.background"], t.GREYS.slate.dark.side);
	assert.equal(changes.foreground, t.GREYS.slate.dark.fg);
	assert.equal(changes["button.background"], undefined);
	// Alpha survives, and a colour that was not grey is left alone.
	for (const [key, value] of Object.entries(changes))
		if (/^#[0-9a-f]{8}$/i.test(dark[key]))
			assert.match(value, /^#[0-9a-f]{8}$/i, key);
	assert.equal(changes["errorForeground"], undefined);
});

test("surfaces keep their order in every grey: darker bars, then editor, then side bar", () => {
	const luminance = (hex) => {
		const [r, g, b] = [1, 3, 5].map((i) =>
			Number.parseInt(hex.slice(i, i + 2), 16),
		);
		return (r + g + b) / 3;
	};
	for (const grey of Object.keys(t.GREYS)) {
		const changes = t.themeDifferences(dark, "dark", { ...defaults, grey });
		const activity =
			changes["activityBar.background"] ?? dark["activityBar.background"];
		const editor = changes["editor.background"] ?? dark["editor.background"];
		const side = changes["sideBar.background"] ?? dark["sideBar.background"];
		assert.ok(
			luminance(activity) < luminance(editor),
			`${grey} activity < editor`,
		);
		assert.ok(luminance(editor) < luminance(side), `${grey} editor < side bar`);
	}
});

test("applying a choice keeps what the person set and removes what it wrote before", () => {
	const mine = { "editor.selectionBackground": "#ff00ff" };
	const first = t.applyChoice(
		{ "[HitchQuill Soft Dark]": mine, "editor.background": "#000000" },
		{},
		bases,
		{ ...defaults, accent: "rose" },
	);
	const dk = first.value["[HitchQuill Soft Dark]"];
	assert.equal(dk["button.background"], t.ACCENTS.rose.dark.base);
	assert.equal(dk["editor.selectionBackground"], "#ff00ff");
	assert.equal(first.value["editor.background"], "#000000");
	assert.ok(
		first.owned["[HitchQuill Soft Dark]"].includes("button.background"),
	);
	// Back to the defaults: what was written goes, what the person set stays.
	const back = t.applyChoice(first.value, first.owned, bases, defaults);
	assert.deepEqual(back.value["[HitchQuill Soft Dark]"], mine);
	assert.equal(back.value["[HitchQuill Light]"], undefined);
});

test("the settings, the command and the Home entry exist, with the same choices", () => {
	const manifest = JSON.parse(text("package.json"));
	const props = (
		Array.isArray(manifest.contributes.configuration)
			? manifest.contributes.configuration[0]
			: manifest.contributes.configuration
	).properties;
	assert.deepEqual(
		props["hitchquill.theme.accent"].enum,
		Object.keys(t.ACCENTS),
	);
	assert.deepEqual(props["hitchquill.theme.grey"].enum, Object.keys(t.GREYS));
	assert.equal(props["hitchquill.theme.accent"].default, t.DEFAULT_ACCENT);
	assert.equal(props["hitchquill.theme.grey"].default, t.DEFAULT_GREY);
	assert.ok(
		manifest.contributes.commands.some(
			(entry) => entry.command === "hitchquill.chooseThemeColours",
		),
	);
	assert.match(
		text("src/businessHomeLogic.ts"),
		/hitchquill\.chooseThemeColours/,
	);
	assert.match(
		text("src/extension.ts"),
		/registerThemeColours\(extensionContext\)/,
	);
	// Both of HitchQuill's themes are what the customizations are scoped to.
	assert.equal(
		t.THEME_SCOPES.dark,
		`[${manifest.contributes.themes[0].label}]`,
	);
	assert.equal(
		t.THEME_SCOPES.light,
		`[${manifest.contributes.themes[1].label}]`,
	);
});
