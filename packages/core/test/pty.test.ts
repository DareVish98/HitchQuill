import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PtyManager } from "../src/pty.js";

describe("native PTY lifecycle", () => {
	it("writes, resizes, replays UTF-8, restarts, and closes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-pty-"));
		const manager = new PtyManager({
			workspaceRoot: root,
			allowedCommands: [process.execPath],
			maxScrollbackBytes: 1024,
		});
		const terminal = await manager.start({
			command: process.execPath,
			args: [
				"-e",
				"process.stdout.write('server http://0.0.0.0:4317/ready\\n');process.stdin.setEncoding('utf8');process.stdin.on('data',d=>process.stdout.write('收到:'+d));setInterval(()=>{},1000)",
			],
			columns: 80,
			rows: 24,
		});
		expect(manager.resize(terminal.id, 132, 43)).toBe(true);
		expect(manager.write(terminal.id, "hello\n")).toBe(true);
		await waitFor(() =>
			manager
				.snapshot(terminal.id)
				?.output.some((chunk) => chunk.data.includes("收到:")),
		);
		const snapshot = manager.snapshot(terminal.id);
		expect(snapshot).toMatchObject({
			kind: "pty",
			columns: 132,
			rows: 43,
			status: "running",
		});
		expect(snapshot?.output.map((chunk) => chunk.data).join("")).toContain(
			"hello",
		);
		expect(snapshot?.ports).toEqual([
			expect.objectContaining({
				port: 4317,
				url: "http://127.0.0.1:4317/ready",
			}),
		]);
		expect(manager.signal(terminal.id, "SIGINT")).toBe(true);
		await waitFor(() => manager.snapshot(terminal.id)?.status !== "running");

		const restarted = await manager.restart(terminal.id);
		expect(restarted.id).not.toBe(terminal.id);
		expect(manager.snapshot(restarted.id)?.status).toBe("running");
		await expect(manager.close(restarted.id)).resolves.toBe(true);
		expect(manager.snapshot(restarted.id)).toBeUndefined();
	}, 10_000);

	it("closes the native PTY process tree", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-pty-tree-"));
		const marker = join(root, "orphaned-child");
		const manager = new PtyManager({
			workspaceRoot: root,
			allowedCommands: [process.execPath],
		});
		try {
			const terminal = await manager.start({
				command: process.execPath,
				args: [
					"-e",
					`require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(
						`setTimeout(()=>require("node:fs").writeFileSync(${JSON.stringify(marker)},"orphaned"),1000)`,
					)}],{stdio:"ignore"});process.stdout.write("tree-ready");setInterval(()=>{},1000)`,
				],
			});
			await waitFor(() =>
				manager
					.snapshot(terminal.id)
					?.output.some((chunk) => chunk.data.includes("tree-ready")),
			);
			await expect(manager.close(terminal.id)).resolves.toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 1_300));
			await expect(access(marker)).rejects.toThrow();
		} finally {
			await manager.closeAll();
			await rm(root, { recursive: true, force: true });
		}
	}, 10_000);
});

async function waitFor(predicate: () => boolean | undefined): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("PTY output timed out");
}
