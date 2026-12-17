import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	filterHome,
	itemMatches,
	queryWords,
	visibleCount,
} from "../extension/media/home-filter.mjs";
import { ICON_NAMES } from "../extension/media/icons.mjs";
import {
	allHomeItems,
	findHomeItem,
	homeModel,
} from "../extension/src/businessHomeLogic.ts";

const source = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");

test("the model groups every action the old menu had, with the same commands", () => {
	const model = homeModel(true);
	const byId = Object.fromEntries(
		allHomeItems(model).map((item) => [item.id, item]),
	);
	const expected = {
		"new-chat": ["hitchquill.newChat"],
		"made-for-you": ["hitchquill.openReview"],
		chats: ["workbench.view.extension.hitchquill"],
		canvases: ["hitchquill.openLibrary", "canvases"],
		connectors: ["hitchquill.openLibrary", "connectors"],
		skills: ["hitchquill.openLibrary", "skills"],
		memory: ["hitchquill.openLibrary", "memory"],
		usage: ["hitchquill.openLibrary", "usage"],
		dashboard: ["hitchquill.openDashboard"],
		settings: ["hitchquill.openSettings"],
		"theme-colours": ["hitchquill.chooseThemeColours"],
		reconcile: ["hitchquill.reconcileUsage"],
		feedback: ["hitchquill.sendFeedback"],
		support: ["hitchquill.copySupportDetails"],
		"developer-view": ["hitchquill.switchToDeveloperView"],
	};
	assert.deepEqual(Object.keys(byId).sort(), Object.keys(expected).sort());
	for (const [id, [command, arg]] of Object.entries(expected)) {
		assert.equal(byId[id].command, command, id);
		assert.equal(byId[id].arg, arg, id);
	}
	assert.deepEqual(
		model.sections.map((section) => [section.id, section.items.length]),
		[
			["work", 3],
			["yours", 4],
			["help", 6],
		],
	);
});

test("every item has an icon the webview has, a short description and sentence-case text", () => {
	for (const item of allHomeItems(homeModel(true))) {
		assert.ok(ICON_NAMES.includes(item.icon), `${item.id}: icon ${item.icon}`);
		assert.ok(item.description.length > 0 && item.description.length <= 40);
		for (const text of [item.label, item.description]) {
			assert.doesNotMatch(text, /[.!]$/, `${item.id}: no end punctuation`);
			assert.doesNotMatch(
				text.replaceAll("HitchQuill", "hitchquill"),
				/[A-Z][a-z]+ [A-Z][a-z]+/,
				`${item.id}: sentence case`,
			);
		}
	}
});

test("the developer-view link is only offered to people who may switch", () => {
	assert.equal(homeModel(false).switchView, undefined);
	assert.ok(homeModel(true).switchView);
	assert.equal(findHomeItem(homeModel(false), "developer-view"), undefined);
	assert.equal(
		findHomeItem(homeModel(true), "developer-view")?.id,
		"developer-view",
	);
});

test("only ids in the list can be run", () => {
	const model = homeModel(true);
	for (const bad of [undefined, 3, "", "hitchquill.restartDaemon", "__proto__"])
		assert.equal(findHomeItem(model, bad), undefined);
});

test("search matches label, description and keywords, all words together", () => {
	const model = homeModel(true);
	assert.deepEqual(queryWords("  Slack  DRIVE "), ["slack", "drive"]);
	assert.equal(visibleCount(filterHome(model, "")), 15);
	const slack = filterHome(model, "slack");
	assert.deepEqual(
		slack.sections.flatMap((section) => section.items.map((item) => item.id)),
		["connectors"],
	);
	assert.equal(slack.primary, undefined);
	assert.equal(slack.switchView, undefined);
	// words may match different fields of the same item
	assert.equal(
		itemMatches(model.sections[1].items[0], "team tools jira"),
		true,
	);
	assert.equal(itemMatches(model.sections[1].items[0], "team zebra"), false);
	// emptied sections vanish, the footer link follows its own match
	const developer = filterHome(model, "developer");
	assert.equal(developer.sections.length, 0);
	assert.equal(developer.switchView?.id, "developer-view");
	assert.equal(visibleCount(filterHome(model, "qqqq")), 0);
	assert.equal(filterHome(model, "new").primary?.id, "new-chat");
});

