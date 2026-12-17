import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

function functionSource(source, name, nextName) {
	const start = source.indexOf(`function ${name}(`);
	const end = source.indexOf(`\nfunction ${nextName}(`, start);
	assert.ok(start >= 0 && end > start, `${name} source is available`);
	return source.slice(start, end);
}

function element(tagName) {
	return {
		tagName,
		children: [],
		listeners: new Map(),
		textContent: "",
		value: "",
		dataset: {},
		append(...children) {
			this.children.push(...children);
		},
		setAttribute() {},
		addEventListener(name, listener) {
			this.listeners.set(name, listener);
		},
		remove() {
			this.removed = true;
		},
		replaceChildren(...children) {
			this.children = children;
		},
		focus() {
			this.focused = true;
		},
	};
}

test("chat command cards restore ordered output, send input, and retain output on exit", async () => {
	const source = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const calls = [];
	const detachedCards = [];
	const state = runInNewContext(
		`function offerBrowser() {}
		${functionSource(source, "commandTerminal", "renderToolCommandAndOutput")}
		${functionSource(source, "attachChatProcess", "appendChatProcessOutput")}
		${functionSource(source, "appendChatProcessOutput", "updateTool")}
		${functionSource(source, "updateTool", "requestSubagentDetail")}
		({ attachChatProcess, appendChatProcessOutput, updateTool, toolCards, persistedToolCallCards });`,
		{
			Map,
			eventKey: (id) => id,
			iconSvg: (name) => `<svg data-icon="${name}"></svg>`,
			document: { createElement: element },
			vscode: { postMessage: (message) => calls.push(message) },
			toolCards: new Map(),
			persistedToolCallCards: new Map(),
			pendingChatProcessOutput: new Map(),
			processCommandLines: new Map(),
			processRecords: new Map(),
			suppressedToolRequestIds: new Set(),
			renderToolCommandAndOutput: (record, output) => {
				record.renderedOutput = output;
			},
			finishStep: (record, result) => {
				record.finishedWith = result;
			},
			card: (_title, _body, className, open) => {
				assert.equal(className, "process-input-card");
				const inputCard = {
					details: { open },
					content: element("div"),
					meta: element("span"),
				};
				detachedCards.push(inputCard);
				return inputCard;
			},
		},
	);
	const group = { open: false };
	const record = {
		commandLine: "node build.js",
		meta: element("span"),
		content: element("div"),
		details: {
			open: false,
			closest: () => group,
			classList: { remove() {} },
		},
	};
	state.persistedToolCallCards.set("run-1", record);
	state.appendChatProcessOutput({
		requestId: "run-1",
		sequence: 1,
		stream: "stderr",
		data: "error\n",
	});
	assert.equal(
		state.attachChatProcess({ requestId: "run-1", processId: "process-1" }),
		true,
	);
	assert.equal(record.meta.textContent, "Running");
	assert.equal(record.details.open, false);
	assert.equal(group.open, false);
	assert.equal(record.content.children[0].className, "chat-process-terminal");
	assert.equal(record.content.children[0].children[2], record.liveOutput);
	assert.equal(record.content.children[0].children.length, 3);
	assert.equal(
		record.content.children[0].children[1].children[1].textContent,
		"node build.js",
	);
	assert.equal(record.inputForm, undefined);
	state.appendChatProcessOutput({
		requestId: "run-1",
		sequence: 0,
		stream: "stdout",
		data: "ready\n",
	});
	state.appendChatProcessOutput({
		requestId: "run-1",
		sequence: 1,
		stream: "stderr",
		data: "error\n",
	});
	assert.equal(record.liveOutput.textContent, "ready\nerror\n");
	record.inputAction.listeners.get("click")();
	assert.equal(detachedCards.length, 1);
	assert.equal(record.inputCard.details.open, true);
	assert.equal(record.processInput.focused, true);
	const input = record.inputForm.children[1];
	const send = record.inputForm.children[2];
	assert.equal(send.disabled, true);
	input.value = "continue";
	input.listeners.get("input")();
	assert.equal(send.disabled, false);
	record.inputForm.listeners.get("submit")({ preventDefault() {} });
	assert.equal(input.value, "");
	assert.equal(send.disabled, true);
	assert.equal(record.processInputStatus.textContent, "Input sent");
	assert.equal(record.inputCard.details.open, false);
	record.inputAction.listeners.get("click")();
	assert.equal(detachedCards.length, 1);
	assert.equal(record.inputCard.details.open, true);
	assert.equal(
		JSON.stringify(calls),
		JSON.stringify([
			{ type: "chatProcessInput", processId: "process-1", data: "continue\n" },
		]),
	);
	state.updateTool({ requestId: "run-1", result: "ready\n" });
	assert.equal(record.meta.textContent, "Complete");
	assert.equal(record.finishedWith, "ready\n", "the work-log step settles");
	assert.equal(record.renderedOutput, "ready\nerror\n");
	assert.equal(record.inputCard.meta.textContent, "Command finished");
	assert.equal(record.inputCard.details.open, false);
	assert.equal(record.processInput.disabled, true);
	assert.equal(record.inputAction.disabled, true);
	assert.equal(record.processId, undefined);
	assert.equal(
		state.attachChatProcess({ requestId: "run-1", processId: "stale" }),
		false,
	);
	const failed = {
		commandLine: "node fail.js",
		meta: element("span"),
		content: element("div"),
		details: {
			open: false,
			closest: () => null,
			classList: { remove() {} },
		},
	};
	state.toolCards.set("run-2", failed);
	state.attachChatProcess({ requestId: "run-2", processId: "process-2" });
	state.appendChatProcessOutput({
		requestId: "run-2",
		sequence: 0,
		stream: "stderr",
		data: "warning on stderr\n",
	});
	state.updateTool({ requestId: "run-2", result: "Tool failed: exit 1" });
	assert.equal(failed.meta.textContent, "Failed");
	assert.equal(failed.renderedOutput, "warning on stderr\nTool failed: exit 1");
});

test("completed commands keep a terminal frame with command and output", async () => {
	const source = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const render = runInNewContext(
		`${functionSource(source, "commandTerminal", "renderToolCommandAndOutput")}
		${functionSource(source, "renderToolCommandAndOutput", "toolLabel")}
		renderToolCommandAndOutput;`,
		{ document: { createElement: element } },
	);
	const record = {
		commandLine: "git status --short",
		meta: { textContent: "Complete" },
		content: element("div"),
	};
	render(record, " M src/file.ts\n");
	const terminal = record.content.children[0];
	assert.equal(terminal.className, "chat-process-terminal");
	assert.equal(terminal.dataset.state, "complete");
	assert.equal(
		terminal.children[1].children[1].textContent,
		"git status --short",
	);
	assert.equal(terminal.children[2].textContent, " M src/file.ts\n");
});
