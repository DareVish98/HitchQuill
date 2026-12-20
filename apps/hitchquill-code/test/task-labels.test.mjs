import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { stepFromRequest, stepLabel } from "../extension/src/taskLabels.ts";

const label = (request, business) =>
	stepLabel(stepFromRequest(request), business);

test("task steps are named in words, never by the tool's name", () => {
	assert.equal(
		label({ tool: "readFile", path: "docs/README.md" }),
		"Read docs/README.md",
	);
	assert.equal(
		label({ tool: "run", command: "npm", args: ["test"] }),
		"Ran npm",
	);
	assert.equal(
		label({ tool: "run", command: "npm", description: "Run the tests" }),
		"Run the tests",
	);
	assert.equal(
		label({ tool: "editBatch", edits: [{ path: "src/a.ts" }] }),
		"Edited src/a.ts",
	);
	assert.equal(
		label({ tool: "mcpTool", serverId: "catalog-jira", name: "search" }),
		"jira · search",
	);
	assert.equal(label({ tool: "grepSearch" }), "Searched files");
	assert.equal(label({ tool: "someNewTool" }), "Some new tool");
	assert.equal(stepLabel({ kind: "result" }), "Step finished");
	assert.equal(
		stepLabel({ kind: "approval", effect: "write" }),
		"Asked to change files",
	);
});

test("a business user sees what happened, without paths or commands", () => {
	assert.equal(
		label({ tool: "readFile", path: "docs/README.md" }, true),
		"Read README.md",
	);
	assert.equal(
		label({ tool: "run", command: "npm" }, true),
		"Ran a step on your computer",
	);
	assert.equal(
		label({ tool: "mcpTool", serverId: "catalog-slack" }, true),
		"Used slack",
	);
	assert.equal(label({ tool: "someNewTool" }, true), "Worked on your request");
	assert.equal(stepLabel({ kind: "result" }, true), "Finished a step");
	assert.equal(
		stepLabel({ kind: "approval", effect: "execute" }, true),
		"Asked before running a step",
	);
});

test("the task tree keeps each step and the Activity page names it for the view", () => {
	const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
	const tasks = read("../extension/src/tasks.ts");
	assert.doesNotMatch(tasks, /label = event\.request\.tool;/);
	assert.doesNotMatch(tasks, /"Tool result"/);
	assert.match(tasks, /export function labelTasks\(/);
	assert.match(
		read("../extension/src/library.ts"),
		/labelTasks\(\s*deps\.tasks\.list\(\),\s*deps\.edition\?\.effective\(\) === "business",?\s*\)/,
	);
});
