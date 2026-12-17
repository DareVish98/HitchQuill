import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AtomicEditManager,
	applyUnifiedPatch,
	CheckpointStore,
	editsForAcceptedHunks,
	ManagedMcpClient,
	type McpMessageTransport,
	ProcessManager,
	parseTestOutput,
	WorktreeManager,
} from "../src/index.js";

class MemoryMcpTransport implements McpMessageTransport {
	private receive?: (message: unknown) => void;

	async start(receive: (message: unknown) => void): Promise<void> {
		this.receive = receive;
	}

	async send(message: unknown): Promise<void> {
		const request = message as { id?: number; method?: string };
		if (request.id === undefined) return;
		this.receive?.({
			jsonrpc: "2.0",
			id: request.id,
			result:
				request.method === "initialize"
					? { protocolVersion: "2025-06-18" }
					: { content: [{ type: "text", text: "ok" }] },
		});
	}

	async stop(): Promise<void> {}
}

describe("atomic editing", () => {
	it("applies several search-and-replace edits to one file in order", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-editing-"));
		await writeFile(join(root, "a.txt"), "one\ntwo\nthree\n");
		await writeFile(join(root, "b.txt"), "keep\n");
		const edits = new AtomicEditManager(
			root,
			new CheckpointStore(join(root, ".checkpoints"), root),
		);
		const batch = [
			{
				kind: "searchReplace" as const,
				path: "a.txt",
				search: "one",
				replace: "1",
			},
			{
				kind: "searchReplace" as const,
				path: "b.txt",
				search: "keep",
				replace: "kept",
			},
			{
				kind: "searchReplace" as const,
				path: "a.txt",
				search: "three",
				replace: "3",
			},
			// matches text the first edit wrote: edits run one after another
			{
				kind: "searchReplace" as const,
				path: "a.txt",
				search: "1\ntwo",
				replace: "1\n2",
			},
		];
		const preview = await edits.preview(batch);
		expect(preview.files).toHaveLength(2);
		expect(preview.files[0]?.after).toBe("1\n2\n3\n");
		await edits.apply(batch);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("1\n2\n3\n");
		expect(await readFile(join(root, "b.txt"), "utf8")).toBe("kept\n");
		await rm(root, { recursive: true, force: true });
	});

	it("still refuses a repeated path that is not search-and-replace only", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-editing-"));
		await writeFile(join(root, "a.txt"), "one\n");
		const edits = new AtomicEditManager(
			root,
			new CheckpointStore(join(root, ".checkpoints"), root),
		);
		await expect(
			edits.preview([
				{ kind: "writeFile", path: "a.txt", content: "x\n" },
				{ kind: "searchReplace", path: "a.txt", search: "x", replace: "y" },
			]),
		).rejects.toThrow(/duplicate path in edit batch: a.txt/);
		await expect(
			edits.preview([
				{ kind: "searchReplace", path: "a.txt", search: "one", replace: "1" },
				{ kind: "writeFile", path: "a.txt", content: "x\n" },
			]),
		).rejects.toThrow(/duplicate path in edit batch: a.txt/);
		await rm(root, { recursive: true, force: true });
	});

	it("previews multi-file diffs, rejects stale files, and restores checkpoints", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-editing-"));
		await writeFile(join(root, "a.txt"), "one\n");
		await writeFile(join(root, "b.txt"), "two\n");
		const checkpoints = new CheckpointStore(join(root, ".checkpoints"), root);
		const edits = new AtomicEditManager(root, checkpoints);
		const preview = await edits.preview([
			{
				kind: "searchReplace",
				path: "a.txt",
				search: "one",
				replace: "ONE",
			},
			{
				kind: "applyPatch",
				path: "b.txt",
				patch: "@@ -1,1 +1,1 @@\n-two\n+TWO",
			},
		]);
		expect(preview.files).toHaveLength(2);
		const applied = await edits.apply([
			{
				kind: "searchReplace",
				path: "a.txt",
				search: "one",
				replace: "ONE",
			},
			{
				kind: "applyPatch",
				path: "b.txt",
				patch: "@@ -1,1 +1,1 @@\n-two\n+TWO",
			},
		]);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("ONE\n");
		await checkpoints.restoreById(applied.checkpointId);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\n");
		await expect(
			edits.apply([
				{
					kind: "writeFile",
					path: "a.txt",
					content: "unsafe",
					expectedHash: "0".repeat(64),
				},
			]),
		).rejects.toThrow("stale file");
	});

	it("rebuilds only explicitly accepted preview hunks", () => {
		const before = "one\ntwo\nthree\nfour\nfive\n";
		const selected = editsForAcceptedHunks(
			[
				{
					path: "sample.txt",
					before,
					after: "ONE\ntwo\nthree\nfour\nFIVE\n",
					beforeHash: "a".repeat(64),
					afterHash: "b".repeat(64),
					unified:
						"--- a/sample.txt\n+++ b/sample.txt\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n@@ -4,2 +4,2 @@\n four\n-five\n+FIVE",
				},
			],
			[{ path: "sample.txt", hunkIndexes: [1] }],
		);
		expect(selected).toHaveLength(1);
		expect(selected[0]?.expectedHash).toBe("a".repeat(64));
		expect(
			applyUnifiedPatch(
				before,
				selected[0]?.kind === "applyPatch" ? selected[0].patch : "",
			),
		).toBe("one\ntwo\nthree\nfour\nFIVE\n");
		expect(() =>
			editsForAcceptedHunks(
				[],
				[{ path: "not-previewed.txt", hunkIndexes: [0] }],
			),
		).toThrow("unknown preview path");
	});
});

