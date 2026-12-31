import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The sign-ins a cloud task's person gave it (control plane: cloud-connections).
 * The pod asks its own run-scoped route for short-lived access tokens, writes
 * them where the Databricks CLI and SDKs look, and asks again before they run
 * out. It never holds a refresh token. A tool that signs in by itself
 * (`databricks auth token -p prod`) finds a token already there, so nothing
 * asks the person to sign in.
 */

export type PodConnection = {
	id: string;
	name?: string;
	kind?: string;
	host?: string;
	accessToken?: string;
	expiresAt?: string;
	default?: boolean;
	/** Slack: the person approved this task to post messages as them. */
	mayPost?: boolean;
	/** The task's model calls use this Databricks sign-in. */
	model?: boolean;
	/** Only for the model: not a profile for the agent's commands, and not in
	 * what the agent is told it has. */
	modelOnly?: boolean;
	error?: string;
	needsSignIn?: boolean;
	/** A sign-in the person defined: the variable its token is set as. */
	custom?: {
		auth: "bearer" | "basic" | "header" | "oauth";
		env: string;
		header?: string;
		username?: string;
	};
};

/** Renew when this much is left (the control plane renews at 10 minutes). */
export const RENEW_BEFORE_MS = 10 * 60_000;
const MIN_WAIT_MS = 30_000;
const MAX_WAIT_MS = 30 * 60_000;
const RETRY_MS = 60_000;

const usable = (
	item: PodConnection,
): item is PodConnection & {
	name: string;
	host: string;
	accessToken: string;
	expiresAt: string;
} =>
	Boolean(
		item.name && item.host && item.accessToken && item.expiresAt && !item.error,
	);

/** Databricks sign-ins only: a Slack token never goes in a Databricks profile.
 * An older server that names no kind sent only Databricks. */
export const isDatabricks = (item: PodConnection): boolean =>
	!item.kind || item.kind === "databricks";

export const isSlack = (item: PodConnection): boolean => item.kind === "slack";

export const isCustom = (item: PodConnection): boolean =>
	item.kind === "custom" &&
	/^[A-Z][A-Z0-9_]{1,63}$/.test(item.custom?.env ?? "");

/** A custom sign-in's token as the variable it names (with the user name
 * beside it for basic auth), for the task's commands. */
export function customEnv(
	connections: PodConnection[],
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const item of connections.filter(isCustom)) {
		if (!item.accessToken || item.error || !item.custom) continue;
		env[item.custom.env] = item.accessToken;
		if (item.custom.auth === "basic" && item.custom.username)
			env[`${item.custom.env}_USER`] = item.custom.username;
	}
	return env;
}

/** The sign-ins the task itself was given: what its commands and the agent
 * may use. One linked only for the model is left out. */
export const forTask = (connections: PodConnection[]): PodConnection[] =>
	connections.filter((item) => !item.modelOnly);

/** The Databricks sign-in the task's model calls use, when it has one. */
export const modelConnection = (
	connections: PodConnection[],
): PodConnection | undefined =>
	connections.find((item) => item.model && isDatabricks(item) && usable(item));

/** Where the pod keeps the model's access token: the daemon reads it on every
 * call (`databricks-token-file`), and it is renewed with the others. */
export const modelTokenPath = (home: string): string =>
	join(home, ".hitchquill", "model-token.json");

/** Writes (or, with none, removes) the model's token file. */
export async function writeModelToken(
	home: string,
	connections: PodConnection[],
): Promise<void> {
	const model = modelConnection(connections);
	if (!model?.accessToken) return;
	await mkdir(join(home, ".hitchquill"), { recursive: true, mode: 0o700 });
	await writeAtomically(
		modelTokenPath(home),
		JSON.stringify({
			accessToken: model.accessToken,
			expiresAt: model.expiresAt,
			host: model.host,
		}),
	);
}

/** The Databricks CLI's own cache stamp: UTC with milliseconds. */
const stamp = (iso: string) => new Date(iso).toISOString();

/** `~/.databrickscfg`: one profile per sign-in, named as the person named it.
 * A plain token profile, so SDKs and REST calls work with no CLI. */
export function databricksProfiles(connections: PodConnection[]): string {
	return `${connections
		.filter(isDatabricks)
		.filter(usable)
		.map(
			(item) =>
				`[${item.name}]\nhost = ${item.host}\ntoken = ${item.accessToken}\n`,
		)
		.join("\n")}`;
}

