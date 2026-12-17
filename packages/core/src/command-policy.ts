import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
	mkdir,
	readFile,
	realpath,
	rename,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import {
	commandBase,
	grantCommandName,
	isReadOnlyCommand,
	wildcardGrantNeedsReadOnlyRecheck,
} from "./agentic.js";

export type CommandExecutionPolicy = "always-ask" | "sandbox" | "always-run";
export type CommandEffect = "execute" | "write" | "network" | "git" | "secret";
export type CommandSource =
	| "agent"
	| "steering"
	| "mcp"
	| "subagent"
	| "hook"
	| "automation"
	| "process"
	| "test";

export type CommandGrant = {
	id: string;
	workspaceRoot: string;
	commandPattern: string;
	effects: CommandEffect[];
	createdAt: string;
	expiresAt?: string;
	source?: CommandSource;
	/** Set when the pattern was broadened from a read-only command: a match
	 * must also still classify as read-only (see `defaultGrant`). */
	requiresReadOnly?: boolean;
};

export type CommandPolicyRequest = {
	command: string;
	args: string[];
	cwd?: string;
	env?: Record<string, string>;
	effects: CommandEffect[];
	source: CommandSource;
	host?: string;
	paths?: string[];
};

export type CommandPolicyDecision =
	| {
			action: "ask";
			reason: string;
			choices: Array<"this-time" | "always" | "sandbox" | "deny">;
	  }
	| { action: "sandbox"; reason: string }
	| { action: "run"; reason: string; grantId?: string }
	| { action: "deny"; reason: string };

export type CommandPolicyOptions = {
	workspaceRoot: string;
	mode?: CommandExecutionPolicy;
	allowedHosts?: string[];
	allowedEnvironment?: string[];
	protectedPaths?: string[];
	/** Extra branch names a leased force-push may never rewrite, on top of
	 * `DEFAULT_PROTECTED_BRANCHES` (for example the repository's own default
	 * branch when it has an unusual name). */
	protectedBranches?: string[];
	now?: () => Date;
};

/**
 * One canonical command gate used by every daemon entry point. A caller/source
 * label is audit metadata only and never carries authority.
 */
export class CommandPolicyEngine {
	private mode: CommandExecutionPolicy;
	private readonly grants = new Map<string, CommandGrant>();
	private readonly now: () => Date;

	constructor(private readonly options: CommandPolicyOptions) {
		this.mode = options.mode ?? "always-ask";
		this.now = options.now ?? (() => new Date());
	}

	setMode(mode: CommandExecutionPolicy): void {
		this.mode = mode;
	}

	getMode(): CommandExecutionPolicy {
		return this.mode;
	}

	replaceGrants(grants: CommandGrant[]): void {
		this.grants.clear();
		for (const grant of grants) {
			if (resolve(grant.workspaceRoot) !== resolve(this.options.workspaceRoot))
				continue;
			this.grants.set(grant.id, { ...grant });
		}
	}

	addGrant(grant: CommandGrant): void {
		if (resolve(grant.workspaceRoot) !== resolve(this.options.workspaceRoot))
			throw new Error("command grant belongs to another workspace");
		if (!grant.commandPattern.trim())
			throw new Error("command pattern is required");
		this.grants.set(grant.id, { ...grant });
	}

	revoke(id: string): boolean {
		return this.grants.delete(id);
	}

	list(): CommandGrant[] {
		this.prune();
		return [...this.grants.values()].map((grant) => ({ ...grant }));
	}