describe("structured execution", () => {
	it("streams bounded output and parses test evidence", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-process-"));
		const chunks: string[] = [];
		const processes = new ProcessManager({
			workspaceRoot: root,
			allowedCommands: [process.execPath],
			maxOutputBytes: 4,
			onChunk: (chunk) => chunks.push(chunk.data),
		});
		const result = await processes.run({
			command: process.execPath,
			args: ["-e", "process.stdout.write('123456')"],
		});
		expect(result.stdout).toBe("1234");
		expect(result.truncated).toBe(true);
		expect(chunks.join("")).toBe("1234");
		expect(
			parseTestOutput("dotnet", "Passed Example.Test [12 ms]", 12),
		).toMatchObject({ passed: 1, failed: 0 });
	});

	it("keeps ordered snapshots for reconnect and closes completed processes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-process-reconnect-"));
		const processes = new ProcessManager({
			workspaceRoot: root,
			allowedCommands: [process.execPath],
		});
		const active = await processes.start({
			command: process.execPath,
			args: [
				"-e",
				"process.stdin.once('data', value => process.stdout.write(value, () => process.exit(0)))",
			],
		});
		expect(processes.write(active.id, "explicit input\n")).toBe(true);
		await active.result;
		const snapshot = processes.snapshot(active.id);
		expect(snapshot?.status).toBe("exited");
		expect(snapshot?.output.map((chunk) => chunk.sequence)).toEqual([0]);
		expect(snapshot?.output[0]?.data).toBe("explicit input\n");
		expect(processes.close(active.id)).toBe(true);
		expect(processes.snapshot(active.id)).toBeUndefined();
	});
});

