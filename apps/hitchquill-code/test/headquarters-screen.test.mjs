import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	ago,
	findApproval,
	greeting,
	growthFor,
	headquartersModel,
	levelFor,
	moodFor,
	placeSites,
	roomFor,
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
	// Running sub-chats (orchestration steps) are in progress too; side chats
	// belong to their parent.
	assert.deepEqual(
		model.working.map((item) => item.sessionId),
		["sub", "c1"],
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
	assert.equal(model.summary, "2 decisions waiting. 2 chats working.");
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
	assert.match(page, /esc\(\s*offline[\s\S]*model\.line/);
	assert.match(page, /prefers-reduced-motion/);
	assert.match(css, /\.still \*/);
	assert.match(css, /prefers-reduced-motion: reduce/);
	const screen = extension("src/headquarters.ts");
	assert.doesNotMatch(screen, /unsafe-inline/);
});

test("the district grows, every building opens what it stands for, and the rooms show their work", () => {
	assert.deepEqual([0, 30, 60, 500].map(growthFor), [12, 56, 100, 100]);
	// A building keeps its plot; a new one takes the first free plot.
	const site = (id) => ({
		id,
		kind: "schedule",
		label: "Scheduled task",
		name: id,
		status: "Active",
	});
	const first = placeSites([site("a"), site("b")], {});
	assert.deepEqual(first.plots, { a: 0, b: 1 });
	const second = placeSites([site("b"), site("c")], first.plots);
	assert.deepEqual(second.plots, { b: 1, c: 0 });
	assert.equal(roomFor("Fix the retry test"), 1);
	assert.equal(roomFor("Anything", { orchestration: true }), 2);
	assert.equal(roomFor("Scheduled: morning digest"), 4);
	const model = headquartersModel({
		now: NOW,
		approvals: [],
		chats: [
			{ id: "o", title: "Launch review", updatedAt: at(5), isRunning: false },
			{
				id: "s",
				title: "Check the list",
				updatedAt: at(2),
				isRunning: true,
				parentSessionId: "o",
			},
		],
		runs: [],
		sites: placeSites([site("a")], {}).sites,
	});
	assert.equal(model.line, "1 run in progress");
	assert.deepEqual(
		model.working.map((item) => [item.room, item.detail]),
		[[2, "Step of Launch review"]],
	);
	assert.equal(model.rooms.length, 6);
	assert.equal(model.sites[0].plot, 0);
	const page = extension("media/headquarters/hq.js");
	// The district from the design: the tower goes inside, the antenna to the
	// approvals, and a building opens through the host, never a page command.
	assert.match(page, /cityGrowth\(model\.growth/);
	assert.match(page, /action === "hq:inside"/);
	assert.match(page, /action === "hq-alerts"/);
	assert.match(page, /type: "building", id: action\.slice\(5\)/);
	const host = extension("src/headquarters.ts");
	assert.match(
		host,
		/this\.sites\.find\(\(item\) => item\.id === message\.id\)/,
	);
	assert.match(host, /site\.open\.command/);
});
