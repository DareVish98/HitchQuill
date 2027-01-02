/**
 * A cloud workspace's own requests (docs/design/cloud-workspace.md): adding a
 * repository by cloning it, finding the person's repositories, and finishing
 * a connector sign-in whose redirect came back through the team server. Plus
 * what headless.ts runs in a workspace: the heartbeat that tells the server
 * whether the workspace is in use, and the Git credential helper that asks
 * the server for a fresh token on each fetch or push (no Git token is ever
 * written to the volume).
 */
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { defaultRun } from "@hitchquill/sdk";
import { RequestError, text } from "./check.js";
import {
	completePastedSignIn,
	completeRelayedSignIn,
} from "./connector-auth.js";
import {
	type CloudWorkspace,
	type Handlers,
	type HostContext,
	handler,
} from "./types.js";
import { forgetCities } from "./workspace.js";

/** Settings key of the folders added in the app (workspace.ts ADDED). */
const ADDED = "folders";
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function cloudOf(context: HostContext): CloudWorkspace {
	if (!context.cloud)
		throw new RequestError("That works only in a cloud workspace");
	return context.cloud;
}

/** A repository address a workspace may clone, and where it goes: https on
 * one of the allowed Git hosts, no credentials, plain path segments only. */
export function cloneTarget(
	raw: string,
	cloud: Pick<CloudWorkspace, "gitHosts" | "reposDir">,
): { url: string; host: string; dir: string; name: string } {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new RequestError("That is not a repository address");
	}
	if (url.protocol !== "https:")
		throw new RequestError("Use the repository's https address");
	if (url.username || url.password || url.search || url.hash)
		throw new RequestError("Leave sign-ins and extras out of the address");
	const host = url.hostname.toLowerCase();
	if (!cloud.gitHosts.includes(host))
		throw new RequestError(
			`Repositories can come from ${cloud.gitHosts.join(", ") || "no Git host"} only`,
		);
	const segments = url.pathname
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.split("/")
		.filter(Boolean);
	if (segments.length < 2 || segments.some((part) => !SEGMENT.test(part)))
		throw new RequestError("That is not a repository address");
	const name = segments[segments.length - 1] as string;
	return {
		url: `https://${host}${url.port ? `:${url.port}` : ""}/${segments.join("/")}.git`,
		host,
		dir: resolve(cloud.reposDir, ...segments),
		name,
	};
}

