import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	cleanStatus,
	loadSettings,
	runStatusLine,
	type StatusInput,
	saveSettings,
} from "./settings.js";

const input: StatusInput = {
	session_id: "s1",
	cwd: "/w",
	model: { id: "m", display_name: "Model M" },
	workspace: { current_dir: "/w", project_dir: "/w" },
	cost: { total_cost_usd: 0 },
	mode: "agent",
	version: "0.1.0",
};

describe("CLI settings", () => {
	it("round-trips and ignores what it does not know", async () => {
		const dir = await mkdtemp(join(tmpdir(), "hq-settings-"));
		const path = join(dir, "cli-settings.json");
		expect(await loadSettings(path)).toEqual({});
		await saveSettings(
			{ vim: true, statusLine: { type: "command", command: "echo hi" } },
			path,
		);
		expect(await loadSettings(path)).toEqual({
			vim: true,
			statusLine: { type: "command", command: "echo hi" },
		});
		await writeFile(path, '{"vim":"yes","other":1}');
		expect(await loadSettings(path)).toEqual({});
		await writeFile(path, "not json");
		expect(await loadSettings(path)).toEqual({});
	});

	it("keeps colours but drops cursor moves and extra lines", () => {
		expect(
			cleanStatus("\n\u001b[32mok\u001b[0m\u001b[2J\u001b[H x\nmore"),
		).toBe("\u001b[32mok\u001b[0m x");
	});

	it("runs the status line command with the session as JSON", async () => {
		const line = await runStatusLine(
			'node -e \'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).model.display_name))\'',
			input,
			{ cwd: tmpdir() },
		);
		expect(line).toBe("Model M");
	});

	it("gives nothing when the command is too slow", async () => {
		expect(
			await runStatusLine("sleep 5", input, { cwd: tmpdir(), timeoutMs: 100 }),
		).toBeUndefined();
	});
});
