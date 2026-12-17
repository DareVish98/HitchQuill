import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitDeliveryManager, gitResult } from "../src/index.js";

const sh = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		},
	});

const repository = async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "gdh-")));
	sh(root, "init", "-q", "-b", "main");
	await writeFile(join(root, "a.txt"), "a\n");
	sh(root, "add", "a.txt");
	sh(root, "commit", "-q", "-m", "init");
	return root;
};

describe.skipIf(process.platform === "win32")("git calls", () => {
	it("never wait for a terminal prompt", async () => {
		const root = await repository();
		const result = await gitResult(root, [
			"-c",
			"alias.p=!echo $GIT_TERMINAL_PROMPT",
			"p",
		]);
		expect(result.stdout.trim()).toBe("0");
	});

	it("stop after their time limit", async () => {
		const root = await repository();
		const started = Date.now();
		await expect(
			gitResult(
				root,
				["-c", "alias.slow=!sleep 10", "slow"],
				undefined,
				{},
				{ timeoutMs: 300 },
			),
		).rejects.toThrow(/timed out/);
		expect(Date.now() - started).toBeLessThan(3_000);
	}, 10_000);

	it("stop when they print more than the limit", async () => {
		const root = await repository();
		await expect(
			gitResult(
				root,
				["-c", "alias.big=!yes | head -c 5000000", "big"],
				undefined,
				{},
				{ maxStdoutBytes: 1_000 },
			),
		).rejects.toThrow(/produced more than/);
	});

	it("survive git exiting before it reads its input", async () => {
		const root = await repository();
		// `git --version` never reads stdin: writing 10 MB to it is an EPIPE.
		const result = await gitResult(root, ["--version"], "x".repeat(10_000_000));
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(/^git version/);
	});
});

describe.skipIf(process.platform === "win32")("names given to git", () => {
	it("a remote cannot start with a dash", async () => {
		const root = await repository();
		const manager = new GitDeliveryManager(root);
		await expect(
			manager.preparePush({ remote: "--upload-pack=touch" }),
		).rejects.toThrow(/invalid remote name/);
		await expect(manager.preparePush({ remote: "-o" })).rejects.toThrow(
			/invalid remote name/,
		);
	});

	it("a base or start point cannot be an option", async () => {
		const root = await repository();
		const manager = new GitDeliveryManager(root);
		await expect(manager.workspaceSnapshot("--output=x")).rejects.toThrow(
			/invalid base revision/,
		);
		await expect(
			manager.prepareCreateBranch({
				branch: "feature",
				startPoint: "--upload-pack=touch",
			}),
		).rejects.toThrow(/invalid start point/);
		await expect(
			manager.prepareOpenWorktree({ taskId: "t1", base: "-x" }),
		).rejects.toThrow(/invalid base revision/);
	});
});