/** `~/.databricks/token-cache.json`: what `databricks auth token -p <name>`
 * reads. Keyed by the profile name and by the host, as the CLI keys its own. */
export function databricksTokenCache(connections: PodConnection[]): string {
	const tokens: Record<string, unknown> = {};
	for (const item of connections.filter(isDatabricks).filter(usable)) {
		const entry = {
			access_token: item.accessToken,
			token_type: "Bearer",
			expiry: stamp(item.expiresAt),
		};
		tokens[item.name] = entry;
		// Another profile on the same host (the person's own names) is not
		// overwritten by one with a different token: first wins for the host key.
		tokens[item.host] ??= entry;
	}
	return JSON.stringify({ version: 1, tokens });
}

async function writeAtomically(path: string, text: string): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, text, { mode: 0o600 });
	await rename(temporary, path);
}

/** Writes both files under `home`, replacing what was there. */
export async function writeDatabricksFiles(
	home: string,
	connections: PodConnection[],
): Promise<void> {
	await mkdir(join(home, ".databricks"), { recursive: true, mode: 0o700 });
	await writeAtomically(
		join(home, ".databrickscfg"),
		databricksProfiles(connections),
	);
	await writeAtomically(
		join(home, ".databricks", "token-cache.json"),
		databricksTokenCache(connections),
	);
}

/** What the task's agent is told about its access, in the objective. Names
 * only: never a token or a secret's value. */
export function accessNote(input: {
	connections: PodConnection[];
	secretNames: string[];
}): string {
	const lines: string[] = [];
	const good = input.connections.filter(isDatabricks).filter(usable);
	const slack = input.connections.filter(isSlack).find(usable);
	const custom = input.connections.filter(isCustom).filter(usable);
	if (custom.length)
		lines.push(
			`These sign-ins of the person who started this task are set as environment variables for your commands; use them for those services instead of asking for a token, and never print one: ${custom
				.map((item) => {
					const env = item.custom?.env ?? "";
					const how =
						item.custom?.auth === "basic"
							? `basic auth, user $${env}_USER and password $${env}`
							: item.custom?.auth === "header"
								? `header ${item.custom.header ?? ""}: $${env}`
								: `Authorization: Bearer $${env}`;
					return `${item.name} (${item.host}): ${how}`;
				})
				.join("; ")}.`,
		);
	if (slack)
		lines.push(
			slack.mayPost
				? "You are signed in to Slack as the person who started this task. You may read channels and threads, and post messages as them with the slack_send_message and slack_schedule_message tools, and react to messages with slack_add_reaction: they approved this task to post. Post only what the task asks for, and never put a token or secret in a message."
				: "You are signed in to Slack as the person who started this task, to read only: use the slack_read_* tools. You cannot post messages from this task.",
		);
	if (good.length > 0) {
		lines.push(
			`You are signed in to Databricks as the person who started this task, with these profiles: ${good
				.map((item) => `${item.name} (${item.host})`)
				.join(", ")}.`,
			"Use a profile by name: `databricks <command> -p <profile>`, `databricks auth token -p <profile>` for a token, or the same profile name in an SDK. The tokens renew by themselves while the task runs. Never print a token or write one to a file you leave behind.",
		);
	}
	if (input.secretNames.length > 0)
		lines.push(
			`These secrets are set as environment variables for your commands: ${input.secretNames.join(", ")}. Use them by name (for example $${input.secretNames[0]}); never print their values or write them to files you leave behind.`,
		);
	return lines.length ? `\n\n${lines.join("\n")}` : "";
}

export type ConnectionsSource = {
	connections?(runId: string): Promise<PodConnection[]>;
};

export type ConnectionTokensOptions = {
	control: ConnectionsSource;
	runId: string;
	/** The pod's home folder, where the profile and token cache go. */
	home: string;
	/** Token texts, kept current in place: the log writer and the daemon's
	 * redaction both read them, so a renewed token is hidden at once. */
	redactions: string[];
	/** Called whenever the set of values to hide changed. */
	onRedactionsChanged?: () => void | Promise<void>;
	/** Called with every set of tokens, first and renewed: where a token is put
	 * to use (a Slack token goes to the agent's Slack server). */
	onApplied?: (connections: PodConnection[]) => void | Promise<void>;
	log: (message: string) => void;
	now?: () => number;
	setTimer?: (run: () => void, ms: number) => { unref?: () => void };
	clearTimer?: (timer: unknown) => void;
};

