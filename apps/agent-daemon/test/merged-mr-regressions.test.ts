import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

for (const existing of [true, false])
	it(
		existing
			? "preserves a legacy chat checkout and uncommitted work"
			: "preserves a no-project scheduled folder",
		async () => {
			const root = await realpath(
				await mkdtemp(join(tmpdir(), "hitchquill-audit351-")),
			);
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			git("init", "-q");
			git(
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--allow-empty",
				"-qm",
				"initial",
			);
			const legacy = existing
				? join(root, ".hitchquill", "worktrees", "legacy")
				: join(root, "scheduled", "task");
			if (existing) git("worktree", "add", "-b", "legacy", legacy, "HEAD");
			else await mkdir(legacy, { recursive: true });
			await writeFile(join(legacy, "in-progress.txt"), "important local work");
			const sessions = new SessionStore(
				join(root, ".hitchquill", "sessions.json"),
			);
			if (existing) {
				await sessions.create({
					id: "chat",
					contextMetadata: { workspaceRoot: legacy },
				});
				await sessions.beginRun("chat", "old-run", "continue editing", {});
				await sessions.updateRun("chat", "old-run", "completed");
			}
			const messages: any[] = [];
			const server = new AgentServer(
				{
					async *complete() {
						yield { type: "done" as const };
					},
				},
				(m) => messages.push(m),
				sessions,
				{
					workspaceRoot: root,
					workFolderRoots: [join(root, "scheduled")],
					harnesses: { defaultHarnessId: "native" },
				},
			);
			try {
				await server.receive({
					jsonrpc: "2.0",
					id: 1,
					method: "session/prompt",
					params: {
						sessionId: "chat",
						runId: "new-run",
						prompt: "continue editing",
						worktreeDefault: "new",
						...(!existing
							? { contextMetadata: { workspaceRoot: legacy } }
							: {}),
					},
				});
				const reply = messages.find((m) => m.id === 1);

				expect(reply.error).toBeUndefined();
				expect(reply.result.worktreePath).toBe(legacy);
				expect(await readFile(join(legacy, "in-progress.txt"), "utf8")).toBe(
					"important local work",
				);
				expect(
					await readFile(
						join(reply.result.worktreePath, "in-progress.txt"),
						"utf8",
					),
				).toBe("important local work");
			} finally {
				await server.shutdown();
				await rm(root, {
					recursive: true,
					force: true,
					maxRetries: 5,
					retryDelay: 100,
				});
			}
		},
	);

it("cleanup retains an active ordinary chat worktree", async () => {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hitchquill-audit-tidy-")),
	);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "-q");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-qm",
		"initial",
	);
	const sessions = new SessionStore(join(root, "sessions.json"));
	const messages: any[] = [];
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const server = new AgentServer(
		{
			async *complete() {
				yield {
					type: "tool_request" as const,
					request: {
						id: "prepare",
						tool: "prepareWorktree" as const,
						task: "Prepare code changes",
					},
					reason: "Code changes require isolation",
				};
				await gate;
				yield { type: "done" as const };
			},
		},
		(m) => messages.push(m),
		sessions,
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	try {
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "active-chat",
				runId: "active-run",
				prompt: "prepare code changes",
				permissionMode: "unrestricted",
			},
		});
		await waitFor(async () =>
			Boolean((await sessions.get("active-chat"))?.workLocation),
		);
		const path = (await sessions.get("active-chat"))!.workLocation!.path;
		expect((await sessions.get("active-chat"))?.runs.at(-1)?.status).toBe(
			"running",
		);
		const result = await (server as any).tidyTaskFolders(0);
		expect(result.removed).toBe(0);
		expect(await readFile(join(path, ".git"), "utf8")).toContain("gitdir:");
	} finally {
		release();
		await server.shutdown();
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	}
});

it("cross-chat messages retain the target permissions, including a persisted downgrade", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-audit-permissions-"));
	const store = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		},
		() => {},
		store,
		{ workspaceRoot: root },
	);
	try {
		await Reflect.get(server, "recovered");
		const caller = await store.create({ id: "caller" });
		const target = await store.create({
			id: "target",
			contextMetadata: {
				lastPermissionMode: "review",
				orchestrationParent: true,
				orchestrationPermissionMode: "unrestricted",
			},
		});
		// Keep messages queued so the assertion observes the policy actually dispatched.
		const { vi } = await import("vitest");
		vi.spyOn(server as any, "hasForegroundSession").mockReturnValue(true);
		await (server as any).messageAnyChat(
			{ permissionMode: "unrestricted" },
			caller,
			{ chatId: target.id, prompt: "change files" },
		);
		expect((await store.listSteering(target.id))[0].permissionMode).toBe(
			"review",
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/permissionMode",
			params: { sessionId: target.id, permissionMode: "sandbox" },
		});
		await (server as any).messageAnyChat(
			{ permissionMode: "unrestricted" },
			caller,
			{ chatId: target.id, prompt: "another change" },
		);
		expect((await store.listSteering(target.id))[1].permissionMode).toBe(
			"sandbox",
		);
		expect(
			(await store.get(target.id))?.contextMetadata.lastPermissionMode,
		).toBe("sandbox");
		const ordinary = await store.create({ id: "ordinary" });
		await (server as any).messageAnyChat(
			{ permissionMode: "unrestricted" },
			caller,
			{ chatId: ordinary.id, prompt: "change files" },
		);
		expect((await store.listSteering(ordinary.id))[0].permissionMode).toBe(
			"review",
		);
	} finally {
		await server.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

it("uses a browser open approval only for the first navigation", async () => {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-browser-approval-"));
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "done" as const };
			},
		},
		() => {},
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	try {
		await Reflect.get(server, "recovered");
		const { vi } = await import("vitest");
		const recent = Reflect.get(server, "recentWebHosts") as Map<string, number>;
		const allow = vi
			.spyOn(server as any, "allowNetworkRead")
			.mockImplementation(async () => {
				recent.set("run:10.0.0.1", Date.now());
			});
		recent.set("run:10.0.0.1", Date.now());
		const guard = (server as any).guardBrowserNavigation.bind(server);
		const params = {
			sessionId: "chat",
			runId: "run",
			permissionMode: "sandbox",
		};
		expect(
			await guard(params, () => ({ id: "open", tool: "browser" }), "10.0.0.1"),
		).toBe(true);
		expect(allow).not.toHaveBeenCalled();
		expect(
			await guard(params, () => ({ id: "click", tool: "browser" }), "10.0.0.1"),
		).toBe(true);
		expect(
			await guard(
				params,
				() => ({ id: "click-again", tool: "browser" }),
				"10.0.0.1",
			),
		).toBe(true);
		expect(allow).toHaveBeenCalledTimes(2);
	} finally {
		await server.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});
