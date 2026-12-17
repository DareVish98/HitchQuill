import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "esbuild";
import { taskBundleModule } from "./task-bundle-module.mjs";

const require = createRequire(import.meta.url);
const module = { exports: {} };
new Function(
	"require",
	"module",
	"exports",
	transformSync(
		await readFile(
			new URL("../extension/src/taskFiles.ts", import.meta.url),
			"utf8",
		),
		{ loader: "ts", format: "cjs", target: "node20" },
	).code,
)(
	(name) =>
		name === "@hitchquill/core/task-bundle" ? taskBundleModule : require(name),
	module,
	module.exports,
);
const { prepareTaskFiles, describePlan, summarizeChoice } = module.exports;

async function tree() {
	const dir = await mkdtemp(join(tmpdir(), "task-files-"));
	await mkdir(join(dir, "digest/node_modules"), { recursive: true });
	await writeFile(join(dir, "digest/PROMPT.md"), "do it");
	await writeFile(join(dir, "digest/run_sql.py"), "print(1)");
	await writeFile(join(dir, "digest/.env"), "TOKEN=abc");
	await writeFile(join(dir, "digest/node_modules/x.js"), "x");
	await writeFile(join(dir, "other.txt"), "other");
	return dir;
}

/** A fake of the editor's questions, recording what it was asked. */
function ui(answers = {}) {
	const asked = { picks: [], reviews: [], refusals: [] };
	const queue = [...(answers.confirm ?? ["send"])];
	const picks = [...(answers.pick ?? [])];
	return {
		asked,
		ui: {
			pick: async (startAt) => {
				asked.picks.push(startAt);
				return picks.shift();
			},
			confirm: async (review) => {
				asked.reviews.push(review);
				return queue.shift() ?? "cancel";
			},
			refuse: async (message) => {
				asked.refusals.push(message);
				return answers.refuse ?? false;
			},
		},
	};
}

test("the person sees what goes and what stays before anything is read", async () => {
	const dir = await tree();
	try {
		const fake = ui({ pick: [[join(dir, "digest")]] });
		const result = await prepareTaskFiles({ ui: fake.ui, startAt: dir });
		assert.equal(result.ok, true);
		assert.deepEqual(fake.asked.picks, [dir]);
		const [review] = fake.asked.reviews;
		assert.match(review.message, /Send 2 files \(.+\) to HitchQuill's server/);
		// What is sent is named, and what is left out says why.
		assert.match(review.detail, /digest\/PROMPT\.md/);
		assert.match(review.detail, /digest\/run_sql\.py/);
		assert.match(review.detail, /secret: digest\/\.env/);
		assert.match(
			review.detail,
			/dependencies or build output: digest\/node_modules/,
		);
		assert.doesNotMatch(review.detail, /TOKEN=abc/);
		assert.equal(review.send, "Send and start");
		// A bundle of exactly those two files was made, and remembered.
		assert.deepEqual(
			result.packed.entries.map((entry) => entry.path),
			["digest/PROMPT.md", "digest/run_sql.py"],
		);
		assert.deepEqual(result.paths, [join(dir, "digest")]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("saying no sends nothing, and says so", async () => {
	const dir = await tree();
	try {
		const fake = ui({ pick: [[join(dir, "digest")]], confirm: ["cancel"] });
		const result = await prepareTaskFiles({ ui: fake.ui });
		assert.equal(result.ok, false);
		assert.equal(result.cancelled, true);
		assert.match(result.message, /Nothing was sent/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a different choice can be made after seeing the list", async () => {
	const dir = await tree();
	try {
		const fake = ui({
			pick: [[join(dir, "digest")], [join(dir, "other.txt")]],
			confirm: ["choose", "send"],
		});
		const result = await prepareTaskFiles({ ui: fake.ui });
		assert.equal(result.ok, true);
		assert.deepEqual(
			result.packed.entries.map((entry) => entry.path),
			["other.txt"],
		);
		assert.equal(fake.asked.reviews.length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("last time's choice is shown again, not asked for", async () => {
	const dir = await tree();
	try {
		const fake = ui();
		const result = await prepareTaskFiles({
			ui: fake.ui,
			remembered: [join(dir, "digest")],
		});
		assert.equal(result.ok, true);
		assert.deepEqual(fake.asked.picks, []);
		assert.equal(fake.asked.reviews.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a choice that cannot be sent is refused in plain words, and can be chosen again", async () => {
	const dir = await tree();
	try {
		const fake = ui({
			// The first choice is only a secret: nothing could be sent.
			pick: [[join(dir, "digest/.env")], [join(dir, "digest/PROMPT.md")]],
			refuse: true,
			confirm: ["send"],
		});
		const result = await prepareTaskFiles({ ui: fake.ui });
		assert.match(fake.asked.refusals[0], /None of the chosen files/);
		assert.equal(result.ok, true);
		assert.deepEqual(
			result.packed.entries.map((entry) => entry.path),
			["PROMPT.md"],
		);
		// Giving up ends it with the reason.
		const quit = ui({ pick: [[join(dir, "digest/.env")]], refuse: false });
		const stopped = await prepareTaskFiles({ ui: quit.ui });
		assert.equal(stopped.ok, false);
		assert.match(stopped.message, /None of the chosen files/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a huge folder is refused, so a home folder is never uploaded whole", async () => {
	const dir = await tree();
	try {
		const fake = ui({ pick: [[dir]], refuse: false });
		const result = await prepareTaskFiles({ ui: fake.ui, maxVisited: 3 });
		assert.equal(result.ok, false);
		assert.match(result.message, /more than 20000 files/);
		assert.equal(fake.asked.reviews.length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the form's one line says how much and what is left out", async () => {
	const dir = await tree();
	try {
		const summary = await summarizeChoice([join(dir, "digest")]);
		assert.match(summary.text, /^2 files, .+; 2 left out/);
		assert.equal(summary.problem, undefined);
		const none = await summarizeChoice([join(dir, "digest/.env")]);
		assert.match(none.problem, /None of the chosen files/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the dialog lists at most a few dozen names and says how many more", () => {
	const files = Array.from({ length: 40 }, (_, index) => ({
		path: `f${index}.txt`,
		absolute: `/x/f${index}.txt`,
		size: 10,
		mode: 0o644,
	}));
	const review = describePlan(
		{ base: "/x", files, totalBytes: 400, left: [], truncated: false },
		"scheduled task",
	);
	assert.match(review.message, /Send 40 files \(400 B\).* scheduled task/);
	assert.match(review.detail, /…and 15 more files/);
	assert.doesNotMatch(review.detail, /f39\.txt/);
});