/** The clone: partial (blobs on demand), quick and small on the volume. */
export function cloneArgs(url: string, dir: string): string[] {
	return ["clone", "--filter=blob:none", "--", url, dir];
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

/** Clones a repository into the workspace (or finds it there) and adds it as
 * a folder. Shared with chat.handoff.import. */
export async function addRepository(
	context: HostContext,
	raw: string,
): Promise<{ folder: string; name: string }> {
	const cloud = cloudOf(context);
	const target = cloneTarget(raw, cloud);
	const run = cloud.run ?? defaultRun;
	if (!(await exists(join(target.dir, ".git")))) {
		context.send("workspace.clone", { url: target.url, phase: "cloning" });
		try {
			await mkdir(dirname(target.dir), { recursive: true });
			await run("git", cloneArgs(target.url, target.dir), {
				env: { GIT_TERMINAL_PROMPT: "0" },
				timeoutMs: 15 * 60_000,
			});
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
			context.send("workspace.clone", {
				url: target.url,
				phase: "failed",
				...(detail ? { detail } : {}),
			});
			throw new RequestError(
				`Could not clone ${target.name}${detail ? `: ${detail}` : ""}`,
			);
		}
	}
	const added = context.settings.get<string[]>(ADDED) ?? [];
	if (!added.includes(target.dir))
		await context.settings.set(ADDED, [...added, target.dir]);
	forgetCities();
	context.forgetFolders?.();
	context.send("workspace.clone", { url: target.url, phase: "done" });
	return { folder: target.dir, name: target.name };
}

/** A fresh Git token for one host, from the team server. */
export async function gitToken(
	cloud: CloudWorkspace,
	host: string,
): Promise<string | undefined> {
	const response = await (cloud.fetch ?? fetch)(
		`${cloud.serverUrl.replace(/\/+$/, "")}/v1/workspace/git-token?host=${encodeURIComponent(host)}`,
		{
			headers: {
				authorization: `Bearer ${await cloud.token()}`,
				accept: "application/json",
			},
			signal: AbortSignal.timeout(15_000),
		},
	);
	if (response.status === 404) return undefined;
	if (!response.ok)
		throw new RequestError(`The team server answered ${response.status}`);
	const body = (await response.json()) as { token?: unknown };
	return typeof body.token === "string" ? body.token : undefined;
}

/** A sign-in the person defined (Library, Sign-ins), as the team server
 * gives it to their workspace: never its OAuth client's secret. */
export type WorkspaceSignin = {
	name: string;
	host: string;
	auth: "bearer" | "basic" | "header" | "oauth";
	env: string;
	header?: string;
	username?: string;
	token?: string;
	expiresAt?: string;
	error?: string;
};

/** The person's custom sign-ins with current tokens, or [] when the server
 * has none or can't be reached (a chat still starts without them). */
export async function workspaceSignins(options: {
	serverUrl: string;
	token: string;
	fetch?: typeof fetch;
}): Promise<WorkspaceSignin[]> {
	try {
		const response = await (options.fetch ?? fetch)(
			`${options.serverUrl.replace(/\/+$/, "")}/v1/workspace/signins`,
			{
				headers: {
					authorization: `Bearer ${options.token}`,
					accept: "application/json",
				},
				signal: AbortSignal.timeout(15_000),
			},
		);
		if (!response.ok) return [];
		const body = (await response.json()) as { signins?: unknown };
		return Array.isArray(body.signins)
			? (body.signins as WorkspaceSignin[]).filter(
					(item) =>
						typeof item?.name === "string" &&
						typeof item.env === "string" &&
						/^[A-Z][A-Z0-9_]{1,63}$/.test(item.env),
				)
			: [];
	} catch {
		return [];
	}
}

/** What a chat's commands get: each sign-in's token as the variable it
 * names (and its user name beside it for basic auth), and a list the agent
 * is told about (no tokens in it). */
export function signinEnv(
	signins: WorkspaceSignin[],
	binDir?: string,
	path?: string,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const item of signins) {
		if (!item.token) continue;
		env[item.env] = item.token;
		if (item.auth === "basic" && item.username)
			env[`${item.env}_USER`] = item.username;
	}
	if (signins.length) {
		env.HITCHQUILL_SIGNINS = JSON.stringify(
			signins.map((item) => ({
				name: item.name,
				host: item.host,
				auth: item.auth,
				env: item.env,
				...(item.header ? { header: item.header } : {}),
				...(item.username ? { username: item.username } : {}),
				...(item.error ? { error: item.error } : {}),
			})),
		);
		if (binDir) env.PATH = path ? `${binDir}:${path}` : binDir;
	}
	return env;
}

/** `hq-signin <name>`: prints a current token for one of the person's
 * sign-ins, from the team server (an OAuth token renews while a chat runs). */
export function signinHelperScript(options: {
	serverUrl: string;
	tokenFile: string;
}): string {
	return `// HitchQuill cloud workspace: a current token for one of your sign-ins.
import { readFileSync } from "node:fs";
const name = (process.argv[2] || "").toLowerCase();
if (!name) { console.error("usage: hq-signin <name>"); process.exit(2); }
const token = readFileSync(${JSON.stringify(options.tokenFile)}, "utf8").trim();
const response = await fetch(${JSON.stringify(`${options.serverUrl.replace(/\/+$/, "")}/v1/workspace/signins`)}, {
	headers: { authorization: "Bearer " + token, accept: "application/json" },
	signal: AbortSignal.timeout(15000),
});
if (!response.ok) { console.error("the team server answered " + response.status); process.exit(1); }
const found = ((await response.json()).signins || []).find((item) => String(item.name).toLowerCase() === name);
if (!found) { console.error("no sign-in called " + name + " (add it in Library, Sign-ins)"); process.exit(1); }
if (!found.token) { console.error(found.error || "this sign-in needs signing in again"); process.exit(1); }
process.stdout.write(found.token + "\\n");
`;
}

