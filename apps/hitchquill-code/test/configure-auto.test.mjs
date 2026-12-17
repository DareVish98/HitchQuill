import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fakePanel, loadExtensionModule } from "./module-harness.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

/** Settings held in memory, read and written the way the editor does. */
const store = new Map();
let panel;
globalThis.__hitchquillModuleTestVscode = {
	EventEmitter: class {
		event = () => ({ dispose() {} });
		fire() {}
		dispose() {}
	},
	Disposable: class {
		dispose() {}
	},
	ConfigurationTarget: { Global: 1 },
	ViewColumn: { Active: -1, Beside: -2 },
	Uri: { parse: (v) => ({ toString: () => v }), file: (p) => ({ fsPath: p }) },
	workspace: {
		getConfiguration: (section) => ({
			get: (key, fallback) =>
				store.has(`${section}.${key}`)
					? store.get(`${section}.${key}`)
					: fallback,
			update: async (key, value) => {
				store.set(`${section}.${key}`, value);
			},
			inspect: () => undefined,
		}),
		onDidChangeConfiguration: () => ({ dispose() {} }),
		workspaceFolders: undefined,
	},
	window: {
		createWebviewPanel: (_type, title) => {
			panel = fakePanel(title);
			return panel;
		},
	},
	commands: { executeCommand: async () => undefined },
	env: { appName: "HitchQuill Code" },
};

const auto = await loadExtensionModule("configureAuto");

const row = (id, name, description, models, isDefault = false) => ({
	id,
	name,
	description,
	isDefault,
	models,
});
const goodRows = () => [
	row(
		"planning",
		"Planning",
		"Hard thinking first",
		[{ family: "opus", percent: 100 }],
		true,
	),
	row(
		"exploration",
		"Exploration",
		"Questions about code",
		[{ family: "haiku", percent: 100 }],
		true,
	),
	row(
		"implementation",
		"Implementation",
		"Changing code",
		[
			{ family: "sonnet", percent: 70 },
			{ family: "haiku", percent: 30 },
		],
		true,
	),
	row(
		"documentation",
		"Documentation",
		"Docs",
		[{ family: "haiku", percent: 100 }],
		true,
	),
	row("", "Spreadsheets", "Excel and CSV work", [
		{ family: "sonnet", percent: 100 },
	]),
];

test("percents add to 100 whatever the saved weights were", () => {
	const rows = auto.weightsToPercents([
		{ family: "a", weight: 1 },
		{ family: "b", weight: 1 },
		{ family: "c", weight: 1 },
	]);
	assert.equal(
		rows.reduce((n, r) => n + r.percent, 0),
		100,
	);
	assert.deepEqual(auto.weightsToPercents([]), []);
});

test("good rows become the four defaults, descriptions and the user's own categories", () => {
	const before = {
		planning: [{ family: "opus", weight: 1, reasoningEffort: "medium" }],
		exploration: [{ family: "x", weight: 1 }],
		implementation: [{ family: "x", weight: 1 }],
		documentation: [{ family: "x", weight: 1 }],
	};
	const result = auto.settingsFromDialog(goodRows(), before);
	assert.equal(result.ok, true);
	// a model that stays keeps its reasoning effort
	assert.deepEqual(result.preferences.planning, [
		{ family: "opus", weight: 100, reasoningEffort: "medium" },
	]);
	assert.deepEqual(result.preferences.implementation, [
		{ family: "sonnet", weight: 70 },
		{ family: "haiku", weight: 30 },
	]);
	assert.equal(result.descriptions.planning, "Hard thinking first");
	assert.equal(result.categories.length, 1);
	assert.equal(result.categories[0].id, "spreadsheets");
	assert.equal(result.categories[0].name, "Spreadsheets");
});

test("rows that cannot be saved say why", () => {
	const bad = (mutate, expected) => {
		const rows = goodRows();
		mutate(rows);
		const result = auto.settingsFromDialog(rows, {});
		assert.equal(result.ok, false);
		assert.match(result.error, expected);
	};
	bad((r) => (r[2].models[0].percent = 60), /add up to 100%/);
	bad(
		(r) =>
			(r[0].models = [
				{ family: "opus", percent: 0 },
				{ family: "sonnet", percent: 100 },
			]),
		/at least 1%/,
	);
	bad((r) => (r[4].description = "  "), /needs a name and a description/);
	bad(
		(r) =>
			r.push(row("", "spreadsheets", "again", [{ family: "x", percent: 100 }])),
		/Two categories are called/,
	);
	bad((r) => {
		for (let i = 0; i < 6; i++)
			r.push(row("", `Extra ${i}`, "d", [{ family: "x", percent: 100 }]));
	}, /at most/);
	assert.equal(auto.settingsFromDialog("nope", {}).ok, false);
});

