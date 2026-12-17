import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
	activityBucket,
	activitySummary,
	approvalChoiceLabels,
	commandResultSummary,
	conversationMetadata,
	diffCreatesFile,
	estimateProgress,
	formatClock,
	formatDuration,
	modelDisplayName,
	pollingLabel,
	recordStepDuration,
	STEP_DURATION_LIMIT,
	stepDurationKey,
	stepEstimate,
	waitDescription,
	worklogTally,
	worklogTitle,
} from "../extension/media/chat-ui.mjs";

const [host, client, styles] = await Promise.all([
	readFile(new URL("../extension/src/chat.ts", import.meta.url), "utf8"),
	readFile(new URL("../extension/media/chat.js", import.meta.url), "utf8"),
	readFile(new URL("../extension/media/chat.css", import.meta.url), "utf8"),
]);

function slice(source, from, to) {
	const start = source.indexOf(from);
	const end = source.indexOf(to, start + from.length);
	assert.ok(start >= 0 && end > start, `${from} is present`);
	return source.slice(start, end);
}

test("the chat header renders the real title instead of a static placeholder", () => {
	assert.doesNotMatch(host, /id="thread-title">New Chat</);
	assert.match(
		host,
		/const title = escapeMarkup\(chatHeaderTitle\(this\.title\)\)/,
	);
	assert.match(host, /<h1 id="thread-title">\$\{title\}<\/h1>/);
	assert.match(host, /<title>\$\{title\}<\/title>/);
	// Every metadata post carries the title, so a partial post (the one sent
	// with each prompt) can never reset the header while the tab keeps it.
	const posts = [...host.matchAll(/type: "metadata",[\s\S]*?\}\);/g)].map(
		(match) => match[0],
	);
	assert.ok(posts.length >= 2);
	for (const post of posts) assert.match(post, /\btitle: this\.title\b/);
	// postMetadata keeps the editor tab in step with the header; the tab
	// gains a "●" prefix while the chat waits on someone who can't see it.
	assert.match(
		slice(
			host,
			"private postMetadata(): void {",
			"private async trackToolWorkspace",
		),
		/this\.applyPanelTitle\(\)/,
	);
	assert.match(
		host,
		/this\.panel\.title = this\.needsAttention \? `● \$\{title\}` : title/,
	);
	assert.match(host, /setTitle\(title: string\): void \{/);
});

test("metadata without a title leaves the header alone; the placeholder reads as a new chat", () => {
	const source = slice(
		client,
		"function applyMetadata(data) {",
		'window.addEventListener("message"',
	);
	const element = () => ({
		textContent: "",
		title: "",
		hidden: true,
		children: [],
		replaceChildren(...children) {
			this.children = children;
		},
		append(...children) {
			this.children.push(...children);
		},
	});
	const context = {
		threadTitle: element(),
		threadFolder: element(),
		threadFolderSep: element(),
		threadMeta: element(),
		document: { title: "", body: { dataset: {} }, createElement: element },
		saveState() {},
		conversationMetadata,
	};
	const applyMetadata = runInNewContext(`${source}\napplyMetadata`, context);
	applyMetadata({ title: "Enable Pinned Prompts", folder: "Quick replies" });
	assert.equal(context.threadTitle.textContent, "Enable Pinned Prompts");
	assert.equal(context.document.title, "Enable Pinned Prompts");
	assert.equal(context.threadFolder.textContent, "Quick replies");
	assert.equal(context.threadFolder.hidden, false);
	// The per-prompt post only reports model and mode.
	applyMetadata({ model: "team_claude-opus-5-5", mode: "Agent" });
	assert.equal(context.threadTitle.textContent, "Enable Pinned Prompts");
	assert.equal(context.threadFolder.textContent, "Quick replies");
	applyMetadata({ title: "New HitchQuill chat", folder: undefined });
	assert.equal(context.threadTitle.textContent, "New chat");
	assert.equal(context.threadFolder.hidden, true);
	// Model and mode moved to the composer; only forks and side chats are noted.
	assert.equal(context.threadMeta.children.length, 0);
	applyMetadata({ title: "Side question", sideChat: true });
	assert.equal(context.threadMeta.children[0].textContent, "Side chat");
});

test("work log helpers word durations, tallies and results for people", () => {
	assert.equal(formatDuration(372_000), "6m 12s");
	assert.equal(formatDuration(41_000), "41s");
	assert.equal(formatDuration(3_840_000), "1h 4m");
	assert.equal(formatDuration(300), "<1s");
	assert.equal(formatClock(192_000), "3:12");
	assert.deepEqual(
		worklogTally({ commands: 14, edits: 2, commits: 1, mcp: 9 }),
		["14 commands", "2 edits", "1 commit", "9 MCP calls"],
	);
	assert.deepEqual(worklogTally({}), []);
	assert.equal(worklogTitle("done", 372_000), "Worked for 6m");
	assert.equal(worklogTitle("done", 42_000), "Worked for 42s");
	assert.equal(worklogTitle("live", 252_000), "Working for 4m");
	assert.equal(worklogTitle("live", 0), "Working…");
	assert.equal(worklogTitle("failed", 61_000), "Failed after 1m");
	assert.equal(worklogTitle("history"), "Work log");
	assert.equal(commandResultSummary("ok", 41_000), "41s");
	assert.equal(
		commandResultSummary("Tool failed: npm exited with 2: boom", 2_000),
		"exit 2 · 2s",
	);
	assert.equal(
		commandResultSummary("Tool failed: process timed out: sleep"),
		"timed out",
	);
	assert.equal(modelDisplayName("team_claude-opus-5-5"), "Opus 5.5");
	assert.equal(modelDisplayName("databricks-claude-sonnet-4-5"), "Sonnet 4.5");
	assert.equal(modelDisplayName("claude-3-5-haiku"), "Haiku 3.5");
	assert.equal(
		modelDisplayName("global.anthropic.claude-sonnet-5-5"),
		"Sonnet 5.5",
	);
	assert.equal(modelDisplayName("team_gpt-5_4-sol"), "GPT-5.4 Sol");
	assert.equal(modelDisplayName("databricks-gpt-5-6-sol"), "GPT-5.6 Sol");
	assert.equal(modelDisplayName("databricks-gpt-6-luna"), "GPT-6 Luna");
	assert.equal(modelDisplayName("gpt-6.1-sol"), "GPT-6.1 Sol");
	assert.equal(modelDisplayName("coder"), "coder");
	for (const [id, name] of [
		["databricks-gpt-5-1", "GPT-5.1"],
		["databricks-gpt-5", "GPT-5"],
		["databricks-gpt-5-4-mini", "GPT-5.4 Mini"],
		["databricks-gpt-5-3-codex", "GPT-5.3 Codex"],
		["databricks-gpt-oss-120b", "GPT-OSS 120B"],
		["databricks-gemini-3-1-pro", "Gemini 3.1 Pro"],
		["databricks-gemini-3-flash", "Gemini 3 Flash"],
		["databricks-gemini-3-1-flash-lite", "Gemini 3.1 Flash Lite"],
		["databricks-gemini-3-pro-image", "Gemini 3 Pro Image"],
		["databricks-grok-4-7", "Grok 4.7"],
		["databricks-glm-5-3-flash", "GLM 5.3 Flash"],
		["databricks-kimi-k3", "Kimi K3"],
		["databricks-kimi-k3-1-pro", "Kimi K3.1 Pro"],
		["databricks-kimi-k3-1-pro-fast", "Kimi K3.1 Pro Fast"],
		["databricks-deepseek-v4-1-flash", "DeepSeek V4.1 Flash"],
		["databricks-deepseek-v4-pro-0813", "DeepSeek V4 Pro 0813"],
		["databricks-llama-4-maverick", "Llama 4 Maverick"],
		["databricks-meta-llama-3-3-70b-instruct", "Llama 3.3 70B Instruct"],
		["databricks-qwen3-next-80b-a3b-instruct", "Qwen3 Next 80B A3B Instruct"],
		["databricks-qwen35-122b-a10b", "Qwen3.5 122B A10B"],
		["databricks-gemma-3-12b", "Gemma 3 12B"],
	])
		assert.equal(modelDisplayName(id), name, id);
	assert.deepEqual(approvalChoiceLabels({ command: "/usr/bin/git" }), {
		allow: "Allow once",
		always: "Always allow git in this workspace",
		sandbox: "Run in sandbox",
		deny: "Deny",
	});
	assert.equal(approvalChoiceLabels({}).allow, "Allow");
});

