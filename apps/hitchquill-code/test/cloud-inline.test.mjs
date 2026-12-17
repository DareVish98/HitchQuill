import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..", "extension");
const chat = readFileSync(join(root, "src", "chat.ts"), "utf8");
const tasks = readFileSync(join(root, "src", "cloudTasks.ts"), "utf8");
const webview = readFileSync(join(root, "media", "chat.js"), "utf8");
const css = readFileSync(join(root, "media", "chat.css"), "utf8");

test("what a cloud start asks is asked in the chat, and a close gives the question up", () => {
	assert.match(chat, /type: "cloudStartChoice"/);
	assert.match(chat, /options: baseChoices\(base\)/);
	assert.match(chat, /message\.type === "cloudStartChoice"/);
	// A question still waiting when the chat closes is answered with nothing.
	assert.match(chat, /this\.disposed = true;[\s\S]{0,200}resolve\(undefined\)/);
	assert.match(webview, /data\.type === "cloudStartChoice"/);
	assert.match(webview, /className = "t-btn cloud-question-cancel"/);
});

test("a start shows a spinner line with what it is doing, and clears it when done", () => {
	for (const stage of [
		"Checking the task options",
		"Waiting for the Databricks sign-in in your browser",
		"Pushing your work to GitLab",
	])
		assert.ok(tasks.includes(`progress("${stage}")`), stage);
	assert.match(tasks, /Updating this branch from \$\{info\.defaultBranch\}/);
	assert.match(webview, /data\.type === "cloudStartProgress"/);
	assert.match(
		css,
		/\.cloud-progress-dot[\s\S]{0,300}animation: cloud-progress-spin/,
	);
	assert.match(css, /prefers-reduced-motion[\s\S]{0,120}cloud-progress-dot/);
	// Cleared once the result is in, whatever it was.
	assert.match(
		chat,
		/progress\(""\);\s*if \(!result \|\| \(!result\.ok && result\.cancelled\)\)/,
	);
});

test("conflicts offer to resolve them, to start from the branch as it is, or from main", () => {
	assert.match(tasks, /error instanceof RebaseConflictError/);
	assert.match(tasks, /conflict: \{ files: error\.files, onto: error\.onto \}/);
	assert.match(chat, /type: "cloudStartConflict"/);
	for (const label of [
		"Have HitchQuill resolve them",
		"Start from this branch as it is",
		"Start from main (a fresh branch)",
	])
		assert.ok(webview.includes(label), label);
	// "as it is" and "main" start again with that choice, without a second /cloud line.
	assert.match(
		chat,
		/action === "branch" \|\| action === "main"\) \{\s*await this\.startCloudTask\(conflict\.objective, \{\s*echo: false,\s*base: action,/,
	);
	// "Resolve" asks the chat's model, repeating the task it will offer again.
	assert.match(chat, /await this\.sendText\(cloudConflictPrompt\(conflict\)\)/);
	assert.match(chat, /call propose_cloud_task with the task below/);
	assert.match(chat, /Do not push anything\./);
});

test("the /cloud prompt is a card: flags as chips, a summary, the full text folded and rendered", () => {
	assert.match(webview, /function addCloudPrompt/);
	assert.match(webview, /\(budget\|model\)/);
	assert.match(webview, /toggle\.textContent = "Show full prompt"/);
	assert.match(webview, /full\.innerHTML = renderMarkdown\(body\)/);
	assert.match(
		webview,
		/addCloudPrompt\(String\(data\.text\), \{ id: data\.id \}\)/,
	);
});

const review = readFileSync(join(root, "media", "review.js"), "utf8");
const events = readFileSync(join(root, "src", "cloudEvents.ts"), "utf8");

test("a task waiting for approval asks the person in the chat, the notification and Review, once", () => {
	// The task is told this app can answer, so the pod waits instead of refusing.
	assert.match(tasks, /liveApprovals: true,/);
	// Asked once per request; a request that is gone settles the card that asked.
	assert.match(tasks, /private announceApprovals\(\): void/);
	assert.match(
		tasks,
		/this\.asking\.get\(taskId\) === wanted\.requestId\) continue/,
	);
	assert.match(tasks, /cloudApprovalSettled\.fire\(\{ taskId, requestId \}\)/);
	assert.match(events, /export const cloudApprovalAsked/);
	assert.match(events, /export const cloudApprovalSettled/);
	// Three places to answer it, all through the one service call.
	assert.match(tasks, /"Approve",\s*"Deny",\s*"Show in Review"/);
	assert.match(tasks, /case "cloudApprove":/);
	assert.match(tasks, /"hitchquill\.cloudTask\.answerApproval"/);
	assert.match(review, /type: "cloudApprove"/);
	assert.match(review, /Waiting for your approval/);
	assert.match(chat, /message\.type === "cloudApprovalAnswer"/);
	assert.match(webview, /data\.type === "cloudApprovalCard"/);
	assert.match(webview, /data\.type === "cloudApprovalSettled"/);
	// The card has no Cancel (leaving it unanswered is the choice), and "always"
	// shows what it would allow.
	assert.match(webview, /cancel: false,/);
	assert.match(webview, /label: "Always allow"/);
	// What was decided is in the chat's transcript.
	assert.match(chat, /You approved, and allowed it for the rest of the task/);
});
