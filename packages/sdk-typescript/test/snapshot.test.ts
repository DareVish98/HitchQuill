import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	looksLikeSecret,
	pushSnapshot,
	rebaseCheckout,
	remoteBranchCommit,
} from "../src/index.js";

// Real git: a bare "origin" and a checkout of it.
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repository() {
	const base = mkdtempSync(join(tmpdir(), "snapshot-"));
	const origin = join(base, "origin.git");
	git(base, "init", "--bare", "-b", "main", origin);
	const work = join(base, "work");
	git(base, "clone", origin, work);
	git(work, "config", "user.email", "ada@example.com");
	git(work, "config", "user.name", "Ada");
	writeFileSync(join(work, "a.txt"), "one\n");
	writeFileSync(join(work, ".gitignore"), "ignored.log\n");
	git(work, "add", "-A");
	git(work, "commit", "-m", "init");
	git(work, "push", "origin", "HEAD:main");
	return { base, origin, work };
}

const remoteBranches = (origin: string) =>
	git(
		origin,
		"for-each-ref",
		"--format=%(refname:short)",
		"refs/heads/hitchquill",
	)
		.split("\n")
		.filter(Boolean);

describe("pushSnapshot", () => {
	it("uses a clean, pushed checkout as it is and pushes nothing", async () => {
		const { origin, work } = repository();
		const snapshot = await pushSnapshot(work);
		expect(snapshot).toEqual({
			commit: git(work, "rev-parse", "HEAD"),
			included: 0,
			leftOut: [],
		});
		expect(remoteBranches(origin)).toEqual([]);
	});

	it("pushes an unpushed commit to a branch of its own", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "b.txt"), "two\n");
		git(work, "add", "-A");
		git(work, "commit", "-m", "not pushed");
		const head = git(work, "rev-parse", "HEAD");
		const snapshot = await pushSnapshot(work, { id: "abc123" });
		expect(snapshot).toMatchObject({
			commit: head,
			branch: "hitchquill/start-abc123",
			included: 0,
		});
		expect(git(origin, "rev-parse", "hitchquill/start-abc123")).toBe(head);
	});

	it("pushes from a repository with submodules, whatever the push settings say", async () => {
		const { base, origin, work } = repository();
		// A submodule, and the setting some people have to push submodules too:
		// git would then push the snapshot's commit inside the submodule, which
		// never had it ("src refspec ... must name a ref").
		const library = join(base, "library");
		git(base, "init", "-b", "main", library);
		git(library, "config", "user.email", "ada@example.com");
		git(library, "config", "user.name", "Ada");
		writeFileSync(join(library, "lib.txt"), "lib\n");
		git(library, "add", "-A");
		git(library, "commit", "-m", "lib");
		execFileSync(
			"git",
			[
				"-c",
				"protocol.file.allow=always",
				"submodule",
				"add",
				library,
				"vendor",
			],
			{ cwd: work },
		);
		git(work, "commit", "-m", "add submodule");
		git(work, "config", "push.recurseSubmodules", "on-demand");
		// The submodule has a commit of its own that exists nowhere else, on a
		// detached HEAD, and the snapshot records it.
		const inside = join(work, "vendor");
		git(inside, "config", "user.email", "ada@example.com");
		git(inside, "config", "user.name", "Ada");
		git(inside, "checkout", "--detach");
		writeFileSync(join(inside, "lib.txt"), "changed\n");
		git(inside, "commit", "-am", "local only");
		writeFileSync(join(work, "b.txt"), "two\n");
		const snapshot = await pushSnapshot(work, { id: "sub1" });
		expect(snapshot.branch).toBe("hitchquill/start-sub1");
		expect(remoteBranches(origin)).toEqual(["hitchquill/start-sub1"]);
	});

	it("pushes the snapshot to the branch name it is given, not hitchquill/start-<id>", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "b.txt"), "two\n");
		const snapshot = await pushSnapshot(work, {
			branch: "feature-x-cloud-fix-tests-start",
		});
		expect(snapshot.branch).toBe("feature-x-cloud-fix-tests-start");
		expect(git(origin, "rev-parse", "feature-x-cloud-fix-tests-start")).toBe(
			snapshot.commit,
		);
		expect(
			git(
				origin,
				"for-each-ref",
				"--format=%(refname:short)",
				"refs/heads/hitchquill",
			),
		).toBe("");
	});

	it("works from a detached HEAD, which has no branch to push", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "b.txt"), "two\n");
		git(work, "add", "-A");
		git(work, "commit", "-m", "detached");
		git(work, "checkout", "--detach");
		const snapshot = await pushSnapshot(work, { id: "d1" });
		expect(git(origin, "rev-parse", "hitchquill/start-d1")).toBe(
			snapshot.commit,
		);
	});

	it("includes changes and new files, honours .gitignore, and leaves the checkout alone", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "a.txt"), "one, edited\n");
		writeFileSync(join(work, "new.txt"), "brand new\n");
		mkdirSync(join(work, "src"));
		writeFileSync(join(work, "src", "deep.ts"), "export {}\n");
		writeFileSync(join(work, "ignored.log"), "noise\n");
		// A file the user has staged, and one they have not: both end up in it.
		writeFileSync(join(work, "staged.txt"), "staged\n");
		git(work, "add", "staged.txt");
		const before = {
			head: git(work, "rev-parse", "HEAD"),
			status: git(work, "status", "--porcelain"),
			index: git(work, "diff", "--cached", "--name-only"),
			branches: git(work, "branch", "--list"),
		};
		const snapshot = await pushSnapshot(work, { id: "w1" });
		expect(snapshot.included).toBe(4);
		expect(snapshot.branch).toBe("hitchquill/start-w1");
		const files = git(
			origin,
			"ls-tree",
			"-r",
			"--name-only",
			"hitchquill/start-w1",
		)
			.split("\n")
			.sort();
		expect(files).toEqual([
			".gitignore",
			"a.txt",
			"new.txt",
			"src/deep.ts",
			"staged.txt",
		]);
		expect(git(origin, "show", "hitchquill/start-w1:a.txt")).toBe(
			"one, edited",
		);
		// The snapshot sits on the person's own commit.
		expect(git(origin, "rev-parse", "hitchquill/start-w1^")).toBe(before.head);
		// Nothing here moved: not HEAD, not the status, not the index.
		expect({
			head: git(work, "rev-parse", "HEAD"),
			status: git(work, "status", "--porcelain"),
			index: git(work, "diff", "--cached", "--name-only"),
			branches: git(work, "branch", "--list"),
		}).toEqual(before);
		expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("one, edited\n");
	});

	it("records deletions, and works from a subdirectory", async () => {
		const { origin, work } = repository();
		mkdirSync(join(work, "pkg"));
		writeFileSync(join(work, "pkg", "x.txt"), "x\n");
		git(work, "add", "-A");
		git(work, "commit", "-m", "pkg");
		git(work, "push", "origin", "HEAD:main");
		git(work, "rm", "-q", "a.txt");
		await pushSnapshot(join(work, "pkg"), { id: "s1" });
		const files = git(
			origin,
			"ls-tree",
			"-r",
			"--name-only",
			"hitchquill/start-s1",
		);
		expect(files).not.toContain("a.txt");
		expect(files).toContain("pkg/x.txt");
	});

	it("leaves out new files that look like secrets or are very large, and says which", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, ".env"), "TOKEN=abc\n");
		writeFileSync(join(work, ".env.example"), "TOKEN=\n");
		writeFileSync(join(work, "server.pem"), "-----BEGIN-----\n");
		mkdirSync(join(work, "cfg"));
		writeFileSync(join(work, "cfg", "id_rsa"), "key\n");
		writeFileSync(join(work, "big.bin"), Buffer.alloc(6 * 1024 * 1024));
		writeFileSync(join(work, "fine.txt"), "fine\n");
		const snapshot = await pushSnapshot(work, { id: "sec" });
		expect(snapshot.leftOut.sort()).toEqual([
			".env",
			"big.bin",
			"cfg/id_rsa",
			"server.pem",
		]);
		const files = git(
			origin,
			"ls-tree",
			"-r",
			"--name-only",
			"hitchquill/start-sec",
		).split("\n");
		expect(files).toContain("fine.txt");
		expect(files).toContain(".env.example");
		for (const left of snapshot.leftOut) expect(files).not.toContain(left);
		// Still on disk here, of course.
		expect(readFileSync(join(work, ".env"), "utf8")).toBe("TOKEN=abc\n");
	});

	it("does not leave out a secret-named file the repository already tracks", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "dev.pem"), "public test cert\n");
		git(work, "add", "dev.pem");
		git(work, "commit", "-m", "test cert");
		git(work, "push", "origin", "HEAD:main");
		writeFileSync(join(work, "dev.pem"), "public test cert, renewed\n");
		const snapshot = await pushSnapshot(work, { id: "t" });
		expect(snapshot.leftOut).toEqual([]);
		expect(git(origin, "show", "hitchquill/start-t:dev.pem")).toContain(
			"renewed",
		);
	});

	it("treats a path with glob characters literally", async () => {
		const { origin, work } = repository();
		writeFileSync(join(work, "[a]*.pem"), "x\n");
		writeFileSync(join(work, "a.pem.txt"), "keep\n");
		writeFileSync(join(work, "b.txt"), "keep\n");
		const snapshot = await pushSnapshot(work, { id: "g" });
		expect(snapshot.leftOut).toEqual(["[a]*.pem"]);
		const files = git(
			origin,
			"ls-tree",
			"-r",
			"--name-only",
			"hitchquill/start-g",
		);
		expect(files).toContain("a.pem.txt");
		expect(files).toContain("b.txt");
	});

	it("refuses an enormous number of new files instead of pushing them", async () => {
		const { work } = repository();
		mkdirSync(join(work, "gen"));
		for (let i = 0; i < 2_001; i++)
			writeFileSync(join(work, "gen", `f${i}`), "");
		await expect(pushSnapshot(work)).rejects.toThrow(/2001 new files/);
	});

	it("works with no git identity configured", async () => {
		const { origin, work } = repository();
		git(work, "config", "--unset", "user.email");
		git(work, "config", "--unset", "user.name");
		writeFileSync(join(work, "z.txt"), "z\n");
		// Without this git guesses a name from the operating system's user.
		const saved = { ...process.env };
		process.env.GIT_CONFIG_GLOBAL = "/dev/null";
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = "user.useConfigOnly";
		process.env.GIT_CONFIG_VALUE_0 = "true";
		try {
			const snapshot = await pushSnapshot(work, { id: "noid" });
			expect(
				git(origin, "log", "-1", "--format=%an", "hitchquill/start-noid"),
			).toBe("HitchQuill");
			expect(snapshot.included).toBe(1);
		} finally {
			for (const key of [
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_NOSYSTEM",
				"GIT_CONFIG_COUNT",
				"GIT_CONFIG_KEY_0",
				"GIT_CONFIG_VALUE_0",
			])
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
		}
	});

	it("says why the push failed, in a line", async () => {
		const { work, origin } = repository();
		git(work, "remote", "set-url", "origin", join(origin, "does-not-exist"));
		writeFileSync(join(work, "z.txt"), "z\n");
		await expect(pushSnapshot(work, { id: "bad" })).rejects.toThrow(
			/^git could not push to origin: /,
		);
	});
});

