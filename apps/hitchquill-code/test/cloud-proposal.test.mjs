import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const chat = read("../extension/media/chat.js");
const host = read("../extension/src/chat.ts");

test("a cloud task suggestion is a card; nothing starts until Start is pressed", () => {
	assert.match(
		chat,
		/event\.type === "cloud_task_proposal"[\s\S]{0,200}cloudTaskProposal\(event, runId\)/,
	);
	const start = chat.indexOf("function cloudTaskProposal(");
	const card = chat.slice(start, chat.indexOf("function settlePlanProposal("));
	// Developer feature, like /cloud.
	assert.match(
		card,
		/if \(BUSINESS \|\| cloudProposalCards\.has\(key\)\) return;/,
	);
	// The limit the person is agreeing to is on the card, and the click is the
	// only thing that posts anything to the host.
	assert.match(card, /Spend limit/);
	assert.match(card, /Nothing starts until you press Start/);
	assert.equal(card.split("vscode.postMessage(").length - 1, 1);
	assert.match(card, /type: "startCloudProposal"/);
	assert.match(card, /"Not now"/);
});

test("Start takes the /cloud path with the shown limit and model first", () => {
	const at = host.indexOf('message.type === "startCloudProposal"');
	assert.ok(at > 0);
	const branch = host.slice(
		at,
		host.indexOf('message.type === "openCloudTasks"'),
	);
	assert.match(branch, /await this\.startCloudTask\(/);
	assert.match(branch, /--budget \$\{budget\}/);
	assert.match(branch, /--model \$\{model\}/);
	// A budget is bounded and a model name has no spaces.
	assert.match(branch, /budget <= 10_000/);
	assert.match(branch, /\\S\{1,200\}/);
	// Flags only count at the start, so an objective that begins with one is kept clear.
	assert.match(branch, /objective\.startsWith\("--"\)/);
});

test("thinking folds away while a run waits for the person", () => {
	assert.match(chat, /function foldThinkingWhileWaiting\(turn\)/);
	// An approval, a question and a plan each start the wait.
	assert.equal(chat.split("foldThinkingWhileWaiting(turn);").length - 1, 3);
	// Live thinking is muted, so it is not mistaken for the answer.
	const css = read("../extension/media/chat.css");
	assert.match(
		css,
		/\.worklog\[data-live="true"\] \.reasoning-card \.card-body \{[^}]*color: var\(--t-muted\)/,
	);
});

test("the cloud task banner is one line, with the rest behind Details", () => {
	const cloud = read("../extension/src/cloudTasks.ts");
	// The facts stay, one per entry, and the target of the merge request is known.
	assert.match(cloud, /details: notes as string\[\]/);
	assert.match(cloud, /\.\.\.\(mergeTarget \? \{ mergeTarget \} : \{\}\)/);
	// The banner says what matters and puts the rest in a list.
	const at = host.indexOf(
		"Cloud task started. It keeps going when your computer is off",
	);
	const banner = host.slice(
		at,
		host.indexOf(
			'await vscode.commands.executeCommand("hitchquill.cloudTask.show")',
		),
	);
	assert.match(
		banner,
		/opens a merge request into \$\{result\.mergeTarget\} when it finishes/,
	);
	assert.match(banner, /details: \[/);
	// The page folds the list under a summary.
	assert.match(
		chat,
		/function setBanner\(text, kind = "warning", action, details\)/,
	);
	assert.match(chat, /summary\.textContent = "Details"/);
	assert.match(
		chat,
		/setBanner\(data\.text, data\.kind, data\.action, data\.details\)/,
	);
});

test("a cloud task starts from the chat's own worktree, not the main checkout", () => {
	assert.match(
		host,
		/private cloudTaskFolder\(\)[^{]*\{\s*return this\.draft\.activeWorktreeRoot \?\? this\.daemon\.workspaceRoot;/,
	);
	// Both the card's base line and Start use it.
	assert.match(
		host,
		/"hitchquill\.cloudTask\.describeBase",\s*this\.cloudTaskFolder\(\)/,
	);
	assert.match(host, /folder: this\.cloudTaskFolder\(\),/);
	assert.doesNotMatch(host, /folder: this\.daemon\.workspaceRoot,/);
});
