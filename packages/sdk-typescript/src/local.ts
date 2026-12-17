// Local-side helpers for starting a cloud task: what `glab` and `git` know about
// this checkout. Shared by the CLI and the editor so both behave the same.

import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { LocalBranchInfo } from "./cloud-branch.js";
import type { GitCredential, ModelCredential } from "./index.js";

const execFileAsync = promisify(execFile);

/** Runs a program with an argument list (never a shell) and returns stdout. */
export type Run = (
	command: string,
	args: string[],
	options?: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
	},
) => Promise<string>;

export const defaultRun: Run = async (command, args, options) => {
	const { stdout } = await execFileAsync(command, args, {
		cwd: options?.cwd,
		...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
		timeout: options?.timeoutMs ?? 15_000,
		maxBuffer: 4 * 1024 * 1024,
	});
	return stdout;
};

/** `git@host:group/project.git` and `ssh://git@host/group/project.git` become
 * the https URL the cloud task clones. Anything else must already be https. */
export function httpsRepositoryUrl(remote: string): string {
	const trimmed = remote.trim();
	const scp = trimmed.match(/^[\w.-]+@([\w.-]+):(.+)$/);
	if (scp?.[1] && scp[2])
		return `https://${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
	const url = new URL(trimmed);
	if (url.protocol === "ssh:") return `https://${url.hostname}${url.pathname}`;
	if (url.protocol !== "https:")
		throw new Error(`cannot use ${url.protocol} repositories in the cloud`);
	url.username = "";
	url.password = "";
	return url.toString();
}

/** The token `glab` holds for a host. Read once, kept in memory, sent to the
 * control plane and never printed. `GITLAB_TOKEN` wins, as it does for glab. */
export async function readGlabCredential(
	host: string,
	options: { env?: NodeJS.ProcessEnv; run?: Run } = {},
): Promise<GitCredential | undefined> {
	if (!/^[A-Za-z0-9.-]+$/.test(host)) throw new Error("invalid GitLab host");
	const env = options.env ?? process.env;
	if (env.GITLAB_TOKEN?.trim()) return { token: env.GITLAB_TOKEN.trim() };
	const run = options.run ?? defaultRun;
	const get = async (key: string): Promise<string> => {
		try {
			return (await run("glab", ["config", "get", key, "--host", host])).trim();
		} catch {
			return "";
		}
	};
	const token = await get("token");
	if (!token) return undefined;
	const [refreshToken, clientId, expiry] = await Promise.all([
		get("oauth2_refresh_token"),
		get("client_id"),
		get("oauth2_expiry_date"),
	]);
	const expiresAt = expiry ? Date.parse(expiry) : Number.NaN;
	return {
		token,
		// Only an OAuth login can be renewed, and it needs the app's client id.
		...(refreshToken && clientId ? { refreshToken, clientId } : {}),
		...(refreshToken && clientId && Number.isFinite(expiresAt)
			? { expiresAt: new Date(expiresAt).toISOString() }
			: {}),
	};
}

export type LocalRepository = {
	repository: string;
	baseRef: string;
	/** Reasons this checkout cannot be reproduced in the cloud. */
	problems: string[];
	/** There are uncommitted changes. A task can still start, from the last
	 * pushed state, without them. */
	dirty: boolean;
	/** The current commit exists on a remote. When it does not, the cloud
	 * cannot fetch it and a task cannot start from it at all. */
	pushed: boolean;
};

/** What a cloud task would start from: the pushed commit this checkout is on.
 * Anything not pushed (or not committed) is not there, so say so. */
export async function inspectLocalRepository(
	cwd: string,
	run: Run = defaultRun,
): Promise<LocalRepository> {
	const git = (args: string[]) => run("git", args, { cwd });
	const remote = (await git(["remote", "get-url", "origin"])).trim();
	const baseRef = (await git(["rev-parse", "HEAD"])).trim();
	const problems: string[] = [];
	const dirty = Boolean((await git(["status", "--porcelain"])).trim());
	if (dirty)
		problems.push(
			"there are uncommitted changes, which the cloud task will not see",
		);
	const containing = (
		await git(["branch", "--remotes", "--contains", baseRef])
	).trim();
	const pushed = Boolean(containing);
	if (!pushed)
		problems.push(
			"the current commit has not been pushed, so the cloud cannot fetch it",
		);
	return {
		repository: httpsRepositoryUrl(remote),
		baseRef,
		problems,
		dirty,
		pushed,
	};
}

