import type { ReviewFindingInput } from "./review.js";

/**
 * Helpers behind the agentic-loop features (plan mode, scoped approval
 * grants, commit drafting and the review RPC). Kept pure so the daemon and
 * tests share one definition of "read-only".
 */

/** Modes whose runs may only use read-only tools. Only the internal "ask"
 * mode (side answers, compaction) is: a user-facing run, "plan" included, is
 * never held to read-only tools. */
export function isReadOnlyMode(mode: string | undefined): boolean {
	return mode?.trim().toLowerCase() === "ask";
}

export function isPlanMode(mode: string | undefined): boolean {
	return mode?.trim().toLowerCase() === "plan";
}

/**
 * The interaction mode a user prompt runs in. HitchQuill no longer has
 * user-facing Ask/Agent/Debug modes: the agent infers intent ("auto"). The
 * only user hint left is "plan" (read-only until a proposed plan is
 * approved). Stored modes from older sessions, drafts and queued follow-ups
 * ("Ask", "Agent", "Debug") therefore all map to "auto".
 */
export type InteractionMode = "auto" | "plan";

export function normalizeInteractionMode(
	mode: string | undefined,
): InteractionMode {
	return isPlanMode(mode) ? "plan" : "auto";
}

/** Modes in which the agent may call propose_plan to the user. `auto` offers
 * it for large, risky or ambiguous changes; `agent` (an approved plan or an
 * unattended orchestration child) and the read-only `ask` mode do not. */
export function offersProposePlan(mode: string | undefined): boolean {
	const normalized = mode?.trim().toLowerCase();
	return !normalized || normalized === "plan" || normalized === "auto";
}

const ALWAYS_READ_ONLY = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"pwd",
	"which",
	"whoami",
	"file",
	"stat",
	"du",
	"df",
	"tree",
	"rg",
	"grep",
	"egrep",
	"fgrep",
	"echo",
	"date",
	"uname",
	"diff",
	"cmp",
	"uniq",
	"cut",
	"jq",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"sha256sum",
	"shasum",
	"md5",
	"md5sum",
	"true",
]);

const GIT_READ_ONLY = new Set([
	"status",
	"log",
	"diff",
	"show",
	"blame",
	"grep",
	"ls-files",
	"ls-tree",
	"rev-parse",
	"rev-list",
	"describe",
	"shortlog",
	"cat-file",
	"whatchanged",
	"merge-base",
	"name-rev",
	"for-each-ref",
	"show-ref",
	"count-objects",
	"check-ignore",
	"var",
	"version",
]);

/** Commands whose first positional argument is a subcommand. A grant is
 * never broadened past that subcommand (no bare `git *`). */
const SUBCOMMAND_TOOLS = new Set([
	"git",
	"npm",
	"pnpm",
	"yarn",
	"bun",
	"npx",
	"corepack",
	"cargo",
	"go",
	"docker",
	"kubectl",
	"gh",
	"glab",
	"dotnet",
	"gradle",
	"gradlew",
	"mvn",
	"make",
	"pip",
	"pip3",
	"uv",
	"poetry",
	"terraform",
	"helm",
	"databricks",
	"az",
	"aws",
	"gcloud",
]);

/** Commands that are never broadened past the exact invocation. */
const EXACT_ONLY = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"dd",
	"chmod",
	"chown",
	"chgrp",
	"ln",
	"sudo",
	"su",
	"doas",
	"curl",
	"wget",
	"ssh",
	"scp",
	"rsync",
	"kill",
	"killall",
	"pkill",
	"eval",
	"xargs",
	"env",
	"truncate",
	"shred",
	"mkfs",
	"tee",
	"open",
]);

/** Shells and interpreters. "Always allow" on one of these is for the command
 * type (`bash *`), not the whole line: the line is a script that is worded
 * differently each time (`sh -c "cd app && git status"`), so an exact grant
 * never matched twice. The person chooses this on the prompt, which names it.
 * Protected Git operations (force push, hard reset) are still refused inside
 * any wrapper, and a grant never covers them. */
const COMMAND_TYPE_GRANTS = new Set([
	"sh",
	"bash",
	"zsh",
	"fish",
	"node",
	"python",
	"python3",
	"ruby",
	"perl",
	"deno",
]);

