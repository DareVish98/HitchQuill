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
const { prepareTaskFiles, pathsNamed, missingPaths, skillsNamed } =
	module.exports;

async function tree() {
	const dir = await mkdtemp(join(tmpdir(), "task-paths-"));
	await mkdir(join(dir, "digest"), { recursive: true });
	await writeFile(join(dir, "digest/PROMPT.md"), "do it");
	return dir;
}

/** A fake of the editor's questions, recording what it was asked. */
function ui(answers = {}) {
	const asked = { reviews: [] };
	const queue = [...(answers.confirm ?? ["send"])];
	const picks = [...(answers.pick ?? [])];
	return {
		asked,
		ui: {
			ask: async () => answers.ask ?? "choose",
			pick: async () => picks.shift(),
			confirm: async (review) => {
				asked.reviews.push(review);
				return queue.shift() ?? "cancel";
			},
			refuse: async () => false,
		},
	};
}

test("paths the instructions name are found, with ~/ resolved on this computer", () => {
	assert.deepEqual(
		pathsNamed(
			'Go through /Users/x/ABC123.MD, then follow "~/signals/digest/PROMPT.md". See https://a.b/c/d and ./local.md.',
			"/Users/x",
		),
		["/Users/x/ABC123.MD", "/Users/x/signals/digest/PROMPT.md"],
	);
	assert.deepEqual(pathsNamed("nothing to see", "/Users/x"), []);
});

test("the review warns about a named file that is not among the chosen ones, and offers to add it", async () => {
	const dir = await tree();
	try {
		await writeFile(join(dir, "ABC123.MD"), "abc");
		const fake = ui({
			pick: [[join(dir, "digest")]],
			confirm: [{ add: join(dir, "ABC123.MD") }, "send"],
		});
		const result = await prepareTaskFiles({
			ui: fake.ui,
			prompt:
				"Go through ~/ABC123.MD and ~/missing/NOPE.MD, then follow the instructions",
			home: dir,
			skillFolders: [],
		});
		const [first, second] = fake.asked.reviews;
		// Both are named, neither is among the files; only one exists here.
		assert.match(
			first.detail,
			/The instructions name ~\/ABC123\.MD, which is not among the files you chose\./,
		);
		assert.match(
			first.detail,
			/~\/missing\/NOPE\.MD, which is not among the files you chose \(and it is not on this computer\)/,
		);
		assert.equal(first.add.path, join(dir, "ABC123.MD"));
		// One click adds it; the second list no longer warns about it.
		assert.doesNotMatch(second.detail, /name ~\/ABC123\.MD/);
		assert.equal(result.ok, true);
		assert.ok(
			result.packed.entries.some((entry) => entry.path.endsWith("ABC123.MD")),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a file that is chosen is not warned about", async () => {
	const dir = await tree();
	try {
		const plan = await taskBundleModule.planBundle([join(dir, "digest")]);
		assert.deepEqual(
			await missingPaths("Follow ~/digest/PROMPT.md", plan, dir),
			[],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a skill the instructions name is offered, and included under skills/<name>/ on a yes", async () => {
	const dir = await tree();
	try {
		const skills = join(dir, "skills");
		await mkdir(join(skills, "review"), { recursive: true });
		await writeFile(join(skills, "review/SKILL.md"), "# review");
		await writeFile(join(skills, "review/checklist.md"), "- a");
		const named = (text) =>
			skillsNamed(text, [skills]).then((found) =>
				found.map((skill) => skill.name),
			);
		assert.deepEqual(await named("run /review on it"), ["review"]);
		assert.deepEqual(await named("use skill review please"), ["review"]);
		assert.deepEqual(await named("the review skill"), ["review"]);
		// A /path is not a skill, and a skill that is not here is not offered.
		assert.deepEqual(await named("see /usr/bin and /nope"), []);
		const fake = ui({
			pick: [[join(dir, "digest")]],
			confirm: [{ skill: "review" }, "send"],
		});
		const result = await prepareTaskFiles({
			ui: fake.ui,
			prompt: "/review the digest",
			home: dir,
			skillFolders: [skills],
		});
		assert.equal(fake.asked.reviews[0].skill.name, "review");
		assert.equal(fake.asked.reviews[1].skill, undefined);
		assert.match(fake.asked.reviews[1].detail, /Skills included: review/);
		assert.equal(result.ok, true);
		assert.deepEqual(result.skills, ["review"]);
		const paths = result.packed.entries.map((entry) => entry.path);
		assert.ok(paths.includes("skills/review/SKILL.md"));
		assert.ok(paths.includes("skills/review/checklist.md"));
		// Its original path is in the manifest, for the task's path table.
		const manifest = taskBundleModule.readBundleManifest(result.packed.data);
		assert.equal(
			manifest.files.find((file) => file.path === "skills/review/SKILL.md")
				.from,
			join(skills, "review/SKILL.md"),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
