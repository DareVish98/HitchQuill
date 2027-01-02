import { execFileSync } from "node:child_process";
import {
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "@hitchquill/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

const fixtures: Array<{ root: string; server: AgentServer }> = [];
afterEach(async () => {
	for (const { root, server } of fixtures.splice(0)) {
		await server.shutdown();
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	}
	vi.restoreAllMocks();
});

async function fixture(
	git = true,
	title?: (prompt: string, instruction?: string) => Promise<string>,
	complete?: AgentProvider["complete"],
) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-work-location-"));

	if (git) {
		execFileSync("git", ["init", "-q", root]);
		execFileSync("git", [
			"-C",
			root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"initial",
		]);
	}
	const sessions = new SessionStore(join(root, ".hitchquill", "sessions.json"));
	const messages: Array<{
		id?: number;
		result?: any;
		error?: { message?: string };
		method?: string;
		params?: any;
	}> = [];
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
			...(complete ? { complete } : {}),
			...(title
				? {
						generateTitle: (
							_prompt: string,
							_signal: AbortSignal,
							_model?: string,
							_scope?: unknown,
							instruction?: string,
						) => title(_prompt, instruction),
					}
				: {}),
		},
		(message) => messages.push(message as (typeof messages)[number]),
		sessions,
		{
			workspaceRoot: root,
			harnesses: { defaultHarnessId: "native" },
			// Not the memory of whoever runs the tests: a long one cuts the
			// results short.
			userMemoryPath: join(root, ".hitchquill", "user-memory.md"),
		},
	);
	fixtures.push({ root, server });
	let id = 0;
	async function call(method: string, params: Record<string, unknown> = {}) {
		const requestId = ++id;
		await server.receive({
			jsonrpc: "2.0",
			id: requestId,
			method,
			params:
				method === "session/prompt"
					? { workLocationMode: "new", ...params }
					: params,
		});
		const reply = messages.find((message) => message.id === requestId);
		if (!reply) throw new Error(`missing ${method} response`);
		return reply;
	}
	return { root, sessions, messages, server, call };
}