/** Subcommands of package managers/build tools that are routine to repeat
 * (tests, lint, builds). "Always" broadens these to `<tool> <sub> *`. */
const REPEATABLE_SUBCOMMANDS: Record<string, Set<string>> = {
	npm: new Set(["test", "run", "lint", "ls", "list", "view", "info", "why"]),
	pnpm: new Set(["test", "run", "lint", "typecheck", "ls", "list", "why"]),
	yarn: new Set(["test", "run", "lint", "typecheck", "list", "why", "info"]),
	bun: new Set(["test", "run"]),
	cargo: new Set(["test", "check", "build", "clippy", "fmt", "tree"]),
	go: new Set(["test", "build", "vet", "list"]),
	dotnet: new Set(["test", "build"]),
	make: new Set(["test", "check", "lint", "build"]),
	gradle: new Set(["test", "build", "check"]),
	gradlew: new Set(["test", "build", "check"]),
	mvn: new Set(["test", "verify", "compile"]),
};

/** The name a grant is written with: the bare command for one in a standard
 * system folder (`/bin/bash` and `bash` are the same command type), and the
 * command as given otherwise, so `./bash` in a project is never mistaken for
 * the shell. */
export function grantCommandName(command: string): string {
	return /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+$/.test(command)
		? commandBase(command)
		: command;
}

export function commandBase(command: string): string {
	const segments = command.trim().split(/[\\/]/);
	return (segments.at(-1) ?? command).toLowerCase().replace(/\.(cmd|exe)$/, "");
}

/** The subcommand of a subcommand-style tool, skipping global options
 * (`git -C dir --no-pager log` → `log`). */
/** kubectl options whose value is the next word (`-n prod get pods`). Used
 * only to find the subcommand; the read-only check below is stricter. */
const KUBECTL_VALUE_FLAGS = new Set([
	"-n",
	"--namespace",
	"--context",
	"--cluster",
	"--user",
	"--kubeconfig",
	"-s",
	"--server",
	"--as",
	"--as-group",
	"--as-uid",
	"--token",
	"--request-timeout",
	"--certificate-authority",
	"--client-certificate",
	"--client-key",
	"--cache-dir",
	"--tls-server-name",
	"--username",
	"--password",
	"--profile",
	"--profile-output",
	"--proxy-url",
	"-v",
	"--v",
]);

/** The only kubectl global options a read-only call may use before its verb. */
const KUBECTL_SAFE_VALUE_FLAGS = new Set([
	"-n",
	"--namespace",
	"--context",
	"--cluster",
	"--user",
	"--request-timeout",
	"-v",
	"--v",
]);

/** kubectl options that point it at another API server or identity, swap the
 * credentials it uses, run an exec plugin from a kubeconfig, or write files.
 * Such a call is never "just looking", wherever the option appears. */
const KUBECTL_CONNECTION_FLAG =
	/^--(kubeconfig|server|token|insecure-skip-tls-verify|certificate-authority|client-certificate|client-key|as|as-group|as-uid|cache-dir|tls-server-name|proxy-url|username|password|profile|profile-output|output-directory|raw|flatten)(=|$)|^-s/;

/** What `kubectl` was asked to do, past its global options. */
export function kubectlSubcommand(
	args: string[],
): { index: number; name: string } | undefined {
	return subcommandOf("kubectl", args);
}

const KUBECTL_READ_VERBS = new Set([
	"get",
	"describe",
	"logs",
	"top",
	"explain",
	"api-resources",
	"api-versions",
	"version",
	"cluster-info",
	"events",
	"wait",
]);

/** True when a kubectl resource list names Secrets, which hold credentials
 * and so are never read without the same approval a change needs. The
 * resource may be qualified (`secrets.v1`, `secret.v1.`) or `kind/name`. */
function namesSecrets(args: string[]): boolean {
	return args
		.filter((arg) => !arg.startsWith("-"))
		.some((arg) =>
			arg.split(",").some((part) => {
				const resource = part.split("/")[0] ?? "";
				return /^secrets?$/i.test(resource.split(".")[0] ?? "");
			}),
		);
}

