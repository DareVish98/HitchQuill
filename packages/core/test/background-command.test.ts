import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CheckpointStore, ToolRuntime } from "../src/index.js";
import type { ProcessResult } from "../src/process.js";

async function runtime(hooks: ConstructorParameters<typeof ToolRuntime>[5]) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-background-"));
	await mkdir(join(root, ".checkpoints"));
	return new ToolRuntime(
		{ workspaceRoot: root, allowedEffects: ["execute"], allowedHosts: [] },
		async () => true,
		new CheckpointStore(join(root, ".checkpoints"), root),
		undefined,
		undefined,
		hooks,
	);
}

describe("background commands", () => {
	it("returns at once, streams output, and reports how it ended", async () => {
		const chunks: string[] = [];
		let started: string | undefined;
		let resolveExit: (value: { id: string; result: ProcessResult }) => void;
		const exited = new Promise<{ id: string; result: ProcessResult }>(
			(resolve) => {
				resolveExit = resolve;
			},
		);
		const tools = await runtime({
			onStart: (_manager, id) => {
				started = id;
			},
			onChunk: (chunk) => chunks.push(chunk.data),
			onBackgroundExit: (id, result) => resolveExit({ id, result }),
		});
		const began = Date.now();
		const result = await tools.execute({
			tool: "run",
			command: process.execPath,
			args: [
				"-e",
				"console.log('step 1'); setTimeout(() => { console.log('step 2'); process.exit(3); }, 400);",
			],
			background: true,
		});
		expect(Date.now() - began).toBeLessThan(350);
		expect(result).toMatch(/^Started in the background as process /);
		expect(started).toBeDefined();
		expect(result).toContain(`processId "${started}"`);
		const exit = await exited;
		expect(exit.id).toBe(started);
		expect(exit.result.exitCode).toBe(3);
		expect(chunks.join("")).toContain("step 1");
		expect(chunks.join("")).toContain("step 2");
	});
});
