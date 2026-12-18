import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	ago,
	findApproval,
	greeting,
	headquartersModel,
	levelFor,
	moodFor,
} from "../extension/src/headquartersLogic.ts";
import { routeForViewType, routeTarget } from "../extension/src/shellLogic.ts";

const extension = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const NOW = Date.parse("2026-12-18T15:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

test("the building grows a level with finished chats", () => {
	assert.deepEqual(
		[0, 4, 5, 15, 30, 59, 60, 500].map((steps) => levelFor(steps).number),
		[1, 1, 2, 3, 4, 4, 5, 5],
	);
	assert.equal(levelFor(3).next, 5);
	assert.equal(levelFor(3).nextName, "The studio");
	assert.equal(levelFor(80).next, undefined);
	assert.equal(levelFor(-2).steps, 0);
});

test("the mood says what is going on, with decisions first", () => {
	assert.equal(moodFor({ waiting: 1, working: 3, finishedToday: 2 }), "alert");
	assert.equal(
		moodFor({ waiting: 0, working: 1, finishedToday: 2 }),
		"working",
	);
	assert.equal(moodFor({ waiting: 0, working: 0, finishedToday: 2 }), "happy");
	assert.equal(moodFor({ waiting: 0, working: 0, finishedToday: 0 }), "ready");
});

test("greetings use a first name, never an email address", () => {
	assert.equal(greeting(9, "Sam Lee"), "Good morning, Sam.");
	assert.equal(greeting(14), "Good afternoon.");
	assert.equal(greeting(20, "sam@example.com"), "Good evening.");
	assert.equal(ago(at(0), NOW), "just now");
	assert.equal(ago(at(5), NOW), "5 min ago");
	assert.equal(ago(at(180), NOW), "3 h ago");
	assert.equal(ago(at(60 * 24), NOW), "yesterday");
});

test("the model lists decisions, running chats, recent chats and finished work", () => {
	const model = headquartersModel({
		now: NOW,
		name: "Sam Lee",
		approvals: [
			{
				requestId: "r2",
				sessionId: "c1",
				runId: "u1",
				reason: "Run a command",
				command: "npm",
				args: ["test"],
				createdAt: at(2),
			},
			{
				requestId: "r1",
				sessionId: "missing",
				runId: "u2",
				reason: "Open a page",
				createdAt: at(9),
			},
		],
		chats: [
			{ id: "c1", title: "Quarterly plan", updatedAt: at(1), isRunning: true },
			{ id: "c2", title: " ", updatedAt: at(30), isRunning: false },
			{
				id: "side",
				title: "Side question",
				updatedAt: at(0),
				isRunning: true,
				sideChat: true,
			},
			{
				id: "sub",
				title: "Sub-chat",
				updatedAt: at(0),
				isRunning: true,
				parentSessionId: "c1",
			},
		],
		runs: [
			{
				threadId: "c2",
				kind: "primary",
				completedAt: at(20),
				updatedAt: at(20),
			},
			{ threadId: "c1", kind: "child", completedAt: at(10), updatedAt: at(10) },
		],
	});
	// Oldest decision first; an unknown chat still gets a name.
	assert.deepEqual(
		model.needs.map((item) => [item.requestId, item.chat]),
		[
			["r1", "A chat"],
			["r2", "Quarterly plan"],
		],
	);
	assert.equal(model.needs[1].command, "npm test");
	// Side chats and sub-chats belong to their parent.
	assert.deepEqual(
		model.working.map((item) => item.sessionId),
		["c1"],
	);
	assert.deepEqual(
		model.recent.map((item) => item.chat),
		["Quarterly plan", "A chat"],
	);
	// Only main chats count as finished work.
	assert.deepEqual(
		model.activity.map((item) => item.text),
		["A chat finished"],
	);
	assert.equal(model.level.steps, 1);
	assert.equal(model.mood, "alert");
	assert.equal(model.summary, "2 decisions waiting. 1 chat working.");
	assert.match(model.greeting, /, Sam\.$/);
});

test("a decision only runs on an approval the daemon listed", () => {
	const listed = [{ requestId: "r1" }];
	assert.equal(findApproval(listed, "r1"), listed[0]);
	assert.equal(findApproval(listed, "r9"), undefined);
	assert.equal(findApproval(listed, { requestId: "r1" }), undefined);
	const screen = extension("src/headquarters.ts");
	assert.match(screen, /findApproval\(/);
	assert.match(screen, /decideApproval\(/);
	// The bell's attention count follows the decisions waiting.
	assert.match(screen, /hitchquill\.shell\.attention/);
});

test("the Headquarters tab opens the Headquarters screen", () => {
	assert.equal(
		routeTarget("headquarters").command,
		"hitchquill.headquarters.open",
	);
	assert.equal(
		routeForViewType("mainThreadWebview-hitchquill.headquarters"),
		"headquarters",
	);
	const manifest = JSON.parse(extension("package.json"));
	assert.ok(
		manifest.contributes.commands.some(
			(command) => command.command === "hitchquill.headquarters.open",
		),
	);
	assert.match(extension("src/extension.ts"), /new HeadquartersScreen\(/);
});

test("the page keeps to its policy: no inline styles, escaped text, motion can stop", () => {
	const page = extension("media/headquarters/hq.js");
	const css = extension("media/headquarters/hq.css");
	// Inline style attributes are refused by the policy; the art's are moved
	// onto the CSS object model.
	assert.doesNotMatch(page, /style="/);
	assert.match(page, /DOMParser/);
	assert.match(page, /style\.cssText/);
	assert.match(page, /esc\(model\.greeting\)/);
	assert.match(page, /prefers-reduced-motion/);
	assert.match(css, /\.still \*/);
	assert.match(css, /prefers-reduced-motion: reduce/);
	assert.match(css, /\.plain \.campus/);
	const screen = extension("src/headquarters.ts");
	assert.doesNotMatch(screen, /unsafe-inline/);
});

test("decisions are cards, the building can be entered, and every level can be seen", () => {
	const model = headquartersModel({
		now: NOW,
		approvals: [],
		chats: [],
		runs: [],
	});
	assert.deepEqual(
		model.levels.map((item) => item.at),
		[0, 5, 15, 30, 60],
	);
	const page = extension("media/headquarters/hq.js");
	// Each decision: its chat, why, the exact command, and both answers.
	assert.match(page, /<article class="need" role="listitem">/);
	assert.match(page, /data-open="\$\{esc\(item\.sessionId\)\}">Open chat/);
	// Outside, Inside and Evolution; Go inside and back from the art.
	assert.match(page, /\["evolution", "Evolution"\]/);
	assert.match(page, /data-view="inside">\$\{icon\("door"\)\}Go inside/);
	assert.match(
		page,
		/data-view="outside">\$\{icon\("chevron-left"\)\}Step outside/,
	);
	assert.match(page, /aria-current="step"/);
	assert.match(
		extension("src/headquarters.ts"),
		/message\.value === "evolution"/,
	);
});
