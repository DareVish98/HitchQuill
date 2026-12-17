import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type PushResult = {
	/** HEAD after the call. */
	commit: string;
	/** True when this call created a new commit. */
	committed: boolean;
	/** Paths changed since the task started, when git could say. */
	files?: string[];
	/** Nothing was pushed: the work is still where it started, so there is no
	 * branch on the remote. */
	unpushed?: true;
};

export interface Workspace {
	/** Absolute path of the checkout the agent works in. */
	readonly path: string;
	/** The branch the work goes to. Can change once, through `rename`. */
	readonly branch: string;
	/** Commits any changes, pushes the branch, and returns the head commit. */
	commitAndPush(message: string): Promise<PushResult>;
	/** Gives the not-yet-pushed branch another name. False, with nothing
	 * changed, when that name is taken on the remote, or this branch already is. */
	rename?(branch: string): Promise<boolean>;
}

export interface WorkspaceProvider {
	prepare(input: {
		repository: string;
		baseRef: string;
		branch: string;
	}): Promise<Workspace>;
}

export type GitRunner = (
	args: string[],
	options: { cwd?: string; env: NodeJS.ProcessEnv },
) => Promise<string>;

const defaultRunner: GitRunner = async (args, options) => {
	const { stdout } = await execFileAsync("git", args, {
		cwd: options.cwd,
		env: options.env,
		maxBuffer: 64 * 1024 * 1024,
	});
	return stdout;
};

export type GitWorkspaceOptions = {
	/** Directory the checkout is created under. */
	root?: string;
	/** Token for HTTPS pushes and clones, read for every git command so a
	 * renewed token is picked up. Never placed on a command line. */
	token: string | (() => string);
	/** Called when git is refused for authentication. Return true after getting
	 * a new token to try the command once more. */
	onAuthFailure?: () => Promise<boolean>;
	/** Called with the repository's origin before anything is cloned. */
	onRepository?: (origin: string) => void;
	/** GitLab accepts any non-empty user name with a token; `oauth2` is conventional. */
	username?: string;
	authorName?: string;
	authorEmail?: string;
	run?: GitRunner;
};

/** Reject anything that is not a plain HTTPS repository URL. The token is only
 * ever offered to the host named here, and `file:`, `ssh:` and `ext::` URLs
 * could run code or read local files. */
export function assertCloneUrl(repository: string): URL {
	let url: URL;
	try {
		url = new URL(repository);
	} catch {
		throw new Error("repository must be an https URL");
	}
	if (url.protocol !== "https:")
		throw new Error("repository must be an https URL");
	if (url.username || url.password)
		throw new Error("repository URL must not embed credentials");
	return url;
}

export function assertBranchName(branch: string): void {
	if (
		!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(branch) ||
		branch.includes("..")
	)
		throw new Error(`invalid branch name: ${branch}`);
}

export class GitWorkspaceProvider implements WorkspaceProvider {
	private readonly run: GitRunner;

	constructor(private readonly options: GitWorkspaceOptions) {
		this.run = options.run ?? defaultRunner;
	}

