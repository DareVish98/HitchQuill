import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	filterOrchestrations,
	inOrchestration,
	navigatorCounts,
	orchestrationBucket,
	orchestrationLine,
	orchestrationState,
} from "../extension/media/multi-chat-ui.mjs";

const launcher = readFileSync(
	new URL("../extension/media/launcher.js", import.meta.url),
	"utf8",
);

const step = (title, status, extra = {}) => ({ title, status, ...extra });
const running = {
	id: "a",
	title: "Can HitchQuill's harness be embedded",
	objective: "Find out",
	parentStatus: "running",
	children: [step("Audit", "completed"), step("Design", "running")],
};
const waiting = {
	id: "b",
	title: "Q3 campaign",
	objective: "",
	parentStatus: "running",
	children: [step("Pull", "completed"), step("Chart", "needs_input")],
};
const finished = {
	id: "c",
	title: "Old",
	objective: "",
	parentStatus: "completed",
	children: [step("One", "completed"), step("Two", "completed")],
};
const planning = {
	id: "d",
	title: "New",
	parentStatus: "running",
	children: [],
};

test("an orchestration is active until every step is done", () => {
	assert.equal(orchestrationBucket(running), "active");
	assert.equal(orchestrationBucket(waiting), "active");
	assert.equal(orchestrationBucket(finished), "done");
	// Nothing started yet means it is still being planned.
	assert.equal(orchestrationBucket(planning), "active");
});

test("one that stopped with a step not done is not Done", () => {
	const stoppedEarly = {
		id: "e",
		title: "Auto-resolve",
		objective: "",
		parentStatus: "completed",
		children: [
			step("Survey", "completed"),
			{ ...step("Review", "completed"), result: { kind: "partial" } },
		],
	};
	assert.equal(orchestrationState(stoppedEarly), "incomplete");
	// It stays in Active, where it is seen, and says why in the line.
	assert.equal(orchestrationBucket(stoppedEarly), "active");
	assert.match(orchestrationLine(stoppedEarly), /1 did not finish the job/);
	// A failed step, or one held back for good, does the same.
	assert.equal(
		orchestrationState({
			...finished,
			children: [step("One", "completed"), step("Two", "failed")],
		}),
		"incomplete",
	);
	assert.equal(
		orchestrationState({
			...finished,
			children: [
				step("One", "completed"),
				{ ...step("Two", "failed"), blocked: "One did not finish" },
			],
		}),
		"incomplete",
	);
	// Everything done stays done.
	assert.equal(orchestrationState(finished), "done");
});

test("the filters and the search narrow the list", () => {
	const all = [running, waiting, finished, planning];
	assert.deepEqual(
		filterOrchestrations(all, { filter: "active" }).map((item) => item.id),
		["a", "b", "d"],
	);
	assert.deepEqual(
		filterOrchestrations(all, { filter: "done" }).map((item) => item.id),
		["c"],
	);
	assert.equal(filterOrchestrations(all, { filter: "all" }).length, 4);
	// A step's name is searchable too.
	assert.deepEqual(
		filterOrchestrations(all, { filter: "all", query: "chart" }).map(
			(item) => item.id,
		),
		["b"],
	);
});

test("orchestration chats stay out of the Chats tab", () => {
	const folders = new Set(["folder-1"]);
	assert.equal(
		inOrchestration(
			{ orchestrationParent: true, folderId: "folder-1" },
			folders,
		),
		true,
	);
	assert.equal(inOrchestration({ folderId: "folder-1" }, folders), true);
	assert.equal(inOrchestration({ folderId: "other" }, folders), false);
	assert.equal(inOrchestration({}, folders), false);
});

test("the tab counts show what needs you, then what is active", () => {
	assert.deepEqual(
		navigatorCounts(
			[{ status: "needs_input" }, { status: "completed" }],
			[running, finished],
		),
		{ chats: 1, orchestrations: 1, orchestrationsHot: false },
	);
	assert.deepEqual(navigatorCounts([], [running, waiting]), {
		chats: 0,
		orchestrations: 1,
		orchestrationsHot: true,
	});
});

test("the navigator has two tabs, each with its own New, list and search", () => {
	assert.match(launcher, /id="tabChats"/);
	assert.match(launcher, /id="tabOrchestrations"/);
	assert.match(
		launcher,
		/type: navTab === "orchestrations" \? "newOrchestration" : "new"/,
	);
	assert.match(launcher, /"Search orchestrations"/);
	assert.match(launcher, /buildOrchestrationsTree\(data, now\)/);
	// Clicking a card opens its tab; clicking a step opens that chat.
	assert.match(
		launcher,
		/type: "openOrchestration",\s*folderId: orchestration\.id/,
	);
	assert.match(launcher, /type: "open", sessionId: child\.id/);
	// The chosen tab and filter are remembered.
	assert.match(launcher, /navTab,\s*orchFilter,\s*\}\)/);
});

test("orphaned orchestration children and parents return to Chats", () => {
	for (const item of [
		{ orchestrationChild: true },
		{ orchestrationParent: true },
		{ orchestrationChild: true, folderId: "deleted" },
	])
		assert.equal(inOrchestration(item, new Set()), false);
});
