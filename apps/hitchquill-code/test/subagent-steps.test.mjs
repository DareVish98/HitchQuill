import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
	condenseSubagentSteps,
	isFailedStep,
	shortenPaths,
	subagentStepCounts,
} from "../extension/media/chat-ui.mjs";

const step = (message, kind) => ({ message, ...(kind ? { kind } : {}) });
const messages = (steps) => steps.map((item) => item.message);

test("a step that finishes replaces the row that announced it", () => {
	assert.deepEqual(
		messages(
			condenseSubagentSteps([
				step("Running cat"),
				step("Finished cat :: out"),
				step("Reading /a.py"),
				step("Read /a.py"),
			]),
		),
		["Finished cat :: out", "Read /a.py"],
	);
});

test("parallel steps keep the order they started in", () => {
	assert.deepEqual(
		messages(
			condenseSubagentSteps([
				step("Running a"),
				step("Running b"),
				step("Finished b :: B"),
				step("Finished a :: A"),
			]),
		),
		["Finished a :: A", "Finished b :: B"],
	);
});

test("an exact repeat and a run of thinking lines each show once", () => {
	assert.deepEqual(
		messages(
			condenseSubagentSteps([
				step("grepSearch: x"),
				step("grepSearch: x"),
				step("a", "thinking"),
				step("b", "thinking"),
				step("Running c"),
			]),
		),
		["grepSearch: x", "b", "Running c"],
	);
});

test("a step still running and unrelated rows are left alone", () => {
	const steps = [step("Running a"), step("Read /b.py"), step("Finished z")];
	assert.deepEqual(messages(condenseSubagentSteps(steps)), messages(steps));
	assert.deepEqual(condenseSubagentSteps(), []);
});

test("the live feed shape (thinking: true) merges the same way", () => {
	const merged = condenseSubagentSteps([
		{ message: "Running x" },
		{ message: "Finished x" },
		{ message: "t1", thinking: true },
		{ message: "t2", thinking: true },
	]);
	assert.deepEqual(
		merged.map((item) => item.message),
		["Finished x", "t2"],
	);
});

test("clicking a running sub-agent opens its output instead of scrolling to a card", () => {
	const page = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	const popover = page.slice(
		page.indexOf("function renderMultitaskPopover"),
		page.indexOf("function setMultitaskPopoverOpen"),
	);
	assert.match(popover, /type: "viewTask"/);
	assert.doesNotMatch(popover, /focusTaskCard/);
	// Older steps collapse so the card stops growing.
	assert.match(page, /earlier steps/);
});

test("a long absolute path is shortened to its last three parts, a short one is not", () => {
	assert.equal(
		shortenPaths(
			"Reading /Users/pat/work/ai-assistant/packages/beacon-server/src/beacon/agents/turn_guards.py",
		),
		"Reading …/beacon/agents/turn_guards.py",
	);
	assert.equal(shortenPaths("Read /a/b.py"), "Read /a/b.py");
	assert.equal(shortenPaths("Running rg"), "Running rg");
	assert.equal(shortenPaths(undefined), "");
});

test("the steps are counted by kind for the one-line summary", () => {
	assert.deepEqual(
		subagentStepCounts([
			step("Read /a.py"),
			step("Read /b.py"),
			step("Finished run: ls :: x"),
			step("grepSearch: x"),
			step("hmm", "thinking"),
		]),
		["2 reads", "1 command", "1 search"],
	);
	assert.deepEqual(subagentStepCounts(), []);
});

test("a failed step is recognised, a thinking line never is", () => {
	assert.equal(isFailedStep(step("Failed run: tsc :: boom")), true);
	assert.equal(isFailedStep(step("run: tsc failed")), true);
	assert.equal(isFailedStep(step("Ran tsc")), false);
	assert.equal(isFailedStep(step("this failed once", "thinking")), false);
});

test("the sub-agent card ticks its clock, folds when done, and confirms a late cancel", () => {
	const page = readFileSync(
		new URL("../extension/media/chat.js", import.meta.url),
		"utf8",
	);
	assert.match(
		page,
		/setInterval\(\(\) => \{\s*for \(const record of taskCards\.values\(\)\)/,
	);
	assert.match(page, /task\.type === "completed" && !record\.userOpened/);
	assert.match(page, /function confirmedCancelButton\(/);
	assert.match(page, /Confirm cancel/);
	assert.match(page, /detailGroup\.before\(actions\)/);
	assert.match(page, /echoesTitle/);
	assert.match(page, /case "chatTask":/);
});

test("the Task output page script still parses and shortens paths", () => {
	const source = readFileSync(
		new URL("../extension/src/extension.ts", import.meta.url),
		"utf8",
	);
	const start = source.indexOf("<script>\n\tconst vscodeApi");
	const end = source.indexOf("</script>\n</body>", start);
	assert.ok(start > 0 && end > start);
	// Rendered the way the template renders it, then parsed as a script.
	const initialEntries = "[]";
	const meta = '{"status":"running"}';
	const rendered = new Function(
		"initialEntries",
		"meta",
		`return \`${source.slice(start + 8, end)}\`;`,
	)(initialEntries, meta);
	new vm.Script(rendered);
	const helper = rendered.match(/function shortenPaths[\s\S]*?\n\t\}/)[0];
	const shorten = new Function(`${helper}; return shortenPaths;`)();
	assert.equal(
		shorten(
			"Reading /Users/pat/work/ai-assistant/packages/beacon-server/src/a/b/c.py",
		),
		"Reading …/a/b/c.py",
	);
	// Thinking folds to one line, the list is capped, and it can be filtered.
	assert.match(source, /Show thinking/);
	assert.match(source, /first\.className = "preview"/);
	assert.match(source, /RECENT_STEPS = 40/);
	assert.doesNotMatch(
		source,
		/details\.className = "step thinking";\s*details\.open = true/,
	);
});