export class ConnectionTokens {
	private timer: unknown;
	private stopped = false;
	/** The tokens now in the files, so a renewed one replaces them in the list. */
	private known = new Set<string>();
	current: PodConnection[] = [];

	constructor(private readonly options: ConnectionTokensOptions) {}

	/** The first fetch. Returns a plain problem when a sign-in the task
	 * declared cannot be used, so the task fails with it instead of hanging on
	 * a login nobody can answer. */
	async start(): Promise<{ problem?: string; connections: PodConnection[] }> {
		if (!this.options.control.connections) return { connections: [] };
		let connections: PodConnection[];
		try {
			connections = await this.options.control.connections(this.options.runId);
		} catch (error) {
			return {
				connections: [],
				problem: `Could not get the task's sign-ins from HitchQuill: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (connections.length === 0) return { connections };
		const broken = connections.find((item) => !usable(item));
		if (broken)
			return {
				connections,
				problem: broken.needsSignIn
					? `The sign-in "${broken.name ?? "?"}" needs to be done again in HitchQuill: ${broken.error ?? ""}`.trim()
					: `The sign-in "${broken.name ?? "?"}" could not be used: ${broken.error ?? "no token"}`,
			};
		await this.apply(connections);
		this.schedule();
		return { connections };
	}

	stop(): void {
		this.stopped = true;
		if (this.timer !== undefined)
			(this.options.clearTimer ?? clearTimeout)(this.timer as never);
	}

	private async apply(connections: PodConnection[]): Promise<void> {
		this.current = connections;
		await writeDatabricksFiles(this.options.home, forTask(connections));
		await writeModelToken(this.options.home, connections);
		const live = new Set(
			connections.filter(usable).map((item) => item.accessToken),
		);
		const redactions = this.options.redactions;
		// Add the new, keep the old ones hidden too: a token that was just
		// replaced may still be in text a command printed a moment ago.
		for (const token of live) {
			if (!this.known.has(token)) {
				this.known.add(token);
				redactions.push(token);
			}
		}
		await this.options.onRedactionsChanged?.();
		try {
			await this.options.onApplied?.(connections);
		} catch (error) {
			this.options.log(
				`could not hand on a renewed sign-in: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private schedule(): void {
		if (this.stopped) return;
		const now = (this.options.now ?? Date.now)();
		const soonest = Math.min(
			...this.current
				.filter(usable)
				.map((item) => Date.parse(item.expiresAt) - RENEW_BEFORE_MS - now),
		);
		const wait = Math.min(
			MAX_WAIT_MS,
			Math.max(MIN_WAIT_MS, Number.isFinite(soonest) ? soonest : RETRY_MS),
		);
		this.arm(wait);
	}

	private arm(wait: number): void {
		const set = this.options.setTimer ?? ((run, ms) => setTimeout(run, ms));
		const timer = set(() => void this.renew(), wait);
		timer.unref?.();
		this.timer = timer;
	}

	/** Asks again and rewrites the files. A failure keeps the tokens that are
	 * there (they may still have life) and tries again soon. */
	async renew(): Promise<void> {
		if (this.stopped || !this.options.control.connections) return;
		try {
			const next = await this.options.control.connections(this.options.runId);
			const problems = next.filter((item) => !usable(item));
			if (problems.length > 0)
				this.options.log(
					`could not renew a sign-in: ${problems.map((item) => `${item.name ?? item.id}: ${item.error ?? "no token"}`).join("; ")}`,
				);
			const good = next.filter(usable);
			if (good.length > 0) {
				// A sign-in that failed this time keeps its last token until it ends.
				const kept = this.current.filter(
					(old) => usable(old) && !good.some((item) => item.id === old.id),
				);
				await this.apply([...good, ...kept]);
			}
			this.schedule();
		} catch (error) {
			this.options.log(
				`could not renew the task's sign-ins: ${error instanceof Error ? error.message : String(error)}`,
			);
			this.arm(RETRY_MS);
		}
	}
}