/** Whether the remote already has a branch of this name. */
export async function remoteHasBranch(
	cwd: string,
	name: string,
	run: Run = defaultRun,
): Promise<boolean> {
	try {
		return Boolean(
			(
				await run("git", ["ls-remote", "--heads", "origin", name], {
					cwd,
					env: { GIT_TERMINAL_PROMPT: "0" },
					timeoutMs: 30_000,
				})
			).trim(),
		);
	} catch {
		// Unknown counts as "no": the push that follows says if it was wrong.
		return false;
	}
}

/**
 * What a task needs to know about the branch the chat is on: its name, the
 * remote's default branch, whether the remote has the branch, and (after
 * fetching the default branch just now, so it is current) how far behind it
 * this branch is. Every question is best effort: a fetch that fails or a
 * remote with no default branch simply leaves that answer out.
 */
export async function inspectBranch(
	cwd: string,
	run: Run = defaultRun,
): Promise<LocalBranchInfo> {
	const git = (args: string[], timeoutMs?: number) =>
		run("git", args, {
			cwd,
			env: { GIT_TERMINAL_PROMPT: "0" },
			...(timeoutMs ? { timeoutMs } : {}),
		});
	const attempt = async (args: string[], timeoutMs?: number) => {
		try {
			return (await git(args, timeoutMs)).trim();
		} catch {
			return "";
		}
	};
	const named = await attempt(["rev-parse", "--abbrev-ref", "HEAD"]);
	const branch = named && named !== "HEAD" ? named : undefined;
	let defaultBranch = (
		await attempt(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
	).replace(/^origin\//, "");
	if (!defaultBranch)
		for (const candidate of ["main", "master"])
			if (
				await attempt([
					"rev-parse",
					"--verify",
					"--quiet",
					"refs/remotes/origin/" + candidate,
				])
			) {
				defaultBranch = candidate;
				break;
			}
	const remoteHasBranch = branch
		? Boolean(await attempt(["ls-remote", "--heads", "origin", branch], 30_000))
		: false;
	let behindDefault: number | undefined;
	if (defaultBranch) {
		// Fetched now, so "behind" is about the remote as it is, not as this
		// checkout last saw it.
		await attempt(["fetch", "--no-tags", "origin", defaultBranch], 60_000);
		const count = await attempt([
			"rev-list",
			"--count",
			"HEAD..refs/remotes/origin/" + defaultBranch,
		]);
		if (/^\d+$/.test(count)) behindDefault = Number(count);
	}
	return {
		...(branch ? { branch } : {}),
		...(defaultBranch ? { defaultBranch } : {}),
		remoteHasBranch,
		...(behindDefault !== undefined ? { behindDefault } : {}),
	};
}

/** The name and email the user's own git would put on a commit. Commits made
 * by a cloud task carry them, so the branch shows the person. Nothing when git
 * has no identity configured. */
export async function readGitAuthor(
	cwd: string,
	run: Run = defaultRun,
): Promise<{ name: string; email: string } | undefined> {
	const get = async (key: string) => {
		try {
			return (await run("git", ["config", "--get", key], { cwd })).trim();
		} catch {
			return "";
		}
	};
	const [name, email] = await Promise.all([
		get("user.name"),
		get("user.email"),
	]);
	return name && email ? { name, email } : undefined;
}

/** Files at the top of a repository that say which tools building it needs. */
export async function toolchainHint(
	directory: string,
	list: (directory: string) => Promise<string[]> = async (dir) =>
		(await import("node:fs/promises")).readdir(dir),
): Promise<string | undefined> {
	let names: string[];
	try {
		names = await list(directory);
	} catch {
		return undefined;
	}
	const needs: string[] = [];
	if (
		names.some((name) => /\.(sln|slnx|csproj|fsproj)$/.test(name)) ||
		names.includes("global.json")
	)
		needs.push(".NET");
	if (
		names.some((name) =>
			["pyproject.toml", "requirements.txt", "setup.py"].includes(name),
		)
	)
		needs.push("Python");
	return needs.length > 0 ? needs.join(" and ") : undefined;
}

/** The variables from `names` that are set, with their values. */
export function pickEnvironment(
	names: string[],
	env: NodeJS.ProcessEnv,
): Record<string, string> {
	const picked: Record<string, string> = {};
	for (const name of names) {
		const value = env[name];
		if (typeof value === "string" && value.length > 0) picked[name] = value;
	}
	return picked;
}

export function describeEvent(event: {
	type: string;
	payload: unknown;
}): string | undefined {
	const type = event.type.replace(/^agent-run\./, "");
	const payload = (event.payload ?? {}) as Record<string, unknown>;
	switch (type) {
		case "created":
			return undefined;
		case "claimed":
			return "started on a worker";
		case "started":
			return `working on branch ${String(payload.branch ?? "")}`.trim();
		case "progress": {
			if (typeof payload.toolCalls === "number")
				return `${payload.toolCalls} tool calls, ${payload.elapsedSeconds ?? "?"}s`;
			// The person changed the model while the task ran.
			if (typeof payload.modelChange === "string" && payload.modelChange)
				return `model changed to ${payload.modelChange}`;
			// The agent named the branch from the person's memory.
			if (typeof payload.branch === "string" && payload.branch)
				return `branch is ${payload.branch}`;
			return undefined;
		}
		case "checkpoint":
			return `saved ${String(payload.commit ?? "").slice(0, 8)}`;
		case "approval-requested":
			return `denied an action that needs approval (${String(payload.effect ?? "")})`;
		case "completed":
			return `done: ${String(payload.branch ?? "")} @ ${String(payload.commit ?? "").slice(0, 8)}${
				typeof payload.mergeRequestUrl === "string" && payload.mergeRequestUrl
					? `; merge request ${payload.mergeRequestUrl}`
					: typeof payload.mergeRequestError === "string" &&
							payload.mergeRequestError
						? `; no merge request (${payload.mergeRequestError})`
						: ""
			}`;
		case "failed":
			return `failed: ${String(payload.error ?? "")}`;
		case "cancelled":
			return "cancelled";
		case "interrupted":
			return "interrupted; the work so far was saved";
		default:
			return type;
	}
}

// Databricks' public "databricks-cli" OAuth app has exactly this loopback
// redirect registered (the one `databricks auth login` uses) and rejects any
// other, so only one sign-in can wait for its redirect at a time.
const DATABRICKS_CLI_CLIENT_ID = "databricks-cli";
const DATABRICKS_REDIRECT_URI = "http://localhost:8020";
const DATABRICKS_CALLBACK_PORT = 8020;

function base64Url(input: Buffer): string {
	return input
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function callbackPage(ok: boolean, detail?: string): string {
	return `<!doctype html><title>Databricks sign-in</title><body style="font-family:system-ui;padding:2rem">${
		ok
			? "Signed in with Databricks. You can close this tab."
			: `Databricks sign-in failed${detail ? `: ${detail.replace(/[<>&"]/g, "")}` : ""}. You can close this tab.`
	}</body>`;
}

/**
 * Signs in to Databricks in the browser (OAuth with PKCE) and returns the new
 * sign-in. Each call is a sign-in of its own: the editor keeps one for itself,
 * and each cloud task gets another, so renewing one never revokes another.
 * When the browser is already signed in to Databricks this is a quick
 * round-trip with nothing to type.
 */
export async function signInToDatabricks(options: {
	workspaceUrl: string;
	/** Opens the URL in the person's browser; false when it could not. */
	openBrowser: (url: string) => Promise<boolean> | boolean;
	timeoutMs?: number;
	fetch?: typeof globalThis.fetch;
	signal?: AbortSignal;
}): Promise<ModelCredential & { accessToken?: string }> {
	const workspaceUrl = options.workspaceUrl.trim().replace(/\/+$/, "");
	if (!workspaceUrl.startsWith("https://"))
		throw new Error("The Databricks workspace must be an https URL");
	const verifier = base64Url(randomBytes(32));
	const challenge = base64Url(createHash("sha256").update(verifier).digest());
	const state = randomUUID();
	const authorize = new URL(`${workspaceUrl}/oidc/v1/authorize`);
	authorize.searchParams.set("client_id", DATABRICKS_CLI_CLIENT_ID);
	authorize.searchParams.set("response_type", "code");
	authorize.searchParams.set("redirect_uri", DATABRICKS_REDIRECT_URI);
	authorize.searchParams.set("scope", "all-apis offline_access");
	authorize.searchParams.set("state", state);
	authorize.searchParams.set("code_challenge", challenge);
	authorize.searchParams.set("code_challenge_method", "S256");

	const code = await new Promise<string>((resolve, reject) => {
		let settled = false;
		const settle = (run: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			// Free the port at once: the next sign-in (the next task's) needs it,
			// and a kept-alive browser connection would otherwise hold it.
			server.close();
			server.closeAllConnections();
			run();
		};
		const server = createServer((request, response) => {
			const params = new URL(request.url ?? "/", DATABRICKS_REDIRECT_URI)
				.searchParams;
			const reply = (ok: boolean, detail?: string) => {
				response.writeHead(200, {
					"content-type": "text/html; charset=utf-8",
					connection: "close",
				});
				response.end(callbackPage(ok, detail));
			};
			if (params.get("state") !== state)
				return reply(false, "unexpected state");
			const error = params.get("error");
			if (error) {
				const detail = params.get("error_description") ?? error;
				reply(false, detail);
				return settle(() =>
					reject(new Error(`Databricks sign-in was ${detail}`)),
				);
			}
			const value = params.get("code");
			if (!value) {
				reply(false, "missing authorization code");
				return settle(() =>
					reject(
						new Error(
							"Databricks sign-in did not return an authorization code",
						),
					),
				);
			}
			reply(true);
			settle(() => resolve(value));
		});
		const timer = setTimeout(
			() => settle(() => reject(new Error("Databricks sign-in timed out"))),
			options.timeoutMs ?? 5 * 60_000,
		);
		const onAbort = () =>
			settle(() => reject(new Error("Databricks sign-in was cancelled")));
		options.signal?.addEventListener("abort", onAbort, { once: true });
		server.on("error", (error: NodeJS.ErrnoException) =>
			settle(() =>
				reject(
					error.code === "EADDRINUSE"
						? new Error(
								`Port ${DATABRICKS_CALLBACK_PORT} is in use, probably by another Databricks sign-in. Finish or close it and try again.`,
							)
						: error,
				),
			),
		);
		// No host: Node binds both IPv4 and IPv6, so "localhost" reaches it
		// whichever the browser resolves it to.
		server.listen(DATABRICKS_CALLBACK_PORT, () => {
			void Promise.resolve(options.openBrowser(authorize.toString())).then(
				(opened) => {
					if (!opened)
						settle(() =>
							reject(
								new Error(
									"Could not open the browser to sign in to Databricks",
								),
							),
						);
				},
				(error: unknown) => settle(() => reject(error)),
			);
		});
	});

	const response = await (options.fetch ?? globalThis.fetch)(
		`${workspaceUrl}/oidc/v1/token`,
		{
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: DATABRICKS_CLI_CLIENT_ID,
				code,
				redirect_uri: DATABRICKS_REDIRECT_URI,
				code_verifier: verifier,
			}),
		},
	);
	if (!response.ok) {
		const body = (await response.text()).slice(0, 500);
		throw new Error(
			`Databricks token exchange failed (${response.status})${body ? `: ${body}` : ""}`,
		);
	}
	const json = (await response.json()) as Record<string, unknown>;
	if (typeof json.refresh_token !== "string" || !json.refresh_token)
		throw new Error(
			"Databricks did not return a refresh token. Enable offline_access for this OAuth app and retry.",
		);
	return {
		provider: "databricks",
		workspaceUrl,
		refreshToken: json.refresh_token,
		clientId: DATABRICKS_CLI_CLIENT_ID,
		...(typeof json.access_token === "string"
			? { accessToken: json.access_token }
			: {}),
	};
}

// ---- starting from what is on this computer ---------------------------------

/** What a task started from. */
export type Snapshot = {
	/** The commit the task starts from. */
	commit: string;
	/** The branch the commit was pushed to, when it had to be. Absent when the
	 * checkout was clean and already pushed. */
	branch?: string;
	/** Files that were not committed (changed or new) and are in the snapshot. */
	included: number;
	/** New files left out because they look like secrets or are very large. */
	leftOut: string[];
};

/** Untracked files with names like these are never put in a snapshot: they
 * are the files people keep out of git because they hold credentials. A file
 * the repository already tracks is not affected. */
const SECRET_NAME =
	/(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|[^/]*\.(pem|key|p12|pfx|jks|keystore|tfstate)(\.backup)?)$/i;
const TEMPLATE_NAME = /\.(example|sample|template|dist)$/i;
const MAX_NEW_FILE_BYTES = 5 * 1024 * 1024;
const MAX_NEW_FILES = 2_000;

export function looksLikeSecret(path: string): boolean {
	return SECRET_NAME.test(path) && !TEMPLATE_NAME.test(path);
}

/**
 * Makes sure the cloud can fetch exactly what this checkout holds, and returns
 * the commit a task should start from.
 *
 * A pod only gets code from the remote, so anything not pushed is invisible to
 * it. A clean checkout on a pushed commit is used as it is. Otherwise a commit
 * of the working tree (changes and new files, `.gitignore` honoured) is made
 * without touching the branch, the index or any file here, and pushed to
 * `hitchquill/start-<id>` with the person's own git credentials.
 */
export async function pushSnapshot(
	cwd: string,
	options: {
		run?: Run;
		id?: string;
		/** What to call the snapshot's branch; `hitchquill/start-<id>` otherwise. */
		branch?: string;
	} = {},
): Promise<Snapshot> {
	const run = options.run ?? defaultRun;
	const top = (
		await run("git", ["rev-parse", "--show-toplevel"], { cwd })
	).trim();
	const git = (
		args: string[],
		env: NodeJS.ProcessEnv = {},
		timeoutMs?: number,
	) =>
		run("git", args, {
			cwd: top,
			env: { GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", ...env },
			...(timeoutMs ? { timeoutMs } : {}),
		});
	const head = (await git(["rev-parse", "HEAD"])).trim();
	const status = (await git(["status", "--porcelain"])).trim();
	const pushed = Boolean(
		(await git(["branch", "--remotes", "--contains", head])).trim(),
	);
	if (!status && pushed) return { commit: head, included: 0, leftOut: [] };

	let commit = head;
	let included = 0;
	const leftOut: string[] = [];
	if (status) {
		const fresh = (
			await git(["ls-files", "--others", "--exclude-standard", "-z"])
		)
			.split("\0")
			.filter(Boolean);
		if (fresh.length > MAX_NEW_FILES)
			throw new Error(
				`${fresh.length} new files are not in git (the limit is ${MAX_NEW_FILES}). Add them to .gitignore, or commit them, and try again.`,
			);
		for (const path of fresh) {
			let size = 0;
			try {
				size = (await stat(join(top, path))).size;
			} catch {
				continue;
			}
			if (looksLikeSecret(path) || size > MAX_NEW_FILE_BYTES)
				leftOut.push(path);
		}
		const scratch = await mkdtemp(join(tmpdir(), "hitchquill-snapshot-"));
		try {
			// A private index: the one in this checkout is never touched.
			const env = { GIT_INDEX_FILE: join(scratch, "index") };
			await git(["read-tree", "HEAD"], env);
			await git(["add", "-A", "--", "."], env);
			if (leftOut.length > 0)
				await git(
					["rm", "--cached", "-q", "--ignore-unmatch", "--", ...leftOut],
					env,
				);
			const tree = (await git(["write-tree"], env)).trim();
			const headTree = (await git(["rev-parse", "HEAD^{tree}"])).trim();
			if (tree !== headTree) {
				const message = "hitchquill: snapshot of your work for a cloud task";
				const make = (identity: NodeJS.ProcessEnv) =>
					git(["commit-tree", tree, "-p", head, "-m", message], {
						...env,
						...identity,
					});
				try {
					commit = (await make({})).trim();
				} catch {
					// No git identity configured here: the snapshot is still made.
					commit = (
						await make({
							GIT_AUTHOR_NAME: "HitchQuill",
							GIT_AUTHOR_EMAIL: "hitchquill@localhost",
							GIT_COMMITTER_NAME: "HitchQuill",
							GIT_COMMITTER_EMAIL: "hitchquill@localhost",
						})
					).trim();
				}
				included = (await git(["diff", "--name-only", "-z", head, commit]))
					.split("\0")
					.filter(Boolean).length;
			}
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}

	const branch =
		options.branch ??
		`hitchquill/start-${options.id ?? randomBytes(4).toString("hex")}`;
	try {
		// --no-verify: a pre-push hook is for a branch someone will review, not
		// for a snapshot this tool makes on the person's behalf.
		// --no-recurse-submodules: a repository with submodules would otherwise
		// try to push the snapshot's commit inside each of them too, and fail
		// ("src refspec ... must name a ref") for a commit they never had.
		await git(
			[
				"push",
				"--no-verify",
				"--no-recurse-submodules",
				"origin",
				`${commit}:refs/heads/${branch}`,
			],
			{},
			120_000,
		);
	} catch (error) {
		const detail = String(
			(error as { stderr?: unknown }).stderr ??
				(error instanceof Error ? error.message : error),
		)
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !line.startsWith("Command failed"))
			.slice(0, 2)
			.join(" ");
		throw new Error(
			`git could not push to origin${detail ? `: ${detail}` : ""}`,
		);
	}
	return { commit, branch, included, leftOut };
}

/** Updating the branch hit conflicts in the commits; nothing was changed. */
export class RebaseConflictError extends Error {
	constructor(
		readonly onto: string,
		readonly files: string[],
	) {
		super(
			`Updating this branch from ${onto} hit conflicts in ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}. Nothing was changed and nothing was started.`,
		);
		this.name = "RebaseConflictError";
	}
}

/** What `rebaseCheckout` did. */
export type CheckoutRebase = {
	/** Where the branch was before: kept so nothing is lost. */
	backupRef: string;
	before: string;
	after: string;
	/** Files where the person's uncommitted changes collided with main's, when
	 * they did. The rebase itself succeeded and the changes are in `git stash`. */
	stashConflicts: string[];
};

/**
 * Rebases the branch this checkout is on onto `onto` (`origin/main`), in place.
 *
 * It is the person's own branch, so it is done carefully:
 * - the branch is kept as `refs/hitchquill/backup/<branch>-<time>` first, so the old
 *   commits are one command away whatever happens;
 * - uncommitted changes are set aside and put back (`--autostash`);
 * - a conflict in the commits aborts the rebase, which restores the branch and
 *   the uncommitted changes exactly, and the error names the files;
 * - changes that conflict with main only when put back leave the rebase done
 *   and the changes safe in `git stash`; the files are returned for the caller
 *   to say so;
 * - a checkout on no branch, or in the middle of a rebase or merge, is refused.
 */
export async function rebaseCheckout(
	cwd: string,
	onto: string,
	run: Run = defaultRun,
): Promise<CheckoutRebase> {
	const git = (args: string[], timeoutMs?: number) =>
		run("git", args, {
			cwd,
			env: {
				GIT_TERMINAL_PROMPT: "0",
				// Replaying commits needs a committer: the person's own, or a neutral
				// one when git has none configured.
				GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "HitchQuill",
				GIT_COMMITTER_EMAIL:
					process.env.GIT_COMMITTER_EMAIL ?? "hitchquill@localhost",
				// Never open an editor for a message.
				GIT_EDITOR: "true",
			},
			...(timeoutMs ? { timeoutMs } : {}),
		});
	const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
	if (!branch || branch === "HEAD")
		throw new Error(
			"This checkout is on no branch (a detached HEAD), so there is no branch to update. Switch to a branch first.",
		);
	for (const name of ["rebase-merge", "rebase-apply", "MERGE_HEAD"]) {
		const path = (await git(["rev-parse", "--git-path", name])).trim();
		if (
			path &&
			(await stat(isAbsolute(path) ? path : join(cwd, path)).then(
				() => true,
				() => false,
			))
		)
			throw new Error(
				"A rebase or merge is already in progress here. Finish or abort it first.",
			);
	}
	const before = (await git(["rev-parse", "HEAD"])).trim();
	const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
	const backupRef = `refs/hitchquill/backup/${branch}-${stamp}`;
	await git(["update-ref", backupRef, before]);
	const conflicts = async (): Promise<string[]> =>
		(await git(["diff", "--name-only", "--diff-filter=U"]).catch(() => ""))
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
	try {
		await git(["rebase", "--autostash", onto], 300_000);
	} catch (error) {
		const files = await conflicts();
		let detail = "";
		try {
			await git(["rebase", "--abort"]);
		} catch {
			// Not in a rebase: it failed before starting (nothing to abort).
			detail = String(
				(error as { stderr?: unknown }).stderr ??
					(error instanceof Error ? error.message : error),
			)
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith("Command failed"))
				.slice(0, 2)
				.join(" ");
		}
		// Nothing changed: the backup would only be clutter.
		await git(["update-ref", "-d", backupRef]).catch(() => undefined);
		if (files.length > 0) throw new RebaseConflictError(onto, files);
		throw new Error(
			`Could not update this branch from ${onto}${detail ? `: ${detail}` : ""}. Nothing was changed and nothing was started.`,
		);
	}
	const after = (await git(["rev-parse", "HEAD"])).trim();
	return { backupRef, before, after, stashConflicts: await conflicts() };
}

/** The commit a remote-tracking branch is at (`origin/main`), or nothing. */
export async function remoteBranchCommit(
	cwd: string,
	ref: string,
	run: Run = defaultRun,
): Promise<string | undefined> {
	try {
		const out = (
			await run(
				"git",
				["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
				{
					cwd,
					env: { GIT_TERMINAL_PROMPT: "0" },
				},
			)
		).trim();
		return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
	} catch {
		return undefined;
	}
}

// ---- the person's HitchQuill memory ---------------------------------------------

/** HitchQuill reads this many characters of personal memory on each turn. */
export const MEMORY_READ_LIMIT = 4_000;

/** The lines HitchQuill writes into a new memory file. A file that is only these,
 * and its examples comment, has nothing of the person's in it. */
const MEMORY_BOILERPLATE =
	/^(# HitchQuill memory|Write preferences here|Keep instructions short|Do not put passwords)/;

/**
 * The person's HitchQuill memory, as much as HitchQuill reads of it, for a cloud task's
 * agent to follow: `~/.hitchquill/MEMORY.md`. Nothing when there is none, it has
 * only the template HitchQuill writes, or it is too big for HitchQuill to read at all
 * (the daemon ignores a file over 64,000 bytes, so a pod would too).
 */
export async function readUserMemory(
	options: { path?: string } = {},
): Promise<string | undefined> {
	const path = options.path ?? join(homedir(), ".hitchquill", "MEMORY.md");
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > 64_000) return undefined;
		const text = (await readFile(path, "utf8"))
			.trim()
			.slice(0, MEMORY_READ_LIMIT);
		const mine = text
			.replace(/<!--[\s\S]*?-->/g, "")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !MEMORY_BOILERPLATE.test(line));
		return mine.length > 0 ? text : undefined;
	} catch {
		return undefined;
	}
}

/** Whether the memory says anything about branches, so the cloud task's agent
 * is asked to name its branch by it. */
export function memoryMentionsBranches(memory: string | undefined): boolean {
	return Boolean(memory && /\bbranch(es)?\b/i.test(memory));
}
