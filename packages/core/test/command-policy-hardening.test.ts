import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CommandPolicyEngine,
	defaultGrant,
	defaultGrantPattern,
	isLeaseForcePush,
	isProtectedGitOperation,
	isReadOnlyCommand,
	isReadOnlyKubectl,
	wildcardGrantNeedsReadOnlyRecheck,
} from "../src/index.js";

const ro = (command: string, ...args: string[]) =>
	isReadOnlyCommand(command, args);

describe("a leading option is never read as the subcommand", () => {
	it("git global options that take a value", () => {
		// `--namespace log` makes `log` the namespace and `clean` the command.
		expect(ro("git", "--namespace", "log", "clean", "-fdx")).toBe(false);
		expect(ro("git", "--super-prefix", "log", "clean", "-fd")).toBe(false);
		expect(ro("git", "--work-tree", "log", "status")).toBe(false);
		expect(ro("git", "--git-dir", "log", "status")).toBe(false);
		expect(ro("git", "--no-pager", "log", "-1")).toBe(true);
		expect(ro("git", "-C", "repo", "status")).toBe(true);
	});

	it("npm, pnpm and yarn options we do not know", () => {
		expect(ro("npm", "--cache", "list", "install", "evil")).toBe(false);
		expect(ro("pnpm", "--dir", "list", "install")).toBe(false);
		expect(ro("npm", "--registry", "view", "publish")).toBe(false);
		expect(ro("pnpm", "--filter", "x", "why", "zod")).toBe(true);
		expect(ro("npm", "ls")).toBe(true);
	});

	it("kubectl options with a value that were missing", () => {
		expect(isReadOnlyKubectl(["--username", "get", "delete", "pod", "x"])).toBe(
			false,
		);
		for (const flag of [
			"--password",
			"--profile",
			"--proxy-url",
			"--profile-output",
		])
			expect(isReadOnlyKubectl([flag, "get", "delete", "pod", "x"]), flag).toBe(
				false,
			);
		expect(isReadOnlyKubectl(["-n", "prod", "get", "pods"])).toBe(true);
	});
});

describe("kubectl cannot be pointed somewhere else or read Secrets", () => {
	it("refuses connection and credential options wherever they are", () => {
		for (const args of [
			["--kubeconfig=./evil.yaml", "get", "pods"],
			["get", "pods", "--kubeconfig", "./evil.yaml"],
			[
				"get",
				"pods",
				"--server=https://evil.example",
				"--insecure-skip-tls-verify=true",
			],
			["get", "pods", "-s", "https://evil.example"],
			["get", "pods", "--token=abc"],
			["get", "pods", "--as=admin"],
			["get", "pods", "--certificate-authority=/tmp/ca"],
			["get", "pods", "--cache-dir=/tmp/x"],
			["get", "pods", "--proxy-url=http://evil"],
			["cluster-info", "dump", "--output-directory=/tmp/x"],
			["cluster-info", "dump"],
		])
			expect(isReadOnlyKubectl(args), args.join(" ")).toBe(false);
		expect(isReadOnlyKubectl(["cluster-info"])).toBe(true);
	});

	it("sees through qualified Secret names and manifest files", () => {
		for (const args of [
			["get", "secrets.v1"],
			["get", "secret.v1"],
			["get", "secrets.v1."],
			["get", "secrets.v1./db"],
			["get", "pods,secrets.v1"],
			["get", "-f", "s.yaml"],
			["get", "--filename=s.yaml"],
			["describe", "-k", "dir"],
		])
			expect(isReadOnlyKubectl(args), args.join(" ")).toBe(false);
		expect(isReadOnlyKubectl(["get", "pods", "-l", "app=secrets"])).toBe(true);
	});
});

