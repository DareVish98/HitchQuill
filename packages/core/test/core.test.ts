import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyUnifiedPatch } from "../src/editing.js";
import {
	authorize,
	buildContextManifest,
	CheckpointStore,
	classifyAutoModelTask,
	diffText,
	EvidenceLedger,
	ModelRouter,
	selectWeightedModel,
	TaskGraph,
	ToolRuntime,
} from "../src/index.js";

describe("diff rendering", () => {
	it("produces contextual hunks instead of whole-file replacement blocks", () => {
		const before = Array.from(
			{ length: 30 },
			(_, index) => `line ${index + 1}`,
		);
		const after = [...before];
		after[4] = "changed near top";
		after[24] = "changed near bottom";
		const diff = diffText("sample.txt", before.join("\n"), after.join("\n"));

		expect(diff.match(/^@@/gm)).toHaveLength(2);
		expect(diff).toContain("-line 5\n+changed near top");
		expect(diff).toContain("-line 25\n+changed near bottom");
		expect(diff).not.toContain("-line 15");
		expect(diff).not.toContain("+line 15");
	});

	it("shows a new file as added lines only, and applies back the same", () => {
		for (const after of ["hello", "hello\n", "a\n\nb\n", "\n"]) {
			const diff = diffText("new.txt", "", after);
			expect(diff).toContain("@@ -0,0 +1,");
			expect(diff).not.toMatch(/^-(?!--)/m);
			expect(applyUnifiedPatch("", diff)).toBe(after);
		}
		expect(
			diffText("new.txt", "", "hello\n").match(/^\+(?!\+\+)/gm),
		).toHaveLength(1);
	});
});

describe("policy", () => {
	it("blocks path traversal and unapproved effects", () => {
		const policy = {
			workspaceRoot: "/tmp/work",
			allowedEffects: ["read"] as const,
			allowedHosts: [],
		};
		expect(
			authorize(
				{ ...policy, allowedEffects: [...policy.allowedEffects] },
				{ effect: "read", path: "../secret" },
			).allowed,
		).toBe(false);
		expect(
			authorize(
				{ ...policy, allowedEffects: [...policy.allowedEffects] },
				{ effect: "execute" },
			).allowed,
		).toBe(false);
		expect(
			authorize(
				{ ...policy, allowedEffects: [...policy.allowedEffects] },
				{ effect: "execute" },
			).reason,
		).toBe("Running a command needs your approval");
	});
});

describe("task graph", () => {
	it("only returns dependency-ready tasks", () => {
		const graph = new TaskGraph();
		graph.add({
			id: "explore",
			objective: "inspect",
			dependsOn: [],
			tools: ["read"],
			budgetTokens: 100,
			acceptance: [],
		});
		graph.add({
			id: "build",
			objective: "edit",
			dependsOn: ["explore"],
			tools: ["write"],
			budgetTokens: 200,
			acceptance: [],
		});
		expect(graph.ready().map((task) => task.id)).toEqual(["explore"]);
		graph.markCompleted("explore");
		expect(graph.ready().map((task) => task.id)).toEqual(["build"]);
	});
});

describe("workspace safety", () => {
	it("indexes context and restores checkpoints", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-"));
		await writeFile(join(root, "sample.cs"), "before");
		const manifest = await buildContextManifest(root);
		expect(manifest[0]?.path).toBe("sample.cs");
		const store = new CheckpointStore(join(root, ".checkpoints"), root);
		const checkpoint = await store.create(["sample.cs"]);
		await writeFile(join(root, "sample.cs"), "after");
		await store.restore(checkpoint);
		expect(
			await import("node:fs/promises").then(({ readFile }) =>
				readFile(join(root, "sample.cs"), "utf8"),
			),
		).toBe("before");
	});

	it("rejects symlink escapes even when an approver allows writes", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-root-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-outside-"));
		await mkdir(join(root, ".checkpoints"));
		await symlink(outside, join(root, "linked"));
		const runtime = new ToolRuntime(
			{
				workspaceRoot: root,
				allowedEffects: [],
				allowedHosts: [],
			},
			async () => true,
			new CheckpointStore(join(root, ".checkpoints"), root),
		);
		await expect(
			runtime.execute({
				tool: "writeFile",
				path: "linked/escaped.txt",
				content: "unsafe",
			}),
		).rejects.toThrow("symlink");
	});
});

