import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import {
	clockSeconds,
	elapsedLine,
	feedChunk,
	kindOfTool,
	latestAt,
	looksFailed,
	MAX_OUTPUT_LINES,
	MAX_ROWS,
	newTimeline,
	rawLines,
	statusPill,
	summarizeSteps,
} from "../extension/media/cloud-task-parse.mjs";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const { cleanActKind, cleanLogRequest, cleanModelId } = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/cloudTaskMessages.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

const T0 = "2026-11-22T09:55:00.000Z";
const T1 = "2026-11-22T09:55:05.000Z";
const T2 = "2026-11-22T09:55:09.000Z";

/** Feeds each text as its own chunk, numbered from 1; returns all the ops. */
function feed(timeline, ...texts) {
	const ops = [];
	texts.forEach((text, index) => {
		const at = [T0, T1, T2][index] ?? T2;
		ops.push(...feedChunk(timeline, { seq: index + 1, at, text }));
	});
	return ops;
}
const steps = (timeline) => timeline.rows.filter((r) => r.kind === "step");

// ------------------------------------------------------------------ parsing

test("a command step opens at ▶ $, collects its output, and closes at ◀ done with its time", () => {
	const timeline = newTimeline();
	feed(timeline, "▶ $ npm test\nok 1\nok 2\n◀ done in 2.5s\n");
	const [step] = steps(timeline);
	assert.equal(step.tool, "run");
	assert.equal(step.command, "npm test");
	assert.equal(step.title, "$ npm test");
	assert.deepEqual(step.output, ["ok 1", "ok 2"]);
	assert.equal(step.state, "done");
	assert.equal(step.durationMs, 2_500);
	assert.equal(step.result, undefined);
	assert.equal(step.at, T0);
	assert.equal(timeline.open.length, 0);
});

test("another tool's step names its target, and its result preview (over several lines) is kept with the time stripped", () => {
	const timeline = newTimeline();
	feed(
		timeline,
		"▶ readFile src/a.ts\n◀ first line of the file\n  second line\n  third line in 0.4s\n",
	);
	const [step] = steps(timeline);
	assert.equal(step.tool, "readFile");
	assert.equal(step.target, "src/a.ts");
	assert.equal(step.result, "first line of the file\nsecond line\nthird line");
	assert.equal(step.durationMs, 400);
	assert.equal(step.state, "done");
});

test("a step with no ◀ yet is running, and stays open", () => {
	const timeline = newTimeline();
	const ops = feed(timeline, "▶ $ pnpm build\nbuilding…\n");
	const [step] = steps(timeline);
	assert.equal(step.state, "running");
	assert.equal(timeline.open[0], step);
	assert.deepEqual(step.output, ["building…"]);
	// Reported once, as an add, in its final state.
	assert.equal(ops.filter((o) => o.row === step).length, 1);
	assert.equal(ops[0].op, "add");
});

test("a later chunk that ends it reports an update, not a second row", () => {
	const timeline = newTimeline();
	feed(timeline, "▶ $ pnpm build\nbuilding…\n");
	const ops = feedChunk(timeline, {
		seq: 2,
		at: T1,
		text: "done.\n◀ done in 3.0s\n",
	});
	assert.deepEqual(
		ops.map((o) => [o.op, o.row.kind]),
		[["update", "step"]],
	);
	const [step] = steps(timeline);
	assert.equal(step.state, "done");
	assert.deepEqual(step.output, ["building…", "done."]);
	assert.equal(step.endedAt, T1);
});

test("a step that failed is marked failed, by its result or its exit status", () => {
	for (const [result, failed] of [
		["Tool failed: no such file in 1.0s", true],
		["exited with 1 in 1.0s", true],
		["exited with 0 in 1.0s", false],
		["done in 1.0s", false],
		["error: boom in 1.0s", true],
		["the file mentions an error in it in 1.0s", false],
	]) {
		const timeline = newTimeline();
		feed(timeline, `▶ readFile a\n◀ ${result}\n`);
		assert.equal(steps(timeline)[0].state, failed ? "failed" : "done", result);
	}
	assert.equal(looksFailed("Tool failed: x"), true);
	assert.equal(looksFailed(""), false);
	assert.equal(looksFailed(undefined), false);
});

