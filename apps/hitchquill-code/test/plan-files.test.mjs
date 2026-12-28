import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
	compareModels,
	groupModels,
	modelGroup,
	planHeadline,
	planOutline,
	planStepCount,
	planSummary,
	renderMarkdown,
	setMarkdownImages,
	uniqueModels,
} from "../extension/media/chat-ui.mjs";

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const output = await build({
	entryPoints: [
		path.join(root, "apps/hitchquill-code/extension/src/planFiles.ts"),
	],
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
});
const {
	planFileName,
	planDocument,
	progressDocument,
	planBody,
	archivedPlanName,
	planImagePaths,
	absolutizePlanImages,
} = await import(
	`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
);

const at = new Date("2026-10-22T12:34:56.789Z");

test("plan files are named after the chat and its id", () => {
	assert.equal(
		planFileName('Fix: "login" / logout?', "abcdef1234567890"),
		"Fix- -login- - logout--abcdef12",
	);
	assert.equal(planFileName("", "abcdef1234567890"), "plan-abcdef12");
	assert.ok(planFileName("x".repeat(200), "id").length < 80);
});

test("a saved plan has a header, its body and any feedback", () => {
	const document = planDocument({
		title: "Remove the lock",
		body: "1. Stop short-circuiting\n2. Drop the message\n",
		status: "sent back",
		at,
		feedback: "Also cover the tests",
	});
	assert.equal(
		document,
		"# Remove the lock\n\n_Sent back · 2026-10-22T12:34:56.789Z_\n\n1. Stop short-circuiting\n2. Drop the message\n\n## Feedback\n\nAlso cover the tests\n",
	);
	assert.equal(
		planBody(document),
		"1. Stop short-circuiting\n2. Drop the message",
	);
	// Saving the same plan again is not a new version.
	assert.equal(
		planBody(
			planDocument({
				title: "Remove the lock",
				body: "1. Stop short-circuiting\n2. Drop the message",
				status: "approved",
				at,
			}),
		),
		planBody(document),
	);
});

test("the to-do list is saved as a checklist", () => {
	assert.equal(
		progressDocument({
			title: "Remove the lock",
			items: [
				{ text: "Read the code", status: "completed" },
				{ text: "Remove the lock", status: "in_progress" },
				{ text: "Add tests", status: "pending" },
			],
			at,
		}),
		"# Remove the lock: progress\n\n_1 of 3 done · 2026-10-22T12:34:56.789Z_\n\n- [x] Read the code\n- [~] Remove the lock _(in progress)_\n- [ ] Add tests\n",
	);
});

test("earlier versions are archived under a sortable name", () => {
	assert.equal(
		archivedPlanName("Plan-abcdef12", at),
		"Plan-abcdef12-2026-10-22T12-34-56-789Z.md",
	);
});

test("the card names the plan and counts its steps", () => {
	assert.equal(
		planHeadline("# Remove the opener lock\n\ntext"),
		"Remove the opener lock",
	);
	assert.equal(
		planHeadline("## What I found\n\n- a\n\n## Plan\n1. x"),
		"Proposed plan",
	);
	assert.equal(planHeadline(""), "Proposed plan");
	assert.equal(planHeadline(`# ${"x".repeat(200)}`).length, 90);
	assert.equal(planStepCount("Plan\n1. one\n2) two\ntext"), 2);
	assert.equal(planStepCount("Plan\n- three\n* four\ntext"), 2);
	// A section name is not the plan's name.
	assert.equal(planHeadline("## Approach\n1. x"), "Proposed plan");
	// Findings above the plan heading are not steps.
	assert.equal(
		planStepCount("## What I found\n- a\n- b\n- c\n\n## Plan\n1. one\n2. two"),
		2,
	);
});