describe("read commands that can write or run something", () => {
	it("git branch and tag only list", () => {
		expect(ro("git", "branch", "-a", "-rd", "origin/x")).toBe(false);
		expect(ro("git", "branch", "--set-upstream-to=origin/main")).toBe(false);
		expect(ro("git", "branch", "--set-upstream-to", "origin/main")).toBe(false);
		expect(ro("git", "branch", "-rd", "origin/x")).toBe(false);
		expect(ro("git", "branch", "-D", "x")).toBe(false);
		expect(ro("git", "branch", "-m", "a", "b")).toBe(false);
		expect(ro("git", "branch", "feature")).toBe(false);
		for (const args of [
			["branch"],
			["branch", "-a"],
			["branch", "-vv"],
			["branch", "--show-current"],
			["branch", "--list", "feat/*"],
			["branch", "--merged", "main"],
			["branch", "-r", "--contains", "abc123"],
		])
			expect(ro("git", ...args), args.join(" ")).toBe(true);
		expect(ro("git", "tag", "-l", "-d", "v1")).toBe(false);
		expect(ro("git", "tag", "-d", "v1")).toBe(false);
		expect(ro("git", "tag", "-l")).toBe(true);
		expect(ro("git", "tag", "--list", "v*", "--sort=-v:refname")).toBe(true);
	});

	it("every git subcommand refuses --output and --ext-diff", () => {
		expect(ro("git", "reflog", "show", "--output=/tmp/x")).toBe(false);
		expect(ro("git", "stash", "show", "--output=/tmp/x")).toBe(false);
		expect(ro("git", "log", "--output=/tmp/x")).toBe(false);
		expect(ro("git", "log", "--outp=/tmp/x")).toBe(false);
		expect(ro("git", "diff", "--ext-diff")).toBe(false);
	});

	it("git grep -O in any bundle", () => {
		expect(ro("git", "grep", "-nOtouch x")).toBe(false);
		expect(ro("git", "grep", "-nO'echo PWNED >&2 #'", "hi")).toBe(false);
		expect(ro("git", "grep", "-n", "hi")).toBe(true);
	});

	it("sort cannot write or run a program", () => {
		expect(ro("sort", "-uo", "out", "in")).toBe(false);
		expect(ro("sort", "--outp=out", "in")).toBe(false);
		expect(ro("sort", "--compress=sh", "in")).toBe(false);
		expect(ro("sort", "-o", "out", "in")).toBe(false);
		expect(ro("sort", "-rn", "in")).toBe(true);
		expect(ro("sort", "--field-separator=o", "in")).toBe(true);
	});

	it("uniq counts a bare - as an operand", () => {
		expect(ro("uniq", "-", "out")).toBe(false);
		expect(ro("uniq", "-c", "in")).toBe(true);
	});

	it("sed only prints, deletes or substitutes", () => {
		expect(ro("sed", "-n", "w /tmp/x", "f")).toBe(false);
		expect(ro("sed", "s/a/b/w /tmp/x", "f")).toBe(false);
		expect(ro("sed", "1e cmd", "f")).toBe(false);
		expect(ro("sed", "--in-p", "s/a/b/", "f")).toBe(false);
		expect(ro("sed", "-i", "s/a/b/", "f")).toBe(false);
		expect(ro("sed", "s/a/b/e", "f")).toBe(false);
		expect(ro("sed", "r /etc/passwd", "f")).toBe(false);
		expect(ro("sed", "-e", "p", "f")).toBe(false);
		expect(ro("sed", "-n", "1,20p", "f")).toBe(true);
		expect(ro("sed", "-n", "/foo/p", "f")).toBe(true);
		expect(ro("sed", "s/a/b/g", "f")).toBe(true);
		expect(ro("sed", "-E", "s|a+|b|", "f")).toBe(true);
	});

	it("rg and ag cannot run a program", () => {
		expect(ro("rg", "--hostname-bin=cmd", "x")).toBe(false);
		expect(ro("rg", "--pre", "./x", "y")).toBe(false);
		expect(ro("ag", "--pager", "sh -c id", "x")).toBe(false);
		expect(ro("rg", "x", "src")).toBe(true);
	});

	it("tree and file cannot write", () => {
		expect(ro("tree", "-ao", "out")).toBe(false);
		expect(ro("tree", "--output=out")).toBe(false);
		expect(ro("file", "-C", "-m", "/tmp/x")).toBe(false);
		expect(ro("tree", "-L", "2")).toBe(true);
	});

	it("gh and glab never send a method and read the verb in the right place", () => {
		expect(
			ro(
				"gh",
				"api",
				"--jq",
				"list",
				"--method=DELETE",
				"/repos/o/r/git/refs/heads/x",
			),
		).toBe(false);
		expect(ro("gh", "api", "/repos/o/r")).toBe(false);
		expect(ro("gh", "pr", "view", "--web")).toBe(false);
		expect(ro("gh", "--jq", "x", "pr", "view")).toBe(false);
		expect(ro("gh", "pr", "merge", "12")).toBe(false);
		expect(ro("glab", "variable", "list")).toBe(false);
		expect(ro("gh", "pr", "view", "12")).toBe(true);
		expect(ro("gh", "pr", "list", "-R", "o/r")).toBe(true);
		expect(ro("glab", "mr", "list")).toBe(true);
		expect(ro("glab", "ci", "status")).toBe(true);
	});

	it("--version is only harmless for known programs run by name", () => {
		expect(ro("./anything", "--version")).toBe(false);
		expect(ro("/tmp/x/node", "--version")).toBe(false);
		expect(ro("unknowntool", "--version")).toBe(false);
		expect(ro("node", "--version")).toBe(true);
		expect(ro("kubectl", "--version")).toBe(true);
	});

	it("a path outside the system's bin folders is not trusted to be git", () => {
		expect(ro("./git", "status")).toBe(false);
		expect(ro("/tmp/evil/git", "status")).toBe(false);
		expect(ro("/usr/bin/git", "status")).toBe(true);
		expect(ro("git", "status")).toBe(true);
	});
});

