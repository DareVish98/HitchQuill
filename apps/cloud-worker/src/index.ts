#!/usr/bin/env node
import "./legacy-boot.js";
import { generateKeyPairSync } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryMentionsBranches, nameBranch } from "./branch-name.js";
import { BundleWorkspaceProvider } from "./bundle-workspace.js";
import { parseCommandList } from "./command-list.js";
import {
	accessNote,
	ConnectionTokens,
	customEnv,
	forTask,
	isDatabricks,
	isSlack,
	modelConnection,
	modelTokenPath,
} from "./connections.js";
import { HttpControlPlane } from "./control-plane.js";
import { createDaemonDriver } from "./daemon.js";
import {
	artifactEnv,
	daemonEnv,
	forwardedEnv,
	modelProxyEnv,
	storedModelEnv,
	userModelEnv,
} from "./env.js";
import { executeRun } from "./executor.js";
import { GitWorkspaceProvider } from "./git.js";
import { GitTokenSource, type OAuthState } from "./git-token.js";
import { parseMcpServers, SLACK_MCP_ID, slackMcpServer } from "./mcp.js";
import { CLOSING_REPORT_NOTE, openMergeRequest } from "./merge-request.js";
import { renewModelCredential } from "./model-sign-in.js";
import { PodOutputTap } from "./pod-output.js";
import { startUsageRelay } from "./usage-relay.js";