/** A checkout on `feature`, which has one commit of its own, while origin's
 * main has moved on by one commit (a second clone pushed it). */
function behindMain(mainChange: { file: string; text: string }) {
	const { base, origin, work } = repository();
	git(work, "checkout", "-b", "feature");
	writeFileSync(join(work, "b.txt"), "feature work\n");
	git(work, "add", "-A");
	git(work, "commit", "-m", "feature commit");
	const other = join(base, "other");
	git(base, "clone", origin, other);
	git(other, "config", "user.email", "bob@example.com");
	git(other, "config", "user.name", "Bob");
	writeFileSync(join(other, mainChange.file), mainChange.text);
	git(other, "add", "-A");
	git(other, "commit", "-m", "main moved on");
	git(other, "push", "origin", "HEAD:main");
	git(work, "fetch", "origin", "main");
	return { origin, work };
}

describe("rebaseCheckout", () => {
	it("rebases the branch in place onto main, keeps a backup and keeps uncommitted files", async () => {
		const { work } = behindMain({ file: "c.txt", text: "from main\n" });
		writeFileSync(join(work, "dirty.txt"), "uncommitted\n");
		const before = git(work, "rev-parse", "HEAD");

		const result = await rebaseCheckout(work, "origin/main");

		expect(result.before).toBe(before);
		expect(result.after).toBe(git(work, "rev-parse", "HEAD"));
		expect(result.after).not.toBe(before);
		expect(result.stashConflicts).toEqual([]);
		// On top of main's newest commit, still on the same branch.
		expect(() =>
			git(work, "merge-base", "--is-ancestor", "origin/main", "HEAD"),
		).not.toThrow();
		expect(git(work, "branch", "--show-current")).toBe("feature");
		expect(existsSync(join(work, "c.txt"))).toBe(true);
		expect(existsSync(join(work, "b.txt"))).toBe(true);
		// The uncommitted file came back.
		expect(readFileSync(join(work, "dirty.txt"), "utf8")).toBe("uncommitted\n");
		// The old branch is one command away.
		expect(git(work, "rev-parse", result.backupRef)).toBe(before);
		expect(git(work, "stash", "list")).toBe("");
	});

	it("a conflict in the commits restores the branch and the uncommitted file exactly", async () => {
		const { work } = behindMain({ file: "a.txt", text: "two, from main\n" });
		git(work, "reset", "--hard", "HEAD~1");
		writeFileSync(join(work, "a.txt"), "two, from the feature\n");
		git(work, "add", "-A");
		git(work, "commit", "-m", "feature edits a.txt");
		writeFileSync(join(work, "dirty.txt"), "uncommitted\n");
		const before = git(work, "rev-parse", "HEAD");

		await expect(rebaseCheckout(work, "origin/main")).rejects.toThrow(
			/hit conflicts in a\.txt.*Nothing was changed/,
		);

		expect(git(work, "rev-parse", "HEAD")).toBe(before);
		expect(git(work, "branch", "--show-current")).toBe("feature");
		expect(readFileSync(join(work, "dirty.txt"), "utf8")).toBe("uncommitted\n");
		expect(git(work, "status", "--porcelain")).toBe("?? dirty.txt");
		expect(git(work, "stash", "list")).toBe("");
		// No backup left behind for a change that did not happen.
		expect(git(work, "for-each-ref", "refs/hitchquill/backup")).toBe("");
	});

	it("uncommitted changes that collide with main leave the rebase done, the stash kept and the files named", async () => {
		const { work } = behindMain({ file: "a.txt", text: "two, from main\n" });
		// The feature commit is fine; the uncommitted edit touches main's line.
		git(work, "reset", "--hard", "HEAD~1");
		writeFileSync(join(work, "b.txt"), "feature work\n");
		git(work, "add", "-A");
		git(work, "commit", "-m", "feature commit");
		writeFileSync(join(work, "a.txt"), "two, uncommitted\n");

		const result = await rebaseCheckout(work, "origin/main");

		expect(result.stashConflicts).toEqual(["a.txt"]);
		expect(git(work, "stash", "list")).not.toBe("");
		expect(() =>
			git(work, "merge-base", "--is-ancestor", "origin/main", "HEAD"),
		).not.toThrow();
	});

	it("refuses a detached HEAD and an unfinished rebase", async () => {
		const { work } = behindMain({ file: "c.txt", text: "from main\n" });
		git(work, "checkout", "--detach");
		await expect(rebaseCheckout(work, "origin/main")).rejects.toThrow(
			/no branch/,
		);
		git(work, "checkout", "feature");
		const gitDir = git(work, "rev-parse", "--absolute-git-dir");
		mkdirSync(join(gitDir, "rebase-merge"));
		await expect(rebaseCheckout(work, "origin/main")).rejects.toThrow(
			/already in progress/,
		);
	});

	it("says so when the target does not exist, and changes nothing", async () => {
		const { work } = behindMain({ file: "c.txt", text: "from main\n" });
		const before = git(work, "rev-parse", "HEAD");
		await expect(rebaseCheckout(work, "origin/nope")).rejects.toThrow(
			/Could not update this branch from origin\/nope/,
		);
		expect(git(work, "rev-parse", "HEAD")).toBe(before);
		expect(git(work, "for-each-ref", "refs/hitchquill/backup")).toBe("");
	});
});

describe("remoteBranchCommit", () => {
	it("returns the commit of a remote-tracking branch, and nothing for one that is not there", async () => {
		const { origin, work } = repository();
		expect(await remoteBranchCommit(work, "origin/main")).toBe(
			git(origin, "rev-parse", "main"),
		);
		expect(await remoteBranchCommit(work, "origin/nope")).toBeUndefined();
	});
});

describe("looksLikeSecret", () => {
	it("recognises the files people keep out of git", () => {
		for (const path of [
			".env",
			".env.local",
			"app/.env.production",
			".npmrc",
			"id_ed25519",
			"a/b/server.key",
			"cert.p12",
			"credentials.json",
			"secrets.yaml",
			"terraform.tfstate",
		])
			expect(looksLikeSecret(path), path).toBe(true);
		for (const path of [
			".env.example",
			"server.pem.example",
			"id_rsa.sample",
			"src/keyboard.ts",
			"monkey.txt",
			"README.md",
			"secretsanta.md",
		])
			expect(looksLikeSecret(path), path).toBe(false);
	});
});
