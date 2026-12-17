import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectBranch, remoteHasBranch } from "../src/index.js";

// Real git: a bare origin, the chat's checkout, and a second clone that moves
// the remote's main on without the checkout knowing.
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function setup() {
	const base = mkdtempSync(join(tmpdir(), "branch-info-"));
	const origin = join(base, "origin.git");
	git(base, "init", "--bare", "-b", "main", origin);
	const work = join(base, "work");
	git(base, "clone", origin, work);
	for (const dir of [work]) {
		git(dir, "config", "user.email", "ada@example.com");
		git(dir, "config", "user.name", "Ada");
	}
	writeFileSync(join(work, "a.txt"), "one\n");
	git(work, "add", "-A");
	git(work, "commit", "-m", "init");
	git(work, "push", "origin", "HEAD:main");
	return { base, origin, work };
}

/** Two commits on the remote's main that the checkout has not fetched. */
function moveMainOn(base: string, origin: string) {
	const other = join(base, "other");
	git(base, "clone", origin, other);
	git(other, "config", "user.email", "bob@example.com");
	git(other, "config", "user.name", "Bob");
	for (const name of ["b.txt", "c.txt"]) {
		writeFileSync(join(other, name), name);
		git(other, "add", "-A");
		git(other, "commit", "-m", name);
	}
	git(other, "push", "origin", "HEAD:main");
}

describe("what /cloud knows about the chat's branch", () => {
	it("knows the branch, that the remote has it, and fetches main to say how far behind it is", async () => {
		const { base, origin, work } = setup();
		git(work, "checkout", "-b", "jdoe-PROJ-1520-linker");
		git(work, "push", "origin", "jdoe-PROJ-1520-linker");
		moveMainOn(base, origin);
		const info = await inspectBranch(work);
		expect(info).toEqual({
			branch: "jdoe-PROJ-1520-linker",
			defaultBranch: "main",
			remoteHasBranch: true,
			behindDefault: 2,
		});
	});

	it("says the remote lacks a branch that is only here, and is not behind when it is level", async () => {
		const { work } = setup();
		git(work, "checkout", "-b", "only-here");
		expect(await inspectBranch(work)).toEqual({
			branch: "only-here",
			defaultBranch: "main",
			remoteHasBranch: false,
			behindDefault: 0,
		});
	});

	it("has no branch on a detached HEAD", async () => {
		const { work } = setup();
		git(work, "checkout", "--detach");
		const info = await inspectBranch(work);
		expect(info.branch).toBeUndefined();
		expect(info.remoteHasBranch).toBe(false);
		expect(info.defaultBranch).toBe("main");
	});

	it("answers what it can when git cannot reach the remote", async () => {
		const { origin, work } = setup();
		git(work, "remote", "set-url", "origin", join(origin, "gone"));
		const info = await inspectBranch(work);
		expect(info.branch).toBe("main");
		expect(info.remoteHasBranch).toBe(false);
	});

	it("asks the remote whether it has a branch", async () => {
		const { work } = setup();
		expect(await remoteHasBranch(work, "main")).toBe(true);
		expect(await remoteHasBranch(work, "cloud/not-there")).toBe(false);
	});
});
