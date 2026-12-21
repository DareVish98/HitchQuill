import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	ago,
	bornTimes,
	cityBuildings,
	findApproval,
	GROWTH,
	greeting,
	headquartersModel,
	insideScale,
	moodFor,
	placeSites,
	roomsFor,
	siteFloors,
	siteState,
	towerFloors,
} from "../extension/src/headquartersLogic.ts";
import { routeForViewType, routeTarget } from "../extension/src/shellLogic.ts";

const extension = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const NOW = Date.parse("2026-12-18T15:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

test("finished work raises the tower and each facility, with no levels to chase", () => {
	// A new workspace is a one-storey building; it grows with the square root
	// of finished runs, up to a cap.
	assert.deepEqual([0, 1, 2, 8, 18, 50, 200, 5000].map(towerFloors), [
		1,
		1,
		2,
		3,
		4,
		6,
		11,
		GROWTH.maxFloors,
	]);
	assert.deepEqual([0, 2, 8, 18, 500].map(siteFloors), [
		1,
		2,
		3,
		4,
		GROWTH.maxSiteFloors,
	]);
	assert.equal(towerFloors(-3), 1);
	// Inside is as tall as the tower outside, up to the full cutaway.
	assert.deepEqual(
		[0, 1, 2, 3, 4, 5, 6, 27].map(insideScale),
		[1, 1, 2, 3, 4, 4, 5, 5],
	);
});

test("a step's state comes from its status, and a held step is Blocked", () => {
	assert.equal(siteState("completed"), "Complete");
	assert.equal(siteState("failed"), "Failed");
	assert.equal(siteState("running"), "Working");
	assert.equal(siteState("running", { stopped: true }), "Paused");
	assert.equal(siteState("waiting_approval"), "Waiting");
	assert.equal(siteState("cancelled"), "Paused");
	assert.equal(siteState("queued", { after: 2 }), "Blocked");
	assert.equal(siteState("queued"), "Idle");
	assert.equal(siteState(undefined, { held: true, after: 1 }), "Blocked");
});

test("a new building gets a crane, but a first look builds nothing", () => {
	// The first look at a veteran workspace: everything was already there.
	const first = bornTimes(["a", "b"], undefined, NOW);
	assert.deepEqual(first, { a: 0, b: 0 });
	const next = bornTimes(["a", "b", "c"], first, NOW + 5);
	assert.deepEqual(next, { a: 0, b: 0, c: NOW + 5 });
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
	assert.equal(model.floors, 1);
	// No away summary on a first visit.
	assert.equal(model.away, undefined);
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
	// Text from the extension goes in as text.
	assert.match(page, /#stats"\)\.textContent = inWorld/);
	assert.doesNotMatch(page, /#stats"\)\.innerHTML/);
	// Growth is the skyline, never a score.
	assert.doesNotMatch(page, /\bXP\b|levelFor|progress bar/i);
	assert.match(page, /document\.hidden/);
	assert.match(page, /prefers-reduced-motion/);
	assert.match(css, /\.still \*/);
	assert.match(css, /prefers-reduced-motion: reduce/);
	const screen = extension("src/headquarters.ts");
	assert.doesNotMatch(screen, /unsafe-inline/);
});

test("the city keeps every plot, offices are folders, and buildings open through the host", () => {
	const site = (id, extra = {}) => ({
		id,
		kind: "schedule",
		label: "Scheduled task",
		name: id,
		status: "Active",
		state: "Idle",
		job: "Every day",
		successes: 0,
		...extra,
	});
	// A building keeps its plot; a new one takes the first free plot, so a
	// removed one's hole fills and nothing that stays ever moves.
	const first = placeSites([site("a"), site("b")], {});
	assert.deepEqual(first.plots, { a: 0, b: 1 });
	const second = placeSites([site("b"), site("c")], first.plots);
	assert.deepEqual(second.plots, { b: 1, c: 0 });
	// A removed building with no newcomer keeps its plot for its return.
	const third = placeSites([site("b")], first.plots);
	assert.deepEqual(third.plots, { b: 1, a: 0 });

	const rooms = roomsFor({
		now: NOW,
		folders: [
			{ id: "f1", name: "Writing" },
			{ id: "f2", name: "Empty" },
			{ id: "o1", name: "Launch", kind: "orchestration" },
		],
		membership: { c1: "f1", c2: "f1", c3: "o1" },
		waiting: new Set(["c2"]),
		chats: [
			{ id: "c1", title: "Draft", updatedAt: at(3), isRunning: true },
			{ id: "c2", title: "Newsletter", updatedAt: at(1), isRunning: false },
			{ id: "c3", title: "Step", updatedAt: at(1), isRunning: true },
			{ id: "c4", title: "Loose", updatedAt: at(60 * 9), isRunning: false },
		],
	});
	// Busy folders first; every folder has an office; orchestration folders
	// stay out; an old idle chat keeps its history but no desk.
	assert.deepEqual(
		rooms.map((room) => [room.name, room.total, room.desks.length]),
		[
			["Writing", 2, 2],
			["Unfiled", 1, 0],
			["Empty", 0, 0],
		],
	);
	assert.deepEqual(
		rooms[0].desks.map((desk) => desk.state),
		["Waiting", "Working"],
	);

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
		runs: [
			{
				threadId: "o",
				kind: "primary",
				completedAt: at(30),
				updatedAt: at(30),
			},
		],
		failedAt: [at(20), at(60 * 48)],
		failedRuns: [
			{ threadId: "o", at: at(20) },
			{ threadId: "o", at: at(60 * 48) },
		],
		lastVisit: NOW - 60 * 60_000,
		sites: placeSites(
			[
				site("a", { successes: 8, next: at(-90) }),
				site("p", { state: "Paused", next: at(-10) }),
			],
			{},
		).sites,
	});
	assert.equal(model.line, "1 run in progress");
	assert.deepEqual(
		model.working.map((item) => [item.detail, item.step]),
		[["Step of Launch review", true]],
	);
	assert.equal(model.sites[0].plot, 0);
	assert.equal(model.sites[0].floors, 3);
	// Paused schedules are not up next.
	assert.deepEqual(
		model.upNext.map((item) => item.id),
		["a"],
	);
	// While you were away counts only what happened since the last visit;
	// failures never raise the tower.
	assert.deepEqual(
		{ ...model.away, since: undefined, items: undefined },
		{ finished: 1, failed: 1, waiting: 0, since: undefined, items: undefined },
	);
	// The banner lists the chats behind the counts, one row a chat with its
	// latest outcome, so a click opens the chat instead of another screen.
	assert.deepEqual(
		model.away.items.map((item) => [item.sessionId, item.chat, item.kind]),
		[["o", "Launch review", "bad"]],
	);
	assert.equal(model.floors, towerFloors(1));

	const page = extension("media/headquarters/hq.js");
	// Finished and failed open their list in the banner; only "See all" goes
	// to Activity.
	assert.match(page, /"awayList:ok"/);
	assert.match(page, /"awayList:bad"/);
	assert.match(page, /data-a="open:\$\{esc\(item\.sessionId\)\}"/);
	assert.doesNotMatch(page, /stat\(\s*"activity"/);
	// The city is drawn by the map, and a building opens through the host,
	// never a page command.
	assert.match(page, /import \{[^}]*createMap[^}]*\} from "\.\/map\.js"/);
	assert.match(page, /type: "building", id: arg/);
	assert.match(page, /type: "create", kind: arg/);
	const host = extension("src/headquarters.ts");
	assert.match(
		host,
		/this\.sites\.find\(\(item\) => item\.id === message\.id\)/,
	);
	assert.match(host, /site\.open\.command/);
	assert.match(host, /bornTimes\(/);
});

test("buildings are chat folders; scheduled, cloud and agent work stands beside its folder", () => {
	const chats = [
		{ id: "a", title: "Fix login", updatedAt: at(5), isRunning: true },
		{ id: "b", title: "Docs", updatedAt: at(50), isRunning: false },
		{ id: "c", title: "Loose chat", updatedAt: at(3), isRunning: false },
		{
			id: "a-step",
			title: "Step",
			updatedAt: at(2),
			isRunning: true,
			parentSessionId: "a",
		},
	];
	const folders = [
		{ id: "f1", name: "Auth" },
		{ id: "f2", name: "Empty folder" },
		{ id: "o1", name: "Plan", kind: "orchestration" },
	];
	const membership = { a: "f1", b: "f1", c: "" };
	const work = (id, kind, sessionId, state = "Idle") => ({
		id,
		kind,
		label: kind,
		name: id,
		status: state,
		state,
		job: "",
		successes: 0,
		...(sessionId ? { sessionId } : {}),
	});
	const { buildings, work: beside } = cityBuildings({
		sites: [
			work("task:1", "schedule", "a-step", "Failed"),
			work("cloud:1", "cloud", "b", "Working"),
			work("agent:1", "agent", undefined, "Working"),
			{ ...work("crew:1", "crew", "a"), children: [] },
		],
		chats,
		folders,
		membership,
		waiting: new Set(["b"]),
		now: NOW,
	});
	const ids = buildings.map((site) => site.id).sort();
	// One building per (non-orchestration) folder, Unfiled for chats in no
	// folder. No chat and no orchestration is a building: an orchestration is
	// work in its chat's folder.
	assert.deepEqual(ids, ["folder:f1", "folder:f2", "folder:unfiled"]);
	const auth = buildings.find((site) => site.id === "folder:f1");
	assert.equal(auth.kind, "folder");
	assert.equal(auth.name, "Auth");
	assert.equal(auth.chats, 2);
	assert.equal(auth.running, 1);
	assert.equal(auth.waiting, 1);
	assert.equal(auth.state, "Waiting");
	assert.equal(auth.latest, "a");
	assert.match(auth.job, /^2 chats · 1 running · 1 waiting/);
	// A step's work goes to its parent's folder; work with no chat to Unfiled.
	assert.deepEqual(auth.attached.map((item) => item.id).sort(), [
		"cloud:1",
		"crew:1",
		"task:1",
	]);
	assert.deepEqual(
		Object.fromEntries(beside.map((item) => [item.id, item.building])),
		{
			"crew:1": "folder:f1",
			"task:1": "folder:f1",
			"cloud:1": "folder:f1",
			"agent:1": "folder:unfiled",
		},
	);
	const unfiled = buildings.find((site) => site.id === "folder:unfiled");
	assert.equal(unfiled.name, "Unfiled");
	assert.equal(unfiled.state, "Working");
	assert.equal(unfiled.latest, "c");
	const empty = buildings.find((site) => site.id === "folder:f2");
	assert.equal(empty.chats, 0);
	assert.equal(empty.state, "Idle");
	assert.equal(empty.latest, undefined);
	// No chats and no work in no folder: no Unfiled building.
	const tidy = cityBuildings({
		sites: [],
		chats: chats.filter((chat) => chat.id !== "c"),
		folders,
		membership,
		waiting: new Set(),
		now: NOW,
	});
	assert.deepEqual(tidy.buildings.map((site) => site.id).sort(), [
		"folder:f1",
		"folder:f2",
	]);
	// Buildings keep their plots by id, and schedules still list Up next.
	const placed = placeSites(buildings, { "folder:f1": 3 });
	assert.equal(placed.sites.find((site) => site.id === "folder:f1").plot, 3);
	const model = headquartersModel({
		approvals: [],
		chats,
		runs: [],
		now: NOW,
		sites: placed.sites,
		work: [
			{
				...work("task:2", "schedule", "a"),
				next: at(-30),
				building: "folder:f1",
			},
		],
	});
	assert.deepEqual(
		model.upNext.map((up) => up.id),
		["task:2"],
	);
	assert.equal(model.work.length, 1);
});

test("switching cities never shows the old one: tagged posts, a stale refresh stops", () => {
	const host = extension("src/headquarters.ts");
	assert.match(host, /city: scope\?\.key \?\? viewing\?\.key/);
	assert.match(host, /const stale = \(\) => generation !== this\.generation/);
	assert.match(host, /this\.lastModels\.get\(key\)/);
	const page = extension("media/headquarters/hq.js");
	assert.match(page, /data\.city !== wanted\) return/);
	assert.match(page, /openingModel\(state\.model, target\)/);
});
