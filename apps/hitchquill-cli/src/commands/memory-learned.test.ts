import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addSuggestions,
	learnedMemoryPath,
	readLearnedMemory,
	renderActiveLearned,
	setLearningBlocked,
	updateLearnedMemory,
} from "@hitchquill/core/learned-memory";
import { describe, expect, it } from "vitest";
import type { CommandIo } from "./io.js";
import { memoryCommand } from "./memory.js";

async function makeIo() {
	const home = await mkdtemp(join(tmpdir(), "hitchquill-learned-"));
	const workspace = join(home, "repo");
	await mkdir(workspace);
	const emitted: Array<{ value: unknown; text?: string }> = [];
	const io: CommandIo = {
		json: false,
		flags: {},
		workspace,
		emit: (value, text) => emitted.push({ value, text }),
		env: { HITCHQUILL_STATE_HOME: home },
	};
	return { io, home, emitted };
}

describe("hqai memory: learned suggestions", () => {
	it("is off by default and listing says so", async () => {
		const { io, emitted } = await makeIo();
		await memoryCommand(["suggestions"], io);
		expect(emitted.at(-1)?.text).toMatch(/Learning is off/);
	});

	it("turns learning on and off", async () => {
		const { io } = await makeIo();
		await memoryCommand(["learning", "on"], io);
		expect((await readLearnedMemory(learnedMemoryPath(io.env))).enabled).toBe(
			true,
		);
		await memoryCommand(["learning", "off"], io);
		expect((await readLearnedMemory(learnedMemoryPath(io.env))).enabled).toBe(
			false,
		);
	});

	it("will not turn learning on while the organisation has it blocked", async () => {
		const { io } = await makeIo();
		const path = learnedMemoryPath(io.env);
		await setLearningBlocked(true, path);
		await expect(memoryCommand(["learning", "on"], io)).rejects.toThrow(
			/organisation/,
		);
		expect((await readLearnedMemory(path)).enabled).toBe(false);
	});

	it("accepts, dismisses, promotes and forgets", async () => {
		const { io, home } = await makeIo();
		const path = learnedMemoryPath(io.env);
		const ids = await updateLearnedMemory((file) => {
			file.enabled = true;
			return addSuggestions(
				file,
				[
					{ text: "Keep merge request descriptions short", scope: "personal" },
					{ text: "Never post progress updates on Jira", scope: "personal" },
					{ text: "Prefer concise answers without recaps", scope: "personal" },
				],
				{ sessionId: "s1", workspace: io.workspace },
			).map((entry) => entry.id);
		}, path);

		await memoryCommand(["accept", ids[0] ?? ""], io);
		expect(
			renderActiveLearned(await readLearnedMemory(path), io.workspace),
		).toBe("- Keep merge request descriptions short");

		await memoryCommand(["dismiss", ids[1] ?? ""], io);
		expect(
			(await readLearnedMemory(path)).entries.find((e) => e.id === ids[1])
				?.status,
		).toBe("dismissed");

		await memoryCommand(["promote", ids[0] ?? ""], io);
		expect(
			await readFile(join(home, ".hitchquill", "MEMORY.md"), "utf8"),
		).toContain("- Keep merge request descriptions short");
		expect(
			(await readLearnedMemory(path)).entries.find((e) => e.id === ids[0]),
		).toBeUndefined();

		await memoryCommand(
			["accept", ids[2] ?? "", "Answer concisely, no recaps"],
			io,
		);
		expect(
			(await readLearnedMemory(path)).entries.find((e) => e.id === ids[2])
				?.text,
		).toBe("Answer concisely, no recaps");

		await memoryCommand(["forget-learned"], io);
		expect((await readLearnedMemory(path)).entries).toEqual([]);
	});

	it("will not accept an edit that holds a secret", async () => {
		const { io } = await makeIo();
		const path = learnedMemoryPath(io.env);
		const [id] = await updateLearnedMemory(
			(file) =>
				addSuggestions(
					file,
					[{ text: "Prefer concise answers please", scope: "personal" }],
					{ sessionId: "s1" },
				).map((entry) => entry.id),
			path,
		);
		await expect(
			memoryCommand(
				["accept", id ?? "", "token: ghp_abcdefghijklmnopqrstuvwxyz0123"],
				io,
			),
		).rejects.toThrow(/secrets/);
	});
});