/** Writes `hq-signin` where the workspace's chats find it; its folder. */
export async function setUpSigninHelper(options: {
	home: string;
	serverUrl: string;
	tokenFile: string;
	execPath?: string;
}): Promise<string> {
	const dir = resolve(options.home, ".hitchquill", "bin");
	await mkdir(dir, { recursive: true });
	const script = join(dir, "hq-signin.mjs");
	await writeFile(
		script,
		signinHelperScript({
			serverUrl: options.serverUrl,
			tokenFile: options.tokenFile,
		}),
		{ mode: 0o600 },
	);
	const path = join(dir, "hq-signin");
	await writeFile(
		path,
		`#!/bin/sh\nexec ${JSON.stringify(options.execPath ?? process.execPath)} ${JSON.stringify(script)} "$@"\n`,
		{ mode: 0o700 },
	);
	await chmod(path, 0o700);
	return dir;
}

export const cloudWorkspaceHandlers: Handlers = {
	"workspace.addRepository": handler(
		(input) => ({ url: text(input.url, "url", { max: 2048 }) }),
		({ url }, context) => addRepository(context, url),
	),
	"workspace.repositories": handler(
		(input) => ({
			query: text(input.query ?? "", "query", { max: 200, empty: true }),
		}),
		async ({ query }, context) => {
			const cloud = cloudOf(context);
			const host = cloud.gitHosts[0];
			if (!host) return { repositories: [] };
			const token = await gitToken(cloud, host);
			// Where "Connect GitLab" goes: the server's own sign-in, which
			// keeps the token for the workspace (never the page).
			const needed = {
				signInNeeded: true,
				repositories: [],
				...(cloud.publicUrl
					? {
							signInUrl: `${cloud.publicUrl}/api/v1/web/oauth/gitlab/start?returnTo=%2Fapp%2F`,
						}
					: {}),
			};
			if (!token) return needed;
			const search = new URLSearchParams({
				membership: "true",
				simple: "true",
				per_page: "20",
				order_by: "last_activity_at",
				...(query.trim() ? { search: query.trim() } : {}),
			});
			const response = await (cloud.fetch ?? fetch)(
				`https://${host}/api/v4/projects?${search}`,
				{
					headers: { authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(15_000),
				},
			);
			if (response.status === 401) return needed;
			if (!response.ok)
				throw new RequestError(`${host} answered ${response.status}`);
			const projects = (await response.json()) as Array<{
				name?: unknown;
				path_with_namespace?: unknown;
				http_url_to_repo?: unknown;
			}>;
			return {
				repositories: (Array.isArray(projects) ? projects : [])
					.filter(
						(project) =>
							typeof project.http_url_to_repo === "string" &&
							typeof project.path_with_namespace === "string",
					)
					.map((project) => ({
						name: String(project.name ?? project.path_with_namespace),
						path: String(project.path_with_namespace),
						url: String(project.http_url_to_repo),
					}))
					.filter((project) => {
						try {
							return cloud.gitHosts.includes(
								new URL(project.url).hostname.toLowerCase(),
							);
						} catch {
							return false;
						}
					}),
			};
		},
	),
	/** The redirect of a connector sign-in, from the team server's
	 * oauth-callback page: `state` and `code` (or `error`), or the address a
	 * loopback redirect landed on, pasted by the person. */
	"connectors.oauthComplete": handler(
		(input) => ({
			state:
				input.state === undefined
					? undefined
					: text(input.state, "state", { max: 200 }),
			code:
				input.code === undefined
					? undefined
					: text(input.code, "code", { max: 4096 }),
			error:
				input.error === undefined
					? undefined
					: text(input.error, "error", { max: 100 }),
			address:
				input.address === undefined
					? undefined
					: text(input.address, "address", { max: 8192 }),
		}),
		async ({ state, code, error, address }, context) => {
			cloudOf(context);
			if (address) {
				if (!(await completePastedSignIn(address)))
					throw new RequestError(
						"That address doesn't finish a sign-in started here. Start the sign-in again.",
					);
				return { ok: true };
			}
			if (
				!state ||
				!completeRelayedSignIn({
					state,
					...(code ? { code } : {}),
					...(error ? { error } : {}),
				})
			)
				throw new RequestError(
					"That sign-in isn't waiting here any more. Start it again.",
				);
			return { ok: true };
		},
	),
};

/** The Git credential helper: a tiny script (on the volume, outside any
 * repository) that answers `git credential get` for the allowed hosts by
 * asking the team server, and stores nothing. */
export function credentialHelperScript(options: {
	serverUrl: string;
	tokenFile: string;
}): string {
	return `// HitchQuill cloud workspace: Git tokens come from the team server, never from a file.
import { readFileSync } from "node:fs";
const [action] = process.argv.slice(2);
if (action !== "get") process.exit(0);
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
	const fields = Object.fromEntries(input.split("\\n").filter(Boolean).map((line) => {
		const at = line.indexOf("=");
		return [line.slice(0, at), line.slice(at + 1)];
	}));
	if (fields.protocol !== "https" || !fields.host) process.exit(0);
	try {
		const token = readFileSync(${JSON.stringify(options.tokenFile)}, "utf8").trim();
		const response = await fetch(${JSON.stringify(`${options.serverUrl.replace(/\/+$/, "")}/v1/workspace/git-token?host=`)} + encodeURIComponent(fields.host.split(":")[0]), {
			headers: { authorization: "Bearer " + token, accept: "application/json" },
			signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) process.exit(0);
		const body = await response.json();
		if (typeof body.token !== "string") process.exit(0);
		process.stdout.write("username=" + (body.username || "oauth2") + "\\npassword=" + body.token + "\\n");
	} catch {
		process.exit(0);
	}
});
`;
}

/** Writes the helper and points Git at it for each allowed host. */
export async function setUpGitCredentials(options: {
	home: string;
	serverUrl: string;
	tokenFile: string;
	gitHosts: string[];
	run?: CloudWorkspace["run"];
	execPath?: string;
}): Promise<string> {
	const run = options.run ?? defaultRun;
	const path = resolve(options.home, ".hitchquill", "git-credential.mjs");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, credentialHelperScript(options), { mode: 0o600 });
	await chmod(path, 0o600);
	const node = options.execPath ?? process.execPath;
	for (const host of options.gitHosts)
		await run(
			"git",
			[
				"config",
				"--global",
				"--replace-all",
				`credential.https://${host}.helper`,
				`!${JSON.stringify(node)} ${JSON.stringify(path)}`,
			],
			// The workspace's own Git settings, whoever started this process.
			{ env: { HOME: options.home } },
		);
	return path;
}