/** Conservative: only commands that look at the cluster without changing it
 * or revealing credentials. Everything else asks (or not) by permission mode. */
export function isReadOnlyKubectl(args: string[]): boolean {
	if (args.some((arg) => KUBECTL_CONNECTION_FLAG.test(arg))) return false;
	if (
		args.length === 1 &&
		["--version", "--help", "-h"].includes(args[0] ?? "")
	)
		return true;
	const sub = strictSubcommand("kubectl", args);
	if (sub === null) return false; // an option we do not know before the verb
	if (!sub) return true; // help or a bare option such as --version
	const rest = args.slice(sub.index + 1);
	switch (sub.name) {
		case "get":
		case "describe":
			// -f/-k name manifest files, which may describe a Secret.
			if (rest.some((arg) => /^(-f|-k|--filename|--kustomize)(=|$)/.test(arg)))
				return false;
			return !namesSecrets(rest);
		case "config":
			return [
				"current-context",
				"get-contexts",
				"get-clusters",
				"get-users",
				"view",
			].includes(rest.find((arg) => !arg.startsWith("-")) ?? "");
		case "auth":
			return ["can-i", "whoami"].includes(rest[0] ?? "");
		case "rollout":
			return ["status", "history"].includes(rest[0] ?? "");
		case "cluster-info":
			return !rest.includes("dump");
		default:
			return KUBECTL_READ_VERBS.has(sub.name);
	}
}

/** Where the subcommand of a subcommand-style tool is, skipping global
 * options (`git -C dir --no-pager log` → `log`). Used to build grants. */
function subcommandOf(
	base: string,
	args: string[],
): { index: number; name: string } | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (!arg.startsWith("-")) return { index, name: arg };
		// Global options that take a separate value.
		if (
			(base === "git" && GIT_VALUE_GLOBALS.has(arg)) ||
			(base === "kubectl" && KUBECTL_VALUE_FLAGS.has(arg)) ||
			((base === "pnpm" || base === "yarn" || base === "npm") &&
				PACKAGE_VALUE_GLOBALS.has(arg))
		)
			index++;
	}
	return undefined;
}

/** git global options that take the next word as their value. */
const GIT_VALUE_GLOBALS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--exec-path",
	"--config-env",
]);

/** The git global options a read-only call may start with. */
const GIT_SAFE_BARE_GLOBALS = new Set([
	"--no-pager",
	"--no-optional-locks",
	"--no-replace-objects",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
	"--no-lazy-fetch",
]);

const PACKAGE_VALUE_GLOBALS = new Set([
	"--filter",
	"-F",
	"--prefix",
	"-C",
	"--cwd",
	"--dir",
	"-w",
	"--workspace",
]);

const PACKAGE_SAFE_BARE_GLOBALS = new Set([
	"--silent",
	"--no-color",
	"--no-progress",
	"--workspaces",
	"-ws",
	"--ws",
	"--json",
	"-r",
	"--recursive",
]);

/** Like subcommandOf, but for deciding "read-only": a leading option that is
 * not on the tool's short allowlist returns null, because an option we do not
 * know may take a value, and its value would then be read as the subcommand
 * (`git --namespace log clean -fdx` is `clean`, not `log`). `undefined` means
 * only allowed options and no subcommand. */
function strictSubcommand(
	base: string,
	args: string[],
): { index: number; name: string } | undefined | null {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (!arg.startsWith("-")) return { index, name: arg };
		const name = arg.split("=")[0] ?? arg;
		const hasValue = arg.includes("=");
		if (base === "git") {
			// `-C dir` only; config overrides and other redirections are refused.
			if (name === "-C") {
				if (!hasValue) index++;
				continue;
			}
			if (GIT_SAFE_BARE_GLOBALS.has(arg)) continue;
			return null;
		}
		if (base === "kubectl") {
			if (KUBECTL_SAFE_VALUE_FLAGS.has(name)) {
				if (!hasValue) index++;
				continue;
			}
			if (["--warnings-as-errors", "--version", "--help", "-h"].includes(arg))
				continue;
			return null;
		}
		if (base === "npm" || base === "pnpm" || base === "yarn") {
			if (PACKAGE_VALUE_GLOBALS.has(name)) {
				if (!hasValue) index++;
				continue;
			}
			if (PACKAGE_SAFE_BARE_GLOBALS.has(arg)) continue;
			return null;
		}
		return null;
	}
	return undefined;
}

