import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptParams, ToolRequest } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import {
	folderSlug,
	isInside,
	isStrictlyInsideAny,
	stepFolderPath,
} from "../src/work-folders.js";
import { waitFor } from "./support/wait-for.js";

// A business user has no project: their window has no repository, so each step
// of an orchestration could not get a git worktree and the orchestration could
// not start. A step now gets a folder of its own beside the others.

async function setup(opts: { git?: boolean } = {}) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-no-repo-"));
	const workspace = join(root, "workspace");
	const hitchquill = join(root, "HitchQuill");
	await mkdir(workspace, { recursive: true });
	await mkdir(hitchquill, { recursive: true });
	if (opts.git) {
		execFileSync("git", ["init", "-q", workspace]);
		await writeFile(join(workspace, "README.md"), "x\n");
		execFileSync("git", ["-C", workspace, "add", "README.md"]);
		execFileSync("git", [
			"-C",
			workspace,
			"-c",
			"user.name=T",
			"-c",
			"user.email=t@example.com",
			"commit",
			"-qm",
			"initial",
		]);
	}
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: workspace, workFolderRoots: [hitchquill] },
	);
	const sessions = Reflect.get(server, "sessions") as SessionStore;
	const execute = Reflect.get(server, "executeChatTaskTool") as (
		params: unknown,
		request: unknown,
	) => Promise<string>;
	const create = async (
		parentMetadata: Record<string, unknown>,
		title = "Q3 summary",
	) => {
		const parent = await sessions.create({
			title: "Pull Q3 results into one summary",
			contextMetadata: { orchestrationParent: true, ...parentMetadata },
		});
		const params = {
			...PromptParams.parse({
				sessionId: parent.id,
				prompt: "Coordinate",
				context: [],
				images: [],
			}),
			runId: "parent-run",
		};
		const request = ToolRequest.parse({
			id: `child-${title}`,
			tool: "chatTask",
			action: "create",
			title,
			prompt: "Write the summary.",
		});
		const result = JSON.parse(await execute.call(server, params, request)) as {
			chatId: string;
			worktreePath: string;
		};
		return { parent, result };
	};
	return {
		root,
		workspace,
		hitchquill,
		server,
		sessions,
		create,
		done: async () => {
			await server.shutdown();
			// A step's last background write can land while the folder is being
			// removed (ENOTEMPTY); removing it again is the fix, not a skipped check.
			await rm(root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		},
	};
}

describe("orchestration without a repository", () => {
	it("gives a step a folder of its own under the folder the host named", async () => {
		const t = await setup();
		try {
			const { parent, result } = await t.create({
				orchestrationFolderRoot: t.hitchquill,
			});
			const real = await realpath(result.worktreePath);
			expect((await stat(real)).isDirectory()).toBe(true);
			// ~/HitchQuill/<orchestration>-<parent id>/<step>-<step id>
			expect(real.startsWith(`${await realpath(t.hitchquill)}/`)).toBe(true);
			expect(real).toContain(
				`pull-q3-results-into-one-summary-${parent.id.slice(0, 8)}`,
			);
			expect(real).toContain(`q3-summary-${result.chatId.slice(0, 8)}`);
			const child = await t.sessions.get(result.chatId);
			expect(child?.contextMetadata.workspaceRoot).toBe(result.worktreePath);
			expect(child?.contextMetadata.plainFolder).toBe(true);
			// No git, so no base commit to propose an integration against.
			expect(child?.contextMetadata.worktreeBaseCommit).toBeUndefined();
			// And the step actually ran there: it finished without an error.
			await waitFor(
				async () =>
					["completed", "failed"].includes(
						(await t.sessions.get(result.chatId))?.runs.at(-1)?.status ?? "",
					),
				{ intervalMs: 20 },
			);
			const run = (await t.sessions.get(result.chatId))?.runs.at(-1);
			expect({ status: run?.status, error: run?.error }).toEqual({
				status: "completed",
				error: undefined,
			});
		} finally {
			await t.done();
		}
	});

	it("keeps steps side by side, each in its own folder", async () => {
		const t = await setup();
		try {
			const first = await t.create(
				{ orchestrationFolderRoot: t.hitchquill },
				"Gather",
			);
			const second = await t.create(
				{ orchestrationFolderRoot: t.hitchquill },
				"Gather",
			);
			// Two orchestrations, or two steps of one: never the same folder.
			expect(first.result.worktreePath).not.toBe(second.result.worktreePath);
		} finally {
			await t.done();
		}
	});

	it("shares the workspace folder when the host named none, or somewhere it may not use", async () => {
		const t = await setup();
		try {
			for (const metadata of [
				{},
				{ orchestrationFolderRoot: "/etc" },
				{
					orchestrationFolderRoot: join(t.hitchquill, "..", "..", "elsewhere"),
				},
			]) {
				const { result } = await t.create(metadata);
				// A person working from a folder of many repositories has the steps
				// work in that folder: a folder of its own per step could reach none
				// of their code.
				const real = await realpath(result.worktreePath);
				expect(real).toBe(await realpath(t.workspace));
				const child = await t.sessions.get(result.chatId);
				expect(child?.contextMetadata.plainFolder).toBe(true);
			}
		} finally {
			await t.done();
		}
	});

	it("still gives a step a git worktree when there is a repository", async () => {
		const t = await setup({ git: true });
		try {
			const { result } = await t.create({
				orchestrationFolderRoot: t.hitchquill,
			});
			expect(result.worktreePath).toContain("/.hitchquill/worktrees/");
			const child = await t.sessions.get(result.chatId);
			expect(child?.contextMetadata.plainFolder).toBeUndefined();
			expect(typeof child?.contextMetadata.worktreeBaseCommit).toBe("string");
		} finally {
			await t.done();
		}
	});
});

