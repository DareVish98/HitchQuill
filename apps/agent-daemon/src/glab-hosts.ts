import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseYaml } from "./yaml-lite.js";

const run = promisify(execFile);

/**
 * `glab api --hostname H` sends the signed-in user's token for H. The host of
 * a GitLab link can come from the model (or from text it read), so a link to
 * some other site must never be handed to glab: it would be asking glab to
 * authenticate to that site. Only hosts the user already works with are
 * accepted:
 *  - the hosts glab itself has a sign-in for (its config file),
 *  - the hosts the folder's git remotes point at,
 *  - GITLAB_HOST / GITLAB_URI, and any hosts listed in HITCHQUILL_GITLAB_HOSTS
 *    or HITCHQUILL_WORKSPACE_GIT_HOSTS (a cloud workspace's; comma separated),
 *  - gitlab.com, only when none of these names a host.
 */
export async function knownGitLabHosts(cwd?: string): Promise<Set<string>> {
	const hosts = new Set<string>();
	const add = (value: string | undefined) => {
		const host = value
			?.trim()
			.toLowerCase()
			.replace(/^[a-z]+:\/\//, "")
			.replace(/\/.*$/, "");
		if (host) hosts.add(host);
	};
	add(process.env.GITLAB_HOST);
	add(process.env.GITLAB_URI);
	for (const entry of (process.env.HITCHQUILL_GITLAB_HOSTS ?? "").split(","))
		add(entry);
	for (const entry of workspaceGitHosts()) add(entry);
	try {
		const configDir =
			process.env.GLAB_CONFIG_DIR ??
			join(
				process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
				"glab-cli",
			);
		const config = parseYaml(
			await readFile(join(configDir, "config.yml"), "utf8"),
		);
		const configured = (config as { hosts?: Record<string, unknown> } | null)
			?.hosts;
		if (configured && typeof configured === "object")
			for (const name of Object.keys(configured)) add(name);
	} catch {
		// No glab config, or one we cannot read: the other sources still apply.
	}
	try {
		const { stdout } = await run("git", ["remote", "-v"], {
			cwd,
			timeout: 5_000,
		});
		for (const line of stdout.split("\n")) {
			const url = line.split(/\s+/)[1] ?? "";
			const host =
				/^(?:ssh|https?|git):\/\/(?:[^@/]+@)?([^/]+)\//.exec(url)?.[1] ??
				/^[^@\s]+@([^:\s]+):/.exec(url)?.[1];
			add(host);
		}
	} catch {
		// Not a repository.
	}
	if (!hosts.size) hosts.add("gitlab.com");
	return hosts;
}

/** The Git hosts a cloud workspace signs in to through its server. */
export function workspaceGitHosts(): string[] {
	return (process.env.HITCHQUILL_WORKSPACE_GIT_HOSTS ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
}

/** In a cloud workspace, glab has no sign-in of its own: it gets the token
 * git's credential helper (the server, as the person) gives for the host. */
export async function workspaceGlabEnv(
	host: string | undefined,
): Promise<Record<string, string>> {
	const hosts = workspaceGitHosts();
	const target = (host ?? hosts[0] ?? "").toLowerCase().replace(/:\d+$/, "");
	if (!target || !hosts.includes(target) || process.env.GITLAB_TOKEN) return {};
	const helper = new Promise<string>((resolve, reject) => {
		const child = execFile(
			"git",
			["credential", "fill"],
			{ timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
		child.stdin?.end(`protocol=https\nhost=${target}\n\n`);
	});
	const answer = await helper.catch(() => "");
	const token = /^password=(.+)$/m.exec(answer)?.[1]?.trim();
	return token ? { GITLAB_TOKEN: token, GITLAB_HOST: target } : {};
}

/** Throws unless `host` (with or without a port) is one the user works with. */
export async function assertKnownGitLabHost(
	host: string,
	cwd?: string,
): Promise<void> {
	const known = await knownGitLabHosts(cwd);
	const wanted = host.toLowerCase();
	const bare = wanted.replace(/:\d+$/, "");
	const withoutPort = (value: string) => value.replace(/:\d+$/, "");
	if (
		known.has(wanted) ||
		known.has(bare) ||
		[...known].some((entry) => withoutPort(entry) === bare)
	)
		return;
	throw new Error(
		`${host} is not a GitLab host this workspace uses, so it will not be asked to sign in there. Hosts that are: ${[...known].sort().join(", ")}. Add another with HITCHQUILL_GITLAB_HOSTS.`,
	);
}
