import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const chat = read("../extension/media/chat.js");
const host = read("../extension/src/chat.ts");

test("a plan card offers Run in the cloud, for developers only, with the options behind the click", () => {
	// Nothing about it for the business edition.
	assert.match(
		chat,
		/const cloudPanel = BUSINESS \? undefined : buildPlanCloudPanel\(event\)/,
	);
	// The click shows the options and asks the host what the task would start from.
	assert.match(
		chat,
		/"Run in the cloud", \(\) => \{\s*view = "cloud";\s*showActions\(\);\s*cloudPanel\.requestBase\(\);/,
	);
	// Defaults: a $10 limit, and "this chat's model" unless another is picked.
	assert.match(chat, /const DEFAULT_CLOUD_BUDGET_USD = 10;/);
	assert.match(chat, /budget\.value = String\(DEFAULT_CLOUD_BUDGET_USD\)/);
	assert.match(chat, /same\.textContent = "This chat's model"/);
	// Only Start sends the plan, and a limit that is not a number is refused first.
	const start = chat.indexOf('"Start cloud task"');
	const body = chat.slice(start, chat.indexOf('button("Cancel"', start));
	assert.match(body, /spendBudgetUsd\(\);\s*if \(spend === undefined\)/);
	assert.equal(body.split("vscode.postMessage(").length - 1, 1);
	assert.match(body, /type: "planCloud"/);
	assert.match(chat, /value >= 1 && value <= 10000/);
});

test("the host starts the plan as a cloud task and hands the plan over, or leaves it pending", () => {
	const at = host.indexOf("private async cloudPlan(");
	const body = host.slice(at, host.indexOf("private async decidePlan("));
	// The limit is bounded and defaults to $10; the model name has no spaces.
	assert.match(host, /const DEFAULT_PLAN_CLOUD_BUDGET_USD = 10;/);
	assert.match(body, /asked >= 1 && asked <= 10_000/);
	assert.match(body, /\\S\{1,200\}/);
	// Flags first, then the plan: they only count at the start of what follows /cloud.
	assert.match(
		body,
		/`--budget \$\{budget\}`,\s*model \? `--model \$\{model\}` : "",\s*`Carry out this plan:/,
	);
	// Not echoed as a huge "/cloud …" message from the person.
	assert.match(body, /\{ echo: false \}/);
	// A task that did not start leaves the plan pending with its buttons back.
	assert.match(body, /if \(!started\) return failed\(\)/);
	assert.match(body, /type: "planDecisionFailed"/);
	// Started: the model is told, and the page settles the card.
	assert.match(body, /type: "planCloudStarted"/);
	assert.match(body, /feedback: PLAN_HANDED_TO_CLOUD/);
	assert.match(
		host,
		/it is running on a remote machine and keeps going without this chat/,
	);
	assert.match(chat, /Running in the cloud · follow it in Review → Cloud/);
});

test("starting a cloud task says whether it started", () => {
	assert.match(
		host,
		/private async startCloudTask\([\s\S]{0,200}\): Promise<boolean>/,
	);
	assert.match(
		host,
		/await vscode\.commands\.executeCommand\("hitchquill\.cloudTask\.show"\);\s*return true;/,
	);
});

test("a plan that reaches into other repositories offers one cloud task per repository, not one for all", () => {
	// The single "Run in the cloud" is replaced, and the click hands the model
	// the daemon's instruction to propose one task per repository.
	assert.match(chat, /cloudPanel && event\.repositories\?\.length/);
	assert.match(
		chat,
		/"Split into cloud tasks", \(\) =>\s*decide\("reject", \{ feedback: event\.splitInstruction/,
	);
});

test("a cloud task card names its repository, starts from that folder, and flags one it cannot reach", () => {
	assert.match(chat, /Repository: \$\{event\.repository\}/);
	assert.match(
		chat,
		/\.\.\.\(event\.repository \? \{ repository: event\.repository \} : \{\}\)/,
	);
	assert.match(chat, /if \(event\.unreachable\)/);
	assert.match(chat, /"Copy brief to run locally"/);
	assert.match(
		host,
		/\.\.\.\(options\.folder \? \{ folder: options\.folder \} : \{\}\)/,
	);
	assert.match(host, /\{ folder: message\.repository \}/);
});