test("the developer Home offers the library tabs and a way back to the business view", () => {
	const model = homeModel(true, "developer");
	const items = allHomeItems(model);
	const byId = Object.fromEntries(items.map((item) => [item.id, item]));
	assert.equal(byId["new-chat"].command, "hitchquill.newChat");
	for (const tab of [
		"agents",
		"skills",
		"connectors",
		"canvases",
		"usage",
		"activity",
		"history",
	]) {
		assert.equal(byId[tab].command, "hitchquill.openLibrary", tab);
		assert.equal(byId[tab].arg, tab, tab);
	}
	assert.equal(
		byId["open-folder"].command,
		"workbench.action.files.openFolder",
	);
	assert.equal(byId.commands.command, "workbench.action.showCommands");
	// the footer link names the OTHER view, so it can never be stale
	assert.equal(model.switchView?.label, "Switch to the business view");
	assert.equal(model.switchView?.command, "hitchquill.switchToBusinessView");
	assert.equal(
		homeModel(true, "business").switchView?.label,
		"Switch to the developer view",
	);
	assert.equal(homeModel(false, "developer").switchView, undefined);
	for (const item of items)
		assert.ok(ICON_NAMES.includes(item.icon), `${item.id} icon ${item.icon}`);
});

/** The editor's own empty screen keeps its own copy of the lists (it cannot
 * import from the extension); this reads it back and compares. */
async function vendorHome() {
	const text = await readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/editor/editorGroupHome.ts",
			import.meta.url,
		),
		"utf8",
	);
	const plainText = (value) => value?.replace(/\\'/g, "'");
	const lists = { business: [], developer: [] };
	let current;
	for (const line of text.split("\n")) {
		if (line.startsWith("const BUSINESS_HOME")) current = "business";
		else if (line.startsWith("const DEVELOPER_HOME")) current = "developer";
		else if (line.startsWith("const INTRO_")) current = undefined;
		const match =
			current &&
			/item\('((?:[^'\\]|\\.)*)', '((?:[^'\\]|\\.)*)', '((?:[^'\\]|\\.)*)', '((?:[^'\\]|\\.)*)', '((?:[^'\\]|\\.)*)', (undefined|'(?:[^'\\]|\\.)*')(?:, '((?:[^'\\]|\\.)*)')?\)/.exec(
				line,
			);
		if (!match) continue;
		lists[current].push({
			id: plainText(match[1]),
			label: plainText(match[2]),
			description: plainText(match[3]),
			icon: plainText(match[4]),
			command: plainText(match[5]),
			arg:
				match[6] === "undefined" ? undefined : plainText(match[6].slice(1, -1)),
			keywords: plainText(match[7]),
		});
	}
	return { text, lists };
}

test("the editor's empty screen lists exactly what the extension's Home does", async () => {
	const { lists } = await vendorHome();
	for (const edition of ["business", "developer"]) {
		const model = homeModel(true, edition);
		const expected = allHomeItems(model).map((item) => ({
			id: item.id,
			label: item.label,
			description: item.description,
			icon: item.icon,
			command: item.command,
			arg: item.arg,
			keywords: item.keywords,
		}));
		// the vendor lists put the footer link last, as allHomeItems does
		assert.deepEqual(lists[edition], expected, edition);
	}
});