	decide(request: CommandPolicyRequest): CommandPolicyDecision {
		const protectedReason = this.protectedPolicyViolation(request);
		if (protectedReason) return { action: "deny", reason: protectedReason };
		// An explicit per-command grant — created only by the user clicking
		// "Always" on a specific approval prompt — is direct, specific intent
		// and must be honored regardless of the coarser workspace execution
		// mode below. Gating it behind `mode === "always-run"` meant "Always"
		// silently did nothing for the (default) "always-ask" mode: the grant
		// really was saved, decide() just never looked at it, so the exact
		// same command kept asking again every time.
		const grant = this.matchingGrant(request);
		if (grant) {
			return {
				action: "run",
				reason: "workspace command grant",
				grantId: grant.id,
			};
		}
		if (this.mode === "sandbox") {
			return { action: "sandbox", reason: "workspace sandbox policy" };
		}
		return {
			action: "ask",
			reason:
				this.mode === "always-run"
					? "no matching unexpired workspace grant"
					: "command policy is always-ask",
			choices: ["this-time", "always", "sandbox", "deny"],
		};
	}

	private matchingGrant(
		request: CommandPolicyRequest,
	): CommandGrant | undefined {
		this.prune();
		const rendered = [request.command, ...request.args].join(" ");
		// A grant names the command type, so `/bin/bash -c x` is `bash -c x`.
		const named = [grantCommandName(request.command), ...request.args].join(
			" ",
		);
		// A leased force-push rewrites remote history, so only a grant for this
		// exact command (with its expected commit) covers it: `git push *`,
		// granted for ordinary pushes, must not start covering it.
		const leasePush = isLeaseForcePush(
			request.command,
			request.args,
			this.options.protectedBranches,
		);
		return [...this.grants.values()].find(
			(grant) =>
				(!grant.source || grant.source === request.source) &&
				(!leasePush || !/[*?]/.test(grant.commandPattern)) &&
				request.effects.every((effect) => grant.effects.includes(effect)) &&
				(globMatch(grant.commandPattern, rendered) ||
					globMatch(grant.commandPattern, named)) &&
				// A wildcard that only ever meant "this read" (`git log *`,
				// `gh pr *`) must not start covering a write (`git log
				// --output=x`, `gh pr merge`): the pattern is plain text, so the
				// command is classified again at the moment it would run.
				(!(
					grant.requiresReadOnly ||
					wildcardGrantNeedsReadOnlyRecheck(grant.commandPattern)
				) ||
					isReadOnlyCommand(request.command, request.args)),
		);
	}

	private protectedPolicyViolation(
		request: CommandPolicyRequest,
	): string | undefined {
		const rendered = [request.command, ...request.args].join(" ");
		const leasePush = isLeaseForcePush(
			request.command,
			request.args,
			this.options.protectedBranches,
		);
		if (
			isProtectedGitOperation(
				request.command,
				request.args,
				this.options.protectedBranches,
			) ||
			// Also catches the same words inside a wrapper (`sh -c "git push -f"`).
			// A direct `git` call that is a safe leased push was already judged
			// from its separate words above; only wrappers keep the blanket ban.
			(!leasePush &&
				/(^|\s)git\s+(?:push\s+(?:--force|-f)|reset\s+--hard|clean\s+-[a-z]*f|config\s+.*(?:credential|http\..*extraheader))/i.test(
					rendered,
				))
		) {
			// A rebased branch is the usual reason to force-push: say where that
			// can be done, so the agent doesn't give up or look for a way round.
			return /(^|\s)push(\s|$)/.test(rendered)
				? "protected Git operation requires a separate trusted workflow. To publish a rebased branch, use the git_rebase_push tool (it asks the person first); do not try to force-push another way"
				: "protected Git operation requires a separate trusted workflow";
		}
		if (
			request.effects.includes("network") &&
			(!request.host || !this.options.allowedHosts?.includes(request.host))
		) {
			return "network host is not permitted by protected policy";
		}
		for (const key of Object.keys(request.env ?? {})) {
			if (/token|secret|password|credential|private.?key/i.test(key))
				return `secret environment variable is protected: ${key}`;
			if (!this.options.allowedEnvironment?.includes(key))
				return `environment variable is not allowlisted: ${key}`;
		}
		const root = resolve(this.options.workspaceRoot);
		const realRoot = realpathOfExistingPartSync(root);
		const protectedPaths = this.options.protectedPaths ?? [
			".git",
			".env",
			".hitchquill",
		];
		for (const path of request.paths ?? []) {
			const target = resolve(root, path);
			if (target !== root && !target.startsWith(`${root}${sep}`))
				return "path is outside the workspace";
			// A link inside the workspace can lead out of it, or into a protected
			// folder (`link -> .git`): judge the real location as well.
			const realTarget = realpathOfExistingPartSync(target);
			if (
				realTarget !== realRoot &&
				!realTarget.startsWith(`${realRoot}${sep}`)
			)
				return "path is outside the workspace";
			const candidates: Array<[string, string]> = [
				[target, root],
				[realTarget, realRoot],
			];
			for (const [candidate, base] of candidates) {
				if (
					protectedPaths.some((protectedPath) => {
						const boundary = fold(resolve(base, protectedPath));
						const value = fold(candidate);
						return value === boundary || value.startsWith(`${boundary}${sep}`);
					}) ||
					protectedNameInside(candidate, protectedPaths)
				)
					return `path is protected: ${path}`;
			}
		}
		return undefined;
	}