/** Requests that keep a tab's view fresh but are not someone using it. */
export type Heartbeat = {
	busy: boolean;
	tabs: number;
	activeAt?: string;
	/** The image the pod runs (HITCHQUILL_WORKSPACE_IMAGE). */
	image?: string;
};

/** Tells the team server, every `everyMs`, whether the workspace is in use:
 * the server stops it when nothing is busy and no tab has done anything for
 * a while. */
export function startHeartbeat(options: {
	serverUrl: string;
	token(): Promise<string>;
	read(): Promise<Heartbeat>;
	fetch?: typeof fetch;
	everyMs?: number;
	log?: (message: string) => void;
	/** The server answered 409: this workspace is stopped, and the host
	 * should exit. Called once. */
	stopped?: () => void;
}): () => void {
	let ended = false;
	const beat = async () => {
		if (ended) return;
		try {
			const body = await options.read();
			const response = await (options.fetch ?? fetch)(
				`${options.serverUrl.replace(/\/+$/, "")}/v1/workspace/heartbeat`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${await options.token()}`,
						"content-type": "application/json",
						accept: "application/json",
					},
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(15_000),
				},
			);
			if (response.status === 409) {
				ended = true;
				clearInterval(timer);
				options.log?.("heartbeat: this workspace is stopped");
				options.stopped?.();
				return;
			}
			if (!response.ok)
				options.log?.(`heartbeat: the team server answered ${response.status}`);
		} catch (error) {
			options.log?.(
				`heartbeat: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	void beat();
	const timer = setInterval(() => void beat(), options.everyMs ?? 60_000);
	(timer as { unref?: () => void }).unref?.();
	return () => clearInterval(timer);
}
