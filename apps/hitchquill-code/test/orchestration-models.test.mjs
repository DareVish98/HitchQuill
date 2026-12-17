import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

function load(file) {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read(file), { loader: "ts", format: "cjs" }).code,
	)(module, module.exports, require);
	return module.exports;
}

const models = load("../extension/src/orchestrationModels.ts");
const offer = load("../extension/src/orchestrationOffer.ts");

const listed = [
	{
		id: "databricks-claude-haiku-5-5",
		pricePerMillion: { input: 1, output: 5, basis: "billing" },
	},
	{
		id: "databricks-claude-sonnet-5-5",
		pricePerMillion: { input: 3, output: 15, basis: "billing" },
	},
	{
		id: "databricks-gpt-5-6-sol",
		pricePerMillion: { input: 2.93, output: 21.5, basis: "estimate" },
	},
	{ id: "databricks-glm-5-3-flash" },
];

test("each kind of step gets the benchmark's picks that are actually listed", () => {
	const ids = (kind) => models.picksFor(kind, listed).map((m) => m.id);
	assert.deepEqual(ids("read"), ["databricks-claude-haiku-5-5"]);
	// gpt-6-sol is not listed, so the next in the chain leads.
	assert.deepEqual(ids("build"), [
		"databricks-gpt-5-6-sol",
		"databricks-claude-sonnet-5-5",
	]);
	assert.deepEqual(ids("review"), ["databricks-claude-sonnet-5-5"]);
	// Nothing listed that the benchmark covers: no picks, not an invented one.
	assert.deepEqual(models.picksFor("review", [{ id: "other-model" }]), []);
});

test("a rate is shown in dollars per million tokens, marked when it is an estimate", () => {
	assert.equal(
		models.describeModel(listed[1]),
		"databricks-claude-sonnet-5-5 ($3/$15)",
	);
	assert.equal(
		models.describeModel(listed[2]),
		"databricks-gpt-5-6-sol (~$2.93/$21.50)",
	);
	assert.equal(models.describeModel(listed[3]), "databricks-glm-5-3-flash");
});

test("when the parent picks, it is told what each step needs and what it costs", () => {
	const text = models.orchestrationModelGuidance(
		{ mode: "parent-picks" },
		listed,
	);
	assert.match(
		text,
		/Reading, searching[^:]*: databricks-claude-haiku-5-5 \(\$1\/\$5\)/,
	);
	assert.match(text, /Implementation and bug fixes: databricks-gpt-5-6-sol/);
	assert.match(
		text,
		/Merge, review and verification[^:]*: databricks-claude-sonnet-5-5 \(\$3\/\$15\)/,
	);
	assert.match(text, /Put the review and merge step on the review pick above/);
	assert.match(text, /Where the plan names a model for a stage, use it/);
	assert.match(text, /Available: .*databricks-glm-5-3-flash/);
});

test("when the person fixed or shared the models, the parent is not offered a choice", () => {
	assert.equal(
		models.orchestrationModelGuidance({ mode: "fixed", model: "m" }, listed),
		"Every child runs on m; do not pass model.",
	);
	assert.equal(
		models.orchestrationModelGuidance({ mode: "same" }, listed),
		"Children run on your own model; do not pass model.",
	);
});

