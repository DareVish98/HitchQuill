import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	BUNDLE_MANIFEST_FILE,
	bundleFromPlan,
	describeFilesNote,
	extractBundle,
	inspectBundle,
	mergePlans,
	planBundle,
	readBundleManifest,
} from "../src/task-bundle.js";

async function tree() {
	const dir = await mkdtemp(join(tmpdir(), "bundle-manifest-"));
	await mkdir(join(dir, "signals/digest"), { recursive: true });
	await writeFile(join(dir, "signals/digest/PROMPT.md"), "go");
	await writeFile(join(dir, "ABC123.MD"), "abc");
	await mkdir(join(dir, "skills-src/review"), { recursive: true });
	await writeFile(join(dir, "skills-src/review/SKILL.md"), "# review");
	return dir;
}

describe("the manifest", () => {
	it("records where each file came from, and is not unpacked as a file", async () => {
		const dir = await tree();
		try {
			const plan = await planBundle([
				join(dir, "signals"),
				join(dir, "ABC123.MD"),
			]);
			const packed = await bundleFromPlan(plan);
			// The manifest is not one of the files the person sees or the server counts.
			expect(packed.entries.map((entry) => entry.path)).toEqual([
				"ABC123.MD",
				"signals/digest/PROMPT.md",
			]);
			expect(
				inspectBundle(packed.data).entries.map((entry) => entry.path),
			).toEqual(["ABC123.MD", "signals/digest/PROMPT.md"]);
			const manifest = readBundleManifest(packed.data);
			expect(manifest?.files).toEqual([
				{ path: "ABC123.MD", from: join(dir, "ABC123.MD") },
				{
					path: "signals/digest/PROMPT.md",
					from: join(dir, "signals/digest/PROMPT.md"),
				},
			]);
			const out = join(dir, "pod");
			await extractBundle(packed.data, out);
			expect((await readdir(out)).sort()).toEqual(["ABC123.MD", "signals"]);
			expect(
				BUNDLE_MANIFEST_FILE in
					Object.fromEntries((await readdir(out)).map((n) => [n, 1])),
			).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("a bundle with no manifest reads as having none", () => {
		expect(readBundleManifest(Buffer.from("nope"))).toBeUndefined();
	});

	it("puts a skill's folder under skills/<name>/ beside the files", async () => {
		const dir = await tree();
		try {
			const files = await planBundle([join(dir, "ABC123.MD")]);
			const skill = await planBundle([join(dir, "skills-src/review")], {
				base: join(dir, "skills-src/review"),
			});
			const merged = mergePlans([
				{ plan: files },
				{ plan: skill, prefix: "skills/review" },
			]);
			expect(merged.files.map((file) => file.path)).toEqual([
				"ABC123.MD",
				"skills/review/SKILL.md",
			]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("the note a task gets about its files", () => {
	const manifest = {
		version: 1 as const,
		home: "/Users/x",
		files: [
			{ path: "ABC123.MD", from: "/Users/x/ABC123.MD" },
			{
				path: "signals/digest/PROMPT.md",
				from: "/Users/x/signals/digest/PROMPT.md",
			},
			{
				path: "skills/review/SKILL.md",
				from: "/Users/x/.claude/skills/review/SKILL.md",
			},
		],
	};

	it("maps each path on the person's computer to the path in the pod", () => {
		const note = describeFilesNote({ manifest, root: "/workspace" });
		expect(note).toContain("/Users/x/ABC123.MD -> /workspace/ABC123.MD");
		expect(note).toContain(
			"/Users/x/signals/digest/PROMPT.md -> /workspace/signals/digest/PROMPT.md",
		);
		expect(note).toContain('"~/" means the person\'s home folder, /Users/x.');
		expect(note).toContain(
			"A path in the instructions that is on the person's computer refers to the same file at the path listed here.",
		);
		expect(note).toContain(
			'The skill "review" is in /workspace/skills/review/',
		);
		expect(note).not.toContain("attachments");
	});

	it("with a repository the files are extras outside it", () => {
		const note = describeFilesNote({
			manifest,
			root: "/workspace/attachments",
			withRepository: true,
		});
		expect(note).toContain("Besides the repository");
		expect(note).toContain("never committed");
		expect(note).toContain("-> /workspace/attachments/ABC123.MD");
	});

	it("a long list is cut and says how many more", () => {
		const files = Array.from({ length: 130 }, (_, index) => ({
			path: `f${index}.txt`,
			from: `/Users/x/f${index}.txt`,
		}));
		const note = describeFilesNote({
			manifest: { version: 1, files },
			root: "/workspace",
		});
		expect(note).toContain("f99.txt");
		expect(note).not.toContain("/Users/x/f100.txt");
		expect(note).toContain("...and 30 more files");
	});
});
