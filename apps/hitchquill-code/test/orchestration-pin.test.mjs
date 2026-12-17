import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	orchestrationLine,
	orchestrationState,
} from "../extension/media/multi-chat-ui.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const chat = read("../extension/src/chat.ts");
const multi = read("../extension/src/multiChat.ts");
const page = read("../extension/media/chat.js");
const css = read("../extension/media/chat.css");

test("the chat that started an orchestration keeps a status line above its box", () => {
	// the place for it is in the page, between the plan and the box
	assert.match(
		chat,
		/<section id="plan-panel"[^>]*><\/section>\s*<section id="orchestration-pin"/,
	);
	assert.match(css, /\.orchestration-pin-row \{/);
	// what each orchestration is, which chat started it, and a push to that chat
	assert.match(multi, /originSessionId:/);
	assert.match(multi, /private pinOrchestrations\(/);
	assert.match(multi, /this\.pinOrchestrations\(summaries\)/);
	assert.match(
		multi,
		/controller\.setOrchestrationPin\(\s*byOrigin\.get\(controller\.boundSessionId \?\? ""\) \?\? \[\],?\s*\)/,
	);
	// the chat sends it when it changes, and again when the page is ready
	assert.match(
		chat,
		/setOrchestrationPin\(items: Array<Record<string, unknown>>\)/,
	);
	assert.match(
		chat,
		/if \(this\.orchestrationPin\.length\) this\.postOrchestrationPin\(\);/,
	);
	assert.match(
		chat,
		/type: "orchestrationPin",\s*items: this\.orchestrationPin,/,
	);
	// how it ended reaches the page, so one the person stopped is not "Stopped early"
	assert.match(multi, /stopped: item\.stopped,/);
	// a line put away stays away after a reopen, until it changes
	assert.match(
		chat,
		/dismissed: this\.draft\.dismissedOrchestrationPins \?\? \{\}/,
	);
	assert.match(page, /type: "dismissOrchestrationPin",/);
	assert.match(
		page,
		/for \(const \[id, signature\] of Object\.entries\(data\.dismissed/,
	);
	// the page draws one line each, with a way in
	assert.match(page, /function renderOrchestrationPin\(items\)/);
	assert.match(page, /type: "openOrchestration",\s*folderId: item\.folderId/);
	assert.match(page, /data\.type === "orchestrationPin"/);
});

test("the line shows while it runs or stopped short, and leaves when it is done", () => {
	const step = (status, extra = {}) => ({ status, ...extra });
	const item = (parentStatus, children) => ({
		folderId: "f",
		title: "Import",
		parentStatus,
		children,
	});
	// the page draws a line only for these states
	assert.match(
		page,
		/running: "Running",\s*waiting: "Needs you",\s*incomplete: "Stopped early",\s*failed: "Failed"/,
	);
	assert.equal(
		orchestrationState(item("running", [step("completed"), step("running")])),
		"running",
	);
	assert.equal(
		orchestrationState(item("running", [step("needs_input")])),
		"waiting",
	);
	assert.equal(
		orchestrationState(
			item("completed", [
				step("completed"),
				step("completed", { result: { kind: "partial" } }),
			]),
		),
		"incomplete",
	);
	assert.equal(
		orchestrationState(
			item("completed", [step("completed"), step("completed")]),
		),
		"done",
	);
	// how far along it is, in the words the orchestration list uses
	assert.match(
		orchestrationLine(item("running", [step("completed"), step("running")])),
		/1 of 2 children done · 1 running/,
	);
	// only one that stopped short can be put away, until it changes
	assert.match(
		page,
		/if \(state === "incomplete" \|\| state === "failed"\) \{/,
	);
});