test("the editor's empty screen is the default screen, not a tab", async () => {
	const { text } = await vendorHome();
	// drawn only while an edition is declared, redrawn when the keys change
	assert.match(text, /getContextKeyValue<string>\('hitchquill\.edition'\)/);
	assert.match(text, /onDidChangeContext/);
	for (const key of [
		"hitchquill.edition",
		"hitchquill.homeIntro",
		"hitchquill.homeIntroConnectors",
		"hitchquill.canSwitchView",
	])
		assert.ok(text.includes(`'${key}'`), key);
	// the footer switch link only for people who may switch
	assert.match(text, /canSwitch && matches\(model\.switchView/);
	// the intro card only in the business view, and its buttons never start a chat
	assert.match(text, /edition === 'business' && .*hitchquill\.homeIntro/);
	for (const command of [
		"hitchquill.homeIntro.connectors",
		"hitchquill.homeIntro.sample",
		"hitchquill.homeIntro.dismiss",
	])
		assert.ok(text.includes(command), command);
	const watermark = await readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/editor/editorGroupWatermark.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(watermark, /createInstance\(EditorGroupHome/);
	assert.match(watermark, /hitchquill-home-hidden/);
	const css = await readFile(
		new URL(
			"../../../vendor/code-oss/src/vs/workbench/browser/parts/editor/media/editorgroupview.css",
			import.meta.url,
		),
		"utf8",
	);
	// shown only when NO editor is open in any group
	assert.match(
		css,
		/\.content\.empty \.editor-group-container\.empty > \.hitchquill-home-screen\.hitchquill-home-active/,
	);
});

test("the extension keeps the keys the empty screen reads, and no longer opens a Home tab by itself", async () => {
	const edition = await source("src/editionService.ts");
	assert.match(edition, /"hitchquill\.canSwitchView"/);
	assert.match(edition, /"hitchquill\.homeIntro"/);
	assert.match(edition, /"hitchquill\.homeIntroConnectors"/);
	for (const command of [
		"hitchquill.homeIntro.dismiss",
		"hitchquill.homeIntro.connectors",
		"hitchquill.homeIntro.sample",
	])
		assert.ok(edition.includes(command), command);
	const host = await source("src/businessHome.ts");
	assert.doesNotMatch(host, /onDidChangeTabs|shouldOpenHome|nextDismissed/);
	// the tab follows the view, so its switch link cannot go stale
	assert.match(
		host,
		/homeModel\(\s*this\.source\.canSwitchView,\s*homeEdition\(\),/,
	);
	assert.match(host, /onEditionChanged\(\(\) => this\.post\(\)\)/);
});

test("the Menu command opens the Home tab, and the page is wired safely", async () => {
	const edition = await source("src/editionService.ts");
	assert.match(edition, /new BusinessHome\(context, service\)/);
	assert.match(
		edition,
		/registerCommand\("hitchquill\.businessMenu",\s*\(\)\s*=>\s*home\.show\(\),?\s*\)/,
	);
	assert.doesNotMatch(edition, /pickBusinessMenuItem|showBusinessMenu/);
	const host = await source("src/businessHome.ts");
	assert.match(host, /createWebviewPanel\(/);
	assert.match(host, /script-src 'nonce-\$\{nonce\}'/);
	assert.match(host, /findHomeItem\(/); // the page only names an id
	assert.match(host, /isBusiness\(\)/);
	const page = await source("media/home.js");
	assert.match(page, /aria-label/);
	assert.match(page, /ArrowDown/);
	assert.match(page, /Escape/);
	assert.match(page, /search\.focus\(\)/);
	const css = await source("media/home.css");
	assert.match(css, /:focus-visible/);
	assert.doesNotMatch(
		css,
		/#[0-9a-fA-F]{3,8}\b/,
		"tokens only, no raw colours",
	);
});

test("both homes have a Memory tile, with the waiting count as a badge", () => {
	for (const edition of ["business", "developer"]) {
		const quiet = findHomeItem(homeModel(true, edition), "memory");
		assert.equal(quiet?.command, "hitchquill.openLibrary", edition);
		assert.equal(quiet?.arg, "memory", edition);
		assert.equal(quiet?.badge, undefined, edition);
		assert.ok(ICON_NAMES.includes(quiet.icon), edition);
		const busy = findHomeItem(
			homeModel(true, edition, { memoryPending: 3 }),
			"memory",
		);
		assert.equal(busy?.badge, 3, edition);
	}
});

test("Memory is a Library tab and a chat header button, never a palette command", async () => {
	const manifest = JSON.parse(await source("package.json"));
	const palette = manifest.contributes.menus.commandPalette;
	for (const command of [
		"hitchquill.openMemory",
		"hitchquill.openMemoryWaiting",
	])
		assert.deepEqual(
			palette.find((entry) => entry.command === command),
			{ command, when: "false" },
			command,
		);
	const commands = manifest.contributes.commands.map((entry) => entry.command);
	assert.ok(!commands.includes("hitchquill.reviewMemorySuggestions"));
	const library = await source("src/librarySections.ts");
	assert.match(library, /tab: "memory"/);
	assert.match(library, /"memory", "Memory"/); // the business rail too
});