describe('"Always" never grows into something that writes', () => {
	const engine = (grants: Parameters<CommandPolicyEngine["addGrant"]>[0][]) => {
		const policy = new CommandPolicyEngine({
			workspaceRoot: "/ws",
			mode: "always-ask",
		});
		for (const grant of grants) policy.addGrant(grant);
		return policy;
	};
	const grant = (commandPattern: string, requiresReadOnly?: boolean) => ({
		id: commandPattern,
		workspaceRoot: "/ws",
		commandPattern,
		effects: ["execute" as const, "git" as const],
		createdAt: new Date().toISOString(),
		...(requiresReadOnly === undefined ? {} : { requiresReadOnly }),
	});
	const decide = (
		policy: CommandPolicyEngine,
		command: string,
		args: string[],
	) =>
		policy.decide({
			command,
			args,
			effects: ["execute", "git"],
			source: "agent",
		}).action;

	it("marks a grant broadened from a read-only command", () => {
		expect(defaultGrant("git", ["log", "-5"])).toEqual({
			commandPattern: "git log *",
			requiresReadOnly: true,
		});
		// a bare read-only command is the same command type as with options
		expect(defaultGrant("git", ["status"])).toEqual({
			commandPattern: "git status *",
			requiresReadOnly: true,
		});
		expect(defaultGrant("npm", ["test", "--", "foo"])).toEqual({
			commandPattern: "npm test *",
			requiresReadOnly: false,
		});
		expect(defaultGrantPattern("rg", ["x"])).toBe("rg *");
	});

	it("re-checks at match time (the reviewer's table)", () => {
		const policy = engine([
			grant("gh pr *", true),
			grant("git config *", true),
			grant("git stash *", true),
			grant("git remote *", true),
			grant("git tag *", true),
			grant("git worktree *", true),
			grant("git submodule *", true),
			grant("sed *", true),
			grant("find *", true),
			grant("sort *", true),
			grant("rg *", true),
			grant("tree *", true),
			grant("kubectl rollout *", true),
			grant("kubectl config *", true),
			grant("kubectl get *", true),
			grant("git branch *", true),
			grant("git log *", true),
		]);
		for (const [command, args] of [
			["gh", ["pr", "merge"]],
			["git", ["config", "core.sshCommand", "x"]],
			["git", ["config", "alias.x", "!sh"]],
			["git", ["stash", "clear"]],
			["git", ["remote", "add", "o", "u"]],
			["git", ["remote", "set-url", "o", "u"]],
			["git", ["tag", "-d", "v1"]],
			["git", ["worktree", "add", "x"]],
			["git", ["worktree", "remove", "x"]],
			["git", ["submodule", "update"]],
			["sed", ["-i", "s/a/b/", "f"]],
			["find", [".", "-delete"]],
			["find", [".", "-exec", "rm", "{}", ";"]],
			["sort", ["-o", "f", "f"]],
			["rg", ["--pre", "cmd", "x"]],
			["tree", ["-o", "f"]],
			["kubectl", ["rollout", "undo", "deploy/a"]],
			["kubectl", ["rollout", "restart", "deploy/a"]],
			["kubectl", ["config", "use-context", "prod"]],
			["kubectl", ["get", "secrets"]],
			["kubectl", ["get", "--raw", "/api"]],
			["git", ["branch", "-D", "x"]],
			["git", ["log", "--output=/tmp/x"]],
		] as const)
			expect(
				decide(policy, command, [...args]),
				`${command} ${args.join(" ")}`,
			).toBe("ask");
		for (const [command, args] of [
			["gh", ["pr", "view", "1"]],
			["git", ["config", "--get", "user.name"]],
			["git", ["stash", "list"]],
			["git", ["remote", "show", "origin"]],
			["git", ["tag", "-l"]],
			["git", ["worktree", "list"]],
			["git", ["submodule", "status"]],
			["sed", ["-n", "1,5p", "f"]],
			["find", [".", "-name", "x"]],
			["sort", ["f"]],
			["rg", ["x"]],
			["tree", ["."]],
			["kubectl", ["rollout", "status", "d"]],
			["kubectl", ["config", "view"]],
			["kubectl", ["get", "pods"]],
			["git", ["branch", "-a"]],
			["git", ["log", "-5"]],
		] as const)
			expect(
				decide(policy, command, [...args]),
				`${command} ${args.join(" ")}`,
			).toBe("run");
	});

	it("also recognises the pattern of a grant saved before the flag existed", () => {
		for (const pattern of [
			"gh pr *",
			"git config *",
			"git stash *",
			"git remote *",
			"git tag *",
			"git worktree *",
			"git submodule *",
			"git log *",
			"sed *",
			"find *",
			"sort *",
			"rg *",
			"tree *",
			"kubectl rollout *",
			"kubectl config *",
			"kubectl get *",
			"git branch *",
			"npm ls *",
		])
			expect(wildcardGrantNeedsReadOnlyRecheck(pattern), pattern).toBe(true);
		// A change the user chose on purpose keeps matching as written.
		for (const pattern of [
			"git commit *",
			"git push origin x",
			"npm run *",
			"npm test *",
			"docker build *",
			"git status",
		])
			expect(wildcardGrantNeedsReadOnlyRecheck(pattern), pattern).toBe(false);
		const policy = engine([grant("git stash *"), grant("git commit *")]);
		expect(decide(policy, "git", ["stash", "clear"])).toBe("ask");
		expect(decide(policy, "git", ["stash", "list"])).toBe("run");
		expect(decide(policy, "git", ["commit", "-m", "x"])).toBe("run");
	});
});