describe("per-chat Git work locations", () => {
	it.each([
		"Give me the MR links",
		"Any more comments on the MR?",
		"Investigate the failure",
		"Fix PROJ-1901",
	])("does not allocate from prompt text alone: %s", async (prompt) => {
		const app = await fixture();
		const prepare = vi.spyOn(WorktreeManager.prototype, "prepare");
		for (let turn = 0; turn < 2; turn++) {
			const reply = await app.call("session/prompt", {
				sessionId: "deferred",
				runId: `turn-${turn}`,
				prompt,
				workLocationMode: undefined,
				worktreeDefault: "new",
			});
			expect(reply.error).toBeUndefined();
			await waitFor(
				async () =>
					(await app.sessions.get("deferred"))?.runs.at(-1)?.status ===
					"completed",
			);
		}
		expect(prepare).not.toHaveBeenCalled();
		expect((await app.sessions.get("deferred"))?.workLocation).toBeUndefined();
		expect(
			execFileSync("git", ["-C", app.root, "worktree", "list", "--porcelain"], {
				encoding: "utf8",
			}).match(/^worktree /gm),
		).toHaveLength(1);
	});

	it("prepares on the model's decision, routes subsequent edits there, and reuses the location", async () => {
		const app = await fixture(true, undefined, async function* () {
			yield {
				type: "tool_request",
				request: {
					id: "prepare",
					tool: "prepareWorktree",
					task: "PROJ-1901: User trails import",
				},
				reason: "New code changes require isolation",
			};
			yield {
				type: "tool_request",
				request: {
					id: "write",
					tool: "writeFile",
					path: "result.txt",
					content: "isolated",
				},
				reason: "Implement the change",
			};
			yield { type: "done" };
		});
		const prepare = vi.spyOn(WorktreeManager.prototype, "prepare");
		for (let turn = 0; turn < 2; turn++) {
			const reply = await app.call("session/prompt", {
				sessionId: "decided",
				runId: `change-${turn}`,
				prompt: "Implement the change",
				workLocationMode: undefined,
				worktreeDefault: "new",
				permissionMode: "unrestricted",
			});
			expect(reply.error).toBeUndefined();
			await waitFor(
				async () =>
					(await app.sessions.get("decided"))?.runs.at(-1)?.status ===
					"completed",
			);
		}
		const session = await app.sessions.get("decided");
		expect(session?.workLocation?.branch).toBe(
			"hitchquill/proj-1901-user-trails-import",
		);
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(
			await readFile(join(session!.workLocation!.path, "result.txt"), "utf8"),
		).toBe("isolated");
		await expect(
			readFile(join(app.root, "result.txt"), "utf8"),
		).rejects.toThrow();
	});

	it("adopts existing MR work without creating a branch and releases the claim after completion", async () => {
		let existingPath = "";
		const app = await fixture(true, undefined, async function* () {
			yield {
				type: "tool_request",
				request: {
					id: "adopt",
					tool: "prepareWorktree",
					task: "Continue PROJ-1901",
					existingPath,
				},
				reason: "Use the existing MR branch",
			};
			yield {
				type: "tool_request",
				request: {
					id: "edit",
					tool: "writeFile",
					path: "followup.txt",
					content: "existing work",
				},
				reason: "Fix the MR",
			};
			yield { type: "done" };
		});
		existingPath = await new WorktreeManager(app.root).create("existing-mr");
		const prepare = vi.spyOn(WorktreeManager.prototype, "prepare");
		for (const sessionId of ["first-adopter", "second-adopter"]) {
			await app.call("session/prompt", {
				sessionId,
				runId: sessionId,
				prompt: "Fix this existing MR",
				workLocationMode: undefined,
				permissionMode: "unrestricted",
			});
			await waitFor(
				async () =>
					(await app.sessions.get(sessionId))?.runs.at(-1)?.status ===
					"completed",
			);
			await waitFor(
				() =>
					(Reflect.get(app.server, "active") as Map<string, unknown>).size ===
					0,
			);
			expect((await app.sessions.get(sessionId))?.workLocation?.path).toBe(
				existingPath,
			);
		}
		expect(prepare).not.toHaveBeenCalled();
		expect(await readFile(join(existingPath, "followup.txt"), "utf8")).toBe(
			"existing work",
		);
	});

	it("allows reports outside the repository without creating a branch", async () => {
		const directory = await mkdtemp(
			join(tmpdir(), "hitchquill-external-report-"),
		);
		try {
			const path = join(directory, "report.md");
			const app = await fixture(true, undefined, async function* () {
				yield {
					type: "tool_request",
					request: { id: "report", tool: "writeFile", path, content: "report" },
					reason: "Write the requested report",
				};
				yield { type: "done" };
			});
			await app.call("session/prompt", {
				sessionId: "report",
				runId: "report",
				prompt: "Write a report in tmp",
				workLocationMode: undefined,
				permissionMode: "unrestricted",
			});
			await waitFor(
				async () =>
					(await app.sessions.get("report"))?.runs.at(-1)?.status ===
					"completed",
			);
			expect(await readFile(path, "utf8")).toBe("report");
			expect((await app.sessions.get("report"))?.workLocation).toBeUndefined();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("initializes files in an unborn repository without an isolation dead end", async () => {
		const app = await fixture(false, undefined, async function* () {
			yield {
				type: "tool_request",
				request: {
					id: "prepare",
					tool: "prepareWorktree",
					task: "Initial code",
				},
				reason: "Start implementation",
			};
			yield {
				type: "tool_request",
				request: {
					id: "write",
					tool: "writeFile",
					path: "initial.txt",
					content: "initial",
				},
				reason: "Create initial source",
			};
			yield { type: "done" };
		});
		execFileSync("git", ["init", "-q", app.root]);
		await app.call("session/prompt", {
			sessionId: "unborn",
			runId: "unborn",
			prompt: "Create initial code",
			workLocationMode: undefined,
			permissionMode: "unrestricted",
		});
		await waitFor(
			async () =>
				(await app.sessions.get("unborn"))?.runs.at(-1)?.status === "completed",
		);
		expect(await readFile(join(app.root, "initial.txt"), "utf8")).toBe(
			"initial",
		);
		expect(
			(await app.sessions.get("unborn"))?.contextMetadata.worktreeDeferred,
		).not.toBe(true);
	});

	it("does not claim a late worktree after Stop during preparation", async () => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let prepared = false;
		const prepare = WorktreeManager.prototype.prepare;
		vi.spyOn(WorktreeManager.prototype, "prepare").mockImplementation(
			async function (...args) {
				prepared = true;
				await held;
				return prepare.apply(this, args);
			},
		);
		const app = await fixture(true, undefined, async function* () {
			yield {
				type: "tool_request",
				request: {
					id: "prepare",
					tool: "prepareWorktree",
					task: "PROJ-1901: Stopped work",
				},
				reason: "Prepare new code changes",
			};
			yield { type: "done" };
		});
		try {
			await app.call("session/prompt", {
				sessionId: "stopped-prepare",
				runId: "stopped-prepare",
				prompt: "Implement",
				workLocationMode: undefined,
			});
			await waitFor(() => prepared);
			await app.call("session/cancel", { sessionId: "stopped-prepare" });
			release();
			await waitFor(
				() =>
					(
						Reflect.get(app.server, "workLocationPending") as Map<
							string,
							unknown
						>
					).size === 0,
			);
			expect(
				(Reflect.get(app.server, "workLocationClaims") as Map<string, unknown>)
					.size,
			).toBe(0);
		} finally {
			release();
		}
	});

	it("blocks a file edit when the model skipped workspace preparation", async () => {
		const app = await fixture(true, undefined, async function* () {
			yield {
				type: "tool_request",
				request: {
					id: "write",
					tool: "writeFile",
					path: "unsafe.txt",
					content: "unexpected",
				},
				reason: "Skipped preparation",
			};
			yield { type: "done" };
		});
		await app.call("session/prompt", {
			sessionId: "skipped",
			runId: "write",
			prompt: "Change files",
			workLocationMode: undefined,
			worktreeDefault: "new",
			permissionMode: "unrestricted",
		});
		await waitFor(
			async () =>
				(await app.sessions.get("skipped"))?.runs.at(-1)?.status ===
				"completed",
		);
		await expect(
			readFile(join(app.root, "unsafe.txt"), "utf8"),
		).rejects.toThrow();
		expect(
			(await app.sessions.get("skipped"))?.messages.some(
				(m) => m.role === "tool" && m.content.includes("prepare_worktree"),
			),
		).toBe(true);
	});

	it("ignores stale registrations for missing completed worktrees on restart", async () => {
		const app = await fixture();
		await app.call("initialize", { protocolVersion: "1.0" });
		const manager = new WorktreeManager(app.root);
		const path = await manager.create("deleted-completed");
		await rm(path, { recursive: true, force: true });
		expect(
			(await manager.registered()).some((item) => item.path === path),
		).toBe(true);
		await app.server.shutdown();
		const messages: any[] = [];
		const restarted = new AgentServer(
			{
				async *complete() {
					yield { type: "done" };
				},
			},
			(m) => messages.push(m),
			new SessionStore(join(app.root, ".hitchquill", "sessions.json")),
			{
				workspaceRoot: app.root,
				policy: {
					allowedEffects: ["read", "execute"],
					allowedHosts: [],
					allowedCommands: [process.execPath],
				},
			},
		);
		fixtures.splice(
			fixtures.findIndex((item) => item.server === app.server),
			1,
		);
		fixtures.push({ root: app.root, server: restarted });
		await restarted.receive({
			jsonrpc: "2.0",
			id: 76,
			method: "process/start",
			params: {
				command: process.execPath,
				args: ["--version"],
				cwd: await realpath(app.root),
			},
		});
		expect(messages.find((m) => m.id === 76)?.error).toBeUndefined();
		expect(messages.find((m) => m.id === 76)?.result.processId).toBeTruthy();
	});

	it("recovers checkout barriers before unrelated chats or direct RPCs access a partial tree", async () => {
		const app = await fixture();
		await app.call("initialize", { protocolVersion: "1.0" });
		const manager = new WorktreeManager(app.root);
		const prepared = await manager.prepare("interrupted");
		await app.server.shutdown();
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const finish = WorktreeManager.prototype.completeCheckout;
		vi.spyOn(WorktreeManager.prototype, "completeCheckout").mockImplementation(
			async function (path, signal) {
				await held;
				return finish.call(this, path, signal);
			},
		);
		const messages: any[] = [];
		const restarted = new AgentServer(
			{
				async *complete() {
					yield { type: "done" };
				},
			},
			(m) => messages.push(m),
			new SessionStore(join(app.root, ".hitchquill", "sessions.json")),
			{ workspaceRoot: app.root },
		);
		fixtures.splice(
			fixtures.findIndex((item) => item.server === app.server),
			1,
		);
		fixtures.push({ root: app.root, server: restarted });
		let finished = false;
		const preview = restarted
			.receive({
				jsonrpc: "2.0",
				id: 77,
				method: "edit/preview",
				params: {
					id: "after-restart",
					edits: [
						{
							kind: "writeFile",
							path: join(prepared.path, "new.txt"),
							content: "edit",
						},
					],
				},
			})
			.then(() => {
				finished = true;
			});
		try {
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(finished).toBe(false);
			release();
			await preview;
			expect(messages.find((m) => m.id === 77)?.error).toBeUndefined();
		} finally {
			release();
			await preview;
		}
	});

	it("holds shared-chat absolute reads and direct edits until the target checkout is ready", async () => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const finish = WorktreeManager.prototype.completeCheckout;
		vi.spyOn(WorktreeManager.prototype, "completeCheckout").mockImplementation(
			async function (path, signal) {
				await held;
				return finish.call(this, path, signal);
			},
		);
		const app = await fixture();
		await writeFile(join(app.root, "source.ts"), "committed source");
		execFileSync("git", ["-C", app.root, "add", "source.ts"]);
		execFileSync("git", [
			"-C",
			app.root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"source",
		]);
		const manager = new WorktreeManager(app.root);
		const prepared = await manager.prepare("cross-chat");
		const internals = app.server as unknown as {
			trackWorktreeCheckout(
				path: string,
				files: string[],
				manager: WorktreeManager,
			): { ready: Promise<void> };
			executeTool(
				params: unknown,
				request: unknown,
				reason: string,
				controller: AbortController,
			): Promise<string>;
		};
		const checkout = internals.trackWorktreeCheckout(
			prepared.path,
			prepared.files,
			manager,
		);
		await app.sessions.create({ id: "shared-reader" });
		await symlink(prepared.path, join(app.root, "pending-alias"));
		let readDone = false;
		let previewDone = false;
		const reading = internals
			.executeTool(
				{
					sessionId: "shared-reader",
					runId: "reader",
					permissionMode: "unrestricted",
				},
				{
					id: "cross-read",
					tool: "readFile",
					path: join(app.root, "pending-alias", "source.ts"),
				},
				"Read source",
				new AbortController(),
			)
			.then((result) => {
				readDone = true;
				return result;
			});
		const preview = app
			.call("edit/preview", {
				id: "pending-edit",
				edits: [
					{
						kind: "writeFile",
						path: join(prepared.path, "source.ts"),
						content: "reviewed edit",
					},
				],
			})
			.then((result) => {
				previewDone = true;
				return result;
			});
		try {
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(readDone).toBe(false);
			expect(previewDone).toBe(false);
			release();
			await checkout.ready;
			expect(await reading).toContain("committed source");
			expect((await preview).error).toBeUndefined();
			expect(await readFile(join(prepared.path, "source.ts"), "utf8")).toBe(
				"committed source",
			);
		} finally {
			release();
			await Promise.allSettled([reading, preview]);
		}
	});

	it("Stop cancels a tool waiting for checkout without running it afterwards", async () => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const finish = WorktreeManager.prototype.completeCheckout;
		vi.spyOn(WorktreeManager.prototype, "completeCheckout").mockImplementation(
			async function (path, signal) {
				await held;
				return finish.call(this, path, signal);
			},
		);
		let asked = false;
		let result: string | undefined;
		const app = await fixture(true, undefined, async function* () {
			asked = true;
			result = yield {
				type: "tool_request",
				request: {
					id: "blocked-write",
					tool: "writeFile",
					path: "must-not-exist.txt",
					content: "unexpected",
				},
				reason: "test cancellation",
			};
			yield { type: "done" };
		});
		try {
			await app.sessions.create({ id: "stop-checkout" });
			const accepted = await app.call("session/prompt", {
				sessionId: "stop-checkout",
				runId: "stop-checkout-run",
				prompt: "Hi",
				permissionMode: "unrestricted",
			});
			expect(accepted.error).toBeUndefined();
			await vi.waitFor(() => expect(asked).toBe(true));
			await app.call("session/cancel", { sessionId: "stop-checkout" });
			await vi.waitFor(() =>
				expect(
					app.messages.some(
						(m) =>
							m.params?.event?.type === "error" && m.params.event.cancelled,
					),
				).toBe(true),
			);
			release();
			await finish.call(
				new WorktreeManager(app.root),
				accepted.result.worktreePath,
			);
			expect(result).toBeUndefined();
			expect(
				execFileSync(
					"git",
					["-C", accepted.result.worktreePath, "status", "--porcelain"],
					{ encoding: "utf8" },
				),
			).not.toContain("must-not-exist");
		} finally {
			release();
		}
	});

	it("reports checkout failure without allowing tools to fall back to the original checkout", async () => {
		vi.spyOn(WorktreeManager.prototype, "completeCheckout").mockRejectedValue(
			new Error("checkout cannot write files"),
		);
		let result: string | undefined;
		const app = await fixture(true, undefined, async function* () {
			result = yield {
				type: "tool_request",
				request: { id: "read", tool: "readFile", path: "secret.txt" },
				reason: "Read source",
			};
			yield { type: "done" };
		});
		await writeFile(
			join(app.root, "secret.txt"),
			"original checkout must never be used",
		);
		await app.sessions.create({ id: "failed-checkout" });
		const accepted = await app.call("session/prompt", {
			sessionId: "failed-checkout",
			runId: "failed-checkout-run",
			prompt: "Hi",
		});
		expect(accepted.error).toBeUndefined();
		await vi.waitFor(() =>
			expect(
				app.messages.some(
					(m) =>
						m.params?.event?.type === "error" &&
						m.params.event.message.includes("checkout cannot write"),
				),
			).toBe(true),
		);
		expect(result).toContain("checkout cannot write files");
		expect(result).not.toContain("original checkout must never be used");
		expect(
			await new WorktreeManager(app.root).pendingCheckout(
				accepted.result.worktreePath,
			),
		).toBeDefined();
	});

	it("starts the model with committed policy while tools wait for remaining checkout", async () => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const finish = WorktreeManager.prototype.completeCheckout;
		vi.spyOn(WorktreeManager.prototype, "completeCheckout").mockImplementation(
			async function (path, signal) {
				await held;
				return finish.call(this, path, signal);
			},
		);
		let modelContext = "";
		let toolResult: string | undefined;
		let modelStarted = false;
		const app = await fixture(true, undefined, async function* (params) {
			modelContext = params.context.map((item) => item.content).join("\n");
			modelStarted = true;
			toolResult = yield {
				type: "tool_request",
				request: { id: "read", tool: "readFile", path: "source.ts" },
				reason: "Read isolated source",
			};
			yield { type: "done" };
		});
		await writeFile(join(app.root, "AGENTS.md"), "Required committed policy");
		await writeFile(join(app.root, "source.ts"), "isolated committed source");
		execFileSync("git", ["-C", app.root, "add", "AGENTS.md", "source.ts"]);
		execFileSync("git", [
			"-C",
			app.root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"policy and source",
		]);
		await writeFile(
			join(app.root, "source.ts"),
			"dirty original checkout must never be read",
		);
		try {
			await app.sessions.create({ id: "overlap" });
			const accepted = await app.call("session/prompt", {
				sessionId: "overlap",
				runId: "overlap-run",
				prompt: "Read source",
				permissionMode: "unrestricted",
			});
			expect(accepted.error).toBeUndefined();
			await vi.waitFor(() => expect(modelStarted).toBe(true));
			expect(modelContext).toContain("Required committed policy");
			expect(toolResult).toBeUndefined();
			expect(
				app.messages.some((m) => m.params?.event?.type === "run_started"),
			).toBe(true);
			release();
			await vi.waitFor(() =>
				expect(toolResult).toContain("isolated committed source"),
			);
			expect(toolResult).not.toContain("dirty original");
		} finally {
			release();
		}
	});

	it("does not load inactive chat transcripts when checking worktree ownership", async () => {
		const app = await fixture(false);
		await app.call("initialize", { protocolVersion: "1.0" });
		const list = vi.spyOn(app.sessions, "list");
		const server = app.server as unknown as {
			assertLocationAvailable(
				sessionId: string,
				location: unknown,
			): Promise<void>;
		};
		await server.assertLocationAvailable("new-chat", {
			path: app.root,
			mode: "shared",
		});
		expect(list).not.toHaveBeenCalled();
	});

	it("accepts a prompt promptly when optional endpoint and capability probes stall", async () => {
		const app = await fixture(false);
		const server = app.server as unknown as {
			currentEndpointName(model: string): Promise<string>;
			assertProviderSupports(params: unknown): Promise<void>;
		};
		vi.spyOn(server, "currentEndpointName").mockImplementation(
			() => new Promise(() => {}),
		);
		vi.spyOn(server, "assertProviderSupports").mockImplementation(
			() => new Promise(() => {}),
		);
		await app.sessions.create({ id: "slow-discovery" });
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const reply = await Promise.race([
				app.call("session/prompt", {
					sessionId: "slow-discovery",
					runId: "slow-1",
					model: "selected-model",
					prompt: "Hi",
				}),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new Error(
									"optional discovery delayed startup beyond two seconds",
								),
							),
						2_000,
					);
				}),
			]);
			expect(reply.error).toBeUndefined();
			expect(reply.result?.accepted).toBe(true);
		} finally {
			clearTimeout(timer);
		}
	});

	it("still refuses a known unsupported model before starting a run", async () => {
		const app = await fixture(false);
		const server = app.server as unknown as {
			assertProviderSupports(params: unknown): Promise<void>;
		};
		vi.spyOn(server, "assertProviderSupports").mockRejectedValue(
			new Error("selected model does not support tools"),
		);
		await app.sessions.create({ id: "unsupported" });
		const reply = await app.call("session/prompt", {
			sessionId: "unsupported",
			prompt: "Hi",
		});
		expect(reply.error?.message).toContain("does not support tools");
		expect((await app.sessions.get("unsupported"))?.runs).toHaveLength(0);
	});

	it("names once from the issue and task and never renames after completion or follow-ups", async () => {
		const namingRequests: Array<string | undefined> = [];
		const app = await fixture(true, async (_prompt, instruction) => {
			namingRequests.push(instruction);
			return "unrelated-generated-title";
		});
		const rename = vi.spyOn(WorktreeManager.prototype, "rename");
		const first = await app.call("session/prompt", {
			sessionId: "automatic",
			runId: "first",
			prompt: "PROJ-1901: User trails import",
		});
		expect(first.error).toBeUndefined();
		await waitFor(
			async () =>
				(await app.sessions.get("automatic"))?.runs.at(-1)?.status ===
				"completed",
		);
		const initial = (await app.sessions.get("automatic"))?.workLocation;
		expect(initial?.branch).toBe("hitchquill/proj-1901-user-trails-import");
		const followup = await app.call("session/prompt", {
			sessionId: "automatic",
			runId: "followup",
			prompt: "Any more comments to resolve on the MRs?",
		});
		expect(followup.error).toBeUndefined();
		await waitFor(
			async () =>
				(await app.sessions.get("automatic"))?.runs.at(-1)?.status ===
				"completed",
		);
		expect((await app.sessions.get("automatic"))?.workLocation).toEqual(
			initial,
		);
		expect(rename).not.toHaveBeenCalled();
		expect(
			namingRequests.some((instruction) =>
				instruction?.includes("branch slug"),
			),
		).toBe(false);
	});

	it.each([false, true])(
		"queues a second message during checkout preparation and reports a failure (%s)",
		async (fail) => {
			const app = await fixture();
			await app.sessions.create({ id: "starting" });
			const server = app.server as unknown as {
				assertLocationAvailable(
					sessionId: string,
					location: unknown,
					takeover?: boolean,
				): Promise<void>;
			};
			const validate = server.assertLocationAvailable.bind(server);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let validations = 0;
			vi.spyOn(server, "assertLocationAvailable").mockImplementation(
				async (...args) => {
					validations++;
					await gate;
					if (fail) throw new Error("checkout unavailable");
					return validate(...args);
				},
			);
			const first = app.call("session/prompt", {
				sessionId: "starting",
				runId: "first",
				prompt: "some work",
			});
			try {
				await waitFor(() => validations > 0);
				const second = app.call("session/prompt", {
					sessionId: "starting",
					runId: "second",
					prompt: "more work",
				});
				await waitFor(
					() =>
						validations > 1 ||
						app.messages.some((message) => message.result?.queued),
				);
				release();
				expect(Boolean((await first).error)).toBe(fail);
				expect((await second).result?.queued).toBe(true);
				if (fail) {
					expect(
						app.messages.some((message) =>
							message.params?.event?.message?.includes("remains queued"),
						),
					).toBe(true);
					expect(await app.sessions.listSteering("starting")).toHaveLength(1);
				}
			} finally {
				release();
				await first;
			}
		},
	);

	it("keeps an older chat in its workspace when the new-chat default is isolated", async () => {
		const app = await fixture();
		await app.sessions.create({ id: "legacy" });
		await app.sessions.append("legacy", {
			prompt: "Implement PROJ-1901 and open the MRs",
		});
		const prepare = vi.spyOn(WorktreeManager.prototype, "prepare");
		const result = await app.call("session/prompt", {
			sessionId: "legacy",
			runId: "follow-up",
			prompt: "Any more comments to resolve on the MRs?",
			worktreeDefault: "new",
			workLocationMode: undefined,
		});
		expect(result.error).toBeUndefined();
		expect(prepare).not.toHaveBeenCalled();
		expect((await app.sessions.get("legacy"))?.workLocation).toMatchObject({
			mode: "shared",
			path: await realpath(app.root),
		});
	});

	it("honors an explicit new-worktree choice for an older chat", async () => {
		const app = await fixture();
		await app.sessions.create({ id: "legacy-new" });
		await app.sessions.append("legacy-new", { prompt: "Previous work" });
		const result = await app.call("session/prompt", {
			sessionId: "legacy-new",
			runId: "new-task",
			prompt: "New isolated task",
			workLocationMode: "new",
			worktreeName: "explicit-task",
		});
		expect(result.error).toBeUndefined();
		expect((await app.sessions.get("legacy-new"))?.workLocation).toMatchObject({
			mode: "new",
			branch: "hitchquill/explicit-task",
		});
	});

	it("reuses one checkout and branch across ordinary messages", async () => {
		const app = await fixture();
		let path: string | undefined;
		for (let turn = 0; turn < 3; turn++) {
			const result = await app.call("session/prompt", {
				sessionId: "continuing",
				runId: `turn-${turn}`,
				prompt: `message ${turn}`,
			});
			expect(result.error).toBeUndefined();
			expect(result.result.queued).toBe(false);
			path ??= result.result.worktreePath;
			expect(result.result.worktreePath).toBe(path);
			await waitFor(
				async () =>
					(await app.sessions.get("continuing"))?.runs.at(-1)?.status ===
					"completed",
			);
		}
		const worktrees = execFileSync(
			"git",
			["-C", app.root, "worktree", "list", "--porcelain"],
			{ encoding: "utf8" },
		);
		expect(worktrees.match(/^worktree /gm)).toHaveLength(2);
		expect((await app.sessions.get("continuing"))?.workLocation?.branch).toBe(
			"hitchquill/message-0",
		);
	});

	it("creates distinct persisted roots and reuses a stored root on later prompts and resume", async () => {
		const app = await fixture();
		await app.sessions.create({ id: "first" });
		await app.sessions.create({ id: "second" });
		const first = await app.call("session/prompt", {
			sessionId: "first",
			runId: "run-1",
			prompt: "implement alpha change",
		});
		const second = await app.call("session/prompt", {
			sessionId: "second",
			runId: "run-2",
			prompt: "implement beta change",
		});
		expect(first.error).toBeUndefined();
		expect(second.error).toBeUndefined();
		const firstPath = (await app.sessions.get("first"))?.workLocation?.path;
		const secondPath = (await app.sessions.get("second"))?.workLocation?.path;
		expect(firstPath).toContain("/.hitchquill/worktrees/");
		expect(secondPath).not.toBe(firstPath);
		expect(first.result.worktreePath).toBe(firstPath);
		// The prompt answers before its run ends; resume refuses a running chat.
		await waitFor(
			async () =>
				(await app.sessions.get("first"))?.runs.at(-1)?.status === "completed",
		);
		const resumed = await app.call("session/resume", {
			sessionId: "first",
			runId: "run-1",
			newRunId: "run-3",
			prompt: "continue alpha",
		});
		expect(resumed.error).toBeUndefined();
		expect(resumed.result.worktreePath).toBe(firstPath);
		const stored = await app.call("session/workLocation/get", {
			sessionId: "first",
		});
		expect(stored.result.workLocation.path).toBe(firstPath);
		const listed = await app.call("session/workLocation/list");
		expect(listed.result.locations).toHaveLength(2);
	});

	it("carries on in the checkout when a merged chat's worktree was deleted", async () => {
		const app = await fixture();
		const first = await app.call("session/prompt", {
			sessionId: "merged",
			runId: "run-1",
			prompt: "implement gamma change",
		});
		expect(first.error).toBeUndefined();
		const path = first.result.worktreePath as string;
		await waitFor(
			async () =>
				(await app.sessions.get("merged"))?.runs.at(-1)?.status === "completed",
		);
		// Its branch holds nothing beyond the default branch: merged, then removed.
		await rm(path, { recursive: true, force: true });
		const next = await app.call("session/prompt", {
			sessionId: "merged",
			runId: "run-2",
			prompt: "is something broken?",
			workLocationMode: undefined,
		});
		expect(next.error).toBeUndefined();
		const root = await realpath(app.root);
		expect(next.result.worktreePath ?? root).toBe(root);
		const location = (await app.sessions.get("merged"))?.workLocation;
		expect(location?.mode).toBe("shared");
		expect(location?.path).toBe(root);
		await waitFor(() =>
			JSON.stringify(app.messages).includes(
				"carries on in the repository's checkout",
			),
		);
		await waitFor(
			async () =>
				(await app.sessions.get("merged"))?.runs.at(-1)?.status === "completed",
		);
	});

	it("makes a deleted worktree again when its branch has unmerged work", async () => {
		const app = await fixture();
		const first = await app.call("session/prompt", {
			sessionId: "unmerged",
			runId: "run-1",
			prompt: "implement delta change",
		});
		expect(first.error).toBeUndefined();
		const path = first.result.worktreePath as string;
		await waitFor(
			async () =>
				(await app.sessions.get("unmerged"))?.runs.at(-1)?.status ===
				"completed",
		);
		await writeFile(join(path, "work.txt"), "kept\n");
		execFileSync("git", ["-C", path, "add", "work.txt"]);
		execFileSync("git", [
			"-C",
			path,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-q",
			"-m",
			"work",
		]);
		await rm(path, { recursive: true, force: true });
		const next = await app.call("session/prompt", {
			sessionId: "unmerged",
			runId: "run-2",
			prompt: "carry on",
			workLocationMode: undefined,
		});
		expect(next.error).toBeUndefined();
		expect((await app.sessions.get("unmerged"))?.workLocation?.path).toBe(path);
		expect(await readFile(join(path, "work.txt"), "utf8")).toBe("kept\n");
		await waitFor(() =>
			JSON.stringify(app.messages).includes("was made again from"),
		);
		await waitFor(
			async () =>
				(await app.sessions.get("unmerged"))?.runs.at(-1)?.status ===
				"completed",
		);
	});

	it("rejects sharing an active worktree without takeover", async () => {
		const app = await fixture();
		await app.sessions.create({ id: "first" });
		await app.sessions.create({ id: "second" });
		await app.call("session/prompt", {
			sessionId: "first",
			runId: "run-1",
			prompt: "change alpha",
		});
		const location = (await app.sessions.get("first"))?.workLocation;
		expect(location).toBeDefined();
		await app.sessions.setWorkLocation("second", location!);
		const active = Reflect.get(app.server, "active") as Map<
			string,
			{ sessionId: string; workspaceRoot: string }
		>;
		active.set("simulated-other", {
			sessionId: "first",
			workspaceRoot: location!.path,
		});
		const rejected = await app.call("session/prompt", {
			sessionId: "second",
			runId: "run-2",
			prompt: "change beta",
		});
		expect(rejected.error?.message).toContain("in use by another active chat");
		active.delete("simulated-other");
		const takeover = await app.call("session/prompt", {
			sessionId: "second",
			runId: "run-3",
			prompt: "change beta",
			takeover: true,
		});
		expect(takeover.error).toBeUndefined();
	});

	it("never auto-renames explicit names and blocks user rename during a run", async () => {
		const app = await fixture(true, async () => "generated-branch-name");
		await app.sessions.create({ id: "named" });
		const prompt = await app.call("session/prompt", {
			sessionId: "named",
			runId: "run-1",
			prompt: "some work",
			worktreeName: "User Named Worktree",
			branchPrefix: "feature/",
		});
		expect(prompt.error).toBeUndefined();
		const before = (await app.sessions.get("named"))?.workLocation;
		expect(before).toMatchObject({
			nameSource: "user",
			branch: "feature/user-named-worktree",
		});
		const active = Reflect.get(app.server, "active") as Map<
			string,
			{ sessionId: string; workspaceRoot: string }
		>;
		active.set("simulated-running", {
			sessionId: "named",
			workspaceRoot: before!.path,
		});
		const blocked = await app.call("session/workLocation/rename", {
			sessionId: "named",
			worktreeName: "new-name",
		});
		expect(blocked.error?.message).toContain("run is active");
		active.delete("simulated-running");
		expect((await app.sessions.get("named"))?.workLocation).toEqual(before);
	});

	it("rejects explicit name collisions without silently suffixing the branch", async () => {
		const app = await fixture();
		await app.sessions.create({ id: "first" });
		await app.sessions.create({ id: "second" });
		const first = await app.call("session/prompt", {
			sessionId: "first",
			runId: "run-1",
			prompt: "first",
			worktreeName: "Same Branch",
		});
		expect(first.error).toBeUndefined();
		const second = await app.call("session/prompt", {
			sessionId: "second",
			runId: "run-2",
			prompt: "second",
			worktreeName: "Same Branch",
		});
		expect(second.error?.message).toContain("already exists");
		expect((await app.sessions.get("second"))?.workLocation).toBeUndefined();
		const retry = await app.call("session/prompt", {
			sessionId: "second",
			runId: "run-3",
			prompt: "retry with another name",
			worktreeName: "Available Branch",
		});
		expect(retry.error).toBeUndefined();
		expect(retry.result?.queued).toBe(false);
	});

	it("leaves non-Git directories untouched", async () => {
		const app = await fixture(false);
		await app.sessions.create({ id: "plain" });
		const result = await app.call("session/prompt", {
			sessionId: "plain",
			runId: "run-1",
			prompt: "edit plain directory",
		});
		expect(result.error).toBeUndefined();
		expect((await app.sessions.get("plain"))?.workLocation).toBeUndefined();
		expect(result.result.worktreePath).toBeUndefined();
	});
});

