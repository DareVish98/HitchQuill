import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const startupSource = await readFile(
	new URL("../extension/src/promptStartup.ts", import.meta.url),
	"utf8",
);
const mod = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(startupSource, { loader: "ts", format: "cjs" }).code,
)(require, mod, mod.exports);
const { optionalPromptDiscovery } = mod.exports;
const rpc = await readFile(
	new URL("../extension/src/rpc.ts", import.meta.url),
	"utf8",
);
const start = rpc.indexOf("\n\tasync prompt(");
const end = rpc.indexOf("\n\tgetWorkLocation(", start);
const code = transformSync(
	"class Probe {" + rpc.slice(start, end) + "}\nmodule.exports=Probe;",
	{ loader: "ts", format: "cjs" },
).code;
const probeMod = { exports: {} };
new Function(
	"module",
	"optionalPromptDiscovery",
	"promptWorkLocationFields",
	code,
)(
	probeMod,
	(p) => optionalPromptDiscovery(p, 5),
	() => ({}),
);
const Probe = probeMod.exports;
function probe(discovery) {
	const instance = new Probe();
	const sent = [];
	instance.getProviderCapabilities = () => discovery;
	instance.permissionModeForServer = (value) => value;
	instance.client = {
		prompt: async (params) => {
			sent.push(params);
			return { sessionId: params.sessionId, runId: "run", events: [] };
		},
	};
	instance.consume = () => {};
	return { instance, sent };
}

test("a hung capability probe does not hold back a greeting prompt", async () => {
	const { instance, sent } = probe(new Promise(() => {}));
	const handle = await instance.prompt("chat", "Hii", [], "model");
	assert.equal(sent.length, 1);
	assert.equal(sent[0].prompt, "Hii");
	assert.equal(handle.runId, "run");
});
test("a known unsupported model still fails before dispatch", async () => {
	const { instance, sent } = probe(
		Promise.resolve({
			capabilities: { chat: true, streaming: true, tools: false },
			issues: [],
		}),
	);
	await assert.rejects(
		instance.prompt("chat", "Hii", [], "model"),
		/agent tools/,
	);
	assert.equal(sent.length, 0);
});
test("discovery errors are handled both before and after the optional deadline", async () => {
	await assert.rejects(
		optionalPromptDiscovery(Promise.reject(new Error("bad configuration")), 5),
		/bad configuration/,
	);
	let reject;
	const pending = new Promise((_resolve, r) => {
		reject = r;
	});
	assert.equal(await optionalPromptDiscovery(pending, 1), undefined);
	reject(new Error("late network failure"));
	await new Promise((resolve) => setImmediate(resolve));
});

const client = await readFile(
	new URL("../extension/media/chat.js", import.meta.url),
	"utf8",
);
function startupUi() {
	let now = 0;
	let nextId = 0;
	const timers = new Map();
	const banners = [];
	const children = [];
	const element = () => ({
		dataset: {},
		children: [],
		textContent: "",
		setAttribute() {},
		append(...items) {
			this.children.push(...items);
		},
		remove() {
			const i = children.indexOf(this);
			if (i >= 0) children.splice(i, 1);
		},
	});
	const context = {
		document: { createElement: element },
		messages: { append: (el) => children.push(el) },
		scrollToLatest() {},
		formatClock: (ms) => `${ms / 1000}s`,
		Date: { now: () => now },
		running: true,
		setInterval: (callback) => {
			const id = ++nextId;
			timers.set(id, callback);
			return id;
		},
		clearInterval: (id) => timers.delete(id),
		setTimeout: (callback) => {
			const id = ++nextId;
			timers.set(id, callback);
			return id;
		},
		clearTimeout: (id) => timers.delete(id),
		setBanner: (...args) => banners.push(args),
	};
	const from = client.indexOf("let dispatchActivity;");
	const to = client.indexOf("\nfunction submit(", from);
	const api = runInNewContext(
		client.slice(from, to) +
			"\n({showDispatchActivity,clearDispatchActivity,watchForStart,clearSendWatch})",
		context,
	);
	return {
		api,
		children,
		timers,
		banners,
		tick() {
			now += 20000;
			for (const callback of [...timers.values()]) callback();
		},
	};
}
test("a pending send shows preparation immediately and updates one visible row", () => {
	const ui = startupUi();
	ui.api.showDispatchActivity("send");
	assert.equal(ui.children.length, 1);
	assert.match(ui.children[0].children[1].textContent, /Preparing/);
	ui.api.showDispatchActivity("send", "Connecting to the agent…");
	assert.equal(ui.children.length, 1);
	assert.match(ui.children[0].children[1].textContent, /Connecting/);
	ui.tick();
	assert.equal(ui.children[0].children[2].textContent, "20s");
	ui.api.clearDispatchActivity("other");
	assert.equal(ui.children.length, 1);
	ui.api.clearDispatchActivity("send");
	assert.equal(ui.children.length, 0);
	assert.equal(ui.timers.size, 0);
});
test("optimistic Running does not suppress the startup warning or clear it for another run", () => {
	const ui = startupUi();
	ui.api.watchForStart("send");
	ui.api.clearSendWatch("unrelated");
	ui.tick();
	assert.match(ui.banners[0][0], /agent has not started/);
	ui.api.clearSendWatch("send");
	assert.equal(ui.banners.at(-1)[0], "");
});

test("reset clears both preparation activity and its startup watchdog before replay", () => {
	const ui = startupUi();
	ui.api.showDispatchActivity("send");
	ui.api.watchForStart("send");
	const from = client.indexOf('if (data.type === "reset") {');
	const to = client.indexOf("renderFolderSuggestion", from);
	new Function(
		"data",
		"clearDispatchActivity",
		"clearSendWatch",
		client.slice(from, to) + "}",
	)({ type: "reset" }, ui.api.clearDispatchActivity, ui.api.clearSendWatch);
	assert.equal(ui.children.length, 0);
	assert.equal(ui.timers.size, 0);
	ui.tick();
	assert.equal(ui.banners.length, 0);
});
test("the accepted-message fallback clears preparation even without a streamed start", () => {
	const ui = startupUi();
	ui.api.showDispatchActivity("send");
	ui.api.watchForStart("send");
	const from = client.indexOf('} else if (data.type === "messageStarted") {');
	const to = client.indexOf(
		'} else if (data.type === "messageDispatchFailed")',
		from,
	);
	new Function(
		"data",
		"clearDispatchActivity",
		"clearSendWatch",
		"showQueuedUserMessage",
		"renderSteeringQueue",
		client.slice(from, to).replace("} else if", "if") + "}",
	)(
		{ type: "messageStarted", id: "send" },
		ui.api.clearDispatchActivity,
		ui.api.clearSendWatch,
		() => {},
		() => {},
	);
	assert.equal(ui.children.length, 0);
	assert.equal(ui.timers.size, 0);
});
test("saved effort survives a send while optional discovery is still pending", async () => {
	const host = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	const match = host
		.slice(host.indexOf("private async runPrompt(item:"))
		.match(/!model[\s\S]*?: this\.draft\.effort/);
	assert.ok(match);
	const effort = new Function("model", `return ${match[0]}`);
	const view = {
		effortChecked: new Set(),
		reasoningEffortModels: new Set(),
		draft: { effort: "high" },
	};
	assert.equal(effort.call(view, "model"), "high");
	assert.equal(effort.call(view, ""), undefined);
	view.effortChecked.add("model");
	assert.equal(effort.call(view, "model"), undefined);
	view.reasoningEffortModels.add("model");
	assert.equal(effort.call(view, "model"), "high");
});