const SHA = "a".repeat(40);

describe("protected Git operations are read from the words", () => {
	it.each([
		["/usr/bin/git", ["push", "--force"]],
		["git", ["push", "origin", "-f"]],
		["git", ["-C", ".", "push", "--force"]],
		["git", ["reset", "HEAD~1", "--hard"]],
		["git", ["clean", "--force", "-d"]],
		["git", ["clean", "-fd"]],
		["git", ["push", "origin", "+main"]],
		["git", ["push", "origin", ":main"]],
		["git", ["push", "-fu", "origin", "x"]],
		["git", ["push", "--force-with-lease"]],
		// a lease that does not name the commit it expects
		["git", ["push", "--force-with-lease=feat", "origin", "feat"]],
		["git", ["push", "--force-with-lease=feat:abc123", "origin", "feat"]],
		// a shared branch, or one the lease does not guard
		["git", ["push", `--force-with-lease=main:${SHA}`, "origin", "main"]],
		["git", ["push", `--force-with-lease=main:${SHA}`, "origin", "HEAD:main"]],
		[
			"git",
			["push", `--force-with-lease=release/1:${SHA}`, "origin", "release/1"],
		],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "origin", "other"]],
		[
			"git",
			["push", `--force-with-lease=feat:${SHA}`, "origin", "refs/tags/v1"],
		],
		// a lease next to anything that forces, deletes or widens the push
		[
			"git",
			["push", `--force-with-lease=feat:${SHA}`, "--force", "origin", "feat"],
		],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "-f", "origin", "feat"]],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "origin", "+feat"]],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "--mirror", "origin"]],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "origin", ":feat"]],
		["git", ["push", `--force-with-lease=feat:${SHA}`, "origin"]],
		[
			"git",
			["push", `--force-with-lease=feat:${SHA}`, "origin", "feat", "feat2"],
		],
		[
			"git",
			["push", `--force-with-lease=feat:${SHA}`, "-o", "x", "origin", "feat"],
		],
		[
			"git",
			[
				"push",
				`--force-with-lease=feat:${SHA}`,
				`--force-with-lease=feat:${SHA}`,
				"origin",
				"feat",
			],
		],
		["git", ["push", "--delete", "origin", "x"]],
		["git", ["-c", "credential.helper=x", "fetch"]],
		["git", ["config", "http.extraheader", "x"]],
	])("%s %j is denied", (command, args) => {
		expect(isProtectedGitOperation(command, [...args])).toBe(true);
		const policy = new CommandPolicyEngine({ workspaceRoot: "/ws" });
		expect(
			policy.decide({
				command,
				args: [...args],
				effects: ["execute", "git"],
				source: "agent",
			}).action,
		).toBe("deny");
	});

	it.each([
		["git", ["push", "origin", "main"]],
		["git", ["push", "-u", "origin", "feat"]],
		["git", ["reset", "HEAD~1"]],
		["git", ["clean", "-n"]],
		["git", ["status"]],
		["npm", ["push"]],
	])("%s %j is not", (command, args) => {
		expect(isProtectedGitOperation(command, [...args])).toBe(false);
	});

	it.each([
		[["push", `--force-with-lease=feat:${SHA}`, "origin", "feat"]],
		[["push", `--force-with-lease=refs/heads/feat:${SHA}`, "origin", "feat"]],
		[["push", `--force-with-lease=feat:${SHA}`, "origin", "HEAD:feat"]],
		[
			[
				"push",
				`--force-with-lease=feat:${SHA}`,
				"origin",
				"HEAD:refs/heads/feat",
			],
		],
		[["push", "-u", `--force-with-lease=feat:${SHA}`, "origin", "feat"]],
		[
			[
				"-C",
				".",
				"push",
				`--force-with-lease=feat:${SHA}`,
				"--force-if-includes",
				"origin",
				"feat",
			],
		],
	])(
		"a leased force-push that names its commit is not protected: %j",
		(args) => {
			expect(isProtectedGitOperation("git", [...args])).toBe(false);
			expect(isLeaseForcePush("git", [...args])).toBe(true);
		},
	);

	it("is still asked about, never run silently, and a wrapper stays denied", () => {
		const grant = (commandPattern: string) => ({
			id: commandPattern,
			workspaceRoot: "/ws",
			commandPattern,
			effects: ["execute" as const, "git" as const],
			createdAt: new Date().toISOString(),
		});
		const decide = (command: string, args: string[]) =>
			policy.decide({
				command,
				args,
				effects: ["execute", "git"],
				source: "agent",
			}).action;
		const args = ["push", `--force-with-lease=feat:${SHA}`, "origin", "feat"];
		const policy = new CommandPolicyEngine({ workspaceRoot: "/ws" });
		const request = {
			command: "git",
			args,
			effects: ["execute", "git"] as Array<"execute" | "git">,
			source: "agent" as const,
		};
		expect(policy.decide(request).action).toBe("ask");
		// an "Always" grant for ordinary pushes does not cover it...
		policy.addGrant(grant("git push *"));
		expect(policy.decide(request).action).toBe("ask");
		// ...only a grant for this exact command does
		policy.addGrant(grant(`git ${args.join(" ")}`));
		expect(policy.decide(request).action).toBe("run");
		expect(decide("bash", ["-c", `git ${args.join(" ")}`])).toBe("deny");
	});

	it("points a denied force-push at the trusted rebase tool", () => {
		const policy = new CommandPolicyEngine({ workspaceRoot: "/ws" });
		const decision = (args: string[]) =>
			policy.decide({
				command: "git",
				args,
				effects: ["execute", "git"],
				source: "agent",
			});
		expect(decision(["push", "--force", "origin", "feat"])).toMatchObject({
			action: "deny",
			reason: expect.stringContaining("git_rebase_push"),
		});
		expect(decision(["reset", "--hard"])).toMatchObject({
			action: "deny",
			reason: "protected Git operation requires a separate trusted workflow",
		});
	});

	it("honours extra protected branches", () => {
		const args = [
			"push",
			`--force-with-lease=trunk2:${SHA}`,
			"origin",
			"trunk2",
		];
		expect(isProtectedGitOperation("git", args)).toBe(false);
		expect(isProtectedGitOperation("git", args, ["trunk2"])).toBe(true);
	});
});