test("each turn collapses its steps into one work log", () => {
	const create = slice(
		client,
		"function createTurn(runId) {",
		"function setWorklogExpanded(",
	);
	// A live run's log starts open and settleTurn collapses it; restored turns
	// start collapsed.
	assert.match(create, /log\.dataset\.expanded = runId \? "true" : "false"/);
	assert.match(create, /toggle\.setAttribute\("aria-expanded", runId \?/);
	assert.match(create, /toggle\.setAttribute\("aria-controls"/);
	// The screenshot strip sits between the log and the answer, so it stays in
	// view when the log folds.
	assert.match(
		create,
		/element\.append\(log, shots, body, live, attention, footer, meta\)/,
	);
	// Narration becomes part of the log once another step follows it.
	assert.match(
		client,
		/function absorbNarration\(turn\)[\s\S]*?turn\.steps\.append\(child\)/,
	);
	// Finished turns collapse unless the reader opened them.
	assert.match(
		slice(client, "function settleTurn(", "function renderTurnMeta("),
		/if \(turn\.userExpanded === undefined\) setWorklogExpanded\(turn, false\)/,
	);
	// The chevron toggles every step.
	assert.match(styles, /\.worklog-steps \{\s*display: none;/);
	assert.match(
		styles,
		/\.worklog\[data-expanded="true"\] > \.worklog-steps \{\s*display: grid;/,
	);
	assert.doesNotMatch(styles, /nth-last-child\(-n \+ 3\)/);
	// While live, the newest text stays under the log; a hidden slot keeps
	// its place, and it moves there once newer text arrives or the run ends.
	assert.match(client, /slot\.className = "narration-slot"/);
	assert.match(
		slice(client, "function placeMessage(", "function appendErrorActions("),
		/settleNarration\(turn\);\s*turn\.body\.append\(element\)/,
	);
	assert.match(
		slice(client, "function settleTurn(", "function renderTurnMeta("),
		/settleNarration\(turn\)/,
	);
	// Repeated MCP calls fold into one row per server, keeping each call.
	const group = slice(
		client,
		"function groupMcpCard(",
		"function updateMcpGroup(",
	);
	assert.match(group, /turn\.mcpGroups\.get\(serverId\)/);
	assert.match(group, /group\.body\.append\(record\.details\)/);
	assert.match(client, /tag\(count > 1 \? `\$\{name\} ×\$\{count\}` : name\)/);
	// Steps keep their details reachable: terminal output, MCP responses,
	// sub-agent steps, diffs and checkpoints are still cards in the log.
	for (const kind of [
		'"tool-card": "tool"',
		'"mcp-tool-card": "mcp"',
		'"task-card": "subagent"',
		'"diff-card": "edit"',
		'"reasoning-card": "thinking"',
		'checkpoint: "checkpoint"',
		'"process-input-card": "input"',
	])
		assert.ok(client.includes(kind), kind);
	// Failed steps are red and counted in the summary.
	assert.match(styles, /\.card\[data-state="failed"\] > summary \.step-icon/);
	assert.match(client, /`\$\{failed\} failed`/);
	assert.match(client, /`\$\{failed\} didn't work`/);
	// Search and the sub-agent popover reveal steps hidden in a collapsed log.
	assert.match(client, /turn\.searchExpanded = true/);
	assert.match(client, /revealElement\(record\.details\)/);
});

test("approvals and questions are never hidden inside a collapsed log", () => {
	const approval = slice(
		client,
		"function approval(event, runId) {",
		"function approvalResult(",
	);
	assert.match(approval, /turn\.attention\.append\(block\)/);
	assert.match(approval, /aria-label", "Approval request"/);
	assert.match(approval, /labels\.allow/);
	assert.match(approval, /event\.choices\?\.includes\("always"\)/);
	assert.match(approval, /approvalChoice: "deny"/);
	// Keyboard shortcuts are scoped to the focused approval block.
	assert.match(approval, /block\.addEventListener\("keydown"/);
	assert.match(approval, /keyEvent\.metaKey \|\| keyEvent\.ctrlKey/);
	assert.match(approval, /keyEvent\.key === "Escape"/);
	assert.match(approval, /allow once · Esc deny/);
	assert.match(approval, /"waiting"/);
	// A decided approval settles into the log as a one-line record.
	assert.match(
		slice(client, "function approvalResult(", "function pendingAttentionIn("),
		/addStep\(record\.block, record\.turn\)/,
	);
	// Questions and pending edits use the same attention slot.
	assert.match(
		slice(client, "function card(title", "function cardButton("),
		/className === "clarification-card"[\s\S]*?turn\.attention\.append\(details\)/,
	);
	assert.match(client, /promoteToAttention\(diffRecord\)/);
	// Waiting reads from a faint full outline in amber, not a side stripe.
	assert.match(
		styles,
		/\.approval-block,\s*\.turn-attention > \.card \{[^}]*box-shadow: inset 0 0 0 1px color-mix\(in srgb, var\(--t-attn\)/,
	);
	assert.doesNotMatch(
		styles,
		/box-shadow: inset 3px 0 0 var\(--t-(attn|fail)\)/,
	);
	// The header pill states the wait in words.
	assert.match(client, /label = "Waiting for you"/);
});

test("the live line replaces the token estimate and keeps it in a tooltip", () => {
	const indicator = slice(
		client,
		"function ensureRunningIndicator() {",
		"function removeRunningIndicator(",
	);
	assert.match(indicator, /label\.setAttribute\("aria-live", "polite"\)/);
	assert.match(indicator, /turn\.live\.append\(element\)/);
	const timer = slice(
		client,
		"function updateRunTimer() {",
		"function stopRunTimer(",
	);
	assert.match(timer, /meta\.textContent = formatClock\(elapsed\)/);
	assert.match(timer, /visible-text tokens \(est\.\)/);
	assert.match(timer, /meta\.title = estimate/);
	assert.doesNotMatch(timer, /meta\.textContent = text/);
});

test("step estimates key commands stably and word progress honestly", () => {
	assert.equal(stepDurationKey("  pnpm   test "), "cmd:pnpm test");
	assert.equal(
		stepDurationKey("cd /repo && pnpm test"),
		stepDurationKey("pnpm test"),
	);
	// Run-specific ids fold so a retried command still matches.
	assert.equal(
		stepDurationKey("glab ci status --pipeline 1234567"),
		stepDurationKey("glab ci status --pipeline 7654321"),
	);
	assert.equal(
		stepDurationKey("git show 3f9a2c1d"),
		stepDurationKey("git show 9b8e7d6c"),
	);
	assert.notEqual(stepDurationKey("sleep 30"), stepDurationKey("sleep 60"));
	// A CI polling loop is "waiting for CI" whatever its exact shape.
	const loopA = "while glab ci status | grep -q running; do sleep 20; done";
	const loopB =
		"until glab ci view --json | grep -q success; do sleep 30; done";
	assert.equal(stepDurationKey(loopA), "poll:ci:glab");
	assert.equal(stepDurationKey(loopB), "poll:ci:glab");
	assert.equal(pollingLabel(loopA), "Waiting for CI pipeline");
	assert.equal(pollingLabel("gh run watch 42"), "Waiting for CI pipeline");
	assert.equal(pollingLabel("pnpm test"), "");
	assert.equal(
		pollingLabel("glab ci trace build"),
		"Waiting for the build job",
	);
	assert.match(
		stepDurationKey("while ! curl -s localhost:3000; do sleep 2; done"),
		/^poll:/,
	);
	assert.equal(stepDurationKey("   "), "");

	let store = {};
	store = recordStepDuration(store, "cmd:pnpm test", 360_000, 1_000);
	assert.deepEqual(store, { "cmd:pnpm test": { ms: 360_000, at: 1_000 } });
	// Sub-second, implausibly long and unkeyed runs are not recorded.
	assert.equal(recordStepDuration(store, "cmd:ls", 400, 2_000), store);
	assert.equal(recordStepDuration(store, "cmd:x", 7 * 3_600_000, 2_000), store);
	assert.equal(recordStepDuration(store, "", 5_000, 2_000), store);
	// The newest run wins, even when older history replays afterwards.
	store = recordStepDuration(store, "cmd:pnpm test", 300_000, 3_000);
	assert.equal(
		recordStepDuration(store, "cmd:pnpm test", 900_000, 2_000),
		store,
	);
	assert.equal(stepEstimate(store, "cmd:pnpm test"), 300_000);
	assert.equal(stepEstimate(store, "cmd:other"), undefined);
	// Short commands finish before an estimate would help.
	assert.equal(
		stepEstimate(
			recordStepDuration({}, "cmd:git status", 2_000),
			"cmd:git status",
		),
		undefined,
	);
	// Bounded: the oldest commands drop out first.
	let many = {};
	for (let index = 0; index <= STEP_DURATION_LIMIT; index++)
		many = recordStepDuration(many, `cmd:${index}`, 5_000, index);
	assert.equal(Object.keys(many).length, STEP_DURATION_LIMIT);
	assert.equal(many["cmd:0"], undefined);
	assert.ok(many[`cmd:${STEP_DURATION_LIMIT}`]);

	assert.deepEqual(estimateProgress(192_000, 360_000), {
		text: "3:12 of ~6:00",
		fraction: 192_000 / 360_000,
		over: false,
	});
	assert.deepEqual(estimateProgress(372_000, 360_000), {
		text: "6:12 · longer than last time",
		fraction: 1,
		over: true,
	});
	assert.deepEqual(estimateProgress(5_000, undefined), {
		text: "0:05",
		fraction: undefined,
		over: false,
	});
});

test("the live line shows progress against the last run of the same command", () => {
	const indicator = slice(
		client,
		"function ensureRunningIndicator() {",
		"function removeRunningIndicator(",
	);
	assert.match(indicator, /running-indicator-progress/);
	assert.match(indicator, /progress\.hidden = true/);
	const timer = slice(
		client,
		"function updateRunTimer() {",
		"function stopRunTimer(",
	);
	assert.match(timer, /estimateProgress\(/);
	assert.match(timer, /"Based on the last run of this command"/);
	assert.match(timer, /scaleX\(/);
	// Durations are learned from finished steps, live or replayed, and kept
	// per chat in the webview state.
	const finish = slice(
		client,
		"function finishStep(",
		"function renderStepTitle(",
	);
	assert.match(
		finish,
		/rememberStepDuration\(record\.durationKey, duration, endedAt\)/,
	);
	assert.match(finish, /!failed/);
	assert.match(client, /record\.durationKey = stepDurationKey\(code\)/);
	assert.match(client, /stepDurations: stepDurationState\(\)/);
	assert.match(
		client,
		/if \(record\.durationKey\) trackLiveStepEstimate\(record\)/,
	);
	// Waiting on approval never counts toward a command's own time.
	assert.match(
		client,
		/if \(approved\) restartStepClock\(record\.toolRecord\)/,
	);
	// The bar animates only when motion is welcome.
	assert.match(
		styles,
		/@media \(prefers-reduced-motion: no-preference\) \{\s*\.running-indicator-fill \{\s*transition:/,
	);
	assert.doesNotMatch(
		styles,
		/\.running-indicator-fill \{[^}]*transition: all/,
	);
});

test("restored turns name the model that ran them", () => {
	// The host looks the model up from the run each message belongs to,
	// falling back to provider-reported usage for runs recorded before.
	assert.match(host, /const modelByRun = runModelsById\(session\.runs\)/);
	assert.match(
		host,
		/model: message\.runId \? modelByRun\.get\(message\.runId\) : undefined/,
	);
	assert.match(
		host,
		/run\.model \|\| run\.primaryUsage\?\.model \|\| run\.usage\?\.model/,
	);
	// Older history pages carry it too.
	assert.match(
		slice(host, 'type: "olderHistory"', "});"),
		/modelByRun\.get\(item\.runId\)/,
	);
	const source = slice(
		client,
		"function touchTurn(turn) {",
		"// Narration only",
	);
	const rendered = [];
	const context = {
		historyTimestamp: 1_000,
		historyModel: "team_claude-opus-5-5",
		historyCostUsd: undefined,
		modelDisplayName,
		renderTurnMeta: (turn) => rendered.push(turn.model),
	};
	const touchTurn = runInNewContext(`${source}\ntouchTurn`, context);
	const restored = { state: "history", model: "" };
	touchTurn(restored);
	assert.equal(restored.model, "Opus 5.5");
	assert.deepEqual(rendered, ["Opus 5.5"]);
	// A live turn keeps the model it was started with.
	const live = { state: "live", model: "GPT-5.5 Sol" };
	touchTurn(live);
	assert.equal(live.model, "GPT-5.5 Sol");
	assert.match(
		slice(
			client,
			"function renderHistory(data) {",
			"function renderHistoryItem(",
		),
		/historyModel = typeof data\.model === "string" \? data\.model : undefined/,
	);
});

test("failed runs end with an error block that offers Resume and Retry", () => {
	const actions = slice(
		client,
		"function appendErrorActions(element) {",
		"function refreshMessageTimes(",
	);
	// Resume is the primary action: it continues the stopped turn with
	// everything it already did; nothing is rewound.
	const resumeControl = slice(
		client,
		"function resumeButton(element) {",
		"/** Resume alone",
	);
	assert.match(resumeControl, /resume\.className = "t-btn t-primary"/);
	assert.match(resumeControl, /"Resume"/);
	assert.match(resumeControl, /resumeStoppedTurn\(element\)/);
	assert.match(actions, /resumeButton\(element\)/);
	assert.match(actions, /"Retry"/);
	assert.match(actions, /showRetryChoices\(element\)/);
	assert.match(
		actions,
		/actions\.append\(\s*resume,\s*retry,\s*BUSINESS \? restartHitchQuillButton\(actions\) : setup,?\s*\)/,
	);
	const resume = slice(
		client,
		"function resumeStoppedTurn(",
		"function showRetryChoices(",
	);
	assert.match(resume, /type: "resume", intent, runId/);
	assert.doesNotMatch(resume, /postRewind|type: "rewind"/);
	// Retry defaults to keeping what was done; starting over is the explicit
	// second choice and is the only path that rewinds.
	const choices = slice(
		client,
		"function showRetryChoices(",
		"function appendErrorActions(",
	);
	assert.match(
		choices,
		/label: "Retry with what was done",\s*primary: true,\s*onClick: \(\) => resumeStoppedTurn\(element, "retry"\)/,
	);
	assert.match(
		choices,
		/label: "Start this turn over",\s*onClick: \(\) => retryTurn\(element\)/,
	);
	// A resume marker is its own row, so both turns keep their work logs.
	assert.match(
		slice(client, "function placeMessage(", "function resumeStoppedTurn("),
		/kind === "user" \|\| kind === "resume"/,
	);
	assert.match(
		slice(client, "function renderHistoryItem(", "function applyMetadata("),
		/data\.role === "user" && data\.metadata\?\.resumeIntent[\s\S]*?"resume"/,
	);
	// The model-facing resume instruction never shows as a user bubble, on
	// any delivery path: addMessage turns it into the marker.
	const add = slice(client, "function addMessage(", "function placeMessage(");
	assert.match(add, /RESUME_PROMPT\.test\(String\(text\)\)/);
	assert.match(add, /"resume",\s*\{[^}]*label: "Resumed turn"/);
	assert.match(client, /RESUME_PROMPT =\s*\/\^\(Resume the stopped turn:/);
	const retry = slice(
		client,
		"function retryTurn(element) {",
		"function actionsForMessage(",
	);
	assert.match(retry, /precedingUserPrompt\(element\)/);
	assert.match(retry, /postRewind\(messageId, false, text\)/);
	assert.match(retry, /type: "prompt"/);
	assert.match(client, /if \(kind === "error"\) appendErrorActions\(element\)/);
	assert.match(
		client,
		/settleTurn\(runId \|\| activeRunId, event\.cancelled \? "stopped" : "failed"\)/,
	);
});

test("Resume and Retry only stay on the newest failure", () => {
	assert.match(client, /function dismissErrorActions\(keep\)/);
	// A newer message, a resume and a started run all take the buttons away.
	assert.match(
		client,
		/if \(kind === "error"\) appendErrorActions\(element\);[\s\S]{0,260}dismissErrorActions\(element\);/,
	);
	assert.match(
		client,
		/function resumeStoppedTurn\([^)]*\) \{[^}]*dismissErrorActions\(\);/,
	);
	assert.match(
		client,
		/event\.type === "run_started"\) \{\s*dismissErrorActions\(\);/,
	);
});

test("Resume continues any stopped turn without rewinding it", () => {
	// Resume sits on the newest failure, stop or interruption notice in the
	// transcript, not in a sticky banner.
	assert.match(
		host,
		/\["failed", "cancelled", "interrupted"\]\.includes\(lastRun\.status\)/,
	);
	assert.match(host, /type: "resumeNotice",/);
	assert.doesNotMatch(host, /The previous run failed/);
	const resume = slice(
		host,
		"	async resume(",
		"	// Every plan is kept as Markdown",
	);
	assert.match(resume, /runId \?\? this\.resumableRunId/);
	assert.match(resume, /intent,\s*\);/);
	assert.doesNotMatch(resume, /rewindSession|rewindTo/);
	assert.match(
		host,
		/message\.type === "resume"\) \{\s*await this\.resume\(\s*message\.intent === "retry" \? "retry" : "resume",\s*message\.runId,/,
	);
	// A live failure is resumable; a stopped-by-steering run is not.
	assert.match(
		host,
		/this\.resumableRunId = runId === "local" \? undefined : runId;/,
	);
	// A Stop leaves Resume on its own notice line, not on a banner.
	assert.doesNotMatch(client, /The previous response was interrupted/);
	assert.match(
		client,
		/if \(event\.cancelled\) appendResumeAction\(ended\.element\)/,
	);
	assert.match(client, /data\.type === "resumeNotice"/);
});

test("published artifacts render as a card with open, copy and republish", () => {
	assert.match(
		client,
		/else if \(event\.type === "artifact"\) \{[\s\S]*?artifactCard\(event\)/,
	);
	const build = slice(
		client,
		"function buildArtifactCard(id) {",
		"async function copyText(",
	);
	assert.match(build, /type: "openExternalLink", url: record\.url/);
	assert.match(build, /await copyText\(record\.url\)/);
	assert.match(
		build,
		/type: "publishArtifact",\s*path: record\.path,\s*artifactId: record\.id/,
	);
	const card = slice(
		client,
		"function artifactCard(event = {}, replaceCard = null, inPlace = false) {",
		"function buildArtifactCard(",
	);
	// Only web links become cards; the URL never becomes an href.
	assert.match(card, /url\.protocol !== "https:" && url\.protocol !== "http:"/);
	assert.match(card, /icon\(org \? "globe" : "lock"/);
	assert.match(card, /org \? "Shared with your org" : "Private"/);
	assert.match(
		client,
		/navigator\.clipboard\.writeText\(text\)[\s\S]*?type: "copy", text/,
	);
	// The host republishes through the client when it supports it and says
	// what to do when it does not.
	assert.match(host, /message\.type === "publishArtifact"/);
	assert.match(host, /this\.daemon\.publishArtifact\(\{ path, artifactId \}\)/);
	assert.match(host, /type: "artifactPublishResult"/);
	assert.match(client, /data\.type === "artifactPublishResult"/);
});

test("the composer keeps every control with accessible names", () => {
	for (const id of [
		"attach-plus",
		"model",
		"model-filter",
		"model-list",
		"effort",
		"harness",
		"multitask-indicator",
		"permission-mode",
		"send",
		"cancel",
		"status",
	])
		assert.match(host, new RegExp(`id="${id}"`), id);
	assert.match(host, /id="send" class="send-btn"[^>]*aria-label="Send"/);
	assert.match(host, /id="cancel"[^>]*aria-label="Interrupt now"/);
	// The + menu only attaches things: no Plan first, no Multitask.
	for (const removed of ["mode-chip", "multitask-toggle-chip"])
		assert.doesNotMatch(host, new RegExp(`id="${removed}"`), removed);
	assert.match(host, /id="attach-plus"[^>]*aria-label="Add context"/);
	assert.match(host, /details class="composer-options model-menu"/);
	// Unrestricted always looks risky.
	assert.match(client, /"t-attn",\s*permissionMode\.value === "unrestricted"/);
	// While a run works the placeholder is short; the two ways to send are
	// key hints on Send: Enter sends, Cmd/Ctrl+Enter queues. No menu.
	assert.match(client, /\? "Add to this run…"/);
	assert.match(client, /function sendKeyHint\(\)/);
	assert.match(client, /Queue for after this turn/);
	assert.doesNotMatch(client, /label: "Let HitchQuill decide"/);
	assert.doesNotMatch(client, /label: "Interrupt and send now"/);
	assert.doesNotMatch(client, /id = "send-choice"/);
	// Send shows only with something to send; Stop only while work runs.
	assert.match(client, /const showSend = hasFollowUp;/);
	assert.match(client, /cancel\.hidden = !canStop/);
	// The per-chat work-location chip (#git-branch) lives in the composer
	// toolbar, not the header, so it is not in this list.
	// The header is crumb, title and state only. Its former actions are
	// editor title actions: ChatView keeps a command entry point for each.
	assert.doesNotMatch(
		host,
		/id="(thread-search|side-chat-quick|thread-search-more|remember|fork|side-chat|export|open-navigator|workspace-folder|context-meter|changes)"/,
	);
	for (const method of [
		"searchInChat(): void",
		"async exportChat(): Promise<void>",
		"remember(): void",
		"async openNavigator(): Promise<void>",
		"async switchBranch(): Promise<void>",
		"async fork(throughMessageId?: string, sideChat = false)",
	])
		assert.ok(host.includes(method), method);
	assert.match(host, /type: "openSearch"/);
	assert.match(
		client,
		/data\.type === "openSearch"[\s\S]*?openThreadSearch\(\)/,
	);
	assert.match(host, /type: "rememberSelection"/);
	assert.match(
		client,
		/data\.type === "rememberSelection"[\s\S]*?rememberSelection\(\)/,
	);
	assert.match(
		client,
		/function rememberSelection\(\)[\s\S]*?type: "remember", text/,
	);
	// The slash commands still reach fork, side chat and export.
	assert.match(client, /"\/fork": "fork"/);
	assert.match(client, /"\/export": "export"/);
	assert.match(
		host,
		/<link rel="stylesheet" href="\$\{tokensUri\}">\n<link rel="stylesheet" href="\$\{styleUri\}">/,
	);
	assert.doesNotMatch(host, /[➤◼↗⇶]/);
});

test("markdown table cells keep whole words while code may wrap", async () => {
	const css = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	const cells = css.match(/\.markdown th,\n\.markdown td \{[^}]*\}/)?.[0] ?? "";
	assert.match(cells, /overflow-wrap: normal/);
	assert.match(cells, /word-break: normal/);
	assert.match(
		css,
		/\.markdown td code,\n\.markdown th code \{\s*overflow-wrap: anywhere;/,
	);
	assert.match(css, /\.markdown table \{[^}]*overflow-x: auto/);
});

test("a restored compaction divider never folds into the previous turn", () => {
	const source = slice(
		client,
		"function compactionDivider(",
		"function receiveEvent(",
	);
	assert.doesNotMatch(source, /messages\.lastElementChild\?\.turnRecord/);
	assert.match(source, /history \? undefined/);
});

test("Commit and Undo only show on the newest card while files are uncommitted", () => {
	assert.match(client, /card\.dataset\.pending = pending \? "true" : "false"/);
	assert.match(client, /card\.dataset\.latest = index === cards\.length - 1/);
	assert.match(client, /data\.type === "uncommittedPaths"/);
	assert.match(client, /data\.type === "contextMeter"/);
});

test("the review panel's Review panel finds an existing MR and offers no Commit, Undo, Push or Create MR buttons", async () => {
	const review = await readFile(
		new URL("../extension/media/review.js", import.meta.url),
		"utf8",
	);
	const host = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.doesNotMatch(
		review,
		/type: "(push|commit|undoAll|undoFile|openMergeRequest)"/,
	);
	assert.doesNotMatch(review, /"Commit"|"Push"|Create MR|Undo all/);
	assert.match(host, /findGitLabMergeRequest\(\{ sourceBranch: branch \}\)/);
	assert.doesNotMatch(host, /pushFromReview|pushCurrentBranch/);
});

test("the harness is chosen from a list inside the model menu", () => {
	assert.match(client, /harness\.addEventListener\("change"/);
	assert.match(client, /type: "selectHarness"/);
	assert.match(client, /data\.options/);
});

test("pinned chats render in their own group above the folders", async () => {
	const launcher = await readFile(
		new URL("../extension/media/launcher.js", import.meta.url),
		"utf8",
	);
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(launcher, /function renderPinned\(pinned, now\)/);
	assert.match(launcher, /post\("pinChat"/);
	assert.match(
		launcher,
		/items\.filter\(\(item\) => !pinnedIds\.has\(item\.id\)\)/,
	);
	assert.match(host, /pinned: this\.pinnedChats\(\)/);
	assert.match(host, /message\.type === "pinChat"/);
});

test("the chat list skips identical snapshots and the host refreshes single-flight", async () => {
	const launcher = await readFile(
		new URL("../extension/media/launcher.js", import.meta.url),
		"utf8",
	);
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		launcher,
		/data\.type === "sessions"\) renderIncomingSessions\(data\)/,
	);
	assert.match(launcher, /signature === lastSessionsSignature/);
	assert.match(host, /private refreshLauncher\(\): Promise<void>/);
	assert.match(host, /launcherRefreshAgain/);
});

test("the chat list updates only the rows whose data changed", async () => {
	const launcher = await readFile(
		new URL("../extension/media/launcher.js", import.meta.url),
		"utf8",
	);
	assert.match(launcher, /function reconcileChildren\(live, fresh\)/);
	assert.match(launcher, /reconcileChildren\(live, fresh\)/);
	assert.match(launcher, /row\.sig = JSON\.stringify\(/);
	assert.match(launcher, /header\.sig = JSON\.stringify\(/);
	assert.match(launcher, /function syncGroupToggle\(\)/);
});

test("a sub-agent card opens onto its live steps and shows its progress", () => {
	assert.match(client, /function focusTaskCard\(record\)/);
	assert.match(client, /function refreshTaskStats\(record, finished\)/);
	assert.match(client, /record\.detailGroup\.open = true/);
});

test("new chats open as tabs in the current group, not a forced split", async () => {
	const host = await readFile(
		new URL("../extension/src/multiChat.ts", import.meta.url),
		"utf8",
	);
	// Only the explicit 2x2 "new chat grid" still places chats in column two.
	assert.doesNotMatch(
		host,
		/openSession\(sessionId, \{ column: vscode\.ViewColumn\.Two \}\)/,
	);
	assert.doesNotMatch(
		host,
		/openChat\(undefined, \{\s*column: vscode\.ViewColumn\.Two,\s*\}\)/,
	);
	assert.match(host, /newChat\(\{ column: vscode\.ViewColumn\.Active \}\)/);
});

test("a sub-agent's thinking reaches its card, live and in the fetched steps", async () => {
	const host = await readFile(
		new URL("../extension/src/chat.ts", import.meta.url),
		"utf8",
	);
	assert.match(client, /task\.kind === "thinking"/);
	assert.match(client, /entry\.kind === "thinking"/);
	assert.match(host, /subagent\.thinking/);
});

test("the composer keeps the chat's width and a card that waits on you is not repeated as a status row", async () => {
	const css = await readFile(
		new URL("../extension/media/chat.css", import.meta.url),
		"utf8",
	);
	assert.match(css, /\.composer-inner \{[^}]*max-width: var\(--t-measure\);/);
	assert.match(
		css,
		/\.running-indicator\[data-state="waiting"\] \{\s*display: none;/,
	);
	assert.match(client, /continueList\(prompt\.value, prompt\.selectionStart\)/);
});

test("live tool calls fold into groups between thinking, and settle dissolves them", () => {
	assert.match(client, /function liveGroupFor\(turn\)/);
	assert.match(
		client,
		/const GROUPABLE_STEP_KINDS = new Set\(\["tool", "mcp", "mcp-group"\]\)/,
	);
	assert.match(client, /function dissolveLiveGroups\(turn\)/);
	// Thinking and text end a group; the next tool call starts a new one.
	assert.match(
		client,
		/turn\.liveGroup = undefined;\s*turn\.steps\.append\(node\);/,
	);
	assert.match(
		client,
		/if \(turn\.body\.children\.length\) turn\.liveGroup = undefined;/,
	);
	assert.match(
		slice(client, "function settleTurn(", "function renderTurnMeta("),
		/dissolveLiveGroups\(turn\);[\s\S]*details\.open = false/,
	);
	// Live thinking is one folded row ("Thinking…", then "Thought for Ns"),
	// never the model's working-out as text to read along with.
	// One row named "Thinking…", folded unless the person chose to read along.
	assert.match(
		client,
		/card\(\s*"Thinking…",\s*"",\s*"reasoning-card",\s*thinkingDisplay === "live" \|\| thinkingDisplay === "open",?\s*\)/,
	);
	assert.doesNotMatch(
		styles,
		/\.worklog\[data-live="true"\] \.reasoning-card > summary \{\s*display: none;/,
	);
	assert.match(client, /reasoningTurn\.openedWhileLive\.add/);
});

test("a live group stays on screen and counts finished steps as they land", () => {
	const group = slice(client, "function updateLiveGroup(", "/** At the end");
	// The row names what has finished, never the step still running.
	assert.match(group, /stepCounts\(\s*group\.body,\s*true,?\s*\)/);
	// It says what was done the way a person would ("Created 2 files, ran 4
	// commands +369 −3").
	assert.match(group, /: activitySummary\(activity, order, failed, names\);/);
	assert.match(group, /\.join\(", "\) \|\| "Working"/);
	assert.match(group, /diffStatNodes\(diff\)/);
	// A foreground step still running is named by the status line, not the
	// row; only a background command (which has no status line) leads it,
	// in the present tense.
	assert.match(group, /\[data-state="background"\]'\)/);
	assert.match(group, /presentTense\(said\)/);
	// Hidden only until its first step finishes, not while a step runs: hiding
	// it on every start and finish made the chat flash and jump.
	assert.match(
		styles,
		/\.step-group\[data-settled="false"\] \{\s*display: none;/,
	);
	assert.doesNotMatch(
		styles,
		/\.step-group\[data-state="running"\] \{\s*display: none;/,
	);
});

test("the composer offers the likely next message greyed, and Tab fills it", () => {
	// A run that ends sends its closing message to the host for a guess.
	const finish = slice(
		client,
		"function finishRun(",
		"function releaseDeferred",
	);
	assert.match(finish, /askForNextPrompt\(runId\)/);
	assert.match(client, /type: "suggestNextPrompt"/);
	assert.match(client, /data\.type === "nextPrompt"/);
	// It is the placeholder (so it is grey), only while idle and empty.
	assert.match(client, /nextPromptText && !prompt\.value\s*\? nextPromptText/);
	// Tab takes it, only on an empty composer, never while a run works.
	const tab = slice(
		client,
		'event.key === "Tab" &&\n\t\t!event.shiftKey',
		"return;",
	);
	assert.match(tab, /!running/);
	assert.match(tab, /nextPromptText/);
	assert.match(tab, /!prompt\.value/);
	assert.match(tab, /prompt\.value = nextPromptText/);
	// Sending clears it, and a reply for an older run is dropped.
	assert.match(client, /nextPromptText = "";/);
	assert.match(client, /data\.runId === nextPromptRun/);
});

test("a run still going when a chat reopens is adopted as the live turn, log and steps open", () => {
	const source = slice(
		client,
		"function adoptActiveRuns() {",
		"/** Rebuild restored turns' change summaries",
	);
	const makeTurn = () => {
		const cards = [
			{ dataset: { stepKind: "command" }, open: false },
			{ dataset: { stepKind: "thinking" }, open: false },
		];
		const element = {
			isConnected: true,
			dataset: {},
		};
		return {
			cards,
			turn: {
				element,
				state: "history",
				firstAt: 1000,
				meta: { hidden: false, replaceChildren() {} },
				steps: {
					querySelectorAll: (selector) =>
						cards.filter((card) => selector.includes(card.dataset.stepKind)),
				},
			},
		};
	};
	const { cards, turn } = makeTurn();
	const turns = new Map();
	const expanded = [];
	const adoptActiveRuns = runInNewContext(`${source}\nadoptActiveRuns`, {
		historyExtras: { activeRunIds: ["run-1"] },
		historyTurnByRun: new Map([["run-1", turn]]),
		turns,
		Date,
		Set,
		setWorklogExpanded: (_turn, value) => expanded.push(value),
		updateWorklog() {},
	});
	adoptActiveRuns();
	assert.equal(turn.state, "live");
	assert.equal(turns.get("run-1"), turn);
	assert.equal(turn.startedAt, 1000);
	assert.deepEqual(expanded, [true]);
	assert.deepEqual(
		cards.map((card) => card.open),
		[false, false],
		"thinking stays folded, like every other step",
	);
	assert.match(
		client,
		/adoptActiveRuns\(\);\s*resumeLiveWait\(\);\s*\} else if \(data\.type === "compactionMarker"\)/,
	);
});

test("the context ring opens a breakdown popover with compact and usage actions", () => {
	assert.match(client, /function contextParts\(usage\)/);
	assert.match(client, /function renderContextPopover\(\)/);
	assert.match(client, /until auto-compact/);
	assert.match(client, /type: "compact"/);
	assert.match(client, /type: "openUsage"/);
});

test("a tool that runs long says how long, and only while it is the thing being waited on", () => {
	const source = slice(client, "let liveTool;", "// The live status line sits");
	const calls = [];
	let now = 1_000_000;
	const context = {
		Date: { now: () => now },
		formatDuration,
		runningActivity: "Running npm test",
		setRunningActivity: (...args) => calls.push(args),
	};
	const api = runInNewContext(
		`${source}\n({ showLongTool, start(t) { liveTool = t; }, stop() { liveTool = undefined; } })`,
		context,
	);
	// Nothing running, or running briefly: the line is left alone.
	api.showLongTool();
	api.start({ startedAt: now, sentence: "Running npm test" });
	now += 19_000;
	api.showLongTool();
	assert.deepEqual(calls, []);
	// Past 20 seconds it names the command and the time so far.
	now += 61_000;
	api.showLongTool();
	assert.deepEqual(calls, [["Running npm test", "running", "1m 20s so far"]]);
	// An approval or question has taken the label: leave it alone.
	context.runningActivity = "Waiting for approval: npm test";
	api.showLongTool();
	assert.equal(calls.length, 1);
	// Once the result lands, nothing more is shown.
	context.runningActivity = "Running npm test";
	api.stop();
	api.showLongTool();
	assert.equal(calls.length, 1);
});

test("the live line shows the command a run step is executing, one line", () => {
	const source = slice(
		client,
		"function liveCommandText",
		"/** A command or tool that has run a while",
	);
	const { liveCommandText } = runInNewContext(
		`${source}\n({ liveCommandText })`,
		{},
	);
	// A shell wrapper shows the script, not "bash -c".
	assert.equal(
		liveCommandText({
			tool: "run",
			command: "bash",
			args: ["-c", "cd /tmp/rec2;\n  zsh portal.sh open_create.js;   sleep 4"],
		}),
		"cd /tmp/rec2; zsh portal.sh open_create.js; sleep 4",
	);
	assert.equal(
		liveCommandText({
			tool: "run",
			command: "npm",
			args: ["test", "--", "-u"],
		}),
		"npm test -- -u",
	);
	// Only commands: a read or a wait has none, and a long script is capped.
	assert.equal(liveCommandText({ tool: "readFile", path: "a" }), "");
	assert.equal(liveCommandText(undefined), "");
	assert.equal(
		liveCommandText({ tool: "run", command: "echo", args: ["x".repeat(5000)] })
			.length,
		1000,
	);
});

test("the page tracks the running tool from request to result, and the clock shows it", () => {
	assert.match(
		client,
		/event\.request\?\.tool === "askUser" \|\| event\.request\?\.tool === "waitFor"\s*\? undefined/,
	);
	assert.match(
		client,
		/liveTool\.requestId === event\.requestId\)\s*\{\s*liveTool = undefined;\s*setLiveCommand\(""\)/,
	);
	assert.match(
		slice(
			client,
			"function updateRunTimer() {",
			"function trackLiveStepEstimate",
		),
		/showLongTool\(\)/,
	);
	assert.match(
		slice(client, "function stopRunTimer() {", "clearInterval(runTimerHandle)"),
		/liveTool = undefined/,
	);
});

test("revealing a row scrolls only the message list, never the page", () => {
	const source = slice(
		client,
		"function scrollWithinMessages",
		"// Only the message list scrolls.",
	);
	const calls = [];
	const element = (top, height) => ({
		isConnected: true,
		getBoundingClientRect: () => ({ top, bottom: top + height, height }),
		scrollIntoView() {
			throw new Error("scrollIntoView scrolls the page too");
		},
	});
	const list = {
		scrollTop: 1000,
		contains: () => true,
		getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
		scrollTo: (options) => calls.push(options),
	};
	const api = runInNewContext(`${source}\n({ scrollWithinMessages })`, {
		messages: list,
	});
	// Centre a 100px row sitting at the bottom edge: 1000 + 550 - 250.
	api.scrollWithinMessages(element(550, 100), "center", "smooth");
	assert.deepEqual({ ...calls.pop() }, { top: 1300, behavior: "smooth" });
	// "start" puts its top at the top of the list; never above zero.
	api.scrollWithinMessages(element(200, 50), "start");
	assert.deepEqual({ ...calls.pop() }, { top: 1200, behavior: "auto" });
	list.scrollTop = 100;
	api.scrollWithinMessages(element(-500, 50), "start");
	assert.equal(calls.pop().top, 0);
	// "nearest" leaves a row that is already in view alone.
	list.scrollTop = 1000;
	api.scrollWithinMessages(element(100, 50), "nearest");
	assert.equal(calls.length, 0);
	api.scrollWithinMessages(element(580, 50), "nearest");
	assert.equal(calls.pop().top, 1030);
	// A row outside the list (or gone) is ignored.
	list.contains = () => false;
	api.scrollWithinMessages(element(0, 10), "center");
	assert.equal(calls.length, 0);
	// And nothing in the page calls scrollIntoView on a chat row any more.
	assert.equal(
		(client.match(/\.scrollIntoView\(/g) ?? []).length,
		1,
		"only the model picker's list may use scrollIntoView",
	);
});

test("a reopened running chat folds the empty live turn into the replayed one", () => {
	// Live: the host says "still running" before it ends the replay, which made
	// an empty live turn; the replayed turn (and the wait in it) then stayed
	// folded under it, and the live line said "Thinking…".
	const source = slice(
		client,
		"function foldEarlyLiveTurn",
		"/**\n * A run that is still going when the chat is",
	);
	const part = (...nodes) => ({
		childNodes: [...nodes],
		hidden: true,
		append(...more) {
			this.childNodes.push(...more);
		},
	});
	const parts = (steps = [], live = []) => ({
		steps: part(...steps),
		shots: part(),
		body: part(),
		live: part(...live),
		attention: part(),
		footer: part(),
		shotUris: new Set(),
		mcpGroups: new Map(),
	});
	let removed = false;
	const early = {
		...parts(["new step"], ["status line"]),
		runId: "run-1",
		plan: { items: [1] },
		element: {
			remove() {
				removed = true;
			},
		},
	};
	const turn = { ...parts(["old step"]), element: {} };
	const context = {
		turns: new Map([["run-1", early]]),
		runningIndicator: { turn: early },
	};
	runInNewContext(`${source}\nfoldEarlyLiveTurn(early, turn)`, {
		...context,
		early,
		turn,
	});
	// The replayed steps stay first; what the early turn held follows them.
	assert.deepEqual(turn.steps.childNodes, ["old step", "new step"]);
	assert.deepEqual(turn.live.childNodes, ["status line"]);
	assert.equal(turn.plan.items.length, 1);
	assert.equal(removed, true);
	assert.equal(context.turns.has("run-1"), false);
	assert.equal(context.runningIndicator.turn, turn);
	// And adoption folds before it adopts.
	assert.match(
		slice(client, "function adoptActiveRuns", "/** Rebuild restored turns"),
		/if \(early\) foldEarlyLiveTurn\(early, turn\);/,
	);
});

test("a run that goes quiet for 45 seconds offers Stop and another model, once, and only when nothing explains the wait", () => {
	const source = slice(
		client,
		"/** How long a run can be silent",
		"// The live status line sits",
	);
	const made = [];
	const element = (tag) => {
		const node = {
			tag,
			children: [],
			listeners: {},
			append(...items) {
				node.children.push(...items);
			},
			addEventListener(type, fn) {
				node.listeners[type] = fn;
			},
			remove() {
				node.removed = true;
				const at = made.indexOf(node);
				if (at >= 0) made.splice(at, 1);
			},
		};
		made.push(node);
		return node;
	};
	let now = 5_000_000;
	let stopped = 0;
	let modelOpened = 0;
	const hint = () => made.find((n) => n.className === "slow-run-hint");
	const indicatorElement = {
		children: [],
		append(item) {
			this.children.push(item);
		},
		querySelector(selector) {
			assert.equal(selector, ".slow-run-hint");
			return hint();
		},
	};
	const context = {
		Date: { now: () => now },
		document: { createElement: element },
		runningIndicator: { element: indicatorElement },
		runStartedAt: now,
		streamedChars: 0,
		runningActivity: "Thinking…",
		liveTool: undefined,
		planCards: new Map(),
		pendingAttentionCount: () => 0,
		activeRunId: "r1",
		pressStop: () => {
			stopped++;
		},
		model: {
			click: () => {
				modelOpened++;
			},
		},
	};
	const api = runInNewContext(
		`${source}\n({ showSlowRunHint, reset() { lastHintStreamedChars = 0; lastHintChangeAt = runStartedAt; }, progressAt(value) { lastProgressAt = value; } })`,
		context,
	);
	api.reset();
	// Quiet for 44 seconds: nothing yet.
	now += 44_000;
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	// Past 45 seconds it appears, with the two buttons, and is not added twice.
	now += 2_000;
	api.showSlowRunHint();
	api.showSlowRunHint();
	const shown = hint();
	assert.ok(shown);
	assert.equal(indicatorElement.children.length, 1);
	const [text, stop, other] = shown.children;
	assert.equal(text.textContent, "Taking longer than usual.");
	assert.equal(stop.textContent, "Stop");
	assert.equal(other.textContent, "Try another model");
	stop.listeners.click();
	other.listeners.click();
	assert.equal(stopped, 1);
	assert.equal(modelOpened, 1);
	// The model starts answering: the hint goes away.
	context.streamedChars = 12;
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	// A step that has just finished is progress: the model starting to think
	// again is not a stall, however long the run has gone on without streamed
	// text. (It used to say "taking longer than usual" after two seconds.)
	context.streamedChars = 12;
	now += 600_000;
	api.progressAt(now - 2_000);
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	// Silent for 45 seconds after that, it does.
	now += 46_000;
	api.showSlowRunHint();
	assert.ok(hint());
	context.streamedChars = 13;
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	// A command running (or an approval waiting) explains the wait: no hint,
	// however long it has been.
	now += 300_000;
	context.liveTool = { sentence: "Running npm test" };
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	context.liveTool = undefined;
	context.runningActivity = "Waiting for approval: npm test";
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	// A plan waiting for the person to review it is not a stall either, even
	// while the status line still reads "Thinking…".
	context.runningActivity = "Thinking…";
	context.planCards.set("r1:p1", {});
	now += 300_000;
	api.showSlowRunHint();
	assert.equal(hint(), undefined);
	context.planCards.clear();
});

test("a message typed while a plan waits goes to the agent as a reply, with its images, and says nothing about plan feedback", () => {
	const submitBody = slice(
		client,
		"function submit(delivery",
		"const countFormat",
	);
	// Text, images and pasted text all go the same way: no image guard.
	assert.match(submitBody, /running && replyToWaitingPlan\(text\)/);
	assert.doesNotMatch(
		submitBody,
		/pendingImageCount === 0 && pendingPastedTextCount === 0\) \{[\s\S]{0,200}sendTextAsPlanFeedback/,
	);
	assert.doesNotMatch(
		submitBody,
		/if \(\s*running &&\s*pendingImageCount === 0/,
	);
	assert.doesNotMatch(submitBody, /sendTextAsPlanFeedback/);
	// The card sends a reply, not a Keep planning rejection.
	assert.match(
		client,
		/sendReply: \(text\) => \{\s*if \(actions\.dataset\.decided\) return false;\s*decide\("reply", \{ feedback: text \}\);/,
	);
	// The echo is an ordinary message: nothing labels it as plan feedback.
	assert.match(client, /data\.type === "planReply"/);
	assert.doesNotMatch(client, /Your feedback on the plan/);
	assert.doesNotMatch(client, /plan-feedback/);
	assert.doesNotMatch(styles, /\.plan-feedback::before/);
	// The host puts the composer's images on the reply.
	assert.match(host, /type: "planReply"/);
});

test("the run timer drives the slow-run hint and a new run starts it fresh", () => {
	assert.match(
		slice(client, "function updateRunTimer() {", "const turn = activeRunId"),
		/showSlowRunHint\(\)/,
	);
	assert.match(
		slice(client, "function startRunTimer() {", "runningActivity = "),
		/lastHintChangeAt = runStartedAt/,
	);
	assert.match(styles, /\.running-indicator:has\(\.slow-run-hint\)/);
});

test("a group of steps reads like a person would say it", () => {
	assert.equal(
		activitySummary({ created: 2, commands: 4, edited: 1 }, [
			"created",
			"commands",
			"edited",
		]),
		"Created 2 files, ran 4 commands, edited a file",
	);
	// The order is the order things were first done.
	assert.equal(
		activitySummary({ commands: 1, reads: 3 }, ["reads", "commands"]),
		"Read 3 files, ran a command",
	);
	assert.equal(
		activitySummary({ commands: 4, created: 2 }, ["commands"], 1),
		"Ran 4 commands, created 2 files, 1 failed",
	);
	assert.equal(activitySummary({}), "");
	// A lone command the model described is named by its description, not
	// its raw command line (the gate's `sh -c cd /Users/…/p…`).
	assert.equal(
		activitySummary({ commands: 1 }, ["commands"], 1, {
			commands:
				"sh -c cd /Users/me/src/beacon-page-context/packages/beacon-server && uv sync",
			commandsSaid: "Ran the Beacon pre-push gate",
		}),
		"Ran the Beacon pre-push gate, 1 failed",
	);
	assert.equal(
		activitySummary({ commands: 1 }, ["commands"], 0, {
			commands: "glab mr note 3685",
		}),
		"Ran glab mr note 3685",
	);
	assert.equal(
		activitySummary({ searches: 1, web: 2, mcp: 3, subagents: 1, other: 2 }),
		"Searched once, looked at 2 web pages, made 3 connector calls, started a sub-agent, took 2 other steps",
	);
	assert.equal(activityBucket("read", "grepSearch"), "searches");
	assert.equal(activityBucket("read", "webFetch"), "web");
	assert.equal(activityBucket("read", "readFile"), "reads");
	assert.equal(activityBucket("command", "run"), "commands");
	assert.equal(activityBucket("thinking", ""), undefined);
	assert.equal(
		diffCreatesFile({
			unified: "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b",
		}),
		true,
	);
	assert.equal(
		diffCreatesFile({
			unified: "--- a/old.ts\n+++ b/old.ts\n@@ -1,1 +1,1 @@\n-a\n+b",
		}),
		false,
	);
});

test("an edit's lines changed and new files reach the group row", () => {
	const counts = slice(
		client,
		"function stepCounts(",
		"function updateWorklog(",
	);
	assert.match(counts, /step\.dataset\.added !== undefined/);
	assert.match(counts, /step\.dataset\.tool === "writeFile" \? 1 : 0/);
	assert.match(
		client,
		/record\.details\.dataset\.created = String\(files\.filter\(diffCreatesFile\)\.length\)/,
	);
	assert.match(client, /record\.details\.dataset\.tool = request\.tool/);
});

test("a command's own description is its step title, with the command kept in the tooltip", () => {
	const step = slice(
		client,
		"function describeStep(",
		"/** What the live line says",
	);
	assert.match(
		step,
		/described = String\(request\.description \|\| args\.description \|\| ""\)\.trim\(\)/,
	);
	assert.match(
		step,
		/renderStepTitle\(record\.title, verb, described \? "" : code, openPath\)/,
	);
	assert.match(step, /record\.title\.title = `\$\{described\}\\n\$\{code\}`/);
	assert.match(
		client,
		/String\(request\.description \|\| args\.description \|\| ""\)\.trim\(\) \|\|\s*`Ran \$\{command \|\| fallbackTarget\}`/,
	);
});

test("a business user's group rows are in plain words, with no commands, helpers or line counts", async () => {
	const { plainActivitySummary } = await import(
		"../extension/media/chat-ui.mjs"
	);
	assert.equal(
		plainActivitySummary({ created: 2, edited: 1, commands: 4, reads: 3 }, [
			"reads",
			"created",
			"commands",
			"edited",
		]),
		"Looked through files, made changes to 3 files, ran 4 steps",
	);
	assert.equal(plainActivitySummary({ commands: 1 }), "Ran a step");
	assert.equal(
		plainActivitySummary({ mcp: 3, web: 1, subagents: 2, skills: 1 }, ["mcp"]),
		"Used connected tools, looked something up online, used a skill, asked helpers",
	);
	assert.equal(
		plainActivitySummary({ commands: 2 }, ["commands"], 1),
		"Ran 2 steps, 1 didn't work",
	);
	assert.equal(plainActivitySummary({}), "");
	// The words a business user should not see.
	for (const text of [
		plainActivitySummary(
			{ commands: 4, edited: 2, subagents: 7, mcp: 3, searches: 2 },
			[],
			2,
		),
	])
		assert.doesNotMatch(text, /command|sub-agent|connector|edit|\+\d|−\d/i);
	// The page uses it for the live group row and the work log, for business only.
	const client = await (await import("node:fs/promises")).readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		client,
		/BUSINESS\s*\?\s*plainActivitySummary\(activity, order, failed\)/,
	);
	assert.match(client, /\.\.\.\(BUSINESS \? \[\] : diffStatNodes\(diff\)\)/);
	assert.match(
		client,
		/BUSINESS \? plainActivitySummary\(activity, order, 0\)/,
	);
	// The business sidebar lists Notifications too.
	const rail = await (await import("node:fs/promises")).readFile(
		new URL("../extension/src/librarySections.ts", import.meta.url),
		"utf8",
	);
	assert.match(
		rail,
		/\["notifications", "Notifications", "When HitchQuill tells you", "bell"\]/,
	);
});

test("the app's own tools show as steps in the work log, with plain titles", async () => {
	const { activityBucket, activitySummary } = await import(
		"../extension/media/chat-ui.mjs"
	);
	// They are reads of the app, not of files.
	for (const tool of ["appData", "appView", "readCloudTaskLog"])
		assert.equal(activityBucket("read", tool), "app", tool);
	assert.equal(activityBucket("read", "readFile"), "reads");
	assert.equal(
		activitySummary({ app: 2, commands: 1 }, ["app", "commands"]),
		"Looked at the app 2 times, ran a command",
	);
	assert.equal(activitySummary({ app: 1 }, ["app"]), "Looked at the app");
	// The step's title and the live line name what it is doing.
	for (const text of [
		'usage_summary: "Checked usage"',
		'app_status: "Checked the app\'s status"',
		'cloud_tasks: "Checked cloud tasks"',
		'app_library: "Looked through the Library"',
		'app_settings: "Read the settings"',
		'open: "Opened a view"',
		'read: "Read a view"',
		"Read a cloud task's pod output",
		'return "Checking the app"',
		'return "Looking at the app"',
	])
		assert.ok(client.includes(text), text);
});

test("a lone command is named in the group row, not hidden as 'ran a command'", async () => {
	assert.equal(
		activitySummary({ commands: 1, other: 1 }, ["commands", "other"], 0, {
			commands: "glab mr note 3685 --message /hal",
		}),
		"Ran glab mr note 3685 --message /hal, took another step",
	);
	// Two commands are counted; a long one is cut; nothing known stays as before.
	assert.equal(
		activitySummary({ commands: 2 }, ["commands"], 0, { commands: "ls" }),
		"Ran 2 commands",
	);
	assert.match(
		activitySummary({ commands: 1 }, ["commands"], 0, {
			commands: `git ${"x".repeat(100)}`,
		}),
		/^Ran git x{53}…$/,
	);
	assert.equal(activitySummary({ commands: 1 }, ["commands"]), "Ran a command");
	// The work log reads each command's name off the step it counts.
	const js = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(js, /names\.commands = step\.dataset\.command/);
});

test("checking on a sub-agent is titled, not shown as the raw tool name", async () => {
	const js = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		js,
		/case "taskOutput":[\s\S]{0,160}verb = "Checked on a sub-agent"/,
	);
	assert.match(js, /case "taskOutput":\s*return "Checking on a sub-agent"/);
});

test("a reply in a chat with no thinking says why and offers to turn it on", async () => {
	const js = await readFile(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(js, /Thinking is off \(effort: none\)\. /);
	// Only the developer view, only when effort really is none, only when no
	// thinking was shown, only on the latest turn.
	assert.match(
		js,
		/if \(BUSINESS \|\| effort\.disabled \|\| effort\.value !== "none"\) return null;/,
	);
	assert.match(js, /querySelector\("\.reasoning-card"\)\) return null/);
	assert.match(
		js,
		/nextElementSibling\?\.matches\?\.\("\.turn"\)\) return null/,
	);
	// Turning it on is the same as picking it in the model menu.
	assert.match(
		js,
		/effort\.value = "low";\s*effort\.dispatchEvent\(new Event\("change"\)\)/,
	);
});

test("reopening an orchestration preserves an explicit Review choice", () => {
	const block = slice(
		host,
		"const orchestrationMode = orchestrationPermissionMode(",
		"this.postModel();",
	);
	const restore = new Function("session", "orchestrationPermissionMode", block);
	const saved = [];
	const view = {
		draft: { permissionMode: "review" },
		persistDraft() {
			saved.push(this.draft.permissionMode);
		},
	};
	restore.call(
		view,
		{ contextMetadata: { orchestrationPermissionMode: "unrestricted" } },
		() => "unrestricted",
	);
	assert.equal(view.draft.permissionMode, "review");
	assert.deepEqual(saved, []);
	view.draft = {};
	restore.call(view, { contextMetadata: {} }, () => "sandbox");
	assert.equal(view.draft.permissionMode, "sandbox");
});

test("a wait says what it waits on, not the command it polls with", () => {
	const wait = (extra) => waitDescription({ condition: "command", ...extra });
	// The agent's own words win, with or without a leading "waiting on".
	assert.equal(
		wait({ command: "grep", description: "the Anchor build pipeline" }),
		"Waiting on the Anchor build pipeline",
	);
	assert.equal(
		wait({ command: "grep", description: "Waiting for the deploy." }),
		"Waiting on the deploy",
	);
	assert.equal(
		wait({ command: "glab", args: ["ci", "status"] }),
		"Waiting on the pipeline",
	);
	assert.equal(
		wait({ command: "glab", args: ["ci", "trace", "deploy"] }),
		"Waiting on the deploy job",
	);
	// Never the command itself.
	for (const label of [
		wait({ command: "grep", args: ["DONE=", "log"], successPattern: "DONE=" }),
		wait({ command: "tail", args: ["log"], until: "stable" }),
		wait({ command: "pgrep", args: ["app"] }),
	]) {
		assert.equal(label, "Waiting on a status check");
	}
	assert.equal(
		waitDescription({ condition: "task", taskId: "t1" }),
		"Waiting on a sub-agent",
	);
	assert.equal(
		waitDescription({ condition: "file", path: ".hitchquill/deploy.log" }),
		"Waiting on deploy.log",
	);
});

test("a scheduled run says when it started and what it cost, in its own chat", () => {
	// Only chats named "Scheduled: …" carry a cost; the host prices each run.
	assert.match(host, /title\?\.startsWith\("Scheduled:"\)/);
	assert.match(host, /runCostUsd: message\.runId \? costByRun\.get/);
	assert.match(slice(host, 'type: "olderHistory"', "});"), /runCostUsd/);
	assert.match(host, /type: "runCost", runId, costUsd/);
	const meta = slice(
		client,
		"function renderTurnMeta(turn, usage) {",
		"/** The last reply",
	);
	assert.match(meta, /turn\.costUsd/);
	assert.match(meta, /formatChatUsd\(runCost\)/);
	// A delivered cloud run's own start and cost win over the summary turn's.
	assert.match(meta, /scheduledCloudRun\(turn\)/);
	assert.match(client, /\^Cloud run: started \(\\S\+\)/);
	assert.match(client, /data\.type === "runCost"/);
});
