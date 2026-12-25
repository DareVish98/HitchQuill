import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	describeFollowStep,
	describeFollowTool,
} from "../extension/src/headquartersFollow.ts";
import {
	cleanLook,
	cleanPersona,
	groupPlots,
	historyFor,
	incidentsFor,
	memoriesFor,
	swapPlots,
	towerFloors,
} from "../extension/src/headquartersLogic.ts";

const extension = (path) =>
	readFileSync(new URL(`../extension/${path}`, import.meta.url), "utf8");
const vendor = (path) =>
	readFileSync(
		new URL(`../../../vendor/code-oss/src/vs/${path}`, import.meta.url),
		"utf8",
	);
const NOW = Date.parse("2026-12-18T15:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

test("a task whose sign-in must be done again says so, failed or paused", () => {
	const problem =
		'The sign-in "dbc-1" needs to be done again in HitchQuill (Library, Sign-ins for cloud tasks): it expired.';
	const incidents = incidentsFor({
		now: NOW,
		sites: [
			{
				id: "t1",
				kind: "schedule",
				name: "Sweep",
				state: "Failed",
				job: "",
				problem,
			},
			{
				id: "t2",
				kind: "schedule",
				name: "Paused",
				state: "Paused",
				job: "",
				problem,
			},
			{
				id: "t3",
				kind: "schedule",
				name: "Other",
				state: "Failed",
				job: "",
				problem: "exit 1",
			},
		],
	});
	assert.deepEqual(
		incidents.map((incident) => [incident.id, incident.action]),
		[
			["task-signin:t1", "Open Sign-ins"],
			["task-signin:t2", "Open Sign-ins"],
			["failed:t3", "Inspect"],
		],
	);
});

test("incidents come from live signals and stay apart from decisions", () => {
	const incidents = incidentsFor({
		now: NOW,
		mcps: [
			{
				id: "gitlab",
				health: { state: "error", lastError: "401 Unauthorized" },
			},
			{ id: "jira", health: { state: "healthy" } },
			{ id: "off", enabled: false, health: { lastError: "token expired" } },
			{ id: "flaky", health: { state: "error", lastError: "ECONNRESET" } },
		],
		failed: [
			{ threadId: "c1", error: "429 Too Many Requests", updatedAt: at(5) },
			{ threadId: "c1", error: "rate limit", updatedAt: at(10) },
			{ threadId: "c2", error: "rate limit", updatedAt: at(120) },
		],
		sites: [
			{ id: "s1", kind: "schedule", name: "Digest", state: "Failed", job: "" },
			{ id: "s2", kind: "cloud", name: "Smoke", state: "Working", job: "" },
		],
		cloudOffline: { since: at(15) },
		budget: { usedPercent: 92, level: 85 },
	});
	assert.deepEqual(
		incidents.map((incident) => incident.id),
		["signin:gitlab", "ratelimit:c1", "failed:s1", "runner", "budget"],
	);
	// The runner shows at a cloud building; the budget at the tower.
	assert.equal(incidents.find((i) => i.kind === "runner").siteId, "s2");
	assert.equal(incidents.find((i) => i.kind === "budget").siteId, undefined);
	// Nothing to show when every signal is healthy.
	assert.deepEqual(
		incidentsFor({ now: NOW, budget: { usedPercent: 40, level: null } }),
		[],
	);
});

test("the replay rebuilds each of the last 30 days from kept runs", () => {
	const history = historyFor({
		now: NOW,
		finished: [at(60 * 24 * 40), at(60 * 24 * 3), at(60 * 2), at(60)],
		sites: [{ id: "old" }, { id: "new", born: NOW - 5 * 86_400_000 }],
	});
	assert.equal(history.length, 30);
	assert.equal(history.at(-1).finished, 2);
	// The last day is the live city: every run counted, every building up.
	assert.equal(history.at(-1).floors, towerFloors(4));
	assert.deepEqual(history.at(-1).sites, ["old", "new"]);
	// A building stands only from the day it first appeared.
	assert.deepEqual(history[0].sites, ["old"]);
	assert.equal(history[0].floors, towerFloors(1));
});

test("memories are kept once per event and never announced", () => {
	const runs = Array.from({ length: 12 }, (_, i) => ({
		runId: `r${i}`,
		threadId: `c${i}`,
		updatedAt: at(1000 - i),
		artifacts:
			i === 4 ? [{ kind: "merge-request", url: "https://x/mr/1" }] : [],
	}));
	const memories = memoriesFor({
		runs: [...runs, { ...runs[0], runId: "child", kind: "child" }],
		sites: [
			{ id: "s1", name: "Digest", successes: 7 },
			{ id: "s2", name: "New", successes: 1 },
		],
	});
	assert.deepEqual(
		memories.map((memory) => memory.id),
		["plaque:r4", "monument:10", "veteran:s1"],
	);
	assert.equal(memories[0].url, "https://x/mr/1");
	const page = extension("media/headquarters/hq.js");
	assert.doesNotMatch(page, /achievement|unlocked|congratulations/i);
});

test("customising is cosmetic and checked: names, enums, plots", () => {
	assert.deepEqual(
		cleanLook({ title: "  My HQ\u0007 ", theme: "Neon", mascot: "Mint" }),
		{
			title: "My HQ",
			theme: "Graphite",
			mascot: "Mint",
			flyover: true,
		},
	);
	assert.equal(cleanLook({ title: "x".repeat(80) }).title.length, 36);
	assert.deepEqual(
		cleanPersona({
			name: "Rev",
			tool: "Root access",
			colour: "Iris",
			admin: true,
		}),
		{ name: "Rev", colour: "Iris" },
	);
	assert.deepEqual(swapPlots({ a: 0, b: 3, c: 1 }, "a", "b"), {
		a: 3,
		b: 0,
		c: 1,
	});
	assert.deepEqual(swapPlots({ a: 0 }, "a", "missing"), { a: 0 });
	assert.deepEqual(
		groupPlots(
			[
				{ id: "agent", kind: "agent" },
				{ id: "s2", kind: "schedule" },
				{ id: "s1", kind: "schedule" },
			],
			{ agent: 0, s2: 2, s1: 1 },
		),
		{ s1: 0, s2: 1, agent: 2 },
	);
	// A persona grants nothing: the host only stores it for a listed building.
	const host = extension("src/headquarters.ts");
	assert.match(host, /case "persona":[\s\S]*?this\.sites\.some/);
});

test("following shows the kind of step, never arguments or output", () => {
	assert.equal(
		describeFollowTool({
			tool: "run",
			command: "curl -H 'Authorization: secret'",
		}),
		"Running curl",
	);
	assert.equal(
		describeFollowTool({ tool: "readFile", path: "/home/me/src/app.ts" }),
		"Reading app.ts",
	);
	assert.equal(
		describeFollowStep({
			kind: "run.output",
			payload: { agentEvent: { type: "reasoning", text: "private thoughts" } },
		}),
		undefined,
	);
	assert.equal(
		describeFollowStep({ kind: "run.completed" }),
		"Delivered the result",
	);
});

test("incidents clear at their source, and recoveries run the app's own flows", () => {
	const host = extension("src/headquarters.ts");
	// Only an incident the screen listed, and nothing marks it fixed locally.
	assert.match(
		host,
		/this\.incidents\.find\(\(item\) => item\.id === message\.id\)/,
	);
	assert.match(host, /"hitchquill\.manageMcp"/);
	assert.match(host, /"hitchquill\.openUsage"/);
	assert.doesNotMatch(host, /incidents\s*=\s*this\.incidents\.filter/);
	// Memory links: only one the city's memories carry, and only https.
	assert.match(host, /url\?\.startsWith\("https:\/\/"\)/);
});

test("Mini HQ is its own small window, fed by Headquarters' refresh", () => {
	const mini = extension("src/miniHeadquarters.ts");
	assert.match(mini, /_hitchquill\.openEditorInWindow/);
	assert.match(mini, /small: true/);
	assert.match(mini, /_agentsVoice\.setWindowAlwaysOnTop/);
	assert.doesNotMatch(
		mini,
		/setInterval|showInformationMessage|showWarningMessage/,
	);
	const page = extension("media/headquarters/mini.js");
	assert.doesNotMatch(page, /setInterval|style="/);
	assert.match(page, /postMessage\(\{ type: "decisions" \}\)/);
	// The editor lets a small companion window go below its usual minimum.
	assert.match(
		vendor("workbench/common/hitchquillWindows.ts"),
		/HITCHQUILL_SMALL_WINDOW_MIN_SIZE/,
	);
	assert.match(
		vendor("platform/windows/electron-main/windows.ts"),
		/overrides\?\.small/,
	);
	assert.match(
		vendor(
			"platform/auxiliaryWindow/electron-main/auxiliaryWindowsMainService.ts",
		),
		/case 'window-small'/,
	);
});

test("the page offers all ten experiences and suspends live actions in history", () => {
	const page = extension("media/headquarters/hq.js");
	for (const action of [
		'"mini"',
		"lens:command",
		"lens:agents",
		"lens:incidents",
		"lens:memories",
		"lens:customise",
		'"night"',
		'"flyover"',
		'"month"',
	])
		assert.ok(page.includes(action), action);
	assert.match(
		page,
		/if \(replay && \["approve", "deny", "building", "create"\]/,
	);
	// The return flyover can be skipped and turned off.
	assert.match(page, /"endJourney", "Skip"/);
	assert.match(page, /look\?\.flyover !== false/);
});
