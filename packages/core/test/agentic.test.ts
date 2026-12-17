import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CheckpointStore,
	changedLinesFromPatch,
	commandGrantOptions,
	defaultGrantPattern,
	GitDeliveryManager,
	heuristicCommitMessage,
	isReadOnlyCommand,
	isReadOnlyMode,
	parseCommitSuggestion,
	parseReviewFindings,
} from "../src/index.js";

describe("read-only classification", () => {
	it("treats only the internal ask mode as read-only, regardless of case", () => {
		// A plan never takes tools away from the agent.
		expect(isReadOnlyMode("Plan")).toBe(false);
		expect(isReadOnlyMode("Ask")).toBe(true);
		expect(isReadOnlyMode("ask")).toBe(true);
		expect(isReadOnlyMode("Agent")).toBe(false);
		expect(isReadOnlyMode(undefined)).toBe(false);
	});

	it("allows inspection commands and rejects mutating ones", () => {
		for (const [command, args] of [
			["git", ["status"]],
			["git", ["-C", "repo", "log", "--oneline", "-5"]],
			["git", ["diff", "HEAD~1"]],
			["git", ["branch", "-a"]],
			["git", ["remote", "-v"]],
			["rg", ["TODO", "src"]],
			["find", [".", "-name", "*.ts"]],
			["gh", ["pr", "view", "12"]],
			["pnpm", ["--filter", "x", "why", "zod"]],
			["node", ["--version"]],
			["git", ["--no-pager", "log", "-1"]],
			["rg", ["--glob", "*.ts", "pre"]],
			["uniq", ["-c", "in.txt"]],
		] as const)
			expect(isReadOnlyCommand(command, [...args]), command).toBe(true);
		for (const [command, args] of [
			["git", ["push", "origin", "main"]],
			["git", ["commit", "-m", "x"]],
			["git", ["branch", "feature"]],
			["git", ["branch", "-D", "feature"]],
			["git", ["diff", "--output=patch.txt"]],
			["git", ["stash"]],
			["find", [".", "-delete"]],
			["sed", ["-i", "s/a/b/", "file"]],
			["npm", ["test"]],
			["rm", ["-rf", "dist"]],
			["bash", ["-c", "ls"]],
			["gh", ["pr", "merge", "12"]],
			// "Read" commands that can run another program or write a file.
			["git", ["-c", "core.pager=sh -c id", "log"]],
			["git", ["-c", "diff.external=./x", "diff"]],
			["git", ["--config-env=core.pager=X", "show"]],
			["git", ["-p", "log"]],
			["git", ["diff", "--ext-diff"]],
			["git", ["grep", "-Ovim", "TODO"]],
			["git", ["grep", "--open-files-in-pager=vim", "TODO"]],
			["rg", ["--pre", "./x", "TODO"]],
			["rg", ["--pre=./x", "TODO"]],
			["tree", ["-o", "out.txt"]],
			["uniq", ["in.txt", "out.txt"]],
			["sort", ["--compress-program=./x", "file"]],
		] as const)
			expect(isReadOnlyCommand(command, [...args]), command).toBe(false);
	});
});