test("a stage can name its model, and the parent is told only when that model is listed", () => {
	const stages = offer.offeredStages({
		stages: [
			{ title: "Daemon bugs", model: "databricks-gpt-5-6-sol" },
			{
				title: "Merge and review",
				model: "no-such-model",
				after: ["Daemon bugs"],
			},
		],
	});
	assert.equal(stages[0].model, "databricks-gpt-5-6-sol");
	const text = offer.stagesGuidance(
		stages,
		listed.map((m) => m.id),
	);
	assert.match(text, /Daemon bugs \[model: databricks-gpt-5-6-sol\]/);
	// An id nothing offers is dropped, not passed to the orchestrator.
	assert.doesNotMatch(text, /no-such-model/);
	// With the models fixed there is nothing to pass.
	assert.doesNotMatch(offer.stagesGuidance(stages), /\[model:/);
});

test("an orchestration is named from its plan, not 'Carry out this plan: #'", () => {
	const name = offer.orchestrationFallbackTitle;
	assert.equal(
		name(
			"Carry out this plan:\n\n# Fix the P0 and P1 findings from `docs/audit-2026-11.md`\n\n## Goal\nFix them.",
		),
		"Fix the P0 and P1 findings from docs/audit-2026-11.md",
	);
	// No heading: the first line, without a trailing full stop.
	assert.equal(
		name("Carry out this plan: Move the build to pnpm.\nSecond line."),
		"Move the build to pnpm",
	);
	// A typed objective is kept as it is, trimmed to fit.
	assert.equal(name("  Audit the daemon  "), "Audit the daemon");
	assert.ok(name(`x${"y".repeat(200)}`).length <= 70);
	assert.equal(name("   "), "Orchestration");
});

test("a model names the orchestration after it starts, unless the person already renamed it", () => {
	const multi = read("../extension/src/multiChat.ts");
	assert.match(
		multi,
		/void this\.refineOrchestrationTitle\(\s*parent\.id,\s*folder\.id,\s*objective,\s*title,?\s*\)/,
	);
	const at = multi.indexOf("private async refineOrchestrationTitle(");
	const body = multi.slice(
		at,
		multi.indexOf("private orchestrationAttachments("),
	);
	assert.match(
		body,
		/this\.daemon\.generateTitle\(\s*objective\.slice\(0, 4_000\)/,
	);
	// A name the person changed in the meantime is left alone.
	assert.match(body, /folder\.name !== placeholder\) return/);
	assert.match(body, /renameChatFolder\(root, folderId, cleaned\)/);
	assert.match(body, /this\.daemon\.renameSession\(parentId, cleaned\)/);
	// Best-effort: a failed call keeps the readable name.
	assert.match(body, /catch \{/);
});

test("stages the plan gave a listed model are pinned for the daemon, by lowercase title", () => {
	const stages = offer.offeredStages({
		stages: [
			{ title: "Merge and Review", model: "databricks-claude-sonnet-5-5" },
			{ title: "G1 Draft store", model: "no-such-model" },
			{ title: "G2 Session store" },
		],
	});
	assert.deepEqual(
		offer.pinnedStageModels(
			stages,
			listed.map((m) => m.id),
		),
		{ "merge and review": "databricks-claude-sonnet-5-5" },
	);
	assert.deepEqual(offer.pinnedStageModels(undefined, ["x"]), {});
	// Recorded on the parent only when the parent picks the models.
	const multi = read("../extension/src/multiChat.ts");
	assert.match(
		multi,
		/childMode === "parent-picks"\s*\?\s*pinnedStageModels\(/,
	);
	assert.match(multi, /orchestrationStageModels: stageModels/);
});

test("orchestrations still named 'Carry out this plan: # …' get the plan's own heading, once", () => {
	const plan =
		"Carry out this plan:\n\n# Fix the P0 and P1 findings from `docs/audit-2026-11.md`\n\n## Goal\nFix them.";
	const found = offer.legacyOrchestrationTitles([
		{
			id: "old",
			kind: "orchestration",
			name: "Carry out this plan: # Fix the P0 and P1 findings from `docs/audit-20",
			objective: plan,
			parentSessionId: "p-old",
		},
		// Already named from its plan, or by a person: left alone.
		{
			id: "new",
			kind: "orchestration",
			name: "Fix the P0 and P1 findings",
			objective: plan,
		},
		// Not an orchestration.
		{
			id: "folder",
			kind: undefined,
			name: "Carry out this plan: x",
			objective: plan,
		},
		// No objective to name it from.
		{ id: "bare", kind: "orchestration", name: "Carry out this plan: y" },
	]);
	assert.deepEqual(found, [
		{
			id: "old",
			from: "Carry out this plan: # Fix the P0 and P1 findings from `docs/audit-20",
			to: "Fix the P0 and P1 findings from docs/audit-2026-11.md",
			parentSessionId: "p-old",
		},
	]);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(multi, /if \(root && !this\.retitledLegacyOrchestrations\) \{/);
	assert.match(multi, /\.renameSession\(item\.parentSessionId, item\.to\)/);
});