test("the card counts numbered steps, not their sub-bullets or verification", () => {
	const plan = [
		"# Add tracing",
		"## Context",
		"Spans are dropped. Add them so a slow run can be diagnosed. More detail.",
		"## Recommended approach",
		"1. **Record spans** in `tracing.ts`: reuse `startSpan`.",
		"   - detail one",
		"   - detail two",
		"2. Wire it into `server.ts`; then flush on exit.",
		"## Verification",
		"- `yarn test`",
		"- open the trace",
	].join("\n");
	assert.equal(planStepCount(plan), 2);
	assert.deepEqual(planOutline(plan), [
		"Record spans",
		"Wire it into `server.ts`".replace(/`/g, ""),
	]);
	assert.equal(planHeadline(plan), "Add tracing");
	assert.equal(
		planSummary(plan),
		"Spans are dropped. Add them so a slow run can be diagnosed. More detail.",
	);
	assert.equal(planSummary("# T\n\nRisk: it may queue."), "");
	assert.deepEqual(
		planOutline("## Add auth\n\n1. **Build** it.\n2. **Test** it.\n\nRisk: x"),
		["Build", "Test"],
	);
	assert.ok(planSummary(`## Context\n${"Word. ".repeat(100)}`).length <= 241);
});

test("models are grouped by vendor and sorted by name, newest version first", () => {
	assert.equal(modelGroup("databricks-claude-opus-5-5"), "Claude");
	assert.equal(modelGroup("team_gpt-5_6-sol"), "OpenAI");
	assert.equal(modelGroup("databricks-gpt-oss-120b"), "Open source");
	assert.equal(modelGroup("databricks-gemini-3-5-flash"), "Google");
	assert.equal(modelGroup("databricks-gemma-3-12b"), "Open source");
	assert.equal(modelGroup("databricks-grok-4-7"), "xAI");
	assert.equal(modelGroup("databricks-qwen35-122b-a10b"), "Open source");
	assert.equal(modelGroup("something-else"), "Other");
	const ids = [
		"databricks-claude-sonnet-4-6",
		"databricks-claude-opus-4-8",
		"databricks-claude-opus-5-5",
		"databricks-claude-opus-4-10",
		"databricks-claude-haiku-5-5",
		"databricks-gpt-5-6-sol",
		"databricks-gpt-6-1-sol",
		"databricks-gpt-6-sol",
		"databricks-gpt-5-4-mini",
		"databricks-kimi-k3",
	].map((id) => ({ id }));
	const { top, groups } = groupModels([{ id: "auto" }, ...ids]);
	assert.deepEqual(
		top.map((item) => item.id),
		["auto"],
	);
	assert.deepEqual(
		groups.map((entry) => entry.group),
		["Claude", "OpenAI", "Open source"],
	);
	assert.deepEqual(
		groups[0].items.map((item) => item.id),
		[
			"databricks-claude-haiku-5-5",
			"databricks-claude-opus-5-5",
			"databricks-claude-opus-4-10",
			"databricks-claude-opus-4-8",
			"databricks-claude-sonnet-4-6",
		],
	);
	assert.deepEqual(
		groups[1].items.map((item) => item.id),
		[
			"databricks-gpt-5-4-mini",
			"databricks-gpt-6-1-sol",
			"databricks-gpt-6-sol",
			"databricks-gpt-5-6-sol",
		],
	);
	assert.equal(compareModels({ id: "a-1" }, { id: "a-1" }), 0);
});

test("one row a model when several endpoints serve it", () => {
	const items = [
		{ id: "auto" },
		{ id: "team_dev_claude-opus-5-5" },
		{ id: "general_use_claude-opus-5-5", efforts: ["low", "high"] },
		{ id: "databricks-claude-opus-5-5" },
		{ id: "general_use_claude-haiku-4-5" },
		{ id: "general_use_claude-haiku-4-5-x", efforts: ["low"] },
		{ id: "my-custom-endpoint" },
	];
	const kept = uniqueModels(items);
	assert.deepEqual(
		kept.map((item) => item.id),
		[
			"auto",
			"databricks-claude-opus-5-5",
			"general_use_claude-haiku-4-5-x",
			"my-custom-endpoint",
		],
	);
	const opus = kept.find((item) => item.id === "databricks-claude-opus-5-5");
	assert.deepEqual(opus.aliases.sort(), [
		"general_use_claude-opus-5-5",
		"team_dev_claude-opus-5-5",
	]);
	// A chat on a team's endpoint keeps it.
	const { groups } = groupModels(items, "team_dev_claude-opus-5-5");
	assert.ok(
		groups[0].items.some((item) => item.id === "team_dev_claude-opus-5-5"),
	);
	assert.equal(
		groups[0].items.filter((item) => /opus/.test(item.id)).length,
		1,
	);
});

test("a plan's local pictures are found, web and inline ones are not", () => {
	const plan =
		"![Mock](mocks/chat.png)\n![Web](https://x.test/a.png)\n![Inline](data:image/png;base64,AAAA)\n![Doc](notes.md)\n![Again](mocks/chat.png)";
	assert.deepEqual(planImagePaths(plan), ["mocks/chat.png"]);
});

test("the saved plan points its pictures at real files", () => {
	assert.equal(
		absolutizePlanImages(
			"![Mock](mocks/chat.png) and [x](y.png)",
			(path) => `file:///repo/${path}`,
		),
		"![Mock](file:///repo/mocks/chat.png) and [x](y.png)",
	);
});

test("the chat card draws a plan's pictures, and a caption when one is missing", () => {
	setMarkdownImages({ "mocks/chat.png": "data:image/png;base64,AAAA" });
	const html = renderMarkdown(
		"![Chat mock](mocks/chat.png)\n\n![Gone](nope.png)",
	);
	setMarkdownImages(undefined);
	assert.match(
		html,
		/<img class="markdown-image" src="data:image\/png;base64,AAAA" alt="Chat mock"/,
	);
	assert.match(html, /<em>Gone<\/em>/);
	assert.doesNotMatch(renderMarkdown("![Chat mock](mocks/chat.png)"), /<img/);
});