/** Directories whose programs are the system's own. A command named by a
 * path elsewhere (`./git`, `/tmp/x/git`) is not trusted to be what its file
 * name says. */
const SYSTEM_BIN_DIRS = new Set([
	"/usr/bin",
	"/bin",
	"/usr/local/bin",
	"/opt/homebrew/bin",
	"/opt/local/bin",
	"/usr/sbin",
	"/sbin",
]);

/** Programs whose lone `--version` is harmless to run. */
const VERSION_PROGRAMS = new Set([
	"node",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"bun",
	"deno",
	"git",
	"python",
	"python3",
	"pip",
	"pip3",
	"ruby",
	"go",
	"cargo",
	"rustc",
	"dotnet",
	"java",
	"docker",
	"kubectl",
	"helm",
	"terraform",
	"gh",
	"glab",
	"rg",
	"jq",
	"tsc",
	"vitest",
	"biome",
	"make",
]);

/** `sed` options that only change how the script is read or printed. */
const SED_SAFE_FLAGS = new Set([
	"-n",
	"-E",
	"-r",
	"-s",
	"-u",
	"--quiet",
	"--silent",
	"--regexp-extended",
	"--separate",
	"--unbuffered",
	"--posix",
]);

/** A `sed` script that only prints, deletes or substitutes in the stream. A
 * script can also write files (`w`, `W`, `s///w`), run commands (`e`, `s///e`)
 * or read files (`r`, `R`), so anything beyond these simple forms is not
 * treated as read-only. */
function isSafeSedScript(script: string): boolean {
	if (/[\n;{}]/.test(script)) return false;
	const address = String.raw`(?:(?:\d+|\$|\/(?:\\.|[^\/\\])*\/)(?:,(?:\d+|\$|\+\d+|\/(?:\\.|[^\/\\])*\/))?)?`;
	const simple = new RegExp(
		String.raw`^\s*${address}\s*!?\s*(?:[pPdq=]|l(?:\s*\d+)?)\s*$`,
	);
	if (simple.test(script)) return true;
	const substitute = new RegExp(
		String.raw`^\s*${address}\s*!?\s*s(.)((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1([gpiI0-9]*)\s*$`,
	);
	return substitute.test(script);
}

const BRANCH_LIST_FLAGS =
	/^(-a|--all|-r|--remotes|-l|--list|-v|-vv|--verbose|--show-current|-i|--ignore-case|--column|--no-column|--color|--no-color|--no-abbrev|--abbrev(=\d+)?|--sort=.+|--format=.+|--merged|--no-merged|--contains|--no-contains|--points-at)$/;
const BRANCH_VALUE_FLAGS =
	/^(--merged|--no-merged|--contains|--no-contains|--points-at)$/;
const TAG_LIST_FLAGS =
	/^(-l|--list|-n\d*|-i|--ignore-case|--column|--no-column|--color|--no-color|--sort=.+|--format=.+|--merged|--no-merged|--contains|--no-contains|--points-at)$/;

/** `git branch` / `git tag` that only list. Every option must be a known
 * listing option (so bundled or abbreviated writers like `-rd` or
 * `--set-upstream-to=x` fail), and a bare name creates one, unless a listing
 * option makes it a pattern. */
function listsOnly(
	rest: string[],
	flags: RegExp,
	valueFlags: RegExp | undefined,
	listing: RegExp,
): boolean {
	let sawListing = false;
	let positionals = 0;
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] ?? "";
		if (arg.startsWith("-")) {
			if (!flags.test(arg)) return false;
			if (listing.test(arg)) sawListing = true;
			if (valueFlags?.test(arg)) {
				// The commit that follows is the value, not a name to create.
				if (index + 1 < rest.length && !rest[index + 1]?.startsWith("-"))
					index++;
				sawListing = true;
			}
		} else positionals++;
	}
	return positionals === 0 || sawListing;
}

/** gh / glab command groups and verbs that only look. `api` is never one:
 * it can send any method. */
