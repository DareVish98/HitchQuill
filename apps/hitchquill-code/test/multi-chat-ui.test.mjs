import assert from "node:assert/strict";
import test from "node:test";

test("planned steps the orchestrator has not created yet are listed, in the plan's order", async () => {
	const { plannedSteps } = await import("../extension/media/multi-chat-ui.mjs");
	const plan = [
		{ title: "Design and flag" },
		{ title: "Wire call sites", after: ["Design and flag"] },
		{ title: "E2E on switchboard", after: ["Wire call sites"] },
		{ title: "Review and MR prep", after: ["E2E on switchboard"] },
	];
	// The orchestrator numbers its steps; a number or a different case still matches.
	const made = [
		{ title: "1. Design and flag" },
		{ title: "2. wire call sites" },
	];
	assert.deepEqual(
		plannedSteps(plan, made).map((step) => step.title),
		["E2E on switchboard", "Review and MR prep"],
	);
	assert.deepEqual(plannedSteps(plan, []).length, 4);
	// A step the orchestrator worded longer than the plan did is the same step,
	// not a second, planned one beside it.
	assert.deepEqual(
		plannedSteps(
			[{ title: "Review" }, { title: "Build" }],
			[{ title: "5. Review and end-to-end check" }],
		).map((step) => step.title),
		["Build"],
	);
	// ...but only at a word: "Rev" is not "Review".
	assert.equal(
		plannedSteps([{ title: "Rev" }], [{ title: "Review it" }]).length,
		1,
	);
	// A child that says which stages it carries out covers them, however it is
	// titled; one child may cover several, and children that report none still
	// match by title.
	const staged = [
		{ title: "Design and flag" },
		{ title: "Composer, wiring and tests", stages: [1, 2] },
	];
	assert.deepEqual(
		plannedSteps(plan, staged).map((step) => step.title),
		["Review and MR prep"],
	);
	assert.deepEqual(
		plannedSteps(plan, [{ title: "Totally different", stages: [3] }]).map(
			(step) => step.title,
		),
		["Design and flag", "Wire call sites", "E2E on switchboard"],
	);
	assert.deepEqual(plannedSteps(undefined, made), []);
	assert.deepEqual(plannedSteps(plan, plan), []);
});

test("a step that stopped but said it did not do its job is not counted as done", async () => {
	const { orchestrationProgress, orchestrationLine, fellShort } = await import(
		"../extension/media/multi-chat-ui.mjs"
	);
	const orchestration = {
		children: [
			{ status: "completed", result: { kind: "done", detail: "" } },
			{ status: "completed" },
			{
				status: "completed",
				result: { kind: "blocked", detail: "needs the Stage 2 branch" },
			},
			{
				status: "completed",
				result: { kind: "partial", detail: "v2/v3 not wired" },
			},
			{ status: "running" },
		],
	};
	const progress = orchestrationProgress(orchestration);
	// Four stopped; two of them said they did not finish the job.
	assert.equal(progress.done, 2);
	assert.equal(progress.incomplete, 2);
	assert.equal(progress.total, 5);
	assert.equal(
		orchestrationLine(orchestration),
		"2 of 5 children done · 2 did not finish the job · 1 running",
	);
	assert.equal(fellShort(orchestration.children[2]), true);
	assert.equal(fellShort(orchestration.children[0]), false);
	// A step still running is never "fell short" yet.
	assert.equal(
		fellShort({ status: "running", result: { kind: "blocked", detail: "" } }),
		false,
	);
});

test("a step held back by an earlier one that did not succeed is not counted as failed", async () => {
	const { orchestrationProgress, orchestrationLine } = await import(
		"../extension/media/multi-chat-ui.mjs"
	);
	const orchestration = {
		children: [
			{ id: "a", status: "running" },
			{ id: "b", status: "failed", blocked: "1. Survey reported partial" },
			{ id: "c", status: "failed", blocked: "3. Backend did not finish" },
			{ id: "d", status: "failed" },
		],
	};
	const progress = orchestrationProgress(orchestration);
	assert.equal(progress.failed, 1);
	assert.equal(progress.blocked, 2);
	assert.match(orchestrationLine(orchestration), /1 failed/);
	assert.match(orchestrationLine(orchestration), /2 held back/);
	// Without a failure the line still says what is held back.
	assert.match(
		orchestrationLine({
			children: [
				{ id: "a", status: "running" },
				{ id: "b", status: "failed", blocked: "x" },
			],
		}),
		/1 running · 1 held back/,
	);
});

test("the orchestrator waiting on you counts among the chats that need you", async () => {
	const { orchestrationProgress, orchestrationLine } = await import(
		"../extension/media/multi-chat-ui.mjs"
	);
	const orchestration = {
		parentStatus: "needs_input",
		children: [{ status: "completed" }, { status: "running" }],
	};
	assert.equal(orchestrationProgress(orchestration).waiting, 1);
	assert.match(orchestrationLine(orchestration), /1 needs you/);
	assert.equal(
		orchestrationProgress({ ...orchestration, parentStatus: "running" })
			.waiting,
		0,
	);
});
