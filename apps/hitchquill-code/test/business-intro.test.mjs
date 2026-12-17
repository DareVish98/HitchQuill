import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	allHomeItems,
	homeIntro,
	homeModel,
	isIntroAction,
} from "../extension/src/businessHomeLogic.ts";

const source = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("the introduction is a card on Home, said in the same words, with connectors only when there are some", () => {
	const withConnectors = homeIntro(true);
	assert.equal(withConnectors.paragraphs.length, 3);
	assert.match(withConnectors.paragraphs[0], /^HitchQuill is an assistant/);
	assert.match(withConnectors.paragraphs[1], /^Connectors give it access/);
	assert.match(withConnectors.paragraphs[2], /nothing to choose\.$/);
	assert.equal(withConnectors.connectors, true);
	const without = homeIntro(false);
	assert.equal(without.paragraphs.length, 2);
	assert.equal(without.connectors, false);
	// The menu no longer lists a separate welcome item.
	assert.ok(
		!allHomeItems(homeModel(false)).some((item) => item.id === "welcome"),
	);
});

test("only the card's own three buttons are accepted from the page", () => {
	for (const action of ["connectors", "sample", "dismiss"])
		assert.ok(isIntroAction(action), action);
	for (const action of ["newChat", "", undefined, "hitchquill.newChat"])
		assert.ok(!isIntroAction(action), String(action));
});

test("there is no welcome dialog, and nothing starts a chat just because something was closed", async () => {
	const service = await source("src/editionService.ts");
	assert.doesNotMatch(service, /maybeWelcome|showModalInformation/);
	// Dismissing the card only records that it was seen.
	const dismiss = service.slice(
		service.indexOf("async dismissIntro"),
		service.indexOf("async showWelcome"),
	);
	assert.doesNotMatch(dismiss, /newChat/);
	// A sample picker that is closed ends there; only a pick opens a chat.
	const sample = service.slice(service.indexOf("async sampleChat"));
	assert.ok(
		sample.indexOf("if (!pick) return;") <
			sample.indexOf('"hitchquill.newChat"'),
		"the chat is opened before the picker result is checked",
	);
	const home = await source("src/businessHome.ts");
	const intro = home.slice(home.indexOf("private async intro"));
	assert.match(
		intro,
		/if \(action === "dismiss"\) return this\.source\.dismissIntro\(\)/,
	);
	assert.doesNotMatch(intro.split("sampleChat")[0], /newChat/);
	// Existing users saw the old dialog, so they do not get the card again.
	assert.match(service, /welcomed: "hitchquill\.edition\.welcomed"/);
});

test("business users always run with HitchQuill's own harness and never read the word", async () => {
	const edition = await source("src/edition.ts");
	assert.match(edition, /"hitchquill\.harness\.default": "native"/);
	const chat = await source("media/chat.js");
	assert.match(
		chat,
		/const SETTINGS_LOADING = BUSINESS\s*\? "Loading settings"/,
	);
	// The developer wording survives once, inside that constant, and nowhere else.
	assert.equal(chat.split("Loading model and harness settings").length - 1, 1);
	const library = await source("media/library.js");
	assert.match(library, /if \(EDITION !== "business"\) copies\.push/);
});