const GH_READ_GROUPS = new Set([
	"pr",
	"mr",
	"issue",
	"repo",
	"run",
	"release",
	"workflow",
	"ci",
	"pipeline",
	"job",
	"label",
	"milestone",
	"search",
]);
const GH_READ_VERBS = new Set([
	"view",
	"list",
	"diff",
	"status",
	"checks",
	"ls",
]);

/**
 * Conservative classifier for commands that only read state. Used to allow
 * `run` in read-only (ask/plan) modes; everything unknown is mutating.
 */
export function isReadOnlyCommand(command: string, args: string[]): boolean {
	const base = commandBase(command);
	// A path outside the system's own bin folders may be anything.
	if (/[\\/]/.test(command)) {
		const dir = command.replace(/[\\/][^\\/]*$/, "") || "/";
		if (!SYSTEM_BIN_DIRS.has(dir)) return false;
	}
	if (args.length === 1 && args[0] === "--version")
		return VERSION_PROGRAMS.has(base) && !/[\\/]/.test(command);
	// `rg --pre <cmd>` runs a preprocessor for every file it searches, and
	// `--hostname-bin` runs a program to name the host.
	if (base === "rg")
		return !args.some((arg) => /^--(pre|hostname-bin)(=|$)/.test(arg));
	// `tree -o file` writes its listing to a file (also bundled, `-ao file`).
	if (base === "tree")
		return !args.some((arg) => /^-[^-]*o/.test(arg) || /^--o/.test(arg));
	// `file -C` compiles a magic file next to the one given.
	if (base === "file")
		return !args.some((arg) => /^-[^-]*C/.test(arg) || /^--c/.test(arg));
	// `uniq input output` writes to its second operand; a bare `-` is stdin
	// or stdout and counts as an operand.
	if (base === "uniq")
		return (
			args.filter((arg) => arg === "-" || !arg.startsWith("-")).length <= 1
		);
	if (ALWAYS_READ_ONLY.has(base)) return true;
	if (base === "find")
		return !args.some((arg) =>
			/^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg),
		);
	if (base === "sed") {
		const operands: string[] = [];
		for (const arg of args) {
			if (arg.startsWith("-") && arg.length > 1) {
				if (!SED_SAFE_FLAGS.has(arg)) return false;
			} else operands.push(arg);
		}
		// The first operand is the script; the rest are the files it reads.
		return operands.length > 0 && isSafeSedScript(operands[0] ?? "");
	}
	// `sort -o file` (also bundled, `-uo file`, or abbreviated `--outp=file`)
	// writes a file, and `--compress-program` runs one.
	if (base === "sort")
		return !args.some((arg) => /^-[^-]*o/.test(arg) || /^--(o|co)/.test(arg));
	if (base === "git") {
		const sub = strictSubcommand(base, args);
		// Any global option other than a few harmless ones (`-c` config
		// overrides, `--exec-path`, `-p`, `--git-dir`, `--namespace`...) can make
		// a subcommand run another program or be mistaken for the subcommand.
		if (sub === null) return false;
		if (!sub) return true;
		const rest = args.slice(sub.index + 1);
		// `--output` writes files (also abbreviated: `--out`, `--outp`...) and
		// `--ext-diff` runs the configured external diff program, whichever
		// subcommand it is given to.
		if (rest.some((arg) => /^--(out|ext)/.test(arg))) return false;
		if (GIT_READ_ONLY.has(sub.name)) {
			// `git grep -O` (also bundled, `-nO<cmd>`) opens matches with a command.
			return !(
				sub.name === "grep" &&
				rest.some(
					(arg) =>
						/^-[a-zA-Z]*O/.test(arg) || /^--open-files-in-pager/.test(arg),
				)
			);
		}
		if (sub.name === "branch")
			return listsOnly(
				rest,
				BRANCH_LIST_FLAGS,
				BRANCH_VALUE_FLAGS,
				/^(-l|--list|--show-current)$/,
			);
		if (sub.name === "remote")
			return (
				rest.length === 0 ||
				rest.every((arg) => arg === "-v" || arg === "--verbose") ||
				rest[0] === "show" ||
				rest[0] === "get-url"
			);
		if (sub.name === "stash") return rest[0] === "list" || rest[0] === "show";
		if (sub.name === "tag")
			return (
				rest.length === 0 ||
				(rest.some((arg) => arg === "-l" || arg === "--list") &&
					listsOnly(
						rest,
						TAG_LIST_FLAGS,
						/^(--merged|--no-merged|--contains|--no-contains|--points-at)$/,
						/^(-l|--list)$/,
					))
			);
		if (sub.name === "config")
			return (
				rest.some((arg) =>
					["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg),
				) &&
				!rest.some((arg) =>
					/^(-e|--edit|--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|--set)(=|$)/.test(
						arg,
					),
				)
			);
		if (sub.name === "worktree") return rest[0] === "list";
		if (sub.name === "submodule") return rest[0] === "status";
		if (sub.name === "reflog") return rest.length === 0 || rest[0] === "show";
		return false;
	}
	if (base === "kubectl") return isReadOnlyKubectl(args);
	if (base === "gh" || base === "glab") {
		// `gh <group> <verb> ...`: both words must lead (a flag value can never
		// be read as the verb) and both must be known read-only ones. `api` and
		// anything that sends a method is never accepted.
		const [group, verb] = args;
		if (!group || group.startsWith("-")) return false;
		if (args.some((arg) => /^(-w|--web|--show-token)$/.test(arg))) return false;
		if (group === "status") return true;
		if (!GH_READ_GROUPS.has(group) || !verb || verb.startsWith("-"))
			return false;
		if (args.some((arg) => /^(-X|--method)(=|$)/.test(arg))) return false;
		return GH_READ_VERBS.has(verb);
	}
	if (base === "npm" || base === "pnpm" || base === "yarn") {
		const sub = strictSubcommand(base, args);
		return Boolean(
			sub &&
				["ls", "list", "view", "info", "why", "outdated"].includes(sub.name),
		);
	}
	return false;
}

