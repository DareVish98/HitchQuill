import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertBranchName,
	assertCloneUrl,
	type GitRunner,
	GitWorkspaceProvider,
} from "./git.js";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("assertCloneUrl", () => {
	it("accepts https", () => {
		expect(assertCloneUrl("https://gitlab.example/g/p.git").hostname).toBe(
			"gitlab.example",
		);
	});
	it.each([
		"http://gitlab.example/g/p.git",
		"ssh://git@gitlab.example/g/p.git",
		"file:///etc/passwd",
		"ext::sh -c id",
		"/local/path",
		"https://user:pw@gitlab.example/g/p.git",
	])("rejects %s", (url) => {
		expect(() => assertCloneUrl(url)).toThrow();
	});
});

describe("assertBranchName", () => {
	it("accepts the run branch", () => {
		expect(() => assertBranchName("hitchquill/7f3a-1")).not.toThrow();
	});
	it.each(["-x", "a..b", "a b", "", "a;b"])("rejects %j", (name) => {
		expect(() => assertBranchName(name)).toThrow();
	});
});

// Real clones and pushes: past the 5 second default when the whole repository
// runs its tests at once.
describe("GitWorkspaceProvider", { timeout: 30_000 }, () => {
	it("never puts the token on a command line", async () => {
		const seen: string[][] = [];
		const run: GitRunner = async (args) => {
			seen.push(args);
			return "";
		};
		const provider = new GitWorkspaceProvider({
			token: "glpat-secret",
			root: mkdtempSync(join(tmpdir(), "w-")),
			run,
		});
		await provider.prepare({
			repository: "https://gitlab.example/g/p.git",
			baseRef: "HEAD",
			branch: "hitchquill/r1",
		});
		expect(JSON.stringify(seen)).not.toContain("glpat-secret");
		expect(seen[0]).toContain("credential.helper=");
	});

	it("reads the token afresh for every command and retries once after a refusal", async () => {
		const tokens: string[] = [];
		let current = "old";
		let refused = false;
		const run: GitRunner = async (args, options) => {
			tokens.push(String(options.env.HITCHQUILL_GIT_TOKEN));
			if (args.includes("clone") && !refused) {
				refused = true;
				throw Object.assign(new Error("failed"), {
					stderr:
						"fatal: Authentication failed for 'https://gitlab.example/g/p.git'",
				});
			}
			return "";
		};
		const origins: string[] = [];
		const provider = new GitWorkspaceProvider({
			token: () => current,
			root: mkdtempSync(join(tmpdir(), "w-")),
			run,
			onAuthFailure: async () => {
				current = "renewed";
				return true;
			},
			onRepository: (origin) => origins.push(origin),
		});
		await provider.prepare({
			repository: "https://gitlab.example/g/p.git",
			baseRef: "HEAD",
			branch: "hitchquill/r1",
		});
		expect(origins).toEqual(["https://gitlab.example"]);
		// Refused with the old token, then run again with the renewed one.
		expect(tokens.slice(0, 2)).toEqual(["old", "renewed"]);
		expect(tokens.at(-1)).toBe("renewed");
	});

	it("starts from a base ref given as a branch name other than the default", async () => {
		const base = mkdtempSync(join(tmpdir(), "hitchquill-git-"));
		const bare = join(base, "origin.git");
		git(base, "init", "--bare", "-b", "main", bare);
		const seed = join(base, "seed");
		git(base, "clone", bare, seed);
		git(seed, "config", "user.email", "t@example.com");
		git(seed, "config", "user.name", "t");
		writeFileSync(join(seed, "a.txt"), "one\n");
		git(seed, "add", "-A");
		git(seed, "commit", "-m", "init");
		git(seed, "push", "origin", "HEAD:main");
		git(seed, "checkout", "-b", "feature");
		writeFileSync(join(seed, "feature.txt"), "feature\n");
		git(seed, "add", "-A");
		git(seed, "commit", "-m", "feature");
		git(seed, "push", "origin", "feature");
		const sha = git(seed, "rev-parse", "HEAD");
		const rewrite: GitRunner = async (args, options) => {
			const { execFile } = await import("node:child_process");
			return await new Promise<string>((resolve, reject) => {
				execFile(
					"git",
					["-c", `url.${bare}.insteadOf=https://example.test/r.git`, ...args],
					{ cwd: options.cwd, env: options.env },
					(error, stdout) => (error ? reject(error) : resolve(stdout)),
				);
			});
		};
		for (const baseRef of ["feature", "origin/feature", sha]) {
			const workspace = await new GitWorkspaceProvider({
				token: "t",
				root: mkdtempSync(join(tmpdir(), "w-")),
				run: rewrite,
			}).prepare({
				repository: "https://example.test/r.git",
				baseRef,
				branch: `hitchquill/from-${baseRef.slice(0, 8).replace("/", "-")}`,
			});
			expect(readFileSync(join(workspace.path, "feature.txt"), "utf8")).toBe(
				"feature\n",
			);
		}
	});

	it("does not retry an error that is not about credentials", async () => {
		let calls = 0;
		const provider = new GitWorkspaceProvider({
			token: "t",
			root: mkdtempSync(join(tmpdir(), "w-")),
			run: async () => {
				calls++;
				throw Object.assign(new Error("failed"), {
					stderr: "fatal: not found",
				});
			},
			onAuthFailure: async () => true,
		});
		await expect(
			provider.prepare({
				repository: "https://gitlab.example/g/p.git",
				baseRef: "HEAD",
				branch: "hitchquill/r1",
			}),
		).rejects.toThrow();
		expect(calls).toBe(1);
	});

	it("renames its branch to one nobody has, and pushes under the new name", async () => {
		const base = mkdtempSync(join(tmpdir(), "hitchquill-git-"));
		const bare = join(base, "origin.git");
		git(base, "init", "--bare", "-b", "main", bare);
		const seed = join(base, "seed");
		git(base, "clone", bare, seed);
		git(seed, "config", "user.email", "t@example.com");
		git(seed, "config", "user.name", "t");
		writeFileSync(join(seed, "a.txt"), "one\n");
		git(seed, "add", "-A");
		git(seed, "commit", "-m", "init");
		git(seed, "push", "origin", "HEAD:main");
		// A branch somebody already has.
		git(seed, "push", "origin", "HEAD:refs/heads/jdoe-PROJ-1-taken");
		const run: GitRunner = async (args, options) => {
			const { execFile } = await import("node:child_process");
			return await new Promise<string>((resolve, reject) => {
				execFile(
					"git",
					["-c", `url.${bare}.insteadOf=https://example.test/r.git`, ...args],
					{ cwd: options.cwd, env: options.env },
					(error, stdout) => (error ? reject(error) : resolve(stdout)),
				);
			});
		};
		const make = () =>
			new GitWorkspaceProvider({
				token: "t",
				root: mkdtempSync(join(tmpdir(), "w-")),
				run,
			});
		const input = {
			repository: "https://example.test/r.git",
			baseRef: "main",
			branch: "hitchquill/run-9",
		};
		const workspace = await make().prepare(input);
		// A branch that exists is never taken over.
		expect(await workspace.rename?.("jdoe-PROJ-1-taken")).toBe(false);
		expect(workspace.branch).toBe("hitchquill/run-9");
		// A name nobody has is used, and the work is pushed under it alone.
		expect(await workspace.rename?.("jdoe-PROJ-1234-Fix-the-thing")).toBe(true);
		expect(workspace.branch).toBe("jdoe-PROJ-1234-Fix-the-thing");
		expect(await workspace.rename?.("jdoe-PROJ-1234-Fix-the-thing")).toBe(
			false,
		);
		writeFileSync(join(workspace.path, "b.txt"), "two\n");
		await workspace.commitAndPush("work");
		const branches = git(
			bare,
			"for-each-ref",
			"--format=%(refname:short)",
			"refs/heads/",
		)
			.split("\n")
			.sort();
		expect(branches).toEqual([
			"jdoe-PROJ-1-taken",
			"jdoe-PROJ-1234-Fix-the-thing",
			"main",
		]);
		expect(git(bare, "show", "jdoe-PROJ-1234-Fix-the-thing:b.txt").trim()).toBe(
			"two",
		);
		// A branch this task has already pushed is not renamed from under it.
		expect(await workspace.rename?.("jdoe-PROJ-1234-another")).toBe(false);
		// An unsafe name is refused outright.
		await expect(workspace.rename?.("bad name; rm -rf")).rejects.toThrow(
			/invalid branch name/,
		);
	});

	it("clones, branches, pushes, and resumes from a pushed branch", () => {
		const base = mkdtempSync(join(tmpdir(), "hitchquill-git-"));
		const bare = join(base, "origin.git");
		git(base, "init", "--bare", "-b", "main", bare);
		const seed = join(base, "seed");
		git(base, "clone", bare, seed);
		git(seed, "config", "user.email", "t@example.com");
		git(seed, "config", "user.name", "t");
		writeFileSync(join(seed, "a.txt"), "one\n");
		git(seed, "add", "-A");
		git(seed, "commit", "-m", "init");
		git(seed, "push", "origin", "HEAD:main");

		const rewrite: GitRunner = async (args, options) => {
			const { execFile } = await import("node:child_process");
			return await new Promise<string>((resolve, reject) => {
				execFile(
					"git",
					["-c", `url.${bare}.insteadOf=https://example.test/r.git`, ...args],
					{ cwd: options.cwd, env: options.env },
					(error, stdout) => (error ? reject(error) : resolve(stdout)),
				);
			});
		};
		const make = () =>
			new GitWorkspaceProvider({
				token: "t",
				root: mkdtempSync(join(tmpdir(), "w-")),
				run: rewrite,
			});
		const input = {
			repository: "https://example.test/r.git",
			baseRef: "main",
			branch: "hitchquill/run-1",
		};
		return (async () => {
			const first = await make().prepare(input);
			expect(readFileSync(join(first.path, "a.txt"), "utf8")).toBe("one\n");
			// Nothing changed: no new commit, and no branch left on the remote
			// (a task that only reviews would otherwise leave one every run).
			const noop = await first.commitAndPush("noop");
			expect(noop.committed).toBe(false);
			expect(noop.unpushed).toBe(true);
			expect(
				git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/"),
			).toBe("main");
			writeFileSync(join(first.path, "b.txt"), "two\n");
			const pushed = await first.commitAndPush("add b");
			expect(pushed.committed).toBe(true);
			// The files changed since the task started.
			expect(pushed.files).toEqual(["b.txt"]);
			expect(git(bare, "rev-parse", "hitchquill/run-1")).toBe(pushed.commit);

			// A replacement pod picks up where the first stopped.
			const second = await make().prepare(input);
			expect(readFileSync(join(second.path, "b.txt"), "utf8")).toBe("two\n");
			expect((await second.commitAndPush("noop")).commit).toBe(pushed.commit);
		})();
	});
});