test("the dialog opens on the saved settings, tries a request, saves and resets", async () => {
	const calls = [];
	auto.openConfigureAuto({
		listModels: async () => [{ id: "databricks-claude-opus-5-5" }],
		testAutoRouting: async (prompt) => {
			calls.push(prompt);
			return {
				by: "model",
				categoryId: "planning",
				categoryName: "Planning",
				models: [],
			};
		},
	});
	assert.match(panel.webview.html, /Configure Auto/);
	assert.match(panel.webview.html, /script-src 'nonce-/);
	const speak = async (message) => {
		panel.sent.length = 0;
		panel.fromPage(message);
		await new Promise((resolve) => setTimeout(resolve, 40));
	};
	await speak({ type: "ready" });
	const state = panel.sent.find((m) => m.type === "state");
	assert.equal(state.categories.length, 4);
	assert.equal(state.configured, false);
	assert.deepEqual(state.models, ["databricks-claude-opus-5-5"]);

	await speak({ type: "test", prompt: "plan a migration" });
	assert.deepEqual(calls, ["plan a migration"]);
	assert.equal(
		panel.sent.find((m) => m.type === "testResult").result.categoryName,
		"Planning",
	);

	await speak({
		type: "save",
		rows: goodRows(),
		classifierModel: "databricks-claude-haiku-5-5",
	});
	assert.ok(panel.sent.some((m) => m.type === "saved"));
	assert.equal(store.get("hitchquill.autoModel.sortWithModel"), true);
	assert.equal(
		store.get("hitchquill.autoModel.classifierModel"),
		"databricks-claude-haiku-5-5",
	);
	assert.equal(store.get("hitchquill.autoModel.categories").length, 1);
	assert.equal(store.get("hitchquill.modelSelection"), "auto");

	await speak({ type: "save", rows: [], classifierModel: "" });
	assert.ok(panel.sent.some((m) => m.type === "saveError"));

	await speak({ type: "reset" });
	assert.equal(store.get("hitchquill.autoModel.sortWithModel"), false);
	assert.deepEqual(store.get("hitchquill.autoModel.categories"), []);
});

test("it is wired into the model menu, the daemon and the settings", () => {
	const chat = read("../extension/media/chat.js");
	const host = read("../extension/src/chat.ts");
	const ext = read("../extension/src/extension.ts");
	const rpc = read("../extension/src/rpc.ts");
	const pkg = JSON.parse(read("../extension/package.json"));
	// a link on the Auto row, not in the business window, that opens the command
	assert.match(
		chat,
		/item\.id === "auto" && !BUSINESS[\s\S]{0,600}Configure Auto…/,
	);
	assert.match(
		host,
		/message\.type === "configureAuto"[\s\S]{0,120}hitchquill\.configureAuto/,
	);
	assert.match(ext, /command\("hitchquill\.configureAuto"/);
	assert.match(
		ext,
		/isBusiness\(\)[\s\S]{0,200}Your admin sets which models Auto uses/,
	);
	// the daemon is told at start and in place, and never sorts by model in business
	assert.match(
		rpc,
		/HITCHQUILL_AUTO_SORT_WITH_MODEL: String\(autoSortWithModel\(\)\)/,
	);
	assert.match(
		rpc,
		/sortWithModel: autoSortWithModel\(\),[\s\S]{0,200}categories: configuredAutoCategories\(\)/,
	);
	assert.match(
		read("../extension/src/modelConfiguration.ts"),
		/if \(isBusiness\(\)\) return false;/,
	);
	const props = pkg.contributes.configuration.properties
		? pkg.contributes.configuration.properties
		: Object.assign(
				{},
				...[].concat(pkg.contributes.configuration).map((c) => c.properties),
			);
	for (const key of [
		"sortWithModel",
		"classifierModel",
		"categories",
		"descriptions",
	])
		assert.ok(props[`hitchquill.autoModel.${key}`], key);
	assert.ok(
		pkg.contributes.commands.some(
			(c) => c.command === "hitchquill.configureAuto",
		),
	);
});