function quoteForLabel(value: string): string {
	return value.length > 80 ? `${value.slice(0, 77)}…` : value;
}

/**
 * Scoped "Always allow" choices for a command approval, narrowest first:
 * the exact command, then `<tool> <subcommand> *`, then (only for commands
 * that are not subcommand-style and not dangerous) `<command> *`.
 */
export function commandGrantOptions(
	command: string,
	args: string[],
): Array<{ label: string; commandPattern: string }> {
	const name = grantCommandName(command);
	const exact = [name, ...args].join(" ").trim();
	const options: Array<{ label: string; commandPattern: string }> = [
		{
			label: `Always allow \`${quoteForLabel(exact)}\``,
			commandPattern: exact,
		},
	];
	const base = commandBase(command);
	if (EXACT_ONLY.has(base) || /[*?]/.test(exact)) return options;
	if (SUBCOMMAND_TOOLS.has(base)) {
		const sub = subcommandOf(base, args);
		if (sub) {
			const prefix = [name, ...args.slice(0, sub.index + 1)].join(" ");
			options.push({
				label: `Always allow \`${quoteForLabel(prefix)} …\``,
				commandPattern: `${prefix} *`,
			});
		}
		return options;
	}
	// The command type: `ls`, `rg`, `bash`, whatever follows it.
	options.push({
		label: COMMAND_TYPE_GRANTS.has(base)
			? `Always allow every \`${quoteForLabel(name)}\` command in this workspace`
			: `Always allow \`${quoteForLabel(name)} …\``,
		commandPattern: `${name} *`,
	});
	return options;
}

/** The pattern an "Always" approval saves when the client sent no grant:
 * broadened for read-only or routinely-repeated commands, exact otherwise. */
export function defaultGrantPattern(command: string, args: string[]): string {
	const options = commandGrantOptions(command, args);
	const exact = options[0]?.commandPattern ?? command;
	const base = commandBase(command);
	const sub = SUBCOMMAND_TOOLS.has(base) ? subcommandOf(base, args) : undefined;
	const repeatable =
		isReadOnlyCommand(command, args) ||
		Boolean(sub && REPEATABLE_SUBCOMMANDS[base]?.has(sub.name)) ||
		COMMAND_TYPE_GRANTS.has(base) ||
		["vitest", "jest", "pytest", "tsc", "eslint", "biome", "ruff"].includes(
			base,
		);
	return repeatable ? (options.at(-1)?.commandPattern ?? exact) : exact;
}