function required(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

/** A secret comes from `NAME_FILE` (a mounted Kubernetes Secret) or `NAME`. */
async function secret(env: NodeJS.ProcessEnv, name: string): Promise<string> {
	const file = env[`${name}_FILE`];
	if (file) return (await readFile(file, "utf8")).trim();
	return required(env, name);
}

export async function main(
	env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
	// Everything the process prints (what `kubectl logs` shows) is copied to the
	// task's pod log, from the first line.
	const podTap = new PodOutputTap();
	podTap.install();
	try {
		return await run(env, podTap);
	} finally {
		podTap.uninstall();
	}
}

async function run(
	env: NodeJS.ProcessEnv,
	podTap: PodOutputTap,
): Promise<number> {
	const log = (message: string) =>
		process.stderr.write(`[worker] ${message}\n`);
	// The pod's root filesystem is read-only; HOME and TMPDIR point into the
	// writable workspace volume and must exist before anything uses them.
	for (const name of ["HOME", "TMPDIR"])
		if (env[name]) await mkdir(env[name] as string, { recursive: true });
	const runId = required(env, "HITCHQUILL_RUN_ID");
	const workerId = env.HITCHQUILL_WORKER_ID ?? `worker-${runId}`;
	const workerToken = await secret(env, "HITCHQUILL_WORKER_TOKEN");
	const control = new HttpControlPlane({
		baseUrl: required(env, "HITCHQUILL_API_URL"),
		token: workerToken,
	});
	const objective = await secret(env, "HITCHQUILL_RUN_OBJECTIVE");
	// A task with no repository has no git sign-in in its pod at all.
	const gitToken =
		env.HITCHQUILL_GIT_TOKEN_FILE || env.HITCHQUILL_GIT_TOKEN
			? await secret(env, "HITCHQUILL_GIT_TOKEN")
			: "";
	const taskEnv = forwardedEnv(
		env.HITCHQUILL_FORWARDED_ENV_FILE
			? await readFile(env.HITCHQUILL_FORWARDED_ENV_FILE, "utf8")
			: undefined,
	);
	// The person's HitchQuill memory, put where the pod's daemon reads it, so the
	// agent follows the same preferences it does on their computer.
	const memory = env.HITCHQUILL_MEMORY_FILE
		? (await readFile(env.HITCHQUILL_MEMORY_FILE, "utf8")).trim()
		: undefined;
	if (memory && env.HOME) {
		await mkdir(join(env.HOME, ".hitchquill"), {
			recursive: true,
			mode: 0o700,
		});
		await writeFile(join(env.HOME, ".hitchquill", "MEMORY.md"), `${memory}\n`, {
			mode: 0o600,
		});
	}
	// The person's MCP servers for the agent, tokens included.
	const mcpServers = parseMcpServers(
		env.HITCHQUILL_MCP_FILE
			? await readFile(env.HITCHQUILL_MCP_FILE, "utf8")
			: undefined,
	);
	const oauthFile = env.HITCHQUILL_GIT_OAUTH_FILE;
	const gitTokens = new GitTokenSource({
		token: gitToken,
		...(oauthFile
			? {
					oauth: JSON.parse(await readFile(oauthFile, "utf8")) as OAuthState,
				}
			: {}),
		log,
	});
	// Renew ahead of expiry for as long as the run lasts.
	const renewal = setInterval(() => void gitTokens.renewIfDue(), 60_000);
	renewal.unref();
	const daemonEntry =
		env.HITCHQUILL_DAEMON_ENTRY ??
		fileURLToPath(new URL("./hitchquill-agent.js", import.meta.url));

	const { publicKey } = generateKeyPairSync("ed25519");
	await control.registerWorker({
		id: workerId,
		labels: {
			os: process.platform,
			arch: process.arch,
			runtime: "kubernetes-job",
			...(env.HITCHQUILL_WORKER_REGION
				? { region: env.HITCHQUILL_WORKER_REGION }
				: {}),
		},
		capacity: 1,
		publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
	});

	// The task's own Databricks sign-in, and the relay its usage goes back
	// through, when the task brought one.
	const sentCredential = env.HITCHQUILL_MODEL_CREDENTIAL_FILE
		? await readFile(env.HITCHQUILL_MODEL_CREDENTIAL_FILE, "utf8")
		: undefined;
	const renewed = sentCredential
		? await renewModelCredential(sentCredential)
		: undefined;
	const modelCredential =
		renewed && "credential" in renewed ? renewed.credential : undefined;
	// A refused sign-in fails the task with that reason once it has started
	// (after the checkout, so the run is claimed and the person is told).
	const modelProblem =
		renewed && "problem" in renewed ? renewed.problem : undefined;
	if (modelProblem) log(modelProblem);
	// Usage reports (for a task on its own sign-in) and artifacts the agent
	// publishes go to the control plane through a relay on loopback, with the
	// run's token. Every run has one, so any task can publish.
	const relay = await startUsageRelay({
		apiUrl: required(env, "HITCHQUILL_API_URL"),
		workerToken,
		log,
	});

	// The sign-ins the person gave this task (Databricks to start with), as
	// short-lived tokens written where the CLI and SDKs look, renewed while the
	// task runs; and the secrets it was given, which are only environment
	// variables for its commands. Both are hidden wherever they turn up in what
	// the pod prints, what is kept for the owner, and what goes to the model.
	const secretNames = Object.keys(taskEnv);
	const hiddenFromTask: string[] = Object.values(taskEnv).filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	const redactFile = env.HOME
		? join(env.HOME, ".hitchquill", "redact-values.json")
		: undefined;
	// What the log writer hides: the pod's own tokens, and (grown as tokens
	// renew) everything the task was given.
	const logSecrets: string[] = [
		...Object.entries(env)
			.filter(
				([name, value]) =>
					typeof value === "string" &&
					value.length >= 8 &&
					/TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL/i.test(name),
			)
			.map(([, value]) => value as string),
		...hiddenFromTask,
	];
	const writeRedactions = async () => {
		for (const value of hiddenFromTask)
			if (!logSecrets.includes(value)) logSecrets.push(value);
		if (!redactFile) return;
		await mkdir(join(env.HOME as string, ".hitchquill"), {
			recursive: true,
			mode: 0o700,
		});
		await writeFile(redactFile, JSON.stringify(hiddenFromTask), {
			mode: 0o600,
		});
	};
	// The pod's daemon, once there is one: a renewed Slack token is handed to it.
	let slackDriver:
		| { setMcpToken(id: string, token: string): Promise<void> }
		| undefined;
	const connectionTokens = env.HOME
		? new ConnectionTokens({
				control,
				runId,
				home: env.HOME,
				redactions: hiddenFromTask,
				onRedactionsChanged: writeRedactions,
				onApplied: async (connections) => {
					const slack = connections.find(isSlack);
					if (slack?.accessToken)
						await slackDriver?.setMcpToken(SLACK_MCP_ID, slack.accessToken);
				},
				log,
			})
		: undefined;
	const connected = (await connectionTokens?.start()) ?? { connections: [] };
	if (connected.problem) log(connected.problem);
	await writeRedactions().catch(() => undefined);
	// The person's stored Databricks sign-in the model uses, when the task
	// brought no sign-in of its own (it is linked to the run for that alone).
	const storedModel =
		!modelCredential && env.HOME
			? modelConnection(connected.connections)
			: undefined;
	// What the task itself was given: a sign-in only for the model is not
	// offered to the agent or its commands.
	const given = forTask(connected.connections);
	// Only a Databricks sign-in can be the default profile.
	const defaultProfile = given.find(
		(item) => item.default && isDatabricks(item),
	)?.name;
	// A Slack sign-in the task declared becomes the agent's Slack server: it
	// reads, and posts only when the person approved this task to.
	const slackConnection = given.find(
		(item) => isSlack(item) && item.accessToken && !item.error,
	);
	const slackServer = slackConnection?.accessToken
		? slackMcpServer({
				token: slackConnection.accessToken,
				mayPost: slackConnection.mayPost === true,
			})
		: undefined;
	const accessSuffix = accessNote({
		connections: given,
		secretNames,
	});

	// Kubernetes sends SIGTERM and waits 30 seconds before killing the pod.
	const stop = new AbortController();
	process.once("SIGTERM", () => stop.abort());
	process.once("SIGINT", () => stop.abort());
	const outcome = await executeRun({
		signal: stop.signal,
		podOutput: podTap,
		// What the pod prints is kept for its owner; the pod's own sign-ins are
		// hidden wherever they turn up in it.
		secretValues: logSecrets,
		allowCommands: env.HITCHQUILL_WORKER_ALLOW_COMMANDS === "true",
		...(env.HITCHQUILL_WORKER_COMMANDS_DENIED === "true"
			? { commandsDenied: true }
			: {}),
		...(parseCommandList(env.HITCHQUILL_WORKER_COMMAND_LIST)
			? { commandList: parseCommandList(env.HITCHQUILL_WORKER_COMMAND_LIST) }
			: {}),
		// Seconds a request for approval waits for the person (default 15 minutes;
		// "0" refuses at once).
		...(env.HITCHQUILL_WORKER_APPROVAL_SECONDS !== undefined &&
		Number.isFinite(Number(env.HITCHQUILL_WORKER_APPROVAL_SECONDS)) &&
		Number(env.HITCHQUILL_WORKER_APPROVAL_SECONDS) >= 0
			? { approvalWaitSeconds: Number(env.HITCHQUILL_WORKER_APPROVAL_SECONDS) }
			: {}),
		...(Number(env.HITCHQUILL_WORKER_MAX_RUN_SECONDS) > 0
			? { maxRunSeconds: Number(env.HITCHQUILL_WORKER_MAX_RUN_SECONDS) }
			: {}),
		// "0" turns the stall check off; unset keeps the default (10 minutes).
		...(env.HITCHQUILL_WORKER_IDLE_SECONDS !== undefined &&
		Number.isFinite(Number(env.HITCHQUILL_WORKER_IDLE_SECONDS)) &&
		Number(env.HITCHQUILL_WORKER_IDLE_SECONDS) >= 0
			? { idleSeconds: Number(env.HITCHQUILL_WORKER_IDLE_SECONDS) }
			: {}),
		openMergeRequest: (input) =>
			openMergeRequest({ ...input, token: gitTokens.current() }),
		...(memoryMentionsBranches(memory)
			? {
					nameBranch: (driver) => nameBranch(driver, { runId, objective, log }),
				}
			: {}),
		control,
		runId,
		workerId,
		objective,
		promptSuffix: accessSuffix + CLOSING_REPORT_NOTE,
		bundles: new BundleWorkspaceProvider({ control, log }),
		// The daemon publishes artifacts through the relay (see artifactEnv).
		canPublish: true,
		workspaces: new GitWorkspaceProvider({
			token: () => gitTokens.current(),
			onAuthFailure: () => gitTokens.renew(),
			onRepository: (origin) => gitTokens.setOrigin(origin),
			authorName: env.HITCHQUILL_GIT_AUTHOR_NAME,
			authorEmail: env.HITCHQUILL_GIT_AUTHOR_EMAIL,
		}),
		createDriver: (workspace) => {
			if (modelProblem) throw new Error(modelProblem);
			if (connected.problem) throw new Error(connected.problem);
			const driver = createDaemonDriver({
				daemonEntry,
				workspace,
				// The daemon gets no git credential. For models it has the task's own
				// Databricks sign-in when one was sent, or else the run-scoped token
				// for the model proxy.
				env: {
					...daemonEnv(env),
					// Unset: no cap. Set it on the worker to limit how many sub-agents
					// work at once; the rest wait and start as each one finishes.
					...(env.HITCHQUILL_TASK_CONCURRENCY
						? { HITCHQUILL_TASK_CONCURRENCY: env.HITCHQUILL_TASK_CONCURRENCY }
						: {}),
					...taskEnv,
					...customEnv(given),
					...(defaultProfile
						? { DATABRICKS_CONFIG_PROFILE: defaultProfile }
						: {}),
					...(redactFile ? { HITCHQUILL_REDACT_VALUES_FILE: redactFile } : {}),
					...(modelCredential
						? userModelEnv(modelCredential, relay.url, workerToken)
						: storedModel?.host && env.HOME
							? storedModelEnv(
									storedModel.host,
									modelTokenPath(env.HOME),
									relay.url,
									workerToken,
								)
							: {
									...modelProxyEnv(env, workerToken),
									...artifactEnv(relay.url, workerToken),
								}),
				},
				onStderr: (data) => log(`daemon: ${data.trimEnd()}`),
				mcpServers: () => [
					...mcpServers,
					...(slackServer ? [slackServer] : []),
				],
				allowMessagePosting: slackConnection?.mayPost === true,
				log,
			});
			slackDriver = driver;
			return driver;
		},
		log,
	});
	clearInterval(renewal);
	connectionTokens?.stop();
	await relay?.close();
	log(`run ${runId} finished: ${outcome.status}`);
	// A cancelled task is stopped on purpose: nothing to look at afterwards.
	if (outcome.status !== "cancelled")
		await linger(lingerSeconds(outcome, env), stop.signal, log);
	return outcome.status === "completed" || outcome.status === "cancelled"
		? 0
		: outcome.status === "lease-lost"
			? 2
			: outcome.status === "interrupted"
				? 3
				: 1;
}

/** How long the pod stays up after the task ends. When the work could not be
 * pushed it exists only in this pod, so the pod stays up long enough for its
 * owner to open a terminal and copy it out. */
export const UNSAVED_LINGER_SECONDS = 24 * 60 * 60;

export function lingerSeconds(
	outcome: { status: string; unsaved?: boolean },
	env: Record<string, string | undefined>,
): number {
	const configured = Number(env.HITCHQUILL_WORKER_LINGER_SECONDS) || 0;
	if (outcome.status !== "failed" || !outcome.unsaved) return configured;
	const unsaved =
		Number(env.HITCHQUILL_WORKER_UNSAVED_LINGER_SECONDS) ||
		UNSAVED_LINGER_SECONDS;
	return Math.max(configured, unsaved);
}

/** Keeps the pod up after the task ends, so its owner can still open a
 * terminal on it. Ends early on SIGTERM (a cancel, or the pod being removed). */
export async function linger(
	seconds: number,
	signal: AbortSignal,
	log: (line: string) => void,
): Promise<void> {
	if (!(seconds > 0) || signal.aborted) return;
	log(`staying up for ${seconds}s so a terminal can still be opened`);
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, seconds * 1_000);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

if (isEntryPoint()) {
	main().then(
		(code) => process.exit(code),
		(error: unknown) => {
			process.stderr.write(`[worker] fatal: ${describeFatal(error)}\n`);
			process.exit(1);
		},
	);
}

/** "fetch failed" alone says nothing: node puts the reason (the code, the
 * address it tried) on the error's cause. */
export function describeFatal(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = (error as { cause?: unknown }).cause;
	const parts = [error.message];
	if (cause instanceof Error) {
		const detail = cause as Error & {
			code?: string;
			address?: string;
			port?: number;
		};
		parts.push(
			[
				detail.code,
				detail.message !== detail.code ? detail.message : undefined,
				detail.address
					? `${detail.address}${detail.port ? `:${detail.port}` : ""}`
					: undefined,
			]
				.filter(Boolean)
				.join(" "),
		);
		const inner = (
			cause as {
				errors?: Array<
					Error & { address?: string; port?: number; code?: string }
				>;
			}
		).errors;
		if (inner?.length)
			parts.push(
				`tried ${inner.map((e) => `${e.address ?? "?"}:${e.port ?? "?"} ${e.code ?? e.message}`).join(", ")}`,
			);
	}
	return parts.filter(Boolean).join(": ");
}

/** True when this file is the process entry point. Both paths are resolved
 * because Node reports the real path in `import.meta.url` while `argv[1]`
 * keeps whatever spelling (a symlink, `/var` vs `/private/var`) was used. */
function isEntryPoint(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}