describe("command grant options", () => {
	it("never offers a bare git wildcard for a mutating subcommand", () => {
		const options = commandGrantOptions("git", ["push", "origin", "x"]);
		expect(options.map((option) => option.commandPattern)).toEqual([
			"git push origin x",
			"git push *",
		]);
		expect(options.map((option) => option.commandPattern)).not.toContain(
			"git *",
		);
		expect(options[0]?.label).toBe("Always allow `git push origin x`");
		expect(defaultGrantPattern("git", ["push", "origin", "x"])).toBe(
			"git push origin x",
		);
	});

	it("broadens read-only and routine commands to the subcommand", () => {
		expect(defaultGrantPattern("git", ["show", "abc:file"])).toBe("git show *");
		expect(defaultGrantPattern("npm", ["test", "--", "foo"])).toBe(
			"npm test *",
		);
		expect(defaultGrantPattern("rg", ["x"])).toBe("rg *");
		// the same command with other options is the same command type
		expect(defaultGrantPattern("git", ["status"])).toBe("git status *");
		expect(defaultGrantPattern("ls", [])).toBe("ls *");
	});

	it("grants a shell or interpreter by its type, not the script it was given", () => {
		for (const [command, args] of [
			["bash", ["-c", "cd app && git status"]],
			["sh", ["-c", "kubectl get pods -n x | head"]],
			["/bin/zsh", ["-lc", "echo hi"]],
			["node", ["scripts/build.mjs", "--fast"]],
			["python3", ["-m", "pytest"]],
		] as const) {
			const options = commandGrantOptions(command, [...args]);
			const wide = options.at(-1);
			expect(wide?.commandPattern, command).toBe(
				`${command.replace(/^\/bin\//, "")} *`,
			);
			expect(wide?.label, command).toContain("every");
			expect(defaultGrantPattern(command, [...args]), command).toBe(
				wide?.commandPattern,
			);
		}
	});

	it("still keeps destructive and privileged commands exact", () => {
		for (const [command, args] of [
			["rm", ["-rf", "dist"]],
			["sudo", ["ls"]],
			["curl", ["https://x"]],
			["ssh", ["host", "ls"]],
			["xargs", ["rm"]],
			["eval", ["x"]],
			["env", ["FOO=1", "ls"]],
		] as const)
			expect(
				commandGrantOptions(command, [...args]).map((o) => o.commandPattern),
				command,
			).toHaveLength(1);
	});

	it("keeps dangerous commands exact", () => {
		expect(
			commandGrantOptions("rm", ["-rf", "dist"]).map(
				(option) => option.commandPattern,
			),
		).toEqual(["rm -rf dist"]);
		expect(defaultGrantPattern("curl", ["https://x"])).toBe("curl https://x");
	});
});

describe("review and commit helpers", () => {
	const patch = [
		"diff --git a/src/a.ts b/src/a.ts",
		"index 1..2 100644",
		"--- a/src/a.ts",
		"+++ b/src/a.ts",
		"@@ -1,2 +1,3 @@",
		" keep",
		"+added one",
		"+added two",
		"diff --git a/src/b.ts b/src/b.ts",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/src/b.ts",
		"@@ -0,0 +1 @@",
		"+fresh",
		"",
	].join("\n");

	it("maps added lines per file", () => {
		const changed = changedLinesFromPatch(patch);
		expect([...(changed["src/a.ts"] ?? [])]).toEqual([2, 3]);
		expect([...(changed["src/b.ts"] ?? [])]).toEqual([1]);
	});

	it("parses fenced or wrapped review JSON and drops malformed findings", () => {
		const findings = parseReviewFindings(
			'Here:\n```json\n{"findings":[{"path":"b/src/a.ts","line":2,"severity":"HIGH","title":"Bug","body":"x"},{"path":"x"}]}\n```',
		);
		expect(findings).toEqual([
			{ path: "src/a.ts", line: 2, severity: "high", title: "Bug", body: "x" },
		]);
		expect(parseReviewFindings("no json")).toEqual([]);
	});

	it("parses commit suggestions and drafts a heuristic fallback", () => {
		expect(
			parseCommitSuggestion('{"subject":"Fix parser","body":"Details"}'),
		).toEqual({ subject: "Fix parser", body: "Details" });
		expect(parseCommitSuggestion("Add thing\n\nBecause")).toEqual({
			subject: "Add thing",
			body: "Because",
		});
		expect(heuristicCommitMessage(patch)).toEqual({
			subject: "Update 2 files in src",
			body: "- Update src/a.ts\n- Add src/b.ts",
		});
	});
});

describe("working tree patch and partial checkpoint restore", () => {
	it("includes untracked files and restores only selected paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-agentic-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: root, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "t@example.com");
		git("config", "user.name", "T");
		await writeFile(join(root, "a.txt"), "one\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		await writeFile(join(root, "a.txt"), "two\n");
		await writeFile(join(root, "new.txt"), "new\n");
		const manager = new GitDeliveryManager(root);
		const all = await manager.workingTreePatch();
		expect(all.files.sort()).toEqual(["a.txt", "new.txt"]);
		expect(all.patch).toContain("+new");
		const only = await manager.workingTreePatch(["a.txt"]);
		expect(only.files).toEqual(["a.txt"]);

		const store = new CheckpointStore(join(root, ".checkpoints"), root);
		const checkpoint = await store.create(["a.txt", "new.txt"]);
		await writeFile(join(root, "a.txt"), "three\n");
		await writeFile(join(root, "new.txt"), "changed\n");
		expect(await store.restore(checkpoint, ["a.txt"])).toEqual(["a.txt"]);
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("two\n");
		expect(await readFile(join(root, "new.txt"), "utf8")).toBe("changed\n");
	});
});
