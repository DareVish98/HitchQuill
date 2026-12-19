import assert from "node:assert/strict";
import test from "node:test";
import {
	bridgesFor,
	DELIVER_MS,
	LIVE_MS,
	lanesNow,
	remember,
	touchesFrom,
} from "../extension/src/cityActivity.ts";

const owner = (place) =>
	place.startsWith("/src/web")
		? "web"
		: place.startsWith("/src/api")
			? "api"
			: place.startsWith("/src/ui")
				? "ui"
				: "personal";

const call = (tool, request, at = "2026-12-01T10:00:00Z") => ({
	kind: "run.output",
	recordedAt: at,
	payload: {
		agentEvent: { type: "tool_request", request: { tool, ...request } },
	},
});

test("reads investigate, edits work, and only absolute folders in other cities count", () => {
	const touches = touchesFrom(
		[
			call("readFile", { path: "/src/api/server.ts" }),
			call("applyPatch", { files: [{ path: "/src/ui/button.tsx" }] }),
			call("run", { cwd: "/src/web" }),
			call("readFile", { path: "src/api/relative.ts" }),
			call("readFile", { path: "/Users/someone/notes.md" }),
			call("askUser", { path: "/src/api/x" }),
			{ kind: "run.status", payload: {} },
		],
		"web",
		owner,
	);
	assert.deepEqual(
		touches.map(({ to, kind }) => `${to}:${kind}`),
		["api:investigate", "ui:work"],
	);
});

test("Personal's work never reaches a repository city", () => {
	assert.deepEqual(
		touchesFrom(
			[call("writeFile", { path: "/src/api/a.ts" })],
			"personal",
			owner,
		),
		[],
	);
});

const track = (over) => ({
	home: "web",
	threadId: "t1",
	orchestration: false,
	cursor: 0,
	reached: { api: { kind: "work", at: 1_000 } },
	...over,
});

test("lanes move while work is recent, then a finished run delivers home", () => {
	assert.deepEqual(lanesNow([track()], 1_000 + LIVE_MS - 1), [
		{ from: "web", to: "api", kind: "work", threads: ["t1"] },
	]);
	assert.deepEqual(lanesNow([track()], 1_000 + LIVE_MS + 1), []);
	assert.deepEqual(lanesNow([track({ ended: true })], 1_001), []);
	const delivered = track({ deliveredAt: 5_000 });
	assert.deepEqual(lanesNow([delivered], 5_000 + DELIVER_MS - 1), [
		{ from: "api", to: "web", kind: "deliver", threads: ["t1"] },
	]);
	assert.deepEqual(lanesNow([delivered], 5_000 + DELIVER_MS + 1), []);
});

test("an orchestration step's work is drawn as a delegation, and runs share a lane", () => {
	const lanes = lanesNow(
		[
			track({ orchestration: true }),
			track({
				threadId: "t2",
				reached: { api: { kind: "investigate", at: 1_000 } },
			}),
			track({
				threadId: "t3",
				reached: { api: { kind: "investigate", at: 1_000 } },
			}),
		],
		1_500,
	);
	assert.deepEqual(
		lanes.map((lane) => `${lane.kind}:${lane.threads.join("+")}`),
		["investigate:t2+t3", "orchestrate:t1"],
	);
});

test("remember counts runs and keeps the newest six chats once each", () => {
	let log = {};
	for (let i = 0; i < 8; i += 1)
		log = remember(log, "web", "api", { threadId: `t${i % 7}` }, 100 + i);
	assert.equal(log["web>api"].count, 8);
	assert.equal(log["web>api"].lastAt, 107);
	assert.deepEqual(
		log["web>api"].chats.map((chat) => chat.threadId),
		["t0", "t6", "t5", "t4", "t3", "t2"],
	);
});

const DAY = 86_400_000;
const now = 100 * DAY;
const cities = ["web", "api", "ui", "personal"];

test("one bridge per pair, whichever way the evidence points", () => {
	const shapes = [
		{ routes: [{ from: "web", to: "api", via: ["@x/api"] }] },
		{ routes: [{ from: "api", to: "web", via: ["@x/web"] }] },
		{ log: { "web>api": { count: 1, lastAt: now, chats: [] } } },
		{
			log: {
				"web>api": { count: 1, lastAt: now, chats: [] },
				"api>web": { count: 2, lastAt: now, chats: [] },
			},
			lanes: [{ from: "api", to: "web", kind: "work", threads: ["t"] }],
		},
	];
	for (const shape of shapes) {
		const bridges = bridgesFor({
			routes: [],
			log: {},
			lanes: [],
			cities,
			now,
			...shape,
		});
		assert.equal(bridges.length, 1);
		assert.deepEqual([bridges[0].a, bridges[0].b], ["api", "web"]);
	}
});

test("a chain of bridges never makes a shortcut, and Personal stays apart", () => {
	const bridges = bridgesFor({
		routes: [
			{ from: "web", to: "api", via: ["@x/api"] },
			{ from: "api", to: "ui", via: ["@x/ui"] },
			{ from: "personal", to: "api", via: ["@x/api"] },
		],
		log: { "personal>web": { count: 4, lastAt: now, chats: [] } },
		lanes: [{ from: "web", to: "personal", kind: "work", threads: ["t"] }],
		cities,
		now,
	});
	assert.deepEqual(
		bridges.map((bridge) => `${bridge.a}|${bridge.b}`),
		["api|ui", "api|web"],
	);
});

test("an orchestration alone makes a temporary bridge; other evidence keeps it", () => {
	const lane = { from: "web", to: "api", kind: "orchestrate", threads: ["t"] };
	const [alone] = bridgesFor({
		routes: [],
		log: {},
		lanes: [lane],
		cities,
		now,
	});
	assert.equal(alone.temporary, true);
	assert.equal(alone.freshness, 1);
	const [kept] = bridgesFor({
		routes: [{ from: "web", to: "api", via: ["@x/api"] }],
		log: {},
		lanes: [lane],
		cities,
		now,
	});
	assert.equal(kept.temporary, false);
});

test("bridges widen with use and fade with age", () => {
	const at = (count, age, routes = []) =>
		bridgesFor({
			routes,
			log: { "web>api": { count, lastAt: now - age, chats: [] } },
			lanes: [],
			cities,
			now,
		})[0];
	assert.equal(at(1, 0).width, 1.5);
	assert.equal(at(1000, 0).width, 3);
	assert.equal(at(1, DAY / 2).freshness, 1);
	assert.equal(at(1, 30 * DAY - 1).freshness, 0.35);
	assert.ok(at(1, 15 * DAY).freshness < 1 && at(1, 15 * DAY).freshness > 0.35);
	assert.equal(at(1, 40 * DAY).freshness, 0.35);
	for (const age of [20 * DAY, 40 * DAY])
		assert.equal(
			at(1, age, [{ from: "web", to: "api", via: ["@x/api"] }]).freshness,
			0.6,
		);
	const onlyPackages = bridgesFor({
		routes: [{ from: "web", to: "api", via: ["@x/api"] }],
		log: {},
		lanes: [],
		cities,
		now,
	})[0];
	assert.equal(onlyPackages.width, 1);
	assert.equal(onlyPackages.freshness, 0.6);
});
