import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const { taskOutcome } = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/cloudOutcome.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

const task = (overrides = {}) => ({
	status: "completed",
	branch: "codex/x-cloud-fix",
	workNotSaved: false,
	...overrides,
});

test("a task that changed nothing is not called done or ready to review", () => {
	// The case from the audit chat: 10 tool calls in 31 seconds, one command
	// denied, ended on the commit it started from.
	const { message, wake } = taskOutcome(
		task({
			changed: false,
			toolCalls: 10,
			approvalsDenied: 1,
			elapsedSeconds: 31,
			modelCostMicros: 180291,
			mergeRequestUrl: undefined,
		}),
		"Fix the P2 issues",
	);
	assert.equal(
		message,
		'Cloud task "Fix the P2 issues" finished without changing any files, so there is nothing to review and no merge request was opened. 1 action it tried was denied (you declined them, or nobody answered in time).',
	);
	assert.doesNotMatch(message, /ready to review|is done/);
	// The chat's model is given the facts to explain it.
	assert.match(wake, /^The cloud task you started has finished\./);
	assert.match(wake, /Tell the person the outcome in a few sentences/);
	assert.match(
		wake,
		/- It changed no files: it ended on the commit it started from\./,
	);
	assert.match(
		wake,
		/- It made 10 tool calls in 31 seconds and cost about \$0\.18\./,
	);
	assert.match(
		wake,
		/- 1 action it tried to take was denied: the person declined them, or nobody answered the request in time/,
	);
	assert.match(wake, /- Merge request: none/);
	assert.match(wake, /Do not run tools or start more work unless they ask/);
});

test("a task that changed something keeps its usual messages", () => {
	const mr = "https://gitlab.example/g/p/-/merge_requests/9";
	assert.equal(
		taskOutcome(task({ changed: true, mergeRequestUrl: mr }), "T").message,
		'Cloud task "T" is done. Its merge request is ready to review.',
	);
	// An older worker does not say: it is treated as it was.
	assert.equal(
		taskOutcome(task({ mergeRequestUrl: mr }), "T").message,
		'Cloud task "T" is done. Its merge request is ready to review.',
	);
	assert.equal(
		taskOutcome(task({ changed: true }), "T").message,
		'Cloud task "T" is done. Its work is on codex/x-cloud-fix.',
	);
	assert.match(
		taskOutcome(task({ mergeRequestError: "GitLab answered 403" }), "T")
			.message,
		/its merge request could not be opened: GitLab answered 403/,
	);
	assert.equal(
		taskOutcome(task({ status: "interrupted" }), "T").message,
		'Cloud task "T" was interrupted. The work so far is on codex/x-cloud-fix.',
	);
	assert.equal(
		taskOutcome(
			task({ status: "failed", error: "the task reached its time limit" }),
			"T",
		).message,
		'Cloud task "T" failed: the task reached its time limit',
	);
	assert.match(
		taskOutcome(task({ status: "failed", workNotSaved: true }), "T").message,
		/its work could not be saved to a branch/,
	);
	// The merge request link goes to the chat's model.
	assert.ok(
		taskOutcome(task({ mergeRequestUrl: mr }), "T").wake.includes(
			`- Merge request: ${mr}`,
		),
	);
});

test("a finished task is announced from one place, and wakes the chat that started it", () => {
	const cloud = read("../extension/src/cloudTasks.ts");
	const host = read("../extension/src/chat.ts");
	const events = read("../extension/src/cloudEvents.ts");
	assert.match(cloud, /const \{ message, wake \} = taskOutcome\(/);
	assert.match(
		cloud,
		/cloudTaskEnded\.fire\(\{ chatId, taskId: task\.id, message, wake \}\)/,
	);
	assert.match(events, /wake\?: string;/);
	// The chat writes the line, then asks its model to answer, once per task.
	assert.match(
		host,
		/this\.recordCloud\("notice", ended\.message\);[\s\S]{0,300}\.wakeSession\(\s*this\.sessionId,\s*`cloud-done-\$\{ended\.taskId\}`,\s*ended\.wake,/,
	);
	// A task the person cancelled stays quiet: no wake.
	assert.doesNotMatch(
		cloud.slice(cloud.indexOf('action.type === "cloudCancel"')),
		/wake:/,
	);
});

test("the instruction that wakes a chat when its cloud task ends is not shown as the person's message", async () => {
	const { CLOUD_WAKE_PREFIX, isCloudWake } = await import(
		"../extension/media/chat-ui.mjs"
	);
	const host = read("../extension/src/chat.ts");
	const client = read("../extension/media/chat.js");
	// The id the host wakes the chat with is the one the page hides.
	assert.equal(CLOUD_WAKE_PREFIX, "cloud-done-");
	assert.match(host, /`cloud-done-\$\{ended\.taskId\}`/);
	assert.equal(isCloudWake("cloud-done-abc123"), true);
	assert.equal(isCloudWake("a-real-message-id"), false);
	assert.equal(isCloudWake(undefined), false);
	// Hidden when it arrives live, and when the chat is reopened.
	assert.match(client, /!isCloudWake\(data\.id\)/);
	// While a run is going the wake waits in the queue; it is not listed there
	// for the person to edit or remove, and does not say "Queued steering message".
	assert.match(
		client,
		/\(data\.items \|\| \[\]\)\.filter\(\s*\(item\) => !isCloudWake\(item\.id\)/,
	);
	assert.match(
		client,
		/if \(!isCloudWake\(event\.messageId\)\)\s*setStatus\(`Queued steering message/,
	);
	assert.match(
		client,
		/data\.role === "user" && isCloudWake\(data\.id\)\) \{[^}]*\} else \{/,
	);
});

test("the /cloud prompt card sits in the chat column, not at the far edge of a wide window", () => {
	const css = read("../extension/media/chat.css");
	// align-self: flex-end on a column-wide card pushed it to the right edge of
	// the whole pane, away from the chat.
	assert.doesNotMatch(css, /\.cloud-prompt \{\s*align-self:/);
	assert.match(css, /\.message\.cloud-question,\s*\.message\.cloud-prompt \{/);
});
