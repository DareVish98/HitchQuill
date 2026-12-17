import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const chat = read("../extension/media/chat.js");
const host = read("../extension/src/chat.ts");
const multi = read("../extension/src/multiChat.ts");
const extension = read("../extension/src/extension.ts");

test("starting an orchestration says what started, not only that something did", () => {
	assert.match(multi, /Promise<false \| OrchestrationStarted>/);
	assert.match(
		multi,
		/return \{\s*folderId: folder\.id,\s*title,\s*steps: options\.prefill\?\.stages\?\.length \?\? 0,\s*\};/,
	);
});

test("a plan handed to an orchestration shows a card with a way in", () => {
	// The host tells the page which orchestration, and writes it in the chat's record.
	assert.match(
		host,
		/type: "planOrchestrated"[\s\S]{0,200}folderId: info\.folderId/,
	);
	assert.match(host, /Started an orchestration: \$\{info\.title\}/);
	// The page builds the card where the plan was, outside the folded work log.
	const at = chat.indexOf("function orchestrationCard(");
	const card = chat.slice(at, chat.indexOf("function planDecisionResult("));
	assert.match(card, /"Open orchestration"/);
	assert.match(card, /type: "openOrchestration", folderId/);
	assert.match(
		card,
		/record\.turn\.attention\.append\(\s*orchestrationCardFor\(record\.orchestration, \{ live: true \}\),?\s*\)/,
	);
	assert.match(
		chat,
		/if \(record\.orchestration\) orchestrationCard\(record\)/,
	);
	// Opening goes through a command, so the tab opens the way the Orchestrations list does.
	assert.match(extension, /command\("hitchquill\.openOrchestration"/);
});

test("the model is told the orchestration started, by name", () => {
	const at = host.indexOf("function planHandedOver(");
	const text = host.slice(at, host.indexOf("const EDIT_TOOLS"));
	assert.match(text, /It has started; you will be told when it finishes/);
	assert.match(text, /with \$\{started\.steps\} steps/);
	assert.match(
		text,
		/Do not implement it here and do not propose another plan/,
	);
});

test("a reopened chat gets the orchestration card back, in the turn whose plan became it", () => {
	const draft = read("../extension/src/draftStore.ts");
	// The chat's record keeps which run's plan started which orchestration.
	assert.match(
		draft,
		/orchestration\?: \{\s*runId: string;\s*folderId: string;/,
	);
	assert.match(
		host,
		/Started an orchestration: \$\{info\.title\}[\s\S]{0,200}runId: message\.runId \?\? "",\s*folderId: info\.folderId/,
	);
	// The replay does not place a line of text by the clock; it sends the card
	// with the end of the replay, keyed by run.
	assert.match(
		host,
		/if \(item\.orchestration\?\.runId\) continue;[\s\S]{0,200}timeline\.push/,
	);
	assert.match(host, /type: "historyComplete",[\s\S]*?orchestrations,/);
	// The page draws it in that turn's attention slot, once, and falls back to
	// the end of the chat when the turn did not come back.
	assert.match(chat, /orchestrations: data\.orchestrations \|\| \{\}/);
	const at = chat.indexOf("historyExtras.orchestrations");
	const block = chat.slice(at, at + 900);
	assert.match(block, /historyTurnByRun\.get\(runId\)/);
	assert.match(block, /turn\.attention\s*:\s*messages/);
	assert.match(block, /orchestrationCardFor\(info\)/);
	assert.match(block, /dataset\.folderId === info\.folderId/);
});

test("the card asks nothing of the person, so it does not keep the chat on Waiting for you", () => {
	const chat = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	// It sits in the attention area; only what is not resolved counts there.
	assert.match(chat, /card\.dataset\.resolved = "orchestration"/);
	assert.match(chat, /\.turn-attention > :not\(\[data-resolved\]\)/);
});

test("an orchestrator's review lists the merge requests its steps made", () => {
	const multi = readFileSync(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		multi,
		/private orchestrationMergeRequests\(parentSessionId: string\)/,
	);
	// the orchestrator's own chat and the orchestration's tab both carry them
	assert.match(
		multi,
		/this\.withOrchestrationMergeRequests\(\s*controller\.reviewSnapshot\(\),?\s*\)/,
	);
	// ones the person took off the list stay off, whoever found them
	assert.match(multi, /controller\.isMergeRequestDismissed\(item\.url\)/);
	assert.match(
		multi,
		/this\.orchestrationMergeRequests\(\s*data\.parentSessionId,?\s*\)/,
	);
	// found from commands that opened them and from the links in what was written
	assert.match(multi, /createdMergeRequests\(session\.messages\)/);
	assert.match(multi, /merge_requests/);
});

test("the chat an orchestration was started from gets its merge requests too", () => {
	const multi = readFileSync(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		multi,
		/orchestrationOrigin as\s*\|\s*\{ sessionId\?: unknown \}\s*\|\s*undefined\s*\)\?\.sessionId === id/,
	);
	const daemon = readFileSync(
		new URL("../../agent-daemon/src/server.ts", import.meta.url),
		"utf8",
	);
	// remembered when the orchestration is created and when its tab asks for its cost
	assert.match(daemon, /void this\.linkOrchestrationToOrigin\(created\)/);
	assert.match(daemon, /void this\.linkOrchestrationToOrigin\(parent\)/);
	assert.match(daemon, /orchestrationsStarted/);
});

test("the card is only there while the orchestration is going", () => {
	const page = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	// shown for running, stopping or waiting; done, stopped or failed hide it
	assert.match(page, /new Set\(\["running", "stopping", "waiting"\]\)/);
	assert.match(
		page,
		/card\.hidden = !ACTIVE_ORCHESTRATION_STATES\.has\(card\.dataset\.state\)/,
	);
	// checked again on every state update
	assert.match(
		page,
		/card\.dataset\.state = state;\s*settleOrchestrationCard\(card\);/,
	);
	// a card redrawn from history is hidden until the status says it is going
	assert.match(page, /\?\? \(live \? "running" : ""\)/);
});