/**
 * What an "Always" approval saves when the client sent no grant. A broadened
 * pattern made from a read-only command (`git log -5` → `git log *`) is
 * flagged `requiresReadOnly`: the pattern text alone would also cover
 * `git log --output=x`, `git config alias.x '!…'` or `gh pr merge`, so a match
 * must also pass {@link isReadOnlyCommand} when the grant is used.
 */
export function defaultGrant(
	command: string,
	args: string[],
): { commandPattern: string; requiresReadOnly: boolean } {
	const commandPattern = defaultGrantPattern(command, args);
	const exact = commandGrantOptions(command, args)[0]?.commandPattern;
	return {
		commandPattern,
		requiresReadOnly:
			commandPattern !== exact && isReadOnlyCommand(command, args),
	};
}

/** Subcommands whose wildcard grants must keep passing the read-only check:
 * the verb is safe, but its options (or a sibling verb) are not. */
const RECHECK_GIT_SUBCOMMANDS = new Set([
	...GIT_READ_ONLY,
	"branch",
	"remote",
	"stash",
	"tag",
	"config",
	"worktree",
	"submodule",
	"reflog",
]);
const RECHECK_PACKAGE_SUBCOMMANDS = new Set([
	"ls",
	"list",
	"view",
	"info",
	"why",
	"outdated",
]);
const RECHECK_TOOLS = new Set([
	...ALWAYS_READ_ONLY,
	"find",
	"sed",
	"sort",
	"rg",
	"tree",
	"uniq",
	"file",
]);

/**
 * Whether a wildcard grant pattern is of a kind that only ever meant "this
 * read": `git log *`, `rg *`, `gh pr *`, `kubectl get *`. Grants saved before
 * `requiresReadOnly` existed carry no flag, so the pattern itself is
 * recognised. A pattern for a clearly changing command the user chose on
 * purpose (`git commit *`, `npm run *`) is not, and keeps matching as written.
 */
export function wildcardGrantNeedsReadOnlyRecheck(pattern: string): boolean {
	if (!pattern.includes("*")) return false;
	const tokens = pattern.trim().split(/\s+/);
	const base = commandBase(tokens[0] ?? "");
	const sub = tokens[1] ?? "";
	if (RECHECK_TOOLS.has(base)) return true;
	if (base === "git") return RECHECK_GIT_SUBCOMMANDS.has(sub);
	if (base === "gh" || base === "glab") return true;
	if (base === "kubectl")
		return (
			KUBECTL_READ_VERBS.has(sub) ||
			sub === "config" ||
			sub === "auth" ||
			sub === "rollout"
		);
	if (base === "npm" || base === "pnpm" || base === "yarn")
		return RECHECK_PACKAGE_SUBCOMMANDS.has(sub);
	return false;
}

/** Changed (added) line numbers per file from a unified diff. */
export function changedLinesFromPatch(
	patch: string,
): Record<string, Set<number>> {
	const changed: Record<string, Set<number>> = {};
	let file: string | undefined;
	let line = 0;
	for (const raw of patch.split("\n")) {
		if (raw.startsWith("+++ ")) {
			const target = raw.slice(4).trim();
			file =
				target === "/dev/null"
					? undefined
					: target.replace(/^b\//, "").replace(/\t.*$/, "");
			if (file && !changed[file]) changed[file] = new Set();
			continue;
		}
		const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			line = Number(hunk[1]);
			continue;
		}
		if (!file || raw.startsWith("--- ") || raw.startsWith("diff --git"))
			continue;
		if (raw.startsWith("+")) {
			changed[file]?.add(line);
			line++;
		} else if (raw.startsWith(" ")) line++;
	}
	return changed;
}

/** Files touched by a unified diff, in order. */
export function filesFromPatch(patch: string): string[] {
	const files: string[] = [];
	for (const match of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
		const file = match[2] ?? match[1];
		if (file && !files.includes(file)) files.push(file);
	}
	return files;
}