	async prepare(input: {
		repository: string;
		baseRef: string;
		branch: string;
	}): Promise<Workspace> {
		this.options.onRepository?.(assertCloneUrl(input.repository).origin);
		assertBranchName(input.branch);
		if (input.baseRef.startsWith("-"))
			throw new Error(`invalid base ref: ${input.baseRef}`);
		const root =
			this.options.root ??
			(await mkdtemp(join(tmpdir(), "hitchquill-worker-")));
		await mkdir(root, { recursive: true, mode: 0o700 });
		const askpass = join(root, ".askpass.sh");
		// The helper reads the token from the environment, so the token is
		// neither written to disk nor visible in `ps`.
		await writeFile(
			askpass,
			'#!/bin/sh\ncase "$1" in\n*sername*) printf %s "$HITCHQUILL_GIT_USERNAME" ;;\n*) printf %s "$HITCHQUILL_GIT_TOKEN" ;;\nesac\n',
			{ mode: 0o700 },
		);
		const baseEnv: NodeJS.ProcessEnv = {
			...process.env,
			GIT_ASKPASS: askpass,
			GIT_TERMINAL_PROMPT: "0",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: this.options.authorName ?? "HitchQuill",
			GIT_AUTHOR_EMAIL: this.options.authorEmail ?? "hitchquill@localhost",
			GIT_COMMITTER_NAME: this.options.authorName ?? "HitchQuill",
			GIT_COMMITTER_EMAIL: this.options.authorEmail ?? "hitchquill@localhost",
			HITCHQUILL_GIT_USERNAME: this.options.username ?? "oauth2",
		};
		const currentToken = () =>
			typeof this.options.token === "function"
				? this.options.token()
				: this.options.token;
		const attempt = (args: string[], cwd?: string) =>
			this.run(["-c", "credential.helper=", ...args], {
				cwd,
				env: { ...baseEnv, HITCHQUILL_GIT_TOKEN: currentToken() },
			});
		const git = async (args: string[], cwd?: string) => {
			try {
				return await attempt(args, cwd);
			} catch (error) {
				if (
					this.options.onAuthFailure &&
					isAuthFailure(error) &&
					(await this.options.onAuthFailure())
				)
					return await attempt(args, cwd);
				throw error;
			}
		};
		const path = join(root, "workspace");
		await git(["clone", "--no-tags", "--", input.repository, path]);
		// The commit the task starts from, to say later which files it changed.
		// Best effort: a name git cannot resolve just means no list.
		const startCommit = async (): Promise<string | undefined> => {
			for (const ref of input.baseRef === "HEAD"
				? ["HEAD"]
				: [`refs/remotes/origin/${input.baseRef}`, input.baseRef]) {
				const out = await git(
					["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
					path,
				).catch(() => "");
				if (out.trim()) return out.trim();
			}
			return undefined;
		};
		const started = await startCommit();
		const existing = (
			await git(["ls-remote", "--heads", "origin", input.branch], path)
		).trim();
		if (existing) {
			// A restarted pod resumes from what the previous one pushed.
			await git(["fetch", "origin", input.branch], path);
			await git(["checkout", "-B", input.branch, "FETCH_HEAD"], path);
		} else {
			if (input.baseRef !== "HEAD") {
				// A branch name only exists as origin/<name> after a clone, unless
				// it is the default branch; a commit id or tag is used as given.
				const remote = `refs/remotes/origin/${input.baseRef}`;
				const isBranch = await git(
					["rev-parse", "--verify", "--quiet", `${remote}^{commit}`],
					path,
				)
					.then((out) => out.trim().length > 0)
					.catch(() => false);
				await git(
					["checkout", "--detach", isBranch ? remote : input.baseRef, "--"],
					path,
				);
			}
			await git(["checkout", "-b", input.branch], path);
		}
		let branch = input.branch;
		return {
			path,
			get branch() {
				return branch;
			},
			rename: async (name) => {
				assertBranchName(name);
				if (name === branch) return false;
				// Only a branch nobody has: never one that exists (the person's
				// own, say), and never one this task already pushed.
				for (const taken of [name, branch])
					if (
						(await git(["ls-remote", "--heads", "origin", taken], path)).trim()
					)
						return false;
				await git(["branch", "-m", branch, name], path);
				branch = name;
				return true;
			},
			commitAndPush: async (message) => {
				await git(["add", "-A"], path);
				const dirty = (await git(["status", "--porcelain"], path)).trim();
				if (dirty) await git(["commit", "-m", message], path);
				const commit = (await git(["rev-parse", "HEAD"], path)).trim();
				const remote = (
					await git(["ls-remote", "--heads", "origin", branch], path)
				)
					.trim()
					.split(/\s+/)[0];
				// A task that has changed nothing has nothing to save: pushing would
				// only leave a branch identical to where it started (a review that
				// runs every half hour would leave one each time). Once the branch
				// is on the remote it is kept current, and a start git could not
				// resolve is pushed as before.
				const nothingNew = Boolean(started) && commit === started && !remote;
				if (remote !== commit && !nothingNew)
					await git(["push", "origin", `HEAD:refs/heads/${branch}`], path);
				const files = started
					? (
							await git(
								["diff", "--name-only", "-z", `${started}..${commit}`, "--"],
								path,
							).catch(() => "")
						)
							.split("\0")
							.filter(Boolean)
					: undefined;
				return {
					commit,
					committed: Boolean(dirty),
					...(nothingNew ? { unpushed: true } : {}),
					...(files ? { files } : {}),
				};
			},
		};
	}
}

/** git reports a refused token on stderr; there is no exit code for it. */
export function isAuthFailure(error: unknown): boolean {
	const text = `${(error as { stderr?: string })?.stderr ?? ""} ${
		error instanceof Error ? error.message : ""
	}`;
	return /authentication failed|could not read (username|password)|http basic: access denied|invalid credentials|401|403/i.test(
		text,
	);
}