	private prune(): void {
		const now = this.now().getTime();
		for (const [id, grant] of this.grants) {
			if (grant.expiresAt && new Date(grant.expiresAt).getTime() <= now)
				this.grants.delete(id);
		}
	}
}

export class CommandGrantStore {
	constructor(
		private readonly path: string,
		private readonly workspaceRoot: string,
	) {}

	async load(): Promise<CommandGrant[]> {
		try {
			const value = JSON.parse(await readFile(this.path, "utf8")) as unknown;
			if (
				typeof value === "object" &&
				value !== null &&
				"grants" in value &&
				Array.isArray(value.grants)
			) {
				return value.grants.filter(isGrant).map((grant) => ({ ...grant }));
			}
			// Safe migration from the original command allowlist: preserve each
			// exact command as an execute-only, workspace-scoped grant.
			if (
				typeof value === "object" &&
				value !== null &&
				"allowedCommands" in value &&
				Array.isArray(value.allowedCommands)
			) {
				return value.allowedCommands
					.filter((command): command is string => typeof command === "string")
					.map((command) => ({
						id: randomUUID(),
						workspaceRoot: this.workspaceRoot,
						commandPattern: `${command} *`,
						effects: ["execute"],
						createdAt: new Date().toISOString(),
					}));
			}
			return [];
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async save(grants: CommandGrant[]): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.tmp`;
		await writeFile(
			temporary,
			JSON.stringify({ version: 1, grants }, null, 2),
			{ mode: 0o600 },
		);
		await rename(temporary, this.path);
	}
}

export type SandboxLaunch = {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
};

/**
 * `read-only` denies every workspace write. `verifier` starts from the same
 * deny-write boundary and exposes only explicitly configured build-output
 * directories. `workspace-write` is for separately authorized writable runs.
 */
export type SandboxExecutionProfile =
	| "read-only"
	| "verifier"
	| "workspace-write";

export type SandboxExecution = {
	profile: SandboxExecutionProfile;
	writablePaths?: string[];
};

export interface CommandSandboxBackend {
	readonly id: string;
	readonly available: boolean;
	readonly limitation?: string;
	prepare(input: {
		command: string;
		args: string[];
		cwd: string;
		workspaceRoot: string;
		env: Record<string, string>;
		networkHosts: string[];
		profile: SandboxExecutionProfile;
		writablePaths: string[];
	}): Promise<SandboxLaunch>;
}

export type SandboxDetectionOptions = {
	platform?: NodeJS.Platform;
	commandAvailable?: (command: string) => boolean;
	allowDeprecatedMacosSandbox?: boolean;
	windowsHelper?: string;
};

function hasCommand(command: string): boolean {
	const result = spawnSync(
		process.platform === "win32" ? "where.exe" : "sh",
		process.platform === "win32"
			? [command]
			: ["-c", `command -v "$1"`, "sh", command],
		{ stdio: "ignore" },
	);
	return result.status === 0;
}

/**
 * Returns a real OS sandbox or an unavailable backend. Unavailable backends
 * throw from prepare, so callers fail closed rather than using a normal child.
 */
export function createPlatformSandboxBackend(
	options: SandboxDetectionOptions = {},
): CommandSandboxBackend {
	const platform = options.platform ?? process.platform;
	const commandAvailable = options.commandAvailable ?? hasCommand;
	if (platform === "linux" && commandAvailable("bwrap")) {
		return {
			id: "bubblewrap",
			available: true,
			async prepare(input) {
				const root = await realpath(input.workspaceRoot);
				const cwd = await realpath(input.cwd);
				if (input.networkHosts?.length)
					throw new Error(
						"bubblewrap sandbox cannot enforce a host allowlist; network remains denied",
					);
				const writableMounts = await sandboxWritableMounts(
					root,
					input.profile,
					input.writablePaths,
				);
				const relativeCwd =
					cwd === root
						? ""
						: cwd
								.slice(root.length + 1)
								.split(sep)
								.join("/");
				const systemMounts = ["/usr", "/bin", "/lib", "/lib64"]
					.filter((path) => spawnSync("test", ["-e", path]).status === 0)
					.flatMap((path) => ["--ro-bind", path, path]);
				const protectedMounts: string[] = [];
				for (const path of [".git", ".hitchquill", ".env"]) {
					try {
						const metadata = await stat(resolve(root, path));
						protectedMounts.push(
							...(metadata.isDirectory()
								? ["--tmpfs", `/workspace/${path}`]
								: ["--ro-bind", "/dev/null", `/workspace/${path}`]),
						);
					} catch {
						// Missing protected paths need no mount mask.
					}
				}
				return {
					command: "bwrap",
					args: [
						"--die-with-parent",
						"--new-session",
						"--unshare-all",
						"--proc",
						"/proc",
						"--dev",
						"/dev",
						...systemMounts,
						input.profile === "workspace-write" ? "--bind" : "--ro-bind",
						root,
						"/workspace",
						...writableMounts.flatMap(({ host, sandbox }) => [
							"--bind",
							host,
							sandbox,
						]),
						...protectedMounts,
						"--chdir",
						relativeCwd ? `/workspace/${relativeCwd}` : "/workspace",
						"--clearenv",
						"--setenv",
						"PATH",
						"/usr/local/bin:/usr/bin:/bin",
						...Object.entries(input.env).flatMap(([key, value]) => [
							"--setenv",
							key,
							value,
						]),
						"--",
						input.command,
						...input.args,
					],
					cwd: root,
					env: {},
				};
			},
		};
	}
	if (
		platform === "darwin" &&
		options.allowDeprecatedMacosSandbox === true &&
		commandAvailable("sandbox-exec")
	) {
		return {
			id: "macos-sandbox-exec",
			available: true,
			limitation:
				"sandbox-exec is deprecated by Apple and may be absent on future macOS releases",
			async prepare(input) {
				const root = await realpath(input.workspaceRoot);
				if (input.networkHosts?.length)
					throw new Error(
						"macOS sandbox cannot enforce a host allowlist; network remains denied",
					);
				const writableMounts = await sandboxWritableMounts(
					root,
					input.profile,
					input.writablePaths,
				);
				const profile = [
					"(version 1)",
					"(deny default)",
					"(allow process*)",
					"(allow sysctl-read)",
					`(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/Library") (subpath ${JSON.stringify(root)}))`,
					...(input.profile === "workspace-write"
						? [`(allow file-write* (subpath ${JSON.stringify(root)}))`]
						: writableMounts.map(
								({ host }) =>
									`(allow file-write* (subpath ${JSON.stringify(host)}))`,
							)),
					`(deny file-read* file-write* (subpath ${JSON.stringify(resolve(root, ".git"))}) (subpath ${JSON.stringify(resolve(root, ".hitchquill"))}) (literal ${JSON.stringify(resolve(root, ".env"))}))`,
					"(deny network*)",
				].join(" ");
				return {
					command: "sandbox-exec",
					args: ["-p", profile, input.command, ...input.args],
					cwd: input.cwd,
					env: { ...input.env },
				};
			},
		};
	}
	if (
		platform === "win32" &&
		options.windowsHelper &&
		resolve(options.windowsHelper) === options.windowsHelper &&
		commandAvailable(options.windowsHelper)
	) {
		return {
			id: "windows-appcontainer-helper",
			available: true,
			limitation:
				"Isolation depends on the separately installed and signed AppContainer helper",
			async prepare(input) {
				const root = await realpath(input.workspaceRoot);
				const cwd = await realpath(input.cwd);
				if (cwd !== root && !cwd.startsWith(`${root}${sep}`))
					throw new Error("sandbox cwd is outside workspace");
				return {
					command: options.windowsHelper as string,
					args: [
						"--workspace",
						root,
						"--cwd",
						cwd,
						"--network",
						input.networkHosts?.length ? "allowlist" : "none",
						...(input.networkHosts ?? []).flatMap((host) => [
							"--allow-host",
							host,
						]),
						"--profile",
						input.profile,
						...input.writablePaths.flatMap((path) => ["--write-path", path]),
						"--",
						input.command,
						...input.args,
					],
					cwd,
					env: { ...input.env },
				};
			},
		};
	}
	return {
		id: "unavailable",
		available: false,
		limitation:
			platform === "win32"
				? "Windows sandbox execution requires a configured container/AppContainer helper"
				: platform === "darwin"
					? "No supported macOS sandbox is configured. Read-only/verifier subagent commands require a sandbox; to opt into Apple's deprecated sandbox-exec, launch HitchQuill with HITCHQUILL_ALLOW_DEPRECATED_MACOS_SANDBOX=true (or use a supported sandbox backend)."
					: "No supported constrained execution backend is installed",
		async prepare() {
			throw new Error(this.limitation);
		},
	};
}

