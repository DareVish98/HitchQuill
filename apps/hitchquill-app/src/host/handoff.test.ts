import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRun } from "@hitchquill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importBundle, setHandoffDeps } from "./handoff.js";
import type { HostContext } from "./types.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const REMOTE = "https://git.example.test/team/app";

describe("a moved chat's branch", { timeout: 20_000 }, () => {
	let root: string;
	let origin: string;
	let here: string;
	const git = (cwd: string, ...args: string[]) =>
		execFileSync(
			"git",
			["-c", "user.name=T", "-c", "user.email=t@example.test", ...args],
			{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
	const commit = (cwd: string, name: string) => {
		writeFileSync(join(cwd, name), name);
		git(cwd, "add", ".");
		git(cwd, "commit", "-qm", name);
		return git(cwd, "rev-parse", "HEAD");
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "hq-handoff-"));
		origin = join(root, "origin");
		here = join(root, "app");
		mkdirSync(origin);
		git(origin, "init", "-qb", "main");
		commit(origin, "first");
		git(origin, "branch", "feature");
		git(root, "clone", "-q", origin, here);
		git(here, "branch", "feature", "origin/feature");
		git(origin, "checkout", "-q", "feature");
		// The clone's origin reads as the https address the bundle names.
		setHandoffDeps({
			run: async (command, args, options) =>
				args[0] === "remote" ? REMOTE : defaultRun(command, args, options),
		});
	});
	afterEach(() => {
		setHandoffDeps({ run: defaultRun });
		rmSync(root, { recursive: true, force: true });
	});

	const move = (kind: "cloud" | "computer", tip: string) =>
		importBundle(
			{
				environment: { kind, name: "Here" },
				dataDir: join(root, "data"),
				folders: async () => [{ path: here, name: "app", home: false }],
				client: async () => ({
					importSession: async () => ({ id: "new" }),
					setWorkLocation: async () => undefined,
				}),
			} as unknown as HostContext,
			{
				version: 1,
				title: "Chat",
				session: "{}",
				repo: {
					remote: REMOTE,
					branch: "feature",
					commit: tip,
					snapshot: false,
				},
				from: {
					environment: "computer",
					name: "There",
					folder: "/app",
					sessionId: SESSION,
				},
			},
		);

	it("moves on when it has nothing of its own", async () => {
		const tip = commit(origin, "second");
		const moved = await move("cloud", tip);
		expect(moved.notes).toBeUndefined();
		expect(git(here, "rev-parse", "feature")).toBe(tip);
		expect(git(here, "branch", "--show-current")).toBe("feature");
	});

	for (const kind of ["cloud", "computer"] as const)
		it(`keeps commits that were never pushed (${kind})`, async () => {
			git(here, "checkout", "-q", "feature");
			const mine = commit(here, "unpushed");
			git(here, "checkout", "-q", "main");
			const tip = commit(origin, "second");
			const moved = await move(kind, tip);
			expect(git(here, "rev-parse", "feature")).toBe(mine);
			expect(git(here, "rev-parse", "hitchquill/handoff-11111111")).toBe(tip);
			expect(moved.notes?.[0]).toContain("hitchquill/handoff-11111111");
		});

	it("leaves a branch the person has checked out alone, twice over", async () => {
		git(here, "checkout", "-q", "feature");
		const before = git(here, "rev-parse", "feature");
		const tip = commit(origin, "second");
		await move("computer", tip);
		const again = await move("computer", tip);
		expect(git(here, "rev-parse", "feature")).toBe(before);
		expect(git(here, "branch", "--show-current")).toBe("feature");
		expect(again.notes?.[0]).toContain("hitchquill/handoff-11111111-2");
	});
});
