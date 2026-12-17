import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	quietExplanation,
	subAgentLine,
} from "../extension/media/cloud-quiet.mjs";
import {
	feedChunk,
	newTimeline,
	nowSummary,
} from "../extension/media/cloud-task-parse.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const feed = (...texts) => {
	const timeline = newTimeline();
	for (const [index, text] of texts.entries())
		feedChunk(timeline, {
			seq: index + 1,
			at: `2026-11-22T10:0${index}:00Z`,
			text,
		});
	return timeline;
};

test("the log's sub-agent lines become rows that start, show progress and end", () => {
	const timeline = feed(
		"Handing work to helpers.\n▷ sub-agent: Check finding P2-04\n▷ sub-agent: Check finding P2-05\n",
		"↳ Check finding P2-04: Reading the audit report\n",
		"◁ sub-agent done: Check finding P2-04\n◁ sub-agent failed: Check finding P2-05: timed out\n",
	);
	const subs = timeline.rows.filter((row) => row.kind === "subagent");
	assert.equal(subs.length, 2);
	assert.deepEqual(
		subs.map((row) => [row.title, row.state, row.latest, row.error]),
		[
			["Check finding P2-04", "done", "Reading the audit report", undefined],
			["Check finding P2-05", "failed", undefined, "timed out"],
		],
	);
	// They are not steps and not the agent's words.
	assert.equal(timeline.rows.filter((row) => row.kind === "step").length, 0);
});

test("a title with a colon in it, and one that starts another's, are told apart", () => {
	const timeline = feed(
		"▷ sub-agent: Check: P2\n▷ sub-agent: Check\n",
		"↳ Check: P2: looking\n↳ Check: other\n",
		"◁ sub-agent done: Check: P2\n",
	);
	const [first, second] = timeline.rows.filter(
		(row) => row.kind === "subagent",
	);
	assert.equal(first.title, "Check: P2");
	assert.equal(first.state, "done");
	assert.equal(first.latest, "looking");
	assert.equal(second.title, "Check");
	assert.equal(second.state, "running");
	assert.equal(second.latest, "other");
});

test("the 'now' summary says it is waiting on its sub-agents", () => {
	const timeline = feed(
		"▷ sub-agent: A\n▷ sub-agent: B\n▷ sub-agent: C\n◁ sub-agent done: C\n",
		"▶ waitFor task task-673\n",
	);
	const view = nowSummary(timeline, Date.parse("2026-11-22T10:30:00Z"));
	assert.equal(view.now.text, "Waiting for 2 sub-agents to finish");
	assert.deepEqual(view.subAgents, { started: 3, running: 2, failed: 0 });
});

test("a quiet task waiting on sub-agents says what they wait for", () => {
	assert.equal(subAgentLine(undefined), "");
	assert.equal(subAgentLine({ started: 0, running: 0, waiting: 0 }), "");
	assert.equal(
		subAgentLine({ started: 7, running: 7, waiting: 5 }),
		"7 sub-agents · 5 waiting for approval · 2 running",
	);
	assert.equal(
		subAgentLine({ started: 1, running: 0, waiting: 0 }),
		"1 sub-agent · all finished",
	);
	// More waiting than running cannot be: it is clamped.
	assert.equal(
		subAgentLine({ started: 2, running: 1, waiting: 9 }),
		"2 sub-agents · 1 waiting for approval",
	);
	assert.match(
		quietExplanation(37, { started: 7, running: 7, waiting: 5 }),
		/^No activity for 37 min\. 5 of its sub-agents are waiting for an approval that nothing has answered\./,
	);
	assert.match(
		quietExplanation(12, { started: 1, running: 1, waiting: 1 }),
		/1 of its sub-agents is waiting/,
	);
	// Without sub-agents it is the general warning, as before.
	assert.match(
		quietExplanation(12, undefined),
		/may be stuck on a request that is not being answered/,
	);
});

test("the screens and the host show the sub-agents", () => {
	const review = read("../extension/media/review.js");
	const tab = read("../extension/media/cloud-task.js");
	const host = read("../extension/src/cloudTasks.ts");
	assert.match(review, /subAgentLine\(task\.subAgents\)/);
	assert.match(review, /quietExplanation\(quiet, task\.subAgents\)/);
	assert.match(review, /to finish`;/);
	assert.match(tab, /subAgentLine\(task\.subAgents\)/);
	assert.match(tab, /function buildSubAgent\(row\)/);
	assert.match(tab, /row\.kind === "subagent"/);
	// A sub-agent row stands on its own: folded into a step group, it hid
	// what the task was waiting on.
	assert.match(
		tab,
		/row\.kind === "subagent"\n\t\) \{\n\t\tview\.run = undefined;/,
	);
	// The host reads the worker's counts off the run, as numbers only.
	assert.match(host, /\.\.\.subAgentsOf\(task\)/);
	assert.match(host, /"subAgentsStarted"/);
	assert.match(host, /"subAgentsWaiting"/);
});

test("the log's thinking lines become one Thought row per thought", () => {
	const timeline = feed(
		"∴ The queue is long.\n∴ Classify first.\n▶ $ sh classify.sh\n",
		"◀ done in 1.0s\n∴ Now lock.\n",
	);
	const thoughts = timeline.rows.filter((row) => row.kind === "thinking");
	assert.deepEqual(
		thoughts.map((row) => row.lines),
		[["The queue is long.", "Classify first."], ["Now lock."]],
	);
	assert.equal(nowSummary(timeline).now.text, "Thinking");
	const page = read("../extension/media/cloud-task.js");
	assert.match(
		page,
		/else if \(row\.kind === "thinking"\) node = buildThinking\(row\);/,
	);
});

test("a sub-agent row keeps its own thinking and steps, and a finished step closes", () => {
	const timeline = feed(
		"▷ sub-agent: Review !4062\n▷ sub-agent: Review !4036\n",
		"↳∴ Review !4062: The diff touches the queue.\n↳▶ Review !4062: readFile: /tmp/a.py\n↳▶ Review !4036: grepSearch: x\n",
		"↳◀ Review !4062: readFile: /tmp/a.py\n↳∴ Review !4036: Nothing odd here.\n",
	);
	const [a, b] = timeline.rows.filter((row) => row.kind === "subagent");
	assert.deepEqual(
		a.children.map((child) => [child.kind, child.text, child.state]),
		[
			["thinking", "The diff touches the queue.", undefined],
			["step", "readFile: /tmp/a.py", "done"],
		],
	);
	// Each line goes to its own sub-agent, not the first one that matches.
	assert.deepEqual(
		b.children.map((child) => [child.kind, child.state]),
		[
			["step", "running"],
			["thinking", undefined],
		],
	);
	assert.equal(a.state, "running");
	// The sub-agent's thinking is not the agent's own thinking.
	assert.equal(
		timeline.rows.filter((row) => row.kind === "thinking").length,
		0,
	);
});

test("a running sub-agent is drawn as running, with its thoughts under it", () => {
	const tab = read("../extension/media/cloud-task.js");
	const css = read("../extension/media/cloud-task.css");
	// Its own glyph: the step glyph's "✓" default used to show beside the dot,
	// so a running sub-agent looked finished.
	assert.match(tab, /ct-subglyph/);
	assert.doesNotMatch(tab, /ct-subagent[\s\S]{0,80}ct-glyph/);
	assert.match(tab, / · running/);
	assert.match(tab, /Thought — /);
	assert.match(css, /ct-pulse/);
	assert.match(css, /prefers-reduced-motion/);
});