async function sandboxWritableMounts(
	root: string,
	profile: SandboxExecutionProfile,
	writablePaths: string[],
): Promise<Array<{ host: string; sandbox: string }>> {
	if (profile !== "verifier") {
		if (writablePaths.length)
			throw new Error("writable paths are only valid for the verifier profile");
		return [];
	}
	const mounts: Array<{ host: string; sandbox: string }> = [];
	for (const path of writablePaths) {
		if (!path || resolve(path) === path)
			throw new Error("verifier writable paths must be workspace-relative");
		const candidate = resolve(root, path);
		for (const protectedPath of [".git", ".hitchquill", ".env"]) {
			const boundary = resolve(root, protectedPath);
			if (candidate === boundary || candidate.startsWith(`${boundary}${sep}`))
				throw new Error(`verifier writable path is protected: ${path}`);
		}
		const host = await realpath(candidate);
		if (host === root || !host.startsWith(`${root}${sep}`))
			throw new Error("verifier writable path is outside the workspace");
		const relativePath = host
			.slice(root.length + 1)
			.split(sep)
			.join("/");
		mounts.push({ host, sandbox: `/workspace/${relativePath}` });
	}
	return mounts;
}

/** Protected names are matched without regard to case. macOS and Windows file
 * systems ignore case (`.GIT` is `.git` there); on a case-sensitive system
 * `.GIT` is merely another folder, and refusing it costs nothing. */
