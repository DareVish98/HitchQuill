import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

const { isCloudEntry } = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		"require",
		transformSync(read("../extension/src/cloudRecord.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports, require);
	return module.exports;
})();

test("a chat's cloud lines are told from its other local lines, flagged or by what they say", () => {
	// Flagged: written since lines carry it.
	assert.equal(
		isCloudEntry({ role: "notice", text: "anything", cloud: true }),
		true,
	);
	// Written before the flag existed: what the person typed, and what HitchQuill said.
	assert.equal(
		isCloudEntry({
			role: "user",
			text: "/cloud Fix the P2 issues. Create a branch off the current branch",
		}),
		true,
	);
	assert.equal(isCloudEntry({ role: "user", text: "/cloud" }), true);
	assert.equal(
		isCloudEntry({
			role: "notice",
			text: "Cloud task started: it runs in the cloud, keeps going when your computer is off.",
		}),
		true,
	);
	assert.equal(
		isCloudEntry({
			role: "notice",
			text: 'Cloud task "Fix the P2 issues" was cancelled.',
		}),
		true,
	);
	assert.equal(
		isCloudEntry({
			role: "notice",
			text: "Started a cloud task for the plan (spend limit $10).",
		}),
		true,
	);
	// Everything else in the local record is not replayed from here: the
	// daemon's session already has it, and replaying it would show it twice.
	assert.equal(
		isCloudEntry({ role: "user", text: "Please look at /cloud" }),
		false,
	);
	assert.equal(isCloudEntry({ role: "user", text: "/cloudy day" }), false);
	assert.equal(
		isCloudEntry({ role: "assistant", text: "Cloud task started" }),
		false,
	);
	assert.equal(
		isCloudEntry({ role: "notice", text: "Compacted earlier turns" }),
		false,
	);
	assert.equal(
		isCloudEntry({
			role: "error",
			text: "Cloud task failed",
			cloud: undefined,
		}),
		false,
	);
});

test("a reopened chat puts its cloud lines back, and cancelling one is recorded", () => {
	const host = read("../extension/src/chat.ts");
	const cloud = read("../extension/src/cloudTasks.ts");
	const store = read("../extension/src/draftStore.ts");
	// Written with the flag, so they can be found again.
	assert.match(
		host,
		/createdAt: new Date\(\)\.toISOString\(\),\s*cloud: true,[\s\S]{0,80}\}\);\s*void this\.persistDraft\(\);\s*this\.post\(\{ type: "cloudEcho"/,
	);
	assert.match(store, /cloud\?: boolean;/);
	// Replayed in time order with the daemon's own messages when the session opens.
	assert.match(
		host,
		/for \(const item of this\.draft\.history\) \{\s*if \(!isCloudEntry\(item\)\) continue;[\s\S]{0,360}timeline\.push\(\{[\s\S]{0,260}type: "cloudEcho"/,
	);
	assert.match(
		host,
		/timeline\.sort\(\(a, b\) => a\.timestamp - b\.timestamp\)/,
	);
	// A task the person cancels is said in the chat that started it.
	assert.match(
		cloud,
		/await agent\.cancelCloudTask\(task\.id\);[\s\S]{0,420}cloudTaskEnded\.fire\(\{[\s\S]{0,200}was cancelled\.\$\{branchOf\(task\) \? ` Anything it had saved is on/,
	);
});
