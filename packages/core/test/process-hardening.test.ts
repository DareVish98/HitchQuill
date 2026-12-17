import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProcessManager } from "../src/process.js";

const manager = async (
	options: Partial<ConstructorParameters<typeof ProcessManager>[0]> = {},
) =>
	new ProcessManager({
		workspaceRoot: await realpath(await mkdtemp(join(tmpdir(), "proc-"))),
		...options,
	});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe.skipIf(process.platform === "win32")("process lifecycle", () => {
	it("tells git not to take optional locks, so reads leave .git/index alone", async () => {
		const processes = await manager();
		const result = await processes.run({
			command: "sh",
			args: ["-c", 'printf "%s" "$GIT_OPTIONAL_LOCKS"'],
		});
		expect(result.stdout).toBe("0");
	});

	it("finishes when a background grandchild keeps the output open", async () => {
		const processes = await manager({ streamGraceMs: 200 });
		const started = Date.now();
		const result = await processes.run({
			command: "sh",
			args: ["-c", "sleep 4 & echo started"],
		});
		expect(result.stdout).toContain("started");
		expect(result.exitCode).toBe(0);
		// Not the 4 seconds the grandchild would have held `close` for.
		expect(Date.now() - started).toBeLessThan(3_000);
	}, 10_000);

	it("kills the whole group, not only the leader, after the grace period", async () => {
		const processes = await manager({ streamGraceMs: 200 });
		const result = await processes.run({
			command: "sh",
			args: ["-c", 'trap "" TERM; sleep 60 & echo $!; wait'],
			timeoutMs: 300,
		});
		expect(result.timedOut).toBe(true);
		const grandchild = Number.parseInt(result.stdout.trim(), 10);
		expect(Number.isInteger(grandchild)).toBe(true);
		// SIGTERM is ignored by both; the SIGKILL to the group is what ends it.
		const deadline = Date.now() + 4_000;
		while (alive(grandchild) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 100));
		expect(alive(grandchild)).toBe(false);
	}, 15_000);

	it("restarts a finished process with the limits it was started with", async () => {
		const processes = await manager();
		const first = await processes.start({
			command: "echo",
			args: ["1234567890"],
			outputCapBytes: 5,
		});
		const firstResult = await first.result;
		expect(firstResult.truncated).toBe(true);
		const again = await processes.restart(first.id);
		const secondResult = await again.result;
		expect(secondResult.truncated).toBe(true);
		expect(secondResult.stdout).toBe("12345");
	});

	it("keeps only the most recent finished processes", async () => {
		const processes = await manager({ maxCompleted: 3 });
		const ids: string[] = [];
		for (let index = 0; index < 6; index++) {
			const started = await processes.start({ command: "echo", args: ["x"] });
			ids.push(started.id);
			await started.result;
		}
		const kept = processes.listSnapshots(true).map((item) => item.id);
		expect(kept).toEqual(ids.slice(-3));
		expect(processes.snapshot(ids[0] as string)).toBeUndefined();
		expect(processes.snapshot(ids[5] as string)).toBeDefined();
	});

	it("forgets finished processes after their time to live", async () => {
		const processes = await manager({ completedTtlMs: 50 });
		const first = await processes.start({ command: "echo", args: ["a"] });
		await first.result;
		await new Promise((resolve) => setTimeout(resolve, 120));
		const second = await processes.start({ command: "echo", args: ["b"] });
		await second.result;
		expect(processes.listSnapshots(true).map((item) => item.id)).toEqual([
			second.id,
		]);
	});
});