describe("chat command processes", () => {
	it("does not start a command after Stop has already aborted the run", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stopped-command-"));
		const controller = new AbortController();
		controller.abort(new Error("stopped"));
		let started = false;
		const runtime = new ToolRuntime(
			{ workspaceRoot: root, allowedEffects: ["execute"], allowedHosts: [] },
			async () => true,
			new CheckpointStore(join(root, ".checkpoints"), root),
			undefined,
			undefined,
			{
				onStart: () => {
					started = true;
				},
			},
		);
		await expect(
			runtime.execute(
				{
					tool: "run",
					command: process.execPath,
					args: ["-e", "setInterval(() => {}, 1000)"],
				},
				controller.signal,
			),
		).rejects.toThrow("stopped");
		expect(started).toBe(false);
	});

	it("stops a command immediately when Stop arrives at process start", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stop-command-"));
		const controller = new AbortController();
		const runtime = new ToolRuntime(
			{ workspaceRoot: root, allowedEffects: ["execute"], allowedHosts: [] },
			async () => true,
			new CheckpointStore(join(root, ".checkpoints"), root),
			undefined,
			undefined,
			{ onStart: () => controller.abort(new Error("stopped")) },
		);
		await expect(
			runtime.execute(
				{
					tool: "run",
					command: process.execPath,
					args: ["-e", "setInterval(() => {}, 1000)"],
				},
				controller.signal,
			),
		).rejects.toThrow("stopped");
	});

	it("stops a command when Stop arrives during sandbox preparation", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stop-preparing-"));
		const controller = new AbortController();
		let releasePreparation = () => {};
		const preparing = new Promise<void>((resolve) => {
			releasePreparation = resolve;
		});
		let preparationStarted = () => {};
		const started = new Promise<void>((resolve) => {
			preparationStarted = resolve;
		});
		const runtime = new ToolRuntime(
			{ workspaceRoot: root, allowedEffects: ["execute"], allowedHosts: [] },
			async () => true,
			new CheckpointStore(join(root, ".checkpoints"), root),
			undefined,
			{
				id: "test-sandbox",
				available: true,
				async prepare(input) {
					preparationStarted();
					await preparing;
					return {
						command: input.command,
						args: input.args,
						cwd: input.cwd,
						env: process.env,
					};
				},
			},
		);
		const execution = runtime.execute(
			{
				tool: "run",
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000)"],
				sandbox: true,
				timeoutMs: 2_000,
			},
			controller.signal,
		);
		await started;
		controller.abort(new Error("stopped"));
		releasePreparation();
		await expect(execution).rejects.toThrow("stopped");
	});

	it("streams output and accepts input while a tool command is running", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-chat-process-"));
		const chunks: string[] = [];
		let processId = "";
		let finishedId = "";
		const runtime = new ToolRuntime(
			{
				workspaceRoot: root,
				allowedEffects: ["execute"],
				allowedHosts: [],
			},
			async () => true,
			new CheckpointStore(join(root, ".checkpoints"), root),
			undefined,
			undefined,
			{
				onStart: (manager, id) => {
					processId = id;
					manager.write(id, "hello from chat\\n");
				},
				onChunk: (chunk) => chunks.push(chunk.data),
				onFinish: (id) => {
					finishedId = id;
				},
			},
		);
		const output = await runtime.execute({
			tool: "run",
			command: process.execPath,
			args: [
				"-e",
				"process.stdin.once('data', data => process.stdout.write(data, () => process.exit(0)))",
			],
		});
		expect(output).toContain("hello from chat");
		expect(chunks.join("")).toContain("hello from chat");
		expect(processId).toBeTruthy();
		expect(finishedId).toBe(processId);
	});
});

describe("verification", () => {
	it("requires evidence for every acceptance criterion", () => {
		const ledger = new EvidenceLedger();
		ledger.record("build passes", "test", "pnpm build");
		expect(ledger.verify(["build passes", "review complete"])).toEqual({
			complete: false,
			missing: ["review complete"],
		});
	});

	it("routes using measured acceptance while enforcing governance", () => {
		const router = new ModelRouter();
		router.register({
			model: "fast",
			language: "typescript",
			task: "completion",
			quality: 0.8,
			costPerMillionTokens: 1,
			latencyMs: 100,
			residency: "local",
			supportsStreaming: true,
		});
		router.register({
			model: "remote",
			language: "typescript",
			task: "completion",
			quality: 0.95,
			costPerMillionTokens: 10,
			latencyMs: 500,
			residency: "us",
		});
		for (let index = 0; index < 20; index++) {
			router.record("fast", "typescript", "completion", {
				latencyMs: 80,
				succeeded: true,
				accepted: true,
			});
		}
		expect(
			router.select({
				language: "typescript",
				task: "completion",
				allowedResidencies: ["local"],
				maxCostPerMillionTokens: 5,
			})?.model,
		).toBe("fast");
	});
});

describe("auto model routing", () => {
	it("classifies explicit categories, modes, and documentation prompts", () => {
		expect(
			classifyAutoModelTask({
				taskCategory: "planning",
				mode: "agent",
				prompt: "implement it",
			}),
		).toBe("planning");
		expect(classifyAutoModelTask({ mode: "plan", prompt: "design it" })).toBe(
			"planning",
		);
		expect(
			classifyAutoModelTask({ mode: "agent", prompt: "update the README" }),
		).toBe("documentation");
		expect(
			classifyAutoModelTask({ mode: "ask", prompt: "find the caller" }),
		).toBe("exploration");
	});

	it("selects weighted available families deterministically", () => {
		const input = {
			availableModels: [
				"provider/claude-opus-latest",
				"provider/fable-code",
				"provider/unrelated",
			],
			preferences: [
				{ family: "opus", weight: 3 },
				{ family: "fable", weight: 1 },
			],
			seed: "run-123",
		};
		const first = selectWeightedModel(input);
		expect(first).toMatch(/opus|fable/);
		expect(selectWeightedModel(input)).toBe(first);
		expect(
			selectWeightedModel({ ...input, availableModels: ["local-qwen"] }),
		).toBe(undefined);
	});

	it("renormalizes weights when preferred families are unavailable", () => {
		expect(
			selectWeightedModel({
				availableModels: ["team/sonnet-a", "team/sonnet-b"],
				preferences: [
					{ family: "composer", weight: 100 },
					{ family: "sonnet", weight: 1 },
				],
				seed: "stable",
			}),
		).toMatch(/sonnet/);
	});
});
