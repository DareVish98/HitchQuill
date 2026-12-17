import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const src = (file) => path.join(root, "apps/hitchquill-code/extension", file);
const output = await build({
	entryPoints: [src("src/orchestrationOffer.ts")],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	offeredStages,
	prefillFromPlan,
	asPrefill,
	stagesGuidance,
	SPLIT_GUIDANCE,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

const PIPELINE = {
	reason: "Review needs the build",
	stages: [
		{ title: "Build", goal: "Add authorisation" },
		{ title: "Test", after: ["Build"] },
		{ title: "Review", goal: "Bugs and suggestions", after: ["Build", "Test"] },
	],
};

test("stages that wait on earlier ones are still an offer", () => {
	const stages = offeredStages(PIPELINE);
	assert.deepEqual(
		stages.map((stage) => stage.title),
		["Build", "Test", "Review"],
	);
	assert.deepEqual(stages[2].after, ["Build", "Test"]);
});

test("fewer than two usable stages is no offer", () => {
	assert.deepEqual(offeredStages({ stages: [{ title: "Only" }] }), []);
	assert.deepEqual(
		offeredStages({ stages: [{ title: "" }, { goal: "x" }] }),
		[],
	);
	assert.deepEqual(offeredStages(undefined), []);
	assert.deepEqual(offeredStages({ stages: "build, test" }), []);
	assert.deepEqual(offeredStages(null), []);
});

test("an offer is capped at eight stages", () => {
	const stages = Array.from({ length: 12 }, (_, index) => ({
		title: `S${index}`,
	}));
	assert.equal(offeredStages({ stages }).length, 8);
});

test("the form opens with the plan and its stages", () => {
	const prefill = prefillFromPlan("1. Build\n2. Test\n3. Review", PIPELINE);
	assert.match(prefill.objective, /^Carry out this plan:\n\n1\. Build/);
	assert.equal(prefill.stages.length, 3);
	assert.deepEqual(prefillFromPlan("", { stages: [] }), {});
});

test("a command argument keeps only what the form understands", () => {
	assert.equal(asPrefill(undefined), undefined);
	assert.equal(asPrefill("run it"), undefined);
	assert.equal(asPrefill({ unrelated: true }), undefined);
	const prefill = asPrefill({
		objective: "  ship it  ",
		stages: PIPELINE.stages,
		extra: "ignored",
	});
	assert.equal(prefill.objective, "ship it");
	assert.equal(prefill.stages.length, 3);
	assert.equal("extra" in prefill, false);
});

test("the orchestrator is told stages can wait on earlier ones", () => {
	assert.match(SPLIT_GUIDANCE, /build, then test, then review/);
	// The whole plan is created up front; a stage that follows others waits by itself.
	assert.match(SPLIT_GUIDANCE, /Create the whole plan up front/);
	assert.match(SPLIT_GUIDANCE, /the after option \(their chat ids\)/);
	assert.match(SPLIT_GUIDANCE, /starts by itself when they have all finished/);
	assert.doesNotMatch(SPLIT_GUIDANCE, /only after the child it depends on/);
	const guidance = stagesGuidance(offeredStages(PIPELINE));
	assert.match(guidance, /Create every stage now/);
	assert.match(guidance, /with the after option listing their chat ids/);
	assert.match(guidance, /2\. Test \(after Build\)/);
	assert.match(
		guidance,
		/3\. Review \(after Build, Test\): Bugs and suggestions/,
	);
	assert.equal(stagesGuidance(undefined), "");
});

test("the plan card offers it, hands the plan over, and settles as moved", async () => {
	const client = await readFile(src("media/chat.js"), "utf8");
	const chat = await readFile(src("src/chat.ts"), "utf8");
	const multi = await readFile(src("src/multiChat.ts"), "utf8");
	const extension = await readFile(src("src/extension.ts"), "utf8");
	// The button shows only for an offer of two or more stages.
	assert.match(client, /if \(stages\.length < 2\) return undefined;/);
	assert.match(
		client,
		/if \(offer\) \{\s*const orchestrateLabel = BUSINESS\s*\? "Split into steps"\s*: "Run as orchestration";\s*const orchestrate = button\(orchestrateLabel/,
	);
	// The business edition says steps, never orchestration.
	assert.match(client, /BUSINESS\s*\? "Could be split into steps"/);
	assert.match(client, /type: "planOrchestrate"/);
	assert.match(client, /"Moved to an orchestration"/);
	// The extension opens the form with the plan, and only hands the plan over
	// once the orchestration started; a cancelled form leaves it pending.
	assert.match(
		chat,
		/"hitchquill\.newOrchestration",\s*prefillFromPlan\(\s*plan,\s*message\.orchestration,\s*this\.sessionId \|\| this\.draft\.sessionId,?\s*\)/,
	);
	assert.match(
		chat,
		/if \(!started\) return;[\s\S]*planOrchestrated[\s\S]*planHandedOver\(info\)/,
	);
	assert.match(multi, /value: options\.prefill\?\.objective/);
	assert.match(
		multi,
		/\$\{SPLIT_GUIDANCE\}\$\{stagesGuidance\(\s*options\.prefill\?\.stages,/,
	);
	assert.match(
		extension,
		/return await chat\.startOrchestration\(\{ prefill \}\)/,
	);
	assert.doesNotMatch(multi, /independent, bounded child chats/);
});