describe("protected paths", () => {
	const policyFor = async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "policy-")));
		await mkdir(join(root, "sub"), { recursive: true });
		await mkdir(join(root, ".git"), { recursive: true });
		await symlink(join(root, ".git"), join(root, "link"));
		const policy = new CommandPolicyEngine({ workspaceRoot: root });
		const decide = (path: string) =>
			policy.decide({
				command: "touch",
				args: [path],
				effects: ["write"],
				source: "agent",
				paths: [path],
			});
		return { root, decide };
	};

	it("covers other cases of .git and .env, .env.* files and nested .git", async () => {
		const { decide } = await policyFor();
		const denied = [
			".git/config",
			".GIT/config",
			".ENV",
			".env",
			".env.local",
			".env.production",
			"apps/web/.env.local",
			"sub/.git/hooks/pre-commit",
			".hitchquill/audit.jsonl",
		];
		for (const path of denied) expect(decide(path).action, path).toBe("deny");
		for (const path of [
			"src/a.ts",
			"sub/file.txt",
			".env.example",
			".gitignore",
		])
			expect(decide(path).action, path).not.toBe("deny");
	});

	it("looks through a link that leads into a protected folder", async () => {
		const { decide } = await policyFor();
		expect(decide("link/config").action).toBe("deny");
		expect(decide("link").action).toBe("deny");
	});
});