function fold(value: string): string {
	return value.toLowerCase();
}

/** The real location of a path whose tail may not exist yet: the deepest
 * existing ancestor is resolved and the rest appended unchanged. */
function realpathOfExistingPartSync(path: string): string {
	const tail: string[] = [];
	let cursor = path;
	for (;;) {
		try {
			return resolve(realpathSync(cursor), ...tail.reverse());
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) return path;
			tail.push(cursor.slice(parent.length + 1));
			cursor = parent;
		}
	}
}

/** Files that hold secrets or repository internals wherever they sit: a
 * nested `.git` (a submodule or another clone) and every `.env*` file except
 * the conventional examples. */
function protectedNameInside(path: string, protectedPaths: string[]): boolean {
	const segments = fold(path).split(sep);
	if (protectedPaths.includes(".git") && segments.includes(".git")) return true;
	if (protectedPaths.includes(".env")) {
		const name = segments.at(-1) ?? "";
		if (
			/^\.env(\..+)?$/.test(name) &&
			!/^\.env\.(example|sample|template|dist)$/.test(name)
		)
			return true;
	}
	return false;
}

/** git options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--exec-path",
	"--config-env",
]);

/** A git command that rewrites history, discards work or exposes credentials:
 * a forced push (also `-fu`, `--force-with-lease`, `+main`, a deleting
 * `:main`), `reset --hard`, `clean -f`, or credential configuration. The
 * command is read from its words, so a path (`/usr/bin/git`), global options
 * (`git -C . push --force`) and flags after the remote do not hide it. */