describe("a chat that names its own folder", () => {
	async function root() {
		const t = await setup();
		const validate = Reflect.get(t.server, "validateMultitaskWorktree") as (
			path: unknown,
		) => Promise<string | undefined>;
		return { t, validate: (p: unknown) => validate.call(t.server, p) };
	}

	it("may work in a folder under the allowed root", async () => {
		const { t, validate } = await root();
		try {
			const folder = join(t.hitchquill, "chat-2026-11-13-abc123");
			await mkdir(folder, { recursive: true });
			expect(await validate(folder)).toBe(await realpath(folder));
		} finally {
			await t.done();
		}
	});

	it("is refused the allowed root itself, a folder outside it, and a path that climbs out", async () => {
		const { t, validate } = await root();
		try {
			await mkdir(join(t.root, "elsewhere"), { recursive: true });
			await expect(validate(t.hitchquill)).rejects.toThrow();
			await expect(validate(join(t.root, "elsewhere"))).rejects.toThrow();
			await expect(
				validate(join(t.hitchquill, "..", "elsewhere")),
			).rejects.toThrow();
			// The workspace folder itself is where the daemon works anyway: the steps
			// of an orchestration with no repository share it.
			expect(await validate(t.workspace)).toBe(await realpath(t.workspace));
			expect(await validate(undefined)).toBeUndefined();
		} finally {
			await t.done();
		}
	});
});

describe("work folder rules", () => {
	it("names a folder safely", () => {
		expect(folderSlug("Pull Q3 results into one summary!")).toBe(
			"pull-q3-results-into-one-summary",
		);
		expect(folderSlug("../../etc/passwd")).toBe("etc-passwd");
		expect(folderSlug("   ")).toBe("chat");
		expect(folderSlug("", "step")).toBe("step");
		expect(folderSlug("x".repeat(100)).length).toBeLessThanOrEqual(40);
	});

	it("tells inside from outside, after normalising ..", () => {
		expect(isInside("/a/b/c", "/a/b")).toBe(true);
		expect(isInside("/a/b", "/a/b")).toBe(true);
		expect(isInside("/a/bc", "/a/b")).toBe(false);
		expect(isInside("/a/b/../c", "/a/b")).toBe(false);
		expect(isStrictlyInsideAny("/a/b", ["/a/b"])).toBe(false);
		expect(isStrictlyInsideAny("/a/b/c", ["/x", "/a/b"])).toBe(true);
	});

	it("lays steps out side by side under one folder for the orchestration", () => {
		expect(
			stepFolderPath({
				base: "/Users/me/HitchQuill",
				parentTitle: "Q3 summary",
				parentId: "0123456789abcdef",
				stepTitle: "Gather the numbers",
				stepId: "fedcba9876543210",
			}),
		).toBe(
			"/Users/me/HitchQuill/q3-summary-01234567/gather-the-numbers-fedcba98",
		);
	});
});

describe("the first prompt of a chat", () => {
	async function prompt(workspaceRoot: string | undefined) {
		const t = await setup();
		const sent: Array<{ id?: number; error?: unknown }> = [];
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => sent.push(message as { id?: number; error?: unknown }),
			new SessionStore(join(t.root, "chat-sessions.json")),
			{ workspaceRoot: t.workspace, workFolderRoots: [t.hitchquill] },
		);
		const store = Reflect.get(server, "sessions") as SessionStore;
		const folder = join(t.hitchquill, "chat-2026-11-13-abc123");
		await mkdir(folder, { recursive: true });
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "business-chat",
				runId: "run-1",
				prompt: "Make me a summary",
				permissionMode: "review",
				contextMetadata: {
					workspaceRoot: workspaceRoot === "folder" ? folder : workspaceRoot,
				},
			},
		});
		await waitFor(
			async () =>
				["completed", "failed"].includes(
					(await store.get("business-chat"))?.runs.at(-1)?.status ?? "",
				),
			{ intervalMs: 20 },
		);
		return {
			session: await store.get("business-chat"),
			folder: await realpath(folder),
			reply: sent.find((message) => message.id === 1),
			done: async () => {
				await server.shutdown();
				await t.done();
			},
		};
	}

	it("can name the folder the chat works in, and later prompts keep it", async () => {
		const run = await prompt("folder");
		try {
			expect(run.reply?.error).toBeUndefined();
			expect(run.session?.runs.at(-1)?.status).toBe("completed");
			// Saved with the chat, so the next prompt continues there.
			expect(run.session?.contextMetadata.workspaceRoot).toBe(run.folder);
		} finally {
			await run.done();
		}
	});

	it("is not broken by a folder it may not use: that name is ignored", async () => {
		const run = await prompt("/etc");
		try {
			expect(run.reply?.error).toBeUndefined();
			expect(run.session?.runs.at(-1)?.status).toBe("completed");
			expect(run.session?.contextMetadata.workspaceRoot).toBeUndefined();
		} finally {
			await run.done();
		}
	});
});
