import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

// A question the orchestrator (or a step) asked used to be named in the
// Orchestration tab ("Waiting for your answer") and answered only in the Grid
// or the chat. It is answered where it is seen.

test("the orchestration tab shows a parent's or a step's question with its answers", () => {
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	assert.match(page, /function questionBlock\(item, sessionId\)/);
	// The options are buttons, and there is an "Other…" box.
	assert.match(page, /questionOptions\(question\)/);
	assert.match(page, /"Other…"/);
	// Several questions at once go to the chat.
	assert.match(page, /Answer \$\{question\.count\} questions…/);
	// The answer carries the run and request it is for.
	assert.match(
		page,
		/type: "answer",\s*sessionId,\s*runId: question\.runId,\s*requestId: question\.requestId/,
	);
	// Shown in "Needs you", one tab per chat (the orchestrator or a step), with
	// an approval's Allow and Deny beside it, so no chat has to be opened.
	assert.match(page, /function needsYouSection\(parent, children, w\)/);
	assert.match(
		page,
		/questionBlock\(item, sessionId\) \|\| approvalBlock\(item\)/,
	);
	assert.match(page, /waitingBlock\(item, item\.id\)/);
	assert.match(
		page,
		/type: "decide",\s*sessionId: item\.id,\s*runId: approval\.runId/,
	);
	const view = read("../extension/src/orchestrationView.ts");
	assert.match(view, /message\.type === "decide"/);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(multi, /\.\.\.this\.waitingOn\(session\.id\)/);
	// The same stale-approval check as the Grid's.
	assert.match(multi, /private async decideChatApproval\(/);
});

test("the answer goes through the same stale-answer check as the Grid's", () => {
	const view = read("../extension/src/orchestrationView.ts");
	assert.match(view, /message\.type === "answer"/);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(multi, /private async answerPendingQuestion\(/);
	assert.match(multi, /Stale or cross-session HitchQuill answer rejected/);
	// The Grid's own handler uses it too, so there is one check, not two.
	assert.match(
		multi,
		/await this\.answerPendingQuestion\(\s*message\.sessionId/,
	);
	// What the step asked reaches the page, including that there were several.
	assert.match(multi, /\? \{ count: event\.questions\?\.length \}/);
});

test("the plan's steps are kept with the orchestration and listed as planned until they exist", () => {
	const multi = read("../extension/src/multiChat.ts");
	assert.match(
		multi,
		/orchestrationPlannedSteps: options\.prefill\.stages\.map/,
	);
	assert.match(
		multi,
		/plannedSteps: parent\?\.contextMetadata\?\.orchestrationPlannedSteps/,
	);
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	assert.match(page, /plannedSteps\(data\.plannedSteps, children\)/);
	assert.match(page, /pill\("Planned", "idle"\)/);
	assert.match(page, /`Starts after \$\{step\.after\.join\(", "\)\}`/);
});

test("typing in the tell and answer boxes survives the page being rebuilt on every update", () => {
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	// Every update rebuilds the page; what was typed and the cursor are kept.
	assert.match(page, /const drafts = new Map\(\)/);
	assert.match(
		page,
		/input\.addEventListener\("input", \(\) => drafts\.set\(key, input\.value\)\)/,
	);
	assert.match(
		page,
		/function render\(\) \{\s*const focused = focusedDraft\(\);\s*root\.replaceChildren\(\);\s*try \{\s*buildOrchestration\(root\);\s*\} finally \{\s*restoreFocus\(focused\);/,
	);
	assert.match(page, /next\.setSelectionRange\(saved\.start, saved\.end\)/);
	// Both boxes use it, keyed by what they are for.
	assert.match(page, /keepDraft\(input, `tell:\$\{selected\.id\}`\)/);
	assert.match(page, /keepDraft\(input, key\)/);
	// Sending clears the saved text; an open "Other…" box stays open.
	assert.match(page, /drafts\.delete\(`tell:\$\{selected\.id\}`\)/);
	assert.match(page, /form\.hidden = !openOthers\.has\(key\)/);
});

test("the orchestrator tells every step to limit test parallelism, since steps share one computer", () => {
	const offer = read("../extension/src/orchestrationOffer.ts");
	assert.match(offer, /a test runner starts a worker per core/);
	assert.match(offer, /pytest -n 2/);
	assert.match(
		offer,
		/never to run the repository's whole suite in more than one step at a time/,
	);
});

test("the tab shows Blocked and Partial for a step that stopped without doing its job, and the steps carry their result", () => {
	const page =
		read("../extension/media/orchestration.js") +
		read("../extension/media/orchestration-ui.mjs");
	assert.match(
		page,
		/fellShort\(item\)\)\s*return item\.result\.kind === "blocked" \? "Blocked" : "Partial"/,
	);
	assert.match(page, /"Needs"|Needs: /);
	const multi = read("../extension/src/multiChat.ts");
	assert.match(multi, /result: stepOutcome\(\s*session\.messages,/);
	const offer = read("../extension/src/orchestrationOffer.ts");
	assert.match(offer, /split a big one by what it touches/);
	assert.match(
		offer,
		/ask them all together, in one question with several parts/,
	);
	assert.match(
		offer,
		/A step that reports blocked or partial has not done its job/,
	);
});
