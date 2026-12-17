import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
	clarificationQuestions,
	compactionLabel,
	editFilesFromToolRequest,
	grantChoices,
	planProgress,
	renderMarkdown,
	retryNoticeText,
	SLASH_COMMANDS,
	splitFileLine,
	summarizeClarificationAnswers,
} from "../extension/media/chat-ui.mjs";

const read = (path) =>
	readFile(new URL(`../extension/${path}`, import.meta.url), "utf8");
const [client, host, rpc, styles] = await Promise.all([
	read("media/chat.js"),
	read("src/chat.ts"),
	read("src/rpc.ts"),
	read("media/chat.css"),
]);
const slice = (source, start, end) =>
	source.slice(
		source.indexOf(start),
		source.indexOf(end, source.indexOf(start)),
	);

test("plan progress counts done items and finds the current one", () => {
	const progress = planProgress([
		{ id: "1", text: "Reproduce", status: "completed" },
		{ id: "2", text: "Fix", status: "in_progress" },
		{ id: "3", text: "Test", status: "pending" },
		{ id: "4", text: "", status: "pending" },
		{ id: "5", text: "Ship", status: "bogus" },
	]);
	assert.equal(progress.total, 4);
	assert.equal(progress.done, 1);
	assert.equal(progress.label, "1 of 4 done");
	assert.equal(progress.current.text, "Fix");
	assert.equal(progress.items.at(-1).status, "pending");
	assert.equal(planProgress([]).label, "No steps yet");
});

test("rate-limit notices count down in words", () => {
	const now = 1_000_000;
	assert.equal(
		retryNoticeText(
			{
				reason: "rate_limited",
				retryAt: now + 12_000,
				attempt: 2,
				maxAttempts: 5,
				message: "Databricks returned 429",
			},
			now,
		),
		"Rate limited by Databricks · retrying in 0:12 (attempt 2 of 5)",
	);
	assert.equal(
		retryNoticeText({ reason: "timeout", retryAt: now }, now),
		"The model provider took too long to answer · retrying now",
	);
	assert.equal(retryNoticeText({ message: "plain notice" }), undefined);
});

test("compaction dividers say how much context was kept", () => {
	assert.equal(
		compactionLabel({ beforeTokens: 182_000, afterTokens: 24_000 }),
		"Context compacted · messages 182k → 24k tokens",
	);
	assert.equal(
		compactionLabel({ afterTokens: 9_500 }),
		"Context compacted · 9.5k tokens of messages kept",
	);
});

test("path:line links open at the line", () => {
	assert.deepEqual(splitFileLine("src/a.ts:12-20"), {
		path: "src/a.ts",
		line: 12,
		lineEnd: 20,
	});
	assert.deepEqual(splitFileLine("src/a.ts"), { path: "src/a.ts" });
	const html = renderMarkdown("See `src/a.ts:12` and [b](src/b.ts:3-4)");
	assert.match(html, /data-open-file="src\/a\.ts" data-line="12"/);
	assert.match(
		html,
		/data-open-file="src\/b\.ts" data-line="3" data-line-end="4"/,
	);
	assert.match(client, /type: "openFile",[\s\S]*?line > 0 \? \{ line \}/);
	assert.match(host, /await this\.revealLines\(uri, line, message\.lineEnd\)/);
	// Read and list steps link their path; search results link each match.
	assert.match(client, /link\.dataset\.openFile = openPath/);
	assert.match(client, /function linkifiedSearchOutput\(output\)/);
});

