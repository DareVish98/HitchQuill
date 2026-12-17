import { execFile } from "node:child_process";
import { mkdir, mkdtemp, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
	addSuggestions,
	claimSession,
	readLearnedMemory,
	releaseClaim,
	updateLearnedMemory,
	withFileLock,
} from "../src/learned-memory.js";

const run = promisify(execFile);
const source = fileURLToPath(
	new URL("../src/learned-memory.ts", import.meta.url),
);

async function scratch() {
	const directory = await mkdtemp(join(tmpdir(), "learned-lock-"));
	return join(directory, "learned-memory.json");
}

const WORDS = [
	"alpha",
	"bravo",
	"charlie",
	"delta",
	"echo",
	"foxtrot",
	"golf",
	"hotel",
	"india",
	"juliet",
	"kilo",
	"lima",
	"mike",
	"november",
	"oscar",
	"papa",
];

function suggestion(label: string) {
	return [
		{
			text: `Prefer ${label} style for naming things`,
			scope: "personal" as const,
		},
	];
}

describe("learned memory: many writers", () => {
	it("keeps every change when many happen at once in one process", async () => {
		const path = await scratch();
		await Promise.all(
			Array.from({ length: 16 }, (_, index) =>
				updateLearnedMemory((file) => {
					addSuggestions(file, suggestion(WORDS[index] ?? "x"), {
						sessionId: `s${index}`,
					});
				}, path),
			),
		);
		expect((await readLearnedMemory(path)).entries).toHaveLength(16);
	});

	it("keeps every change when separate processes write at once", async () => {
		const path = await scratch();
		const script = `
			import { addSuggestions, updateLearnedMemory } from ${JSON.stringify(source)};
			const [path, label] = process.argv.slice(1);
			for (let i = 0; i < 3; i++)
				await updateLearnedMemory((file) => {
					addSuggestions(file, [{ text: "Prefer " + label + i + " style for naming things", scope: "personal" }], { sessionId: label });
				}, path);
		`;
		const children = WORDS.slice(0, 6).map((label) =>
			run(process.execPath, [
				"--experimental-strip-types",
				"--no-warnings",
				"--input-type=module",
				"-e",
				script,
				path,
				label,
			]),
		);
		await Promise.all(children);
		expect((await readLearnedMemory(path)).entries).toHaveLength(18);
	}, 60_000);

	it("never runs two locked sections at the same time", async () => {
		const path = await scratch();
		let inside = 0;
		let overlap = false;
		await Promise.all(
			Array.from({ length: 8 }, () =>
				withFileLock(path, async () => {
					inside++;
					if (inside > 1) overlap = true;
					await new Promise((done) => setTimeout(done, 5));
					inside--;
				}),
			),
		);
		expect(overlap).toBe(false);
	});

	it("keeps working after a failed change, and releases the lock", async () => {
		const path = await scratch();
		await expect(
			updateLearnedMemory(() => {
				throw new Error("boom");
			}, path),
		).rejects.toThrow("boom");
		await updateLearnedMemory((file) => {
			file.enabled = true;
		}, path);
		expect((await readLearnedMemory(path)).enabled).toBe(true);
	});

	it("takes over a lock left behind by a process that died", async () => {
		const path = await scratch();
		const lock = `${path}.lock`;
		await mkdir(lock);
		const old = new Date(Date.now() - 60_000);
		await utimes(lock, old, old);
		await updateLearnedMemory((file) => {
			file.enabled = true;
		}, path);
		expect((await readLearnedMemory(path)).enabled).toBe(true);
	});

	it("lets only one of many claim the same chat, and gives a claim back", async () => {
		const path = await scratch();
		await updateLearnedMemory((file) => {
			file.enabled = true;
		}, path);
		const results = await Promise.all(
			Array.from({ length: 10 }, () => claimSession("chat", "t1", path)),
		);
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await claimSession("chat", "t1", path)).toBe(false);
		await releaseClaim("chat", "t1", path);
		expect(await claimSession("chat", "t1", path)).toBe(true);
		// The chat changed since: it is read again.
		expect(await claimSession("chat", "t2", path)).toBe(true);
	});

	it("does not claim while learning is off", async () => {
		const path = await scratch();
		expect(await claimSession("chat", "t1", path)).toBe(false);
	});
});