test("the agent's own words outside a step are paragraphs; steps and notes break them", () => {
	const timeline = newTimeline();
	feed(
		timeline,
		"Looking at the parser.\nThen tests.\n\nSecond paragraph.\n▶ readFile a\n◀ done in 0.1s\nAll done.\n",
	);
	const kinds = timeline.rows.map((r) => r.kind);
	assert.deepEqual(kinds, ["text", "step", "text"]);
	assert.deepEqual(timeline.rows[0].lines, [
		"Looking at the parser.",
		"Then tests.",
		"",
		"Second paragraph.",
	]);
	assert.deepEqual(timeline.rows[2].lines, ["All done."]);
});

test("approvals, errors and notes are rows of their own, and leave a running step open", () => {
	const timeline = newTimeline();
	feed(
		timeline,
		"▶ $ rm -rf build\n? asked for approval: rm -rf build\n· refused: not allowed\nstill printing\n! error: it broke\n◀ done in 0.2s\n",
	);
	assert.deepEqual(
		timeline.rows.map((r) => r.kind),
		["step", "approval", "note", "error"],
	);
	assert.equal(timeline.rows[1].text, "asked for approval: rm -rf build");
	assert.equal(timeline.rows[2].text, "refused: not allowed");
	assert.equal(timeline.rows[3].text, "error: it broke");
	// The step stayed open through them, and took the output after.
	assert.deepEqual(timeline.rows[0].output, ["still printing"]);
	assert.equal(timeline.rows[0].state, "done");
});

test("steps started together end in the order they started, and output goes to the newest", () => {
	const timeline = newTimeline();
	feed(
		timeline,
		"▶ readFile a\n▶ readFile b\nprinted by b\n◀ done in 0.1s\n◀ done in 0.2s\n",
	);
	const [a, b] = steps(timeline);
	assert.equal(a.state, "done");
	assert.equal(a.durationMs, 100);
	assert.equal(b.state, "done");
	assert.equal(b.durationMs, 200);
	assert.deepEqual(b.output, ["printed by b"]);
	assert.deepEqual(a.output, []);
});

test("a result with no step before it (the log starts part way) becomes a step of its own", () => {
	const timeline = newTimeline();
	feed(timeline, "◀ done in 1.0s\nthen words\n");
	assert.equal(steps(timeline).length, 1);
	assert.equal(steps(timeline)[0].orphan, true);
	assert.equal(steps(timeline)[0].state, "done");
	assert.equal(timeline.rows[1].kind, "text");
});

test("a line split across two chunks is joined, with the time of the chunk it began in", () => {
	const timeline = newTimeline();
	feedChunk(timeline, { seq: 1, at: T0, text: "▶ $ ec" });
	assert.equal(timeline.rows.length, 0);
	feedChunk(timeline, { seq: 2, at: T1, text: "ho hi\nout\n" });
	const [step] = steps(timeline);
	assert.equal(step.command, "echo hi");
	assert.equal(step.at, T0);
	assert.equal(step.seq, 1);
	assert.deepEqual(step.output, ["out"]);
});

test("each row carries the time and chunk number of the line that began it", () => {
	const timeline = newTimeline();
	feed(timeline, "first words\n", "▶ readFile a\n", "◀ done in 0.1s\n");
	assert.deepEqual(
		timeline.rows.map((r) => [r.kind, r.at, r.seq]),
		[
			["text", T0, 1],
			["step", T1, 2],
		],
	);
});

test("one step's output is capped, oldest lines dropped and counted", () => {
	const timeline = newTimeline();
	const lines = Array.from(
		{ length: MAX_OUTPUT_LINES + 25 },
		(_, i) => `l${i}`,
	);
	feed(timeline, `▶ $ yes\n${lines.join("\n")}\n`);
	const [step] = steps(timeline);
	assert.equal(step.output.length, MAX_OUTPUT_LINES);
	assert.equal(step.outputDropped, 25);
	assert.equal(step.output[0], "l25");
	assert.equal(step.output.at(-1), `l${MAX_OUTPUT_LINES + 24}`);
});

test("the timeline keeps at most MAX_ROWS rows, dropping the oldest from the top and never a running step", () => {
	const timeline = newTimeline();
	feed(timeline, "▶ $ long-running\n");
	const running = steps(timeline)[0];
	const ops = [];
	for (let i = 0; i < MAX_ROWS + 5; i++)
		ops.push(
			...feedChunk(timeline, { seq: i + 2, at: T1, text: `· note ${i}\n` }),
		);
	assert.equal(timeline.rows.length, MAX_ROWS);
	assert.equal(timeline.dropped, 6);
	assert.ok(timeline.rows.includes(running), "the running step is kept");
	const drops = ops.filter((o) => o.op === "drop");
	assert.equal(drops.length, 6);
	assert.ok(!drops.some((o) => o.id === running.id));
});