describe("MCP and worktrees", () => {
	it("enforces MCP tool allowlists", async () => {
		const client = new ManagedMcpClient({
			id: "memory",
			transport: new MemoryMcpTransport(),
			allowedTools: ["allowed"],
		});
		await expect(client.callTool("allowed", {})).resolves.toBeDefined();
		await expect(client.callTool("blocked", {})).rejects.toThrow("not allowed");
		await client.stop();
	});

	it("creates and removes isolated managed worktrees", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "README.md"), "base\n");
		execFileSync("git", ["add", "README.md"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });
		const worktrees = new WorktreeManager(root);
		const path = await worktrees.create("task");
		expect((await worktrees.list()).some((item) => item.path === path)).toBe(
			true,
		);
		await worktrees.remove(path, { force: true });
		expect((await worktrees.list()).some((item) => item.path === path)).toBe(
			false,
		);
	});

	it("creates a side-effect-free proposal and applies it only after an explicit decision", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-merge-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "README.md"), "base\n");
		execFileSync("git", ["add", "README.md"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });

		const worktrees = new WorktreeManager(root);
		const baseCommit = await worktrees.resolveRef("HEAD");
		const path = await worktrees.create("task");

		// Simulate a background task editing a file without committing.
		await writeFile(join(path, "task-output.txt"), "from the task\n");

		const statusBefore = execFileSync("git", ["status", "--porcelain=v1"], {
			cwd: root,
			encoding: "utf8",
		});
		const indexBefore = execFileSync("git", ["diff", "--cached", "--binary"], {
			cwd: root,
			encoding: "utf8",
		});
		const proposal = await worktrees.proposeIntegration(path, baseCommit, [
			{
				command: "pnpm test",
				status: "passed",
				recordedAt: new Date().toISOString(),
			},
		]);
		expect(proposal.changedFiles).toEqual(["task-output.txt"]);
		expect(proposal.patch).toContain("from the task");
		expect(proposal.testEvidence[0]?.status).toBe("passed");
		expect(proposal.conflicts).toEqual([]);
		expect(
			(await worktrees.decideIntegration(proposal, "inspect")).proposal?.id,
		).toBe(proposal.id);
		expect(
			(await worktrees.decideIntegration(proposal, "open-separately")).path,
		).toBe(path);
		expect(
			(await worktrees.decideIntegration(proposal, "keep-branch")).changed,
		).toBe(false);
		await expect(
			readFile(join(root, "task-output.txt"), "utf8"),
		).rejects.toThrow();
		expect(
			execFileSync("git", ["status", "--porcelain=v1"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(statusBefore);
		expect(
			execFileSync("git", ["diff", "--cached", "--binary"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(indexBefore);

		const legacy = await worktrees.mergeBack(path, baseCommit);
		expect(legacy.conflict).toContain(
			"automatic worktree integration is disabled",
		);
		await expect(
			readFile(join(root, "task-output.txt"), "utf8"),
		).rejects.toThrow();

		const applied = await worktrees.decideIntegration(
			proposal,
			"apply-working-tree",
			{
				checkpoints: new CheckpointStore(
					join(root, ".hitchquill", "checkpoints"),
					root,
				),
			},
		);
		expect(applied.checkpointId).toBeDefined();
		expect(await readFile(join(root, "task-output.txt"), "utf8")).toBe(
			"from the task\n",
		);
		expect(
			execFileSync("git", ["diff", "--cached", "--binary"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(indexBefore);

		await worktrees.remove(path, { force: true });
	}, 15_000);

	it("detects conflicts without changing the main worktree or index", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-conflict-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "shared.txt"), "base\n");
		execFileSync("git", ["add", "shared.txt"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });

		const worktrees = new WorktreeManager(root);
		const baseCommit = await worktrees.resolveRef("HEAD");
		const path = await worktrees.create("task");
		await writeFile(join(path, "shared.txt"), "from the task\n");

		// The main workspace edits the same file differently while the task runs.
		await writeFile(join(root, "shared.txt"), "from the main session\n");

		const statusBefore = execFileSync("git", ["status", "--porcelain=v1"], {
			cwd: root,
			encoding: "utf8",
		});
		const indexBefore = execFileSync("git", ["diff", "--cached", "--binary"], {
			cwd: root,
			encoding: "utf8",
		});
		const proposal = await worktrees.proposeIntegration(path, baseCommit);
		expect(proposal.conflicts.length).toBeGreaterThan(0);
		await expect(
			worktrees.decideIntegration(proposal, "apply-working-tree", {
				checkpoints: new CheckpointStore(
					join(root, ".hitchquill", "checkpoints"),
					root,
				),
			}),
		).rejects.toThrow("conflicts");
		expect(await readFile(join(root, "shared.txt"), "utf8")).toBe(
			"from the main session\n",
		);
		expect(
			execFileSync("git", ["status", "--porcelain=v1"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(statusBefore);
		expect(
			execFileSync("git", ["diff", "--cached", "--binary"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(indexBefore);

		await worktrees.remove(path, { force: true });
	});

	it("rejects a stale integration proposal before applying any child files", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-stale-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "README.md"), "base\n");
		execFileSync("git", ["add", "README.md"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });

		const worktrees = new WorktreeManager(root);
		const baseCommit = await worktrees.resolveRef("HEAD");
		const path = await worktrees.create("task");
		await writeFile(join(path, "task-output.txt"), "from the task\n");
		const proposal = await worktrees.proposeIntegration(path, baseCommit);
		await writeFile(join(root, "README.md"), "new parent state\n");

		await expect(
			worktrees.decideIntegration(proposal, "apply-working-tree", {
				checkpoints: new CheckpointStore(
					join(root, ".hitchquill", "checkpoints"),
					root,
				),
			}),
		).rejects.toThrow("stale integration proposal");
		await expect(
			readFile(join(root, "task-output.txt"), "utf8"),
		).rejects.toThrow();
		expect(await readFile(join(root, "README.md"), "utf8")).toBe(
			"new parent state\n",
		);
		await worktrees.remove(path, { force: true });
	});

	it("rolls back files and index when an explicit application fails", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-rollback-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "shared.txt"), "base\n");
		execFileSync("git", ["add", "shared.txt"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });

		const worktrees = new WorktreeManager(root);
		const baseCommit = await worktrees.resolveRef("HEAD");
		const path = await worktrees.create("task");
		await writeFile(join(path, "shared.txt"), "from child\n");
		const proposal = await worktrees.proposeIntegration(path, baseCommit);
		const indexBefore = execFileSync("git", ["diff", "--cached", "--binary"], {
			cwd: root,
			encoding: "utf8",
		});
		const lock = join(root, ".git", "index.lock");
		await writeFile(lock, "force git apply to fail");
		await expect(
			worktrees.decideIntegration(proposal, "apply-working-tree", {
				checkpoints: new CheckpointStore(
					join(root, ".hitchquill", "checkpoints"),
					root,
				),
			}),
		).rejects.toThrow();
		await rm(lock, { force: true });
		expect(await readFile(join(root, "shared.txt"), "utf8")).toBe("base\n");
		expect(
			execFileSync("git", ["diff", "--cached", "--binary"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(indexBefore);
		await worktrees.remove(path, { force: true });
	}, 15_000);

	it("cherry-picks committed child work only after the explicit decision", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-worktree-cherry-pick-"),
		);
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], {
			cwd: root,
		});
		execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
		await writeFile(join(root, "README.md"), "base\n");
		execFileSync("git", ["add", "README.md"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "initial"], { cwd: root });

		const worktrees = new WorktreeManager(root);
		const baseCommit = await worktrees.resolveRef("HEAD");
		const path = await worktrees.create("task");
		await writeFile(join(path, "committed.txt"), "reviewed child change\n");
		execFileSync("git", ["add", "committed.txt"], { cwd: path });
		execFileSync("git", ["commit", "-qm", "child change"], { cwd: path });
		const proposal = await worktrees.proposeIntegration(path, baseCommit);
		expect(proposal.hasUncommittedChanges).toBe(false);
		expect(proposal.commits).toHaveLength(1);
		await expect(
			readFile(join(root, "committed.txt"), "utf8"),
		).rejects.toThrow();

		const result = await worktrees.decideIntegration(proposal, "cherry-pick");
		expect(result.checkpointRef).toContain("hitchquill/checkpoints/");
		expect(await readFile(join(root, "committed.txt"), "utf8")).toBe(
			"reviewed child change\n",
		);
		expect(
			execFileSync("git", ["log", "-1", "--format=%s"], {
				cwd: root,
				encoding: "utf8",
			}).trim(),
		).toBe("child change");
		await worktrees.remove(path, { force: true });
	}, 15_000);
});