export function isProtectedGitOperation(
	command: string,
	args: string[],
	protectedBranches: string[] = [],
): boolean {
	const parsed = parseGitInvocation(command, args);
	if (!parsed) return false;
	if (parsed.tampersWithCredentials) return true;
	const { sub, rest } = parsed;
	if (sub === "push") {
		// The one force-push a trusted caller may run on its own: it names the
		// exact commit it expects the remote branch to be at, so it cannot
		// overwrite anything it has not seen, and it never touches a shared
		// branch.
		if (isSafeLeasePush(rest, protectedBranches)) return false;
		return rest.some(
			(arg) =>
				/^-[a-zA-Z]*[fd]/.test(arg) ||
				/^--(force|delete|mirror|prune)/.test(arg) ||
				arg.startsWith("+") ||
				/^:[^:]/.test(arg),
		);
	}
	if (sub === "reset") return rest.includes("--hard");
	if (sub === "clean")
		return rest.some((arg) => /^-[a-zA-Z]*f/.test(arg) || arg === "--force");
	if (sub === "config")
		return /credential|http\..*extraheader/i.test(rest.join(" "));
	return false;
}

/** True for `git push --force-with-lease=<branch>:<full commit> <remote>
 * <branch>` that is safe to let through to the normal approval flow: the
 * remote branch is only replaced if it is still at the commit named, and the
 * branch is not a shared one. Anything else that forces, deletes or mirrors is
 * still a protected operation. */
export function isLeaseForcePush(
	command: string,
	args: string[],
	protectedBranches: string[] = [],
): boolean {
	const parsed = parseGitInvocation(command, args);
	return (
		!!parsed &&
		!parsed.tampersWithCredentials &&
		parsed.sub === "push" &&
		isSafeLeasePush(parsed.rest, protectedBranches)
	);
}

/** Branches a leased force-push may never rewrite. */
export const DEFAULT_PROTECTED_BRANCHES = [
	"main",
	"master",
	"trunk",
	"develop",
	"development",
	"stable",
	"production",
	"prod",
	"HEAD",
];

export function isProtectedBranchName(name: string, extra: string[]): boolean {
	const lower = name.toLowerCase();
	return (
		[...DEFAULT_PROTECTED_BRANCHES, ...extra].some(
			(branch) => branch.toLowerCase() === lower,
		) || /^releases?\//.test(lower)
	);
}

/** Flags that may sit next to a leased force-push without changing what it
 * does to the remote. */
