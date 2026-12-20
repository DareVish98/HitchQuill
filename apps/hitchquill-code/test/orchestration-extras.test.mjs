import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const load = (relative) => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read(relative), { loader: "ts", format: "cjs" }).code,
	)(module, module.exports, createRequire(import.meta.url));
	return module.exports;
};
const clashes = load("../extension/src/stepClashes.ts");
const templates = load("../extension/src/orchestrationTemplates.ts");
const page =
	read("../extension/media/orchestration.js") +
	read("../extension/media/orchestration-ui.mjs");
const grid = read("../extension/media/workspace.js");
const multi = read("../extension/src/multiChat.ts");
const view = read("../extension/src/orchestrationView.ts");
const daemon = read("../../agent-daemon/src/server.ts");

/** One function of the page, run on its own. */
function pageFunction(name) {
	const start = page.indexOf(`function ${name}(`);
	assert.ok(start >= 0, name);
	const end = page.indexOf("\n}\n", start);
	return new Function(`${page.slice(start, end + 2)}\nreturn ${name};`)();
}

test("steps that changed the same file clash, each naming the other", () => {
	const found = clashes.findStepClashes([
		{ id: "a", title: "API", files: ["src/api.ts", "README.md"] },
		{ id: "b", title: "UI", files: ["src/ui.ts", "src/api.ts"] },
		{ id: "c", title: "Docs", files: ["docs/x.md"] },
	]);
	assert.deepEqual(found.get("a"), [
		{ id: "b", title: "UI", files: ["src/api.ts"] },
	]);
	assert.deepEqual(found.get("b"), [
		{ id: "a", title: "API", files: ["src/api.ts"] },
	]);
	assert.equal(found.has("c"), false);
});

test("a template keeps the named stages, or the steps the orchestrator made", () => {
	const now = new Date("2026-12-03T10:00:00Z");
	const planned = templates.templateFrom({
		name: " Release ",
		objective: "Ship it",
		plannedSteps: [{ title: "Build" }, { title: "Test", after: ["Build"] }],
		children: [{ title: "ignored" }],
		now,
	});
	assert.deepEqual(planned, {
		name: "Release",
		objective: "Ship it",
		stages: [{ title: "Build" }, { title: "Test", after: ["Build"] }],
		savedAt: now.toISOString(),
	});
	const made = templates.templateFrom({
		name: "",
		objective: "x",
		children: [{ title: "One" }, { title: "Two", after: [{ title: "One" }] }],
		now,
	});
	assert.equal(made.name, "Orchestration");
	assert.deepEqual(made.stages, [
		{ title: "One" },
		{ title: "Two", after: ["One"] },
	]);
});

test("saving a template of the same name replaces it, newest first", () => {
	const t = (name, savedAt) => ({ name, objective: "", stages: [], savedAt });
	const list = templates.withTemplate([t("A", "1"), t("B", "1")], t("B", "2"));
	assert.deepEqual(
		list.map((item) => [item.name, item.savedAt]),
		[
			["B", "2"],
			["A", "1"],
		],
	);
	const many = Array.from({ length: 25 }, (_, i) => t(`T${i}`, "1"));
	assert.equal(templates.withTemplate(many, t("New", "1")).length, 20);
});

test("waves: a step starts after the steps it waits for", () => {
	const stepWaves = pageFunction("stepWaves");
	const waves = stepWaves(
		[
			{ id: "a", title: "Schema" },
			{ id: "b", title: "API", after: [{ id: "a" }] },
			{ id: "c", title: "UI", after: [{ id: "b" }] },
			{ id: "d", title: "Docs" },
		],
		[],
		[],
	);
	const titles = waves.map((wave) => wave.children.map((child) => child.title));
	assert.deepEqual(titles, [["Schema", "Docs"], ["API"], ["UI"]]);
});

test("a stalled step needs you, with nudge, restart and try again", () => {
	assert.match(
		page,
		/needsYou\(child\) \|\| fellShort\(child\) \|\| child\.stalled/,
	);
	for (const action of ["nudge", "restart", "retry"])
		assert.match(page, new RegExp(`"${action}"`));
	assert.match(multi, /const STEP_STALL_MS = 5 \* 60_000;/);
	assert.match(view, /"nudge"/);
});

test("the daemon nudges, restarts and retries a step", () => {
	assert.match(daemon, /case "orchestration\/step"/);
	assert.match(daemon, /delivery: "next_step"/);
	assert.match(daemon, /stopSessionRuns\(child\.id\)/);
	// Retry on another model keeps the step's own brief.
	assert.match(daemon, /orchestrationBrief/);
	// Held steps still start: the block that runs them is there.
	assert.match(daemon, /private async releaseHeldChildren\(parentId: string\)/);
	assert.match(daemon, /private orchestrationStagesOf\(/);
});

test("a finished orchestration shows its summary; merge request links open https only", () => {
	assert.match(
		page,
		/if \(finished\) root\.append\(summarySection\(children, state, w\)\)/,
	);
	assert.match(page, /"Make it a follow-up chat"/);
	assert.match(page, /"Save plan as template"/);
	assert.match(view, /message\.type === "openLink"/);
	assert.match(view, /\/\^https:\\\/\\\/\/\.test\(message\.url\)/);
});

test("the cost forecast is a range from the finished steps' average", () => {
	assert.match(page, /const low = average \* left \* 0\.7;/);
	assert.match(page, /const high = average \* left \* 1\.3;/);
});

test("the Grid shows a held step's wait and brief, and a stalled step's buttons", () => {
	assert.match(grid, /`Starts after \$\{item\.heldAfter\.join\(", "\)\}`/);
	assert.match(grid, /type: "stepAction"/);
	assert.match(multi, /message\.type === "stepAction"/);
	assert.match(multi, /\.\.\.this\.stepTileFields\(session\)/);
});
