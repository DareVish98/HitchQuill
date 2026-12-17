import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) =>
	readFile(new URL(`../extension/src/${path}`, import.meta.url), "utf8");

const { classifyConfigChange, DeferredRestart, RESTART_SECTIONS } =
	await import("../extension/src/configRestart.ts");

const affecting = (...sections) => {
	const wanted = new Set(sections);
	// Like vscode's affectsConfiguration: a changed key affects itself, every
	// parent section, and (for a parent) every key under it.
	return (section) =>
		[...wanted].some(
			(key) =>
				key === section ||
				key.startsWith(`${section}.`) ||
				section.startsWith(`${key}.`),
		);
};

test("choosing a model never asks for a restart", () => {
	for (const key of [
		"hitchquill.model",
		"hitchquill.modelSelection",
		"hitchquill.autoModel.preferences",
		"hitchquill.autoModel.strategy",
		"hitchquill.models.utility",
		"hitchquill.cost.chatBudgetUsd",
		"hitchquill.cost.runBudgetUsd",
		"hitchquill.subagents.exploreOnUtilityModel",
		"hitchquill.computerUse.grantMinutes",
	]) {
		const change = classifyConfigChange(affecting(key));
		assert.deepEqual(change.restart, [], `${key} must not restart a daemon`);
	}
	assert.equal(classifyConfigChange(affecting("hitchquill.model")).model, true);
	assert.equal(
		classifyConfigChange(affecting("hitchquill.modelSelection")).routing,
		true,
	);
	assert.equal(
		classifyConfigChange(affecting("hitchquill.cost.chatBudgetUsd")).runtime,
		true,
	);
	assert.equal(
		classifyConfigChange(affecting("hitchquill.models.utility")).runtime,
		true,
	);
	// How long an allowed app or tab stays allowed reaches a running daemon in
	// place, so changing it on the approval never ends a chat.
	assert.equal(
		classifyConfigChange(affecting("hitchquill.computerUse.grantMinutes"))
			.runtime,
		true,
	);
});

test("only settings read at daemon start ask for a restart", () => {
	for (const key of [
		"hitchquill.provider.kind",
		"hitchquill.harness.default",
		"hitchquill.opencode.command",
		"hitchquill.unattended.enabled",
		"hitchquill.commandExecutionPolicy",
		"hitchquill.daemon.something",
	]) {
		const change = classifyConfigChange(affecting(key));
		assert.ok(change.restart.length > 0, `${key} needs a restart`);
	}
	assert.deepEqual(
		[...RESTART_SECTIONS].sort(),
		[
			"hitchquill.commandExecutionPolicy",
			"hitchquill.daemon",
			"hitchquill.harness",
			"hitchquill.opencode",
			"hitchquill.provider",
			"hitchquill.unattended",
		].sort(),
	);
});

function harness({ idleAnswers }) {
	const timers = [];
	const notes = [];
	let restarts = 0;
	const restart = new DeferredRestart({
		isIdle: async () => idleAnswers.shift() ?? true,
		restart: async () => {
			restarts += 1;
		},
		notify: (message) => notes.push(message),
		setTimer: (fn, ms) => {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer) => {
			timer.cleared = true;
		},
	});
	const fire = async () => {
		const timer = timers.filter((t) => !t.cleared).pop();
		assert.ok(timer, "a timer is waiting");
		timer.cleared = true;
		timer.fn();
		await new Promise((resolve) => setImmediate(resolve));
	};
	return { restart, notes, fire, count: () => restarts, timers };
}

test("an idle daemon restarts once, after the burst of changes", async () => {
	const h = harness({ idleAnswers: [true] });
	h.restart.request(["hitchquill.provider"]);
	h.restart.request(["hitchquill.harness"]);
	assert.equal(h.timers.filter((t) => !t.cleared).length, 1);
	await h.fire();
	assert.equal(h.count(), 1);
	assert.equal(h.notes.length, 0);
	assert.equal(h.restart.pending, false);
});

test("a running chat is never restarted: it waits, says so once, then restarts when idle", async () => {
	const h = harness({ idleAnswers: [false, false, false, true] });
	h.restart.request(["hitchquill.provider"]);
	await h.fire();
	assert.equal(h.count(), 0);
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0], /when your running chats finish/);
	assert.equal(h.restart.isWaiting, true);
	await h.fire();
	await h.fire();
	assert.equal(h.count(), 0, "still busy");
	assert.equal(h.notes.length, 1, "told only once");
	await h.fire();
	assert.equal(h.count(), 1);
	assert.equal(h.restart.isWaiting, false);
});

test("not knowing whether a chat is running counts as busy", async () => {
	const timers = [];
	let restarts = 0;
	const restart = new DeferredRestart({
		isIdle: async () => {
			throw new Error("old daemon");
		},
		restart: async () => {
			restarts += 1;
		},
		notify: () => undefined,
		setTimer: (fn) => {
			timers.push(fn);
			return timers.length;
		},
		clearTimer: () => undefined,
	});
	restart.request(["hitchquill.daemon"]);
	timers.pop()();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(restarts, 0);
});

test("switching a chat's model writes only that chat, and settings no longer restart daemons", async () => {
	const chat = await source("chat.ts");
	const start = chat.indexOf(
		'message.type === "modelSelected" && message.modelId) {',
	);
	assert.ok(start > 0);
	const manual = chat.slice(start, chat.indexOf("effortSelected", start));
	assert.match(manual, /this\.draft\.model = message\.modelId;/);
	assert.match(manual, /this\.draft\.autoModel = false;/);
	assert.doesNotMatch(
		manual,
		/setConfiguredChatModel/,
		"a manual pick must not write the global model setting",
	);
	// Auto is the daemon's routing switch: applied live, remembered per chat.
	const auto = chat.slice(
		chat.indexOf("message.modelId === AUTO_MODEL_ID"),
		start,
	);
	assert.match(auto, /this\.draft\.autoModel = true;/);

	const extension = await source("extension.ts");
	assert.doesNotMatch(extension, /scheduleConfigurationRestart/);
	assert.match(extension, /classifyConfigChange/);
	assert.match(extension, /configurationRestart\.request\(change\.restart\)/);
	const handler = extension.slice(
		extension.indexOf("const change = classifyConfigChange"),
		extension.indexOf("hitchquill.subagents.model"),
	);
	assert.doesNotMatch(handler, /\.restart\(\)/);
	assert.match(handler, /applyModelRouting/);
	assert.match(handler, /applyRuntimeConfig/);
	// The deferred restart asks every daemon whether a chat is running first.
	assert.match(extension, /daemon\.isIdle\(\)/);
	assert.match(extension, /pool\.isIdle\(\)/);
});