const LEASE_PUSH_FLAGS = new Set([
	"-u",
	"--set-upstream",
	"-q",
	"--quiet",
	"-v",
	"--verbose",
	"--force-if-includes",
]);

function isSafeLeasePush(rest: string[], protectedBranches: string[]): boolean {
	let lease: string | undefined;
	const positional: string[] = [];
	for (const arg of rest) {
		if (arg.startsWith("--force-with-lease")) {
			if (lease !== undefined) return false;
			lease = arg;
		} else if (arg.startsWith("-")) {
			if (!LEASE_PUSH_FLAGS.has(arg)) return false;
		} else positional.push(arg);
	}
	if (lease === undefined || positional.length !== 2) return false;
	// The commit must be spelled out in full: a bare `--force-with-lease`
	// trusts whatever the local remote-tracking branch happens to say.
	const match =
		/^--force-with-lease=([^:\s]+):([0-9a-f]{40}|[0-9a-f]{64})$/.exec(lease);
	if (!match) return false;
	const [remote, refspec] = positional as [string, string];
	if (!/^[a-zA-Z0-9._][a-zA-Z0-9._-]*$/.test(remote)) return false;
	// `+src:dst` forces, and `:dst` with nothing before the colon deletes.
	if (/\s|\0|^[+:]/.test(refspec)) return false;
	const destination = refspec.includes(":")
		? refspec.slice(refspec.indexOf(":") + 1)
		: refspec;
	if (!destination || destination.includes(":")) return false;
	const branch = destination.replace(/^refs\/heads\//, "");
	// Only branches: not tags, notes or other refs, and not a shared branch.
	if (!branch || branch.startsWith("refs/") || branch.startsWith("-"))
		return false;
	if (isProtectedBranchName(branch, protectedBranches)) return false;
	// The lease must guard the branch that is being replaced.
	const leased = match[1]?.replace(/^refs\/heads\//, "");
	return leased === branch;
}

/** Splits `git [global options] <subcommand> <rest>`. */
function parseGitInvocation(
	command: string,
	args: string[],
):
	| { sub?: string; rest: string[]; tampersWithCredentials: boolean }
	| undefined {
	if (commandBase(command) !== "git") return undefined;
	let index = 0;
	for (; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (!arg.startsWith("-")) break;
		const name = arg.split("=")[0] ?? arg;
		if (GIT_VALUE_OPTIONS.has(name) && !arg.includes("=")) {
			index++;
			if (name === "-c" && /credential|extraheader/i.test(args[index] ?? ""))
				return { rest: [], tampersWithCredentials: true };
		} else if (/credential|extraheader/i.test(arg))
			return { rest: [], tampersWithCredentials: true };
	}
	return {
		sub: args[index],
		rest: args.slice(index + 1),
		tampersWithCredentials: false,
	};
}

/** `*` stands for any run of text on one line and does cross word
 * boundaries: `git log *` covers every set of arguments. That is why a
 * wildcard made from a read-only command is checked again when it matches
 * (see `matchingGrant`). */
function globMatch(pattern: string, value: string): boolean {
	// `git status *` is the command type with whatever follows it, including
	// nothing: plain `git status` is covered too.
	if (pattern.endsWith(" *") && globMatch(pattern.slice(0, -2), value))
		return true;
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("**", "\0")
		.replaceAll("*", "[^\\n]*")
		.replaceAll("\0", ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${escaped}$`).test(value);
}

function isGrant(value: unknown): value is CommandGrant {
	if (typeof value !== "object" || value === null) return false;
	const grant = value as Partial<CommandGrant>;
	return (
		typeof grant.id === "string" &&
		typeof grant.workspaceRoot === "string" &&
		grant.workspaceRoot.length > 0 &&
		typeof grant.commandPattern === "string" &&
		Array.isArray(grant.effects) &&
		typeof grant.createdAt === "string"
	);
}
