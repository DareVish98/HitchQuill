import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderRunHooks } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	error?: { message?: string };
	params?: { event: Record<string, unknown> & { type: string } };
};

/** Runs one git_rebase_push call as the agent and returns what it got back. */
async function callTool(
	root: string,
	options: {
		permissionMode?: string;
		decide?: "approve" | "deny";
	} = {},
) {
	let result = "";
	const sessionId = `s-${randomUUID()}`;
	const runId = `r-${randomUUID()}`;
	const messages: Message[] = [];
	const provider = {
		complete(
			_input: PromptParams,
			_signal: AbortSignal,
			_hooks?: ProviderRunHooks,
		): AsyncGenerator<ProviderEvent, void, string | undefined> {
			return (async function* () {
				result =
					((yield {
						type: "tool_request",
						request: { id: "t1", tool: "gitRebasePush" },
						reason: "test",
					}) as string) ?? "";
				yield { type: "done" };
			})();
		},
	};
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	const events = (type: string) =>
		messages
			.filter(
				(m) => m.method === "session/update" && m.params?.event.type === type,
			)
			.map((m) => m.params?.event ?? { type });
	let nextId = 100;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await server.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => messages.some((m) => m.id === id));
		const reply = messages.find((m) => m.id === id);
		if (reply?.error) throw new Error(reply.error.message);
	};
	await call("session/prompt", {
		sessionId,
		runId,
		prompt: "go",
		context: [],
		permissionMode: options.permissionMode ?? "review",
	});
	if (options.decide) {
		await waitFor(() => events("approval_request").length > 0);
		await call("approval/decide", {
			sessionId,
			runId,
			requestId: "t1",
			decision: options.decide,
		});
	}
	await waitFor(() => events("done").length > 0 || events("error").length > 0);
	return { result, approvals: events("approval_request") };
}

describe("the git_rebase_push tool", () => {
	it("asks even when the chat never asks, and a no changes nothing", async () => {
		const { root, remote } = await scenario();
		const before = git(root, "rev-parse", "HEAD").trim();
		const { result, approvals } = await callTool(root, {
			permissionMode: "bypass",
			decide: "deny",
		});
		expect(approvals).toHaveLength(1);
		expect(approvals[0]).toMatchObject({ effect: "git" });
		expect(String(approvals[0]?.reason)).toContain("Rebase feat");
		expect(result).toMatch(/not approved/);
		expect(git(root, "rev-parse", "HEAD").trim()).toBe(before);
		expect(git(remote, "rev-parse", "refs/heads/feat").trim()).toBe(before);
	}, 60_000);

	it("rebases and force-pushes once approved", async () => {
		const { root, remote } = await scenario();
		const before = git(root, "rev-parse", "HEAD").trim();
		const { result } = await callTool(root, { decide: "approve" });
		const after = git(root, "rev-parse", "HEAD").trim();
		expect(after).not.toBe(before);
		expect(JSON.parse(result)).toMatchObject({
			changed: true,
			branch: "feat",
			previousCommit: before,
		});
		expect(git(remote, "rev-parse", "refs/heads/feat").trim()).toBe(after);
		expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(
			git(remote, "rev-parse", "refs/heads/main").trim(),
		);
	}, 60_000);

	it("says why it can't, without asking, when the branch is shared", async () => {
		const { root } = await scenario();
		git(root, "switch", "-q", "main");
		const { result, approvals } = await callTool(root);
		expect(approvals).toHaveLength(0);
		expect(result).toMatch(/shared branch/);
	}, 60_000);
});

/** A pushed `feat` branch with one commit, and a newer commit on the remote's
 * main that `feat` does not have yet. */
async function scenario(): Promise<{ root: string; remote: string }> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-rebase-tool-"));
	const remote = await mkdtemp(
		join(tmpdir(), "hitchquill-rebase-tool-remote.git-"),
	);
	git(remote, "init", "--bare", "-q", "-b", "main");
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await writeFile(join(root, ".gitignore"), ".hitchquill/\n");
	await writeFile(join(root, "tracked.txt"), "base\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "initial");
	git(root, "remote", "add", "origin", remote);
	git(root, "push", "-q", "-u", "origin", "main");
	git(root, "switch", "-q", "-c", "feat");
	await writeFile(join(root, "feature.txt"), "feature\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "feature");
	git(root, "push", "-q", "-u", "origin", "feat");
	git(root, "switch", "-q", "main");
	await writeFile(join(root, "news.txt"), "news\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "news");
	git(root, "push", "-q", "origin", "main");
	git(root, "reset", "-q", "--hard", "HEAD~1");
	git(root, "fetch", "-q", "origin");
	git(root, "remote", "set-head", "origin", "main");
	git(root, "switch", "-q", "feat");
	return { root, remote };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}