test("multi-question clarifications normalize and summarize answers", () => {
	const questions = clarificationQuestions({
		question: "Where?",
		options: ["dev", "staging"],
		questions: [
			{
				id: "env",
				header: "Env",
				question: "Where?",
				options: [{ label: "dev", description: "Fast" }, { label: "staging" }],
			},
			{
				id: "who",
				question: "Who?",
				multiSelect: true,
				options: [{ label: "MR" }, { label: "Slack" }],
			},
		],
	});
	assert.equal(questions.length, 2);
	assert.equal(questions[1].multiSelect, true);
	assert.equal(
		summarizeClarificationAnswers(questions, {
			env: "dev",
			who: ["MR", "Slack"],
		}),
		"Env: dev\nWho?: MR, Slack",
	);
	// The legacy single question still works.
	const single = clarificationQuestions({
		question: "Format?",
		options: ["YAML", "JSON"],
		recommendedOption: "YAML",
	});
	assert.equal(single[0].id, "answer");
	assert.equal(single[0].options[0].label, "YAML");
	assert.match(client, /answers: perQuestion/);
	assert.match(host, /answerClarificationWith\(\{/);
});

test("restored edit calls rebuild their change summary", () => {
	assert.deepEqual(
		editFilesFromToolRequest({
			tool: "applyPatch",
			arguments: {
				path: "a.ts",
				patch: "--- a/a.ts\n+++ b/a.ts\n@@\n-x\n+y\n+z",
			},
		}).map(({ path, added, deleted }) => [path, added, deleted]),
		[["a.ts", 2, 1]],
	);
	assert.deepEqual(
		editFilesFromToolRequest({
			tool: "editBatch",
			arguments: {
				edits: [
					{ kind: "write", path: "b.ts", content: "1\n2\n" },
					{ kind: "searchReplace", path: "c.ts", search: "old", replace: "" },
				],
			},
		}).map(({ path, added, deleted }) => [path, added, deleted]),
		[
			["b.ts", 2, 0],
			["c.ts", 0, 1],
		],
	);
	assert.match(client, /data\.type === "historyComplete"/);
	assert.match(host, /type: "historyComplete"/);
	assert.match(host, /this\.daemon\.listCheckpoints\(\)/);
});

test("scoped grants drop duplicates and bare wildcards", () => {
	assert.deepEqual(
		grantChoices([
			{ label: "Exact", commandPattern: "git push origin x" },
			{ label: "Dup", commandPattern: "git push origin x" },
			{ label: "Any", commandPattern: "*" },
			{ label: "Origin", commandPattern: "git push origin *" },
		]).map((item) => item.commandPattern),
		["git push origin x", "git push origin *"],
	);
	const approval = slice(
		client,
		"function approval(event, runId) {",
		"function embedDiffInApproval(",
	);
	assert.match(approval, /aria-haspopup", "menu"/);
	assert.match(approval, /grant: \{\s*commandPattern: grant\.commandPattern/);
	// Deny asks what to do instead; Escape still denies without a note.
	assert.match(approval, /Tell HitchQuill what to do instead…/);
	assert.match(approval, /\.\.\.\(text \? \{ reason: text \} : \{\}\)/);
	assert.match(host, /decideApprovalWith\(\{/);
	assert.match(rpc, /reason: params\.reason,/);
	assert.match(rpc, /grant: params\.grant,?\s*\}\);/);
	// A message to be posted can be rewritten in the card before it is approved.
	assert.match(approval, /editedMessage: text/);
	assert.match(rpc, /editedMessage: params\.editedMessage/);
});

test("slash commands cover the agentic loop", () => {
	for (const command of [
		"/new",
		"/clear",
		"/compact",
		"/review",
		"/init",
		"/undo",
		"/rewind",
		"/plan",
		"/todo",
	])
		assert.ok(
			SLASH_COMMANDS.some((item) => item.command === command),
			command,
		);
	assert.match(client, /vscode\.postMessage\(\{ type: "newChat" \}\)/);
	assert.match(host, /executeCommand\("hitchquill\.newChat"\)/);
	assert.match(client, /function recallPrompt\(direction\)/);
});

test("a late step never folds the final answer into the work log", () => {
	const source = slice(
		client,
		"function turnAnswerLocked(turn) {",
		"function turnElapsed(",
	);
	const calls = [];
	const turn = {
		state: "live",
		answerLocked: true,
		footer: { append: (node) => calls.push(["footer", node]) },
	};
	const addStep = runInNewContext(`${source}\naddStep`, {
		document: {
			createElement: () => ({
				isConnected: true,
				setAttribute() {},
				append: (node) => calls.push(["late", node]),
			}),
		},
		absorbNarration: () => calls.push(["absorb"]),
		touchTurn() {},
		updateWorklog() {},
		turnFor: () => turn,
	});
	addStep("checkpoint", turn);
	assert.ok(!calls.some(([kind]) => kind === "absorb"));
	assert.ok(
		calls.some(([kind, node]) => kind === "late" && node === "checkpoint"),
	);
	assert.match(client, /doneTurn\.answerLocked = true/);
});

test("a write approval without a diff card still gets buttons", () => {
	assert.match(
		client,
		/\} else if \(!diffRecord\) \{[\s\S]*?approval\(event, runId\);/,
	);
	assert.match(client, /embedDiffInApproval\(record, pendingApproval\)/);
});

test("plans, proposals and steering follow the daemon contract", () => {
	assert.match(client, /event\.type === "plan"\) receivePlan\(event, runId\)/);
	assert.match(client, /type: "planDecision",/);
	assert.match(client, /event\.type === "steering_delivered"/);
	// Enter while a run works routes the message ("auto"); Cmd/Ctrl+Enter
	// (or Alt+Enter) queues it after the run; harnesses without mid-turn
	// steering always queue.
	assert.match(
		client,
		/runningDelivery\(\s*event\.metaKey \|\| event\.ctrlKey \|\| event\.altKey/,
	);
	assert.match(
		client,
		/queueAfter \|\| chatCapabilities\.midTurnSteering === false/,
	);
	assert.match(
		client,
		/chatCapabilities\.followUpRouting \? "auto" : "next_step"/,
	);
	assert.match(
		host,
		/steering \? \(item\.delivery \?\? "next_step"\) : undefined/,
	);
	assert.match(host, /this\.daemon\.decidePlan\(\{/);
	assert.match(rpc, /return this\.client\.decidePlan\(params\)/);
	assert.match(rpc, /return this\.client\.rewindSession\(params\)/);
	assert.match(styles, /\.plan-item\[data-status="in_progress"\]/);
	// The queue edits inline; window.prompt does not work in webviews.
	assert.doesNotMatch(client, /window\.prompt\(/);
});

test("toasts only fire when the chat is out of sight", () => {
	assert.match(
		host,
		/if \(this\.userIsWatching \|\| this\.notified\.has\(key\)\) return;/,
	);
	assert.match(host, /vscode\.window\.state\?\.focused/);
	// A sub-agent never notifies: its task card shows how it ended.
	assert.doesNotMatch(host, /Sub-agent completed/);
	assert.doesNotMatch(host, /showInformationMessage\(\s*`Sub-agent/);
	assert.match(host, /Sub-agent \(task\) events never notify/);
	assert.match(host, /"waiting_approval", "waiting_input"/);
});