describe("prepare_worktree moves a chat that already has a location", () => {
	type Step = Record<string, unknown>;
	async function scripted() {
		const steps: Step[][] = [];
		const app = await fixture(true, undefined, async function* () {
			for (const [index, request] of (steps.shift() ?? []).entries())
				yield {
					type: "tool_request" as const,
					request: { id: `step-${index}`, ...request } as never,
					reason: "test",
				};
			yield { type: "done" as const };
		});
		let turn = 0;
		const run = async (sessionId: string, requests: Step[], extra = {}) => {
			steps.push(requests);
			const runId = `${sessionId}-${++turn}`;
			const reply = await app.call("session/prompt", {
				sessionId,
				runId,
				prompt: "Do the work",
				workLocationMode: undefined,
				permissionMode: "unrestricted",
				...extra,
			});
			expect(reply.error).toBeUndefined();
			await waitFor(async () =>
				["completed", "failed"].includes(
					(await app.sessions.get(sessionId))?.runs.find(
						(item) => item.id === runId,
					)?.status ?? "",
				),
			);
			await waitFor(
				() =>
					(Reflect.get(app.server, "active") as Map<string, unknown>).size ===
					0,
			);
			return app.messages
				.filter(
					(message) =>
						message.params?.runId === runId &&
						message.params?.event?.type === "tool_result",
				)
				.map((message) => String(message.params.event.result ?? ""));
		};
		const changes = () =>
			app.messages.filter(
				(message) =>
					message.params?.event?.type === "work_location_changed" ||
					message.params?.type === "work_location_changed",
			);
		return { app, run, changes };
	}

	it("moves a chat off the shared checkout into a new worktree and says so", async () => {
		const { app, run, changes } = await scripted();
		await run("shared-chat", [], { workLocationMode: "shared" });
		const root = await realpath(app.root);
		expect((await app.sessions.get("shared-chat"))?.workLocation).toMatchObject(
			{ mode: "shared", path: root },
		);
		const before = changes().length;
		const [result] = await run("shared-chat", [
			{ tool: "prepareWorktree", task: "PROJ-2000: Page context" },
			{ tool: "writeFile", path: "page.txt", content: "isolated" },
		]);
		const location = (await app.sessions.get("shared-chat"))?.workLocation;
		expect(location?.mode).toBe("new");
		expect(location?.branch).toBe("hitchquill/proj-2000-page-context");
		expect(JSON.parse(result!)).toMatchObject({
			outcome: "created",
			branch: location?.branch,
			switchedFrom: { path: root },
		});
		expect(changes().length).toBeGreaterThan(before);
		expect(await readFile(join(location!.path, "page.txt"), "utf8")).toBe(
			"isolated",
		);
		await expect(readFile(join(root, "page.txt"), "utf8")).rejects.toThrow();
	});

	it("makes a second worktree with fresh, and keeps the current one without it", async () => {
		const { app, run } = await scripted();
		await run("fresh-chat", [
			{ tool: "prepareWorktree", task: "PROJ-2001: First task" },
		]);
		const first = (await app.sessions.get("fresh-chat"))?.workLocation;
		expect(first?.branch).toBe("hitchquill/proj-2001-first-task");

		const prepare = vi.spyOn(WorktreeManager.prototype, "prepare");
		const [kept] = await run("fresh-chat", [
			{ tool: "prepareWorktree", task: "PROJ-2001: Follow-up" },
		]);
		expect(prepare).not.toHaveBeenCalled();
		expect(JSON.parse(kept!)).toMatchObject({
			outcome: "kept",
			branch: first?.branch,
		});

		const [fresh] = await run("fresh-chat", [
			{ tool: "prepareWorktree", task: "PROJ-2002: Unrelated", fresh: true },
			{ tool: "writeFile", path: "second.txt", content: "second" },
		]);
		const second = (await app.sessions.get("fresh-chat"))?.workLocation;
		expect(second?.branch).toBe("hitchquill/proj-2002-unrelated");
		expect(second?.path).not.toBe(first?.path);
		expect(JSON.parse(fresh!)).toMatchObject({
			outcome: "created",
			switchedFrom: { branch: first?.branch },
		});
		expect(await readFile(join(second!.path, "second.txt"), "utf8")).toBe(
			"second",
		);
		// The old worktree is left on disk with its branch.
		expect(
			(await new WorktreeManager(app.root).registered()).some(
				(item) => item.path === first?.path,
			),
		).toBe(true);
	});

	it("switches to an existing worktree by path and edits land there", async () => {
		const { app, run } = await scripted();
		await run("switch-chat", [
			{ tool: "prepareWorktree", task: "PROJ-2003: Start" },
		]);
		const existing = await realpath(
			await new WorktreeManager(app.root).create("existing-mr"),
		);
		const [result] = await run("switch-chat", [
			{
				tool: "prepareWorktree",
				task: "Continue the MR",
				existingPath: existing,
			},
			{ tool: "writeFile", path: "mr.txt", content: "mr work" },
		]);
		expect(JSON.parse(result!)).toMatchObject({
			outcome: "switched",
			workspaceRoot: existing,
		});
		expect((await app.sessions.get("switch-chat"))?.workLocation).toMatchObject(
			{ mode: "existing", path: existing },
		);
		expect(await readFile(join(existing, "mr.txt"), "utf8")).toBe("mr work");
	});

	it("refuses a worktree of another repository and leaves the chat where it was", async () => {
		const other = await mkdtemp(join(tmpdir(), "hitchquill-other-repo-"));
		try {
			execFileSync("git", ["init", "-q", other]);
			execFileSync("git", [
				"-C",
				other,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"initial",
			]);
			const { app, run } = await scripted();
			await run("cross-chat", [
				{ tool: "prepareWorktree", task: "PROJ-2004: Here" },
			]);
			const before = (await app.sessions.get("cross-chat"))?.workLocation;
			const [result] = await run("cross-chat", [
				{ tool: "prepareWorktree", task: "Elsewhere", existingPath: other },
			]);
			expect(result).toMatch(/^Tool failed:.*another repository/);
			expect((await app.sessions.get("cross-chat"))?.workLocation).toEqual(
				before,
			);
		} finally {
			await rm(other, { recursive: true, force: true });
		}
	});
});