function extractJson(raw: string): unknown {
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	const text = (fenced?.[1] ?? raw).trim();
	const start = text.search(/[[{]/);
	if (start < 0) return undefined;
	try {
		return JSON.parse(text.slice(start));
	} catch {
		const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
		if (end <= start) return undefined;
		try {
			return JSON.parse(text.slice(start, end + 1));
		} catch {
			return undefined;
		}
	}
}

/** Parse a model's review output into finding inputs, dropping anything
 * malformed. Accepts `[...]` or `{ findings: [...] }`. */
export function parseReviewFindings(raw: string): ReviewFindingInput[] {
	const parsed = extractJson(raw);
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && "findings" in parsed
			? (parsed as { findings: unknown }).findings
			: [];
	if (!Array.isArray(list)) return [];
	const severities = new Set(["critical", "high", "medium", "low"]);
	const findings: ReviewFindingInput[] = [];
	for (const item of list.slice(0, 50)) {
		if (!item || typeof item !== "object") continue;
		const value = item as Record<string, unknown>;
		const line = Number(value.line);
		if (
			typeof value.path !== "string" ||
			!Number.isInteger(line) ||
			line < 0 ||
			typeof value.title !== "string" ||
			!value.title.trim()
		)
			continue;
		const severity = String(value.severity ?? "medium").toLowerCase();
		findings.push({
			path: value.path.replace(/^[ab]\//, ""),
			line,
			severity: (severities.has(severity)
				? severity
				: "medium") as ReviewFindingInput["severity"],
			title: value.title.trim().slice(0, 200),
			body: String(value.body ?? "")
				.trim()
				.slice(0, 4_000),
			...(typeof value.fix === "string" && value.fix.trim()
				? { fix: value.fix.trim().slice(0, 4_000) }
				: {}),
		});
	}
	return findings;
}

/** Parse a model-drafted commit message (JSON or plain text). */
export function parseCommitSuggestion(
	raw: string,
): { subject: string; body: string } | undefined {
	const parsed = extractJson(raw);
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const value = parsed as Record<string, unknown>;
		if (typeof value.subject === "string" && value.subject.trim())
			return {
				subject: value.subject.trim().split("\n")[0]?.slice(0, 100) ?? "",
				body: typeof value.body === "string" ? value.body.trim() : "",
			};
	}
	const text = raw
		.replace(/```[a-z]*\n?|```/g, "")
		.trim()
		.replace(/^subject:\s*/i, "");
	if (!text || text.startsWith("{")) return undefined;
	const [subject = "", ...rest] = text.split("\n");
	return {
		subject: subject.trim().slice(0, 100),
		body: rest
			.join("\n")
			.replace(/^body:\s*/i, "")
			.trim(),
	};
}

/** Deterministic commit message from a diff when no model is available. */
export function heuristicCommitMessage(patch: string): {
	subject: string;
	body: string;
} {
	const files = filesFromPatch(patch);
	const created = new Set(
		[...patch.matchAll(/^diff --git a\/.+? b\/(.+)\nnew file mode/gm)].map(
			(match) => match[1],
		),
	);
	const deleted = new Set(
		[...patch.matchAll(/^diff --git a\/.+? b\/(.+)\ndeleted file mode/gm)].map(
			(match) => match[1],
		),
	);
	const name = (file: string) => file.split("/").at(-1) ?? file;
	let subject: string;
	if (files.length === 0) subject = "Update files";
	else if (files.length === 1) {
		const file = files[0] ?? "";
		subject = `${created.has(file) ? "Add" : deleted.has(file) ? "Remove" : "Update"} ${name(file)}`;
	} else {
		const directories = [
			...new Set(files.map((file) => file.split("/").slice(0, -1).join("/"))),
		];
		const common = directories.length === 1 ? directories[0] : undefined;
		subject = `Update ${files.length} files${common ? ` in ${common}` : ""}`;
	}
	const body = files
		.slice(0, 20)
		.map(
			(file) =>
				`- ${created.has(file) ? "Add" : deleted.has(file) ? "Remove" : "Update"} ${file}`,
		)
		.join("\n");
	return {
		subject: subject.slice(0, 72),
		body:
			files.length > 20 ? `${body}\n- …and ${files.length - 20} more` : body,
	};
}