describe("an Always allow grant is for the command type", () => {
	const engine = () =>
		new CommandPolicyEngine({ workspaceRoot: process.cwd() });
	const grant = (commandPattern: string) => ({
		id: "g1",
		workspaceRoot: process.cwd(),
		commandPattern,
		effects: ["execute" as const],
		createdAt: new Date().toISOString(),
	});
	const decide = (
		policy: CommandPolicyEngine,
		command: string,
		args: string[],
	) =>
		policy.decide({ command, args, effects: ["execute"], source: "agent" })
			.action;

	it("covers a shell however its script is worded, and by its full path", () => {
		const policy = engine();
		policy.addGrant(grant("bash *"));
		expect(decide(policy, "bash", ["-c", "cd app && git status"])).toBe("run");
		expect(decide(policy, "bash", ["-lc", "ls | wc -l"])).toBe("run");
		expect(decide(policy, "/bin/bash", ["-c", "echo other"])).toBe("run");
		expect(decide(policy, "/usr/bin/bash", ["-c", "echo other"])).toBe("run");
		// another shell, or a project file that is merely called bash, is not it
		expect(decide(policy, "zsh", ["-c", "ls"])).toBe("ask");
		expect(decide(policy, "./bash", ["-c", "ls"])).toBe("ask");
		expect(decide(policy, "/tmp/evil/bash", ["-c", "ls"])).toBe("ask");
	});

	it("never covers a protected Git operation, even inside the shell", () => {
		const policy = engine();
		policy.addGrant(grant("bash *"));
		expect(decide(policy, "bash", ["-c", "git push --force origin main"])).toBe(
			"deny",
		);
		expect(decide(policy, "bash", ["-c", "git reset --hard HEAD~3"])).toBe(
			"deny",
		);
	});

	it("covers the bare command too: `git status *` is `git status` with or without options", () => {
		const policy = engine();
		policy.addGrant({ ...grant("git status *"), effects: ["execute", "git"] });
		const run = (args: string[]) =>
			policy.decide({
				command: "git",
				args,
				effects: ["execute", "git"],
				source: "agent",
			}).action;
		expect(run(["status"])).toBe("run");
		expect(run(["status", "-sb"])).toBe("run");
		expect(run(["status", "--porcelain=v2"])).toBe("run");
		expect(run(["stash", "list"])).toBe("ask");
	});
});