test("the grammar is the worker's: the markers it writes are the ones read here", () => {
	const writer = read("../../cloud-worker/src/log-writer.ts");
	assert.match(writer, /`▶ \$\{line\}`/);
	assert.match(writer, /`◀ done\$\{seconds\}`/);
	assert.match(writer, /`\? asked for approval: /);
	assert.match(writer, /`! error: /);
	assert.match(writer, /`· \$\{text\}`/);
	assert.match(writer, /`\$ \$\{/);
});

// ----------------------------------------------------------------- summaries

test("a run of steps reads like a person would say it", () => {
	const timeline = newTimeline();
	feed(
		timeline,
		[
			"▶ writeFile a.ts\n◀ done in 0.1s\n",
			"▶ writeFile b.ts\n◀ done in 0.1s\n",
			"▶ $ npm test\n◀ done in 1.0s\n",
			"▶ $ npm run lint\n◀ Tool failed: lint in 1.0s\n",
			"▶ applyPatch c.ts\n◀ done in 0.1s\n",
			"▶ readFile d.ts\n",
		].join(""),
	);
	const summary = summarizeSteps(steps(timeline));
	assert.equal(
		summary.text,
		"Created 2 files, ran 2 commands, edited a file, read a file, 1 failed",
	);
	assert.equal(summary.failed, 1);
	assert.equal(summary.running, 1);
	assert.equal(summary.durationMs, 2_300);
	assert.equal(kindOfTool("grepSearch"), "read");
	assert.equal(kindOfTool("waitFor"), "tool");
	assert.equal(kindOfTool("task"), "subagent");
	assert.equal(kindOfTool("mcpTool"), "mcp");
});

test("raw pod lines carry the chunk's time on their first line, and drop the trailing newline", () => {
	const lines = rawLines({ seq: 7, at: T0, text: "a\nb\n" });
	assert.deepEqual(
		lines.map((l) => [l.text, l.first, l.seq]),
		[
			["a", true, 7],
			["b", false, 7],
		],
	);
	assert.deepEqual(rawLines({ seq: 1, at: T0, text: "only" }).length, 1);
	assert.deepEqual(
		rawLines({ seq: 1, at: T0, text: "" }).map((l) => l.text),
		[""],
	);
});

test("times and the header's lines", () => {
	assert.match(clockSeconds(T0, "en-GB"), /^\d\d:\d\d:\d\d$/);
	assert.equal(clockSeconds("not a time"), "");
	assert.equal(latestAt(T0, undefined, T2, T1), T2);
	assert.equal(latestAt(), "");
	const live = { live: true, createdAt: T0 };
	const now = Date.parse(T0) + 38 * 60_000 + 12_000;
	assert.match(elapsedLine(live, now, "en-GB"), /running for 38m$/);
	const ended = { live: false, createdAt: T0, updatedAt: T1 };
	assert.match(elapsedLine(ended, now, "en-GB"), /ran for 5s$/);
	assert.equal(elapsedLine({}, now), "");
	assert.deepEqual(statusPill(null), {
		text: "Not in your list",
		state: "stopped",
	});
	assert.equal(
		statusPill({
			live: true,
			approval: { requestId: "r" },
			label: "Running",
			state: "running",
		}).text,
		"Waiting for your approval",
	);
	assert.equal(statusPill({ cancelling: true }).text, "Cancelling…");
	assert.deepEqual(statusPill({ label: "Failed", state: "failed" }), {
		text: "Failed",
		state: "failed",
	});
});

// ---------------------------------------------------- what the page may ask

test("the page's log reads are checked: numbers, a flag, a short search, one of two logs", () => {
	assert.deepEqual(
		cleanLogRequest({
			reqId: 3,
			stream: "pod",
			after: 4,
			limit: 50,
			tail: true,
			q: "  oops ",
		}),
		{
			reqId: 3,
			stream: "pod",
			after: 4,
			limit: 50,
			tail: true,
			q: "oops",
		},
	);
	assert.equal(cleanLogRequest({ reqId: 1, stream: "other" }), undefined);
	assert.equal(cleanLogRequest({ stream: "pod" }), undefined);
	assert.equal(cleanLogRequest({ reqId: -1, stream: "pod" }), undefined);
	assert.equal(cleanLogRequest(null), undefined);
	const wide = cleanLogRequest({
		reqId: 1,
		stream: "activity",
		limit: 99999,
		q: "x".repeat(500),
	});
	assert.equal(wide.limit, 200);
	assert.equal(wide.q.length, 200);
	// It cannot name a task or a chat.
	const named = cleanLogRequest({
		reqId: 1,
		stream: "pod",
		taskId: "other",
		chatId: "c",
		id: "x",
	});
	assert.deepEqual(Object.keys(named).sort(), ["reqId", "stream"]);
});

test("the page's actions are one of a few words, and never carry an id", () => {
	for (const kind of [
		"openMergeRequest",
		"openBranch",
		"cancel",
		"approve",
		"deny",
		"always",
		"openResults",
		"terminal",
		"copyBranch",
		"model",
	])
		assert.equal(cleanActKind({ kind }), kind);
	for (const bad of ["cloudCancel", "", undefined, 3, "shell", "changeModel"])
		assert.equal(cleanActKind({ kind: bad }), undefined);
	assert.equal(cleanActKind(undefined), undefined);
});

// ------------------------------------------------------------------- wiring

const service = read("../extension/src/cloudTasks.ts");
const tabs = read("../extension/src/cloudTaskView.ts");
const host = read("../extension/src/extension.ts");
const page = read("../extension/media/cloud-task.js");
const css = read("../extension/media/cloud-task.css");

test("the action that opens the tab is parsed like the others and handled by the service", () => {
	assert.match(service, /\| \{ type: "cloudOpenDetail"; id: string \}/);
	assert.match(
		service,
		/case "cloudActivity":\s*case "cloudOpenDetail":\s*case "cloudTerminal":\s*return typeof action\.id === "string" && \/\^\[\\w-\]\{1,80\}\$\/\.test\(action\.id\)/,
	);
	assert.match(
		service,
		/action\.type === "cloudOpenDetail"\) \{\s*this\.showDetail\(task\.id\);/,
	);
	assert.match(
		service,
		/showDetail: \(taskId: string\) => void = \(\) => undefined;/,
	);
	// The tab reads either log through the service.
	assert.match(
		service,
		/stream\?: "activity" \| "pod";\s*\} = \{\},\s*chatId\?: string,/,
	);
	// The extension builds the tabs and gives the service the way to open one.
	assert.match(
		host,
		/new CloudTaskTabs\(\s*extensionContext\.extensionUri,\s*cloudTasks,?\s*\)/,
	);
	assert.match(
		host,
		/cloudTasks\.showDetail = \(taskId\) => cloudTaskTabs\.show\(taskId\)/,
	);
	assert.match(host, /extensionContext\.subscriptions\.push\(cloudTaskTabs\)/);
});

test("the tab is an editor webview like Changes: one per task, scripts only by nonce, developer window only", () => {
	assert.match(tabs, /vscode\.window\.createWebviewPanel\(/);
	assert.match(tabs, /vscode\.ViewColumn\.Active/);
	assert.match(
		tabs,
		/enableScripts: true,\s*retainContextWhenHidden: true,\s*localResourceRoots: \[vscode\.Uri\.joinPath\(this\.extensionUri, "media"\)\]/,
	);
	assert.match(tabs, /if \(isBusiness\(\)\) return;/);
	// One tab per task, brought forward when it is already open.
	assert.match(tabs, /const existing = this\.tabs\.get\(taskId\);/);
	assert.match(tabs, /existing\.panel\.reveal\(/);
	// The same security policy as the other tabs.
	assert.match(tabs, /default-src 'none'/);
	assert.match(tabs, /script-src 'nonce-\$\{nonce\}' \$\{webview\.cspSource\}/);
	assert.match(tabs, /randomUUID\(\)\.replaceAll\("-", ""\)/);
	assert.doesNotMatch(tabs, /unsafe-inline|unsafe-eval/);
	// The page says when it is ready, and the host cleans up with the panel.
	assert.match(tabs, /type === "ready"/);
	assert.match(tabs, /panel\.onDidDispose\(/);
	assert.match(tabs, /tab\.listener\.dispose\(\)/);
});

test("the tab is bound to one task: the page never names a task, and an approval is the one the task waits on", () => {
	assert.match(tabs, /this\.source\.readLog\(taskId, \{/);
	assert.match(tabs, /cleanLogRequest\(message\)/);
	assert.match(tabs, /cleanActKind\(message\)/);
	assert.match(tabs, /requestId: row\.approval\.requestId,/);
	assert.doesNotMatch(tabs, /message\.requestId|message\.taskId|message\.id\b/);
});

test("the page draws with textContent only, never markup", () => {
	assert.doesNotMatch(
		page,
		/outerHTML|insertAdjacentHTML|document\.write|\beval\(/,
	);
	// The agent's words are the one place markup is made, and only by the
	// chat's escaping Markdown renderer.
	const assigned = page.match(/innerHTML/g) ?? [];
	assert.equal(assigned.length, 1);
	assert.match(page, /\.innerHTML = renderMarkdown\(/);
	assert.match(page, /textContent/);
	assert.match(page, /\.append\(/);
});

test("the page follows the bottom like the chat: sticks when there, keeps its place when not, offers a pill", () => {
	assert.match(page, /const STICK_PX = 24;/);
	assert.match(
		page,
		/scroll\.scrollHeight - scroll\.scrollTop - scroll\.clientHeight < STICK_PX/,
	);
	assert.match(page, /view\.stick = atBottom\(view\.scroll\)/);
	assert.match(
		page,
		/if \(view\.stick\) \{\s*view\.unseen = 0;\s*scrollToBottom\(view\);\s*\} else if \(added > 0\) view\.unseen \+= added;/,
	);
	assert.match(page, /Jump to latest/);
	// Each log keeps its own place when the other is shown.
	assert.match(
		page,
		/view\.scroll\.scrollTop = view\.stick \? view\.scroll\.scrollHeight : view\.top/,
	);
});

test("the page reads new text with `after`, only while the task runs, never while hidden, and never redraws what is shown", () => {
	assert.match(page, /after: view\.next,\s*limit: PAGE,/);
	assert.match(page, /tail: true, limit: PAGE/);
	assert.match(page, /const POLL_MS = 3_000;/);
	assert.match(
		page,
		/if \(document\.hidden\) return;\s*if \(task\?\.live \|\| needFinal\)/,
	);
	// One more read when the task ends.
	assert.match(
		page,
		/if \(wasLive && !live\) \{[\s\S]{0,200}needFinal = true;/,
	);
	// Rows are added to a feed that is never cleared.
	assert.doesNotMatch(page, /view\.feed\.replaceChildren|feed\.textContent =/);
	// The search box is built once, so what was typed survives updates.
	assert.equal(page.split('el("input", "ct-input")').length - 1, 1);
});

test("the page keeps memory bounded", () => {
	assert.match(page, /const MAX_RAW_LINES = 2_000;/);
	assert.match(page, /view\.feed\.firstElementChild\?\.remove\(\)/);
	assert.match(page, /op\.op === "drop"/);
});

test("the styles use the design tokens, light and dark, with no colours of their own", () => {
	assert.doesNotMatch(css, /:\s*#[0-9a-fA-F]{3,8}\b/);
	assert.doesNotMatch(css, /rgba?\(/);
	assert.match(css, /var\(--t-surface-0\)/);
	assert.match(css, /var\(--t-focus\)/);
	assert.match(css, /prefers-reduced-motion: reduce/);
	assert.match(css, /@media \(max-width: 560px\)/);
	// Long output scrolls inside its own box.
	assert.match(css, /\.ct-out\.capped \{\s*max-height: 14em;/);
});

test("a model switch names a plain model, checked against the list, for a running task only", () => {
	assert.equal(cleanModelId({ modelId: "claude-opus-5-5" }), "claude-opus-5-5");
	for (const bad of ["", "a b", "x".repeat(201), 3, undefined, "<img>"])
		assert.equal(cleanModelId({ modelId: bad }), undefined);
	// The host switches only to a model the view offers, on a live task, and
	// the service itself opens no picker.
	assert.match(
		tabs,
		/kind === "model"[\s\S]{0,400}row\.live[\s\S]{0,200}allowed\.some\(\(model\) => model\.id === modelId\)[\s\S]{0,120}type: "cloudModel"/,
	);
	assert.doesNotMatch(service, /showQuickPick/);
	assert.match(tabs, /models: view\.models \?\? \[\]/);
	assert.match(page, /kind: "model", modelId: select\.value/);
});

test("the page is two columns: the run on the left, what it is and its tools on the right", () => {
	assert.match(page, /"aside", "ct-side"/);
	for (const title of ["Run", "Sub-agents", "Tools"])
		assert.match(page, new RegExp(`card\\("${title}"\\)`));
	assert.match(page, /kind: "terminal"/);
	assert.match(page, /kind: "copyBranch"/);
	assert.match(
		css,
		/#app\.ct-layout \{[\s\S]{0,120}grid-template-columns: minmax\(0, 1fr\) 300px/,
	);
});
