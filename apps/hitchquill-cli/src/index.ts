#!/usr/bin/env node
import "./legacy-boot.js";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
	HitchQuillClient,
	RpcError,
	type RunHandle,
	StdioDaemonTransport,
} from "@hitchquill/client";
import {
	installShim,
	pathAdvice,
	removeOldNpmCli,
} from "@hitchquill/core/shell-command";
import type {
	AgentEvent,
	ContextLimits,
	GitMutationProposal,
	ProviderProfile,
} from "@hitchquill/protocol";
import {
	HitchQuillAgent,
	HitchQuillApiError,
	isLiveStatus,
} from "@hitchquill/sdk";
import { bundledApp, versionLine } from "./bundle.js";
import {
	CLOUD_NEEDS_PROJECT,
	chooseCloudMcpServers,
	describeCloudMcp,
	describeEvent,
	httpsRepositoryUrl,
	inspectLocalRepository,
	MAX_CLOUD_BUDGET_USD,
	type McpConfigFile,
	memoryMentionsBranches,
	pickEnvironment,
	pushSnapshot,
	readGitAuthor,
	readGlabCredential,
	readUserMemory,
	signInToDatabricks,
	toolchainHint,
} from "./cloud.js";
import {
	formatChunks,
	formatMatches,
	nowSummary,
	subAgentCountsOf,
	subAgentLine,
	subAgentWaitingNote,
} from "./cloud-log.js";
import { artifactsCommand, canvasCommand } from "./commands/artifacts.js";
import { connectorsCommand } from "./commands/connectors.js";
import type { WorkHost } from "./commands/host-work.js";
import {
	isExtraCommand,
	resolveEffort,
	runExtraCommand,
	withSavedAuto,
} from "./commands/index.js";
import { type CommandIo, CommandUsageError } from "./commands/io.js";
import { memoryCommand } from "./commands/memory.js";
import { orchestrateCommand } from "./commands/orchestrate.js";
import { scheduleCommand } from "./commands/schedule.js";
import { sessionsRewindCompact } from "./commands/sessions.js";
import { skillsCommand } from "./commands/skills.js";
import { supervisedTransport } from "./daemon.js";
import { redactForLog, secureApiUrl } from "./safety.js";
import { runPersistentTui } from "./tui.js";

export const CLI_VERSION = "0.1.0";

export const ExitCode = {
	success: 0,
	failure: 1,
	usage: 2,
	policyDenied: 3,
	unavailable: 4,
	timeout: 5,
	cancelled: 130,
} as const;

type Flags = Record<string, string | boolean | string[]>;
type CliContext = {
	flags: Flags;
	json: boolean;
	jsonl: boolean;
	quiet: boolean;
	workspace: string;
	env: NodeJS.ProcessEnv;
};
let outputSequence = 0;
let jsonRecords: Array<{ kind: "result" | "event"; data: unknown }> = [];

/** True when `hqai` was typed with no command in a real terminal. */
export function opensChatByDefault(
	command: string | undefined,
	flags: Flags,
	tty: { stdin: boolean; stdout: boolean },
): boolean {
	return (
		!command &&
		!flags.help &&
		!flags.version &&
		!flags.json &&
		!flags.jsonl &&
		tty.stdin &&
		tty.stdout
	);
}

/** Short options, as `claude` has them: -c continue the last chat, -r
 * resume one, -p print one answer and exit, -h help. */
const SHORT_FLAGS: Record<string, string> = {
	"-c": "--continue",
	"-r": "--resume",
	"-p": "--print",
	"-h": "--help",
};

/**
 * Like `claude`: `hqai -p "question"` answers once and exits (an agent
 * run), and `hqai "fix the build"` (a quoted prompt, not a command) opens
 * the chat with that message. A single unknown word stays a usage error, so
 * a mistyped command is not sent to the model.
 */
export function applyClaudeStyleArguments(
	parsed: { command?: string; positionals: string[]; flags: Flags },
	tty: { stdin: boolean; stdout: boolean },
): void {
	if (
		parsed.flags.print !== undefined &&
		(!parsed.command || parsed.command === "chat")
	) {
		const printed = parsed.flags.print;
		if (typeof printed === "string") parsed.positionals.unshift(printed);
		if (parsed.command === "chat" && !printed) parsed.command = undefined;
		parsed.command = "agent";
		delete parsed.flags.print;
		return;
	}
	if (
		parsed.command &&
		/\s/.test(parsed.command.trim()) &&
		tty.stdin &&
		tty.stdout &&
		!parsed.flags.json &&
		!parsed.flags.jsonl
	) {
		parsed.positionals.unshift(parsed.command);
		parsed.command = "chat";
	}
	if (
		!parsed.command &&
		(parsed.flags.continue || parsed.flags.resume) &&
		tty.stdin &&
		tty.stdout
	)
		parsed.command = "chat";
}

/**
 * What `hqai update` says. The CLI does not update itself: the copy bundled
 * in HitchQuill Code is replaced together with the app, and the `hqai` command
 * HitchQuill Code keeps in ~/.local/bin always runs that copy.
 */
export function updateReport(
	entryUrl: string,
	version: string,
	read?: (path: string) => string,
): {
	supported: false;
	version: string;
	bundledWithApp: boolean;
	reason: string;
	message: string;
} {
	const app = bundledApp(entryUrl, read);
	const bundledWithApp = Boolean(app);
	const name = app?.name ?? "HitchQuill";
	const updater =
		name === "HitchQuill Code"
			? '"HitchQuill: Check for Updates" in HitchQuill Code'
			: "Check for updates in the HitchQuill app's profile menu";
	const reason = app
		? `This hitchquill is bundled with ${name} and updates with the app`
		: "This hitchquill is not a copy bundled with a HitchQuill app, so it does not follow app updates";
	const message = app
		? `hitchquill ${version} is bundled with ${name}${app.version ? ` ${app.version}` : ""} and updates with the app.\nTo update, use ${updater}; nothing to update here.`
		: `hqai ${version} is a separate install, not the copy bundled with a HitchQuill app, so it does not follow app updates.\nTo use the bundled one, choose "Install 'hqai' Command" in the HitchQuill app's HitchQuill menu, or run "HitchQuill: Install 'hqai' Command in PATH" in HitchQuill Code (and remove this install, for example npm uninstall -g @hitchquill/cli).`;
	return { supported: false, version, bundledWithApp, reason, message };
}

export async function main(
	argv = process.argv.slice(2),
	env = process.env,
): Promise<number> {
	outputSequence = 0;
	jsonRecords = [];
	const parsed = parseArguments(argv);
	if (parsed.flags.version || parsed.command === "version") {
		// Like `claude --version`: one line for a person, saying which app this
		// copy came with. --json keeps the CLI's own version where scripts read it.
		const app = bundledApp(import.meta.url);
		write(
			parsed.flags.json || parsed.flags.jsonl
				? {
						version: CLI_VERSION,
						...(app
							? { app: { name: app.name, version: app.version ?? null } }
							: {}),
						protocolVersion: "0.1",
						cliSchemaVersion: "1.0",
						exitCodes: ExitCode,
					}
				: versionLine(CLI_VERSION, app),
			parsed.flags,
		);
		flushJson(parsed.flags);
		return ExitCode.success;
	}
	// Like `claude`: typing just `hqai` in a terminal opens a chat, not a page
	// of usage. Scripts, pipes and --json still get the usage text; `hqai help`
	// and `hqai --help` always do.
	if (
		opensChatByDefault(parsed.command, parsed.flags, {
			stdin: Boolean(process.stdin.isTTY),
			stdout: Boolean(process.stdout.isTTY),
		})
	)
		parsed.command = "chat";
	applyClaudeStyleArguments(parsed, {
		stdin: Boolean(process.stdin.isTTY),
		stdout: Boolean(process.stdout.isTTY),
	});
	if (!parsed.command || parsed.flags.help || parsed.command === "help") {
		process.stdout.write(helpText());
		return ExitCode.success;
	}
	const context: CliContext = {
		flags: parsed.flags,
		json: Boolean(parsed.flags.json),
		jsonl: Boolean(parsed.flags.jsonl),
		quiet: Boolean(parsed.flags.quiet),
		workspace: String(
			parsed.flags.workspace ?? env.HITCHQUILL_WORKSPACE ?? process.cwd(),
		),
		env: withSavedAuto(env),
	};
	const controller = new AbortController();
	const interrupt = () => controller.abort(new Error("interrupted"));
	try {
		if (isExtraCommand(parsed.command))
			return await runExtraCommand(
				parsed.command as string,
				parsed.positionals,
				extraCommandHost(context, controller.signal),
			);
		if (
			parsed.command === "run" &&
			(parsed.flags.repository || env.HITCHQUILL_API_URL)
		) {
			return await remoteRun(parsed.positionals, context, controller.signal);
		}
		if (
			["status", "cancel"].includes(parsed.command) &&
			env.HITCHQUILL_API_URL
		) {
			return await remoteRun(
				[parsed.command, ...parsed.positionals],
				context,
				controller.signal,
			);
		}
		if (parsed.command === "cloud") {
			return await cloudCommand(parsed.positionals, context, controller.signal);
		}
		if (
			parsed.command === "schedule" ||
			parsed.command === "artifacts" ||
			parsed.command === "canvas"
		) {
			const host = commandHost(context, controller.signal);
			const handler = {
				schedule: scheduleCommand,
				artifacts: artifactsCommand,
				canvas: canvasCommand,
			}[parsed.command];
			return await handler(parsed.positionals, host);
		}
		if (parsed.command === "budget") {
			return await remoteBudget(parsed.positionals, context, controller.signal);
		}
		return await localCommand(
			parsed.command,
			parsed.positionals,
			context,
			controller.signal,
		);
	} catch (error) {
		const code = exitCodeFor(error, controller.signal);
		writeError(error, context, code);
		return code;
	} finally {
		flushJson(context.flags);
		void interrupt;
	}
}

/** What the command groups in ./commands need from this file. */
function commandHost(context: CliContext, signal: AbortSignal): WorkHost {
	return {
		flags: context.flags,
		env: context.env,
		workspace: context.workspace,
		json: context.json || context.jsonl,
		signal,
		out: (value, human) =>
			write(
				context.json || context.jsonl || human === undefined ? value : human,
				context.flags,
			),
		confirm: (question, yesByDefault) => offer(question, yesByDefault),
		usage: (message) => new UsageError(message),
		withClient: async (use, options) => {
			const client = createLocalClient(
				options?.workspace
					? { ...context, workspace: options.workspace }
					: context,
			);
			try {
				await client.initialize({
					protocolVersion: "0.1",
					clientInfo: { name: "hitchquill-cli", version: CLI_VERSION },
					capabilities: {
						jsonl: context.jsonl || context.json,
						interactiveApprovals: Boolean(
							process.stdin.isTTY && process.stdout.isTTY,
						),
						transcriptUpload: false,
						traceId: String(context.flags["trace-id"] ?? randomUUID()),
					},
				});
				return await use(client);
			} finally {
				await client.stop();
			}
		},
		cloudAgent: () => {
			const baseUrl = required(
				context.env.HITCHQUILL_API_URL,
				"HITCHQUILL_API_URL",
			);
			assertSecureApiUrl(baseUrl);
			return HitchQuillAgent.create({
				baseUrl,
				token: required(
					context.env.HITCHQUILL_API_TOKEN,
					"HITCHQUILL_API_TOKEN",
				),
			});
		},
		runChat: async (client, options) => {
			const handle = await client.prompt({
				sessionId: options.sessionId,
				prompt: options.prompt,
				mode: options.mode ?? "agent",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				// Nobody is there to approve things while a task runs.
				unattendedEligible: true,
				// This reads one turn and exits: wait for background sub-agents.
				waitForBackgroundTasks: true,
				permissionMode: options.permissionMode ?? "review",
				...(options.runId ? { runId: options.runId } : {}),
				...(options.delivery ? { delivery: options.delivery } : {}),
				...(options.model ? { model: options.model } : {}),
				...(options.reasoningEffort
					? { reasoningEffort: options.reasoningEffort as "high" }
					: {}),
			});
			const exitCode = await consumeRun(client, handle, context, signal);
			return { exitCode, runId: handle.runId };
		},
		openUrl: async (url) => {
			await openInBrowser(url);
		},
	};
}

async function localCommand(
	command: string,
	args: string[],
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	if (command === "completion" || command === "completions") {
		process.stdout.write(completionScript(args[0] ?? "bash"));
		return ExitCode.success;
	}
	if (command === "config") {
		write(
			{
				workspace: context.workspace,
				daemonCommand: context.env.HITCHQUILL_DAEMON_COMMAND ?? "bundled",
				profile: context.env.HITCHQUILL_PROVIDER_PROFILE ?? "default",
				model: context.env.HITCHQUILL_MODEL,
				defaultHarness: context.env.HITCHQUILL_DEFAULT_HARNESS ?? "opencode",
				opencode: {
					command: context.env.HITCHQUILL_OPENCODE_COMMAND ?? "opencode",
					model: context.env.HITCHQUILL_OPENCODE_MODEL,
					agent: context.env.HITCHQUILL_OPENCODE_AGENT,
					variant: context.env.HITCHQUILL_OPENCODE_VARIANT,
					directTools: false,
				},
				transcriptUpload: false,
			},
			context.flags,
		);
		return ExitCode.success;
	}
	if (command === "install-command") {
		// What the apps' installer scripts run, and what someone can run to
		// repair the command: the same shim the apps keep, which runs the
		// HitchQuill app's copy first, then HitchQuill Code's.
		const app = bundledApp(import.meta.url);
		if (!app) {
			write(
				"Only the copy of hqai bundled with a HitchQuill app can install the hqai command.",
				context.flags,
			);
			return ExitCode.unavailable;
		}
		const npm = await removeOldNpmCli();
		for (const root of npm.removed)
			write(`Removed the old npm install of hqai (${root}).`, context.flags);
		const result = await installShim({
			cli: join(dirname(fileURLToPath(import.meta.url)), "hqai"),
		});
		const advice = pathAdvice(result);
		write(
			context.json || context.jsonl
				? { ...result, advice: advice ?? null }
				: result.status === "foreign" || result.status === "error"
					? `Couldn't install the hqai command: ${result.detail ?? result.path}`
					: `The hqai command is ${result.status === "current" ? "already set up" : "installed"} in ${dirname(result.path)} (also: hitchquill, hitchq, hquill).${advice ? `\n${advice}` : ""}`,
			context.flags,
		);
		return result.status === "foreign" || result.status === "error"
			? ExitCode.unavailable
			: ExitCode.success;
	}
	if (command === "update") {
		const report = updateReport(import.meta.url, CLI_VERSION);
		write(
			context.json || context.jsonl ? report : report.message,
			context.flags,
		);
		// Nothing is updated here, so scripts still see "unavailable".
		return ExitCode.unavailable;
	}
	if (command === "memory")
		return await runGroup(() => memoryCommand(args, commandIo(context)));
	if (
		![
			"chat",
			"tui",
			"ask",
			"plan",
			"agent",
			"debug",
			"review",
			"run",
			"steer",
			"interrupt",
			"emergency-stop",
			"resume",
			"follow",
			"sessions",
			"agents",
			"harnesses",
			"models",
			"providers",
			"context",
			"mcp",
			"doctor",
			"terminal",
			"verify",
			"git",
			"orchestrate",
			"skills",
			"connectors",
		].includes(command)
	)
		throw new UsageError(`unknown command: ${command}`);
	const client = createLocalClient(context);
	try {
		debug(context, "starting local daemon");
		await client.initialize({
			protocolVersion: "0.1",
			clientInfo: { name: "hitchquill-cli", version: CLI_VERSION },
			capabilities: {
				jsonl: context.jsonl || context.json,
				interactiveApprovals: process.stdin.isTTY && process.stdout.isTTY,
				transcriptUpload: false,
				traceId: String(context.flags["trace-id"] ?? randomUUID()),
			},
		});
		debug(context, "local daemon ready");
		if (command === "emergency-stop") {
			const [sessions, terminals, agents] = await Promise.all([
				client.listSessions({ limit: 1_000 }),
				client.listTerminals({ includeExited: false }),
				client.listSubagents({}),
			]);
			const cancelled = [];
			for (const session of sessions) {
				const run = session.runs.at(-1);
				if (
					run &&
					["queued", "running", "waiting_approval"].includes(run.status)
				) {
					cancelled.push(
						await client.interruptNow(session.id, run.id).then(() => run.id),
					);
				}
			}
			for (const terminal of terminals) {
				if (typeof terminal.id === "string")
					await client.closeTerminal(terminal.id);
			}
			for (const agent of agents) {
				if (typeof agent.id === "string")
					await client.cancelSubagent({ runId: agent.id });
			}
			await client.stopUnattendedPower();
			write(
				{
					stopped: true,
					runs: cancelled.length,
					terminals: terminals.length,
					agents: agents.length,
				},
				context.flags,
			);
			return ExitCode.success;
		}
		if (command === "chat" || command === "tui") {
			if (!process.stdin.isTTY || !process.stdout.isTTY) {
				throw new UsageError("interactive TUI requires a TTY");
			}
			const policy = await client.getCommandPolicy();
			const chosen = await chatToOpen(client, context.flags);
			return await runPersistentTui({
				client,
				workspace: context.workspace,
				sessionId: chosen.sessionId,
				resume: chosen.resume,
				pickResume: chosen.pick,
				initialPrompt: args.join(" ").trim() || undefined,
				mode: String(context.flags.mode ?? "agent"),
				model:
					typeof context.flags.model === "string"
						? context.flags.model
						: context.env.HITCHQUILL_MODEL,
				permission: policy.mode,
				version: CLI_VERSION,
				effort:
					typeof context.flags.effort === "string"
						? context.flags.effort
						: context.env.HITCHQUILL_EFFORT,
				screenReader: Boolean(context.flags["screen-reader"]),
				noColor: context.flags.color === false,
				reducedMotion: Boolean(context.flags["reduced-motion"]),
				// Like the app: a new chat works in a worktree of its own unless
				// --here (or --worktree here, HITCHQUILL_WORKTREE=here) says otherwise.
				worktree:
					context.flags.here === true ||
					context.flags.worktree === "here" ||
					context.env.HITCHQUILL_WORKTREE === "here"
						? "shared"
						: "new",
				notify: context.env.HITCHQUILL_NOTIFY !== "off",
				listModels: async () =>
					(
						await client.listProviderModels({
							profile: providerProfile(context.env),
						})
					).models
						.filter((model) => model.supportsChat !== false)
						.map((model) => ({
							id: model.id,
							detail: [
								model.displayName,
								model.pricePerMillion
									? `$${model.pricePerMillion.input}/$${model.pricePerMillion.output} per M tokens`
									: undefined,
							]
								.filter(Boolean)
								.join(" · "),
						})),
			});
		}
		if (["ask", "plan", "agent", "debug", "review"].includes(command)) {
			let prompt = await promptInput(args, context);
			if (command === "review") {
				if (typeof context.flags.fix === "string") {
					const sessionId = required(
						typeof context.flags.session === "string"
							? context.flags.session
							: undefined,
						"session id (--session)",
					);
					const parentRunId = required(
						typeof context.flags.run === "string"
							? context.flags.run
							: undefined,
						"parent run id (--run)",
					);
					write(
						await client.spawnTask({
							commandId: randomUUID(),
							parentRunId,
							sessionId,
							description: `Fix review finding ${context.flags.fix}`,
							subagentType: "generalPurpose",
							prompt: `Fix only review finding ${context.flags.fix} in an isolated worktree. Preserve unrelated changes, run affected verification, and return the normal reviewed integration proposal.\n\n${prompt}`,
							runInBackground: true,
							dependsOn: [],
						}),
						context.flags,
					);
					return ExitCode.success;
				}
				const reviewMode = String(context.flags.mode ?? "quick");
				const scope = String(context.flags.scope ?? "branch");
				if (!["quick", "deep", "security"].includes(reviewMode))
					throw new UsageError(
						"review --mode must be quick, deep, or security",
					);
				if (!["branch", "staged", "uncommitted"].includes(scope))
					throw new UsageError(
						"review --scope must be branch, staged, or uncommitted",
					);
				const reviewRules = await loadReviewInstructions(context.workspace);
				prompt = `Perform a ${reviewMode} agent review of the ${scope} diff${scope === "branch" ? ` against ${String(context.flags.base ?? "HEAD~1")}` : ""}. Report only actionable findings on changed lines. For every finding include path, changed-line number, severity, title, explanation, stable surrounding code context, and a proposed fix. Deduplicate repeated root causes and mark anchors that became stale. Do not mutate files or publish remote comments.${reviewRules ? `\n\nRepository review instructions:\n${reviewRules}` : ""}\n\nAdditional review objective: ${prompt}`;
			}
			return await runPrompt(
				client,
				command === "review" ? "ask" : command,
				prompt,
				context,
				signal,
			);
		}
		if (command === "run") {
			const mode = String(context.flags.mode ?? "agent");
			const prompt = await promptInput(args, context);
			return await runPrompt(client, mode, prompt, context, signal);
		}
		if (command === "steer") {
			const sessionId = required(args[0], "session id");
			const prompt = await promptInput(args.slice(1), context);
			return await runPrompt(
				client,
				String(context.flags.mode ?? "agent"),
				prompt,
				{
					...context,
					flags: { ...context.flags, session: sessionId },
				},
				signal,
			);
		}
		if (command === "interrupt") {
			const result = await client.interruptNow(
				required(args[0], "session id"),
				typeof context.flags.run === "string" ? context.flags.run : undefined,
			);
			write(result, context.flags);
			return result.cancelled ? ExitCode.success : ExitCode.failure;
		}
		if (command === "follow") {
			const sessionId = required(args[0], "session id");
			const session = await client.getSession(sessionId);
			if (!session) throw new UsageError(`session not found: ${sessionId}`);
			const requestedRun =
				typeof context.flags.run === "string" ? context.flags.run : undefined;
			const run = requestedRun
				? session.runs.find((candidate) => candidate.id === requestedRun)
				: session.runs.at(-1);
			if (!run) throw new UsageError(`session has no runs: ${sessionId}`);
			if (run.status === "completed") {
				for (const message of session.messages) {
					if (message.runId === run.id && message.role === "assistant") {
						renderEvent({ type: "text", text: message.content }, context);
					}
				}
				renderEvent({ type: "done" }, context);
				return ExitCode.success;
			}
			if (run.status === "cancelled") return ExitCode.cancelled;
			if (run.status === "failed") {
				throw new Error(run.error ?? `run failed: ${run.id}`);
			}
			const handle = await client.followRun({
				sessionId,
				runId: run.id,
			});
			return await consumeRun(client, handle, context, signal);
		}
		if (command === "resume") {
			const handle = await client.resumeSession({
				sessionId: required(args[0], "session id"),
				runId:
					typeof context.flags.run === "string" ? context.flags.run : undefined,
				prompt: args.slice(1).join(" ") || undefined,
			});
			return await consumeRun(client, handle, context, signal);
		}
		if (command === "sessions")
			return await sessionsCommand(client, args, context);
		if (command === "agents") return await agentsCommand(client, args, context);
		if (command === "harnesses")
			return await harnessesCommand(client, args, context);
		if (command === "models" || command === "providers")
			return await providerCommand(client, command, args, context);
		if (command === "context") {
			return await contextCommand(client, args, context);
		}
		if (command === "skills")
			return await runGroup(() =>
				skillsCommand(client, args, commandIo(context)),
			);
		if (command === "connectors")
			return await runGroup(() =>
				connectorsCommand(client, args, commandIo(context), openInBrowser),
			);
		if (command === "mcp") {
			if ((args[0] ?? "list") !== "list")
				throw new UsageError("mcp currently supports: list");
			write(await client.listMcp(), context.flags);
			return ExitCode.success;
		}
		if (command === "doctor") {
			const [diagnostics, policy] = await Promise.all([
				client.exportDiagnostics({ includeSessions: false }),
				client.getCommandPolicy(),
			]);
			write(
				{
					ok: true,
					workspace: context.workspace,
					node: process.version,
					platform: `${process.platform}-${process.arch}`,
					diagnostics,
					policy,
					transcriptUpload: false,
				},
				context.flags,
			);
			return ExitCode.success;
		}
		if (command === "terminal")
			return await terminalCommand(client, args, context);
		if (command === "verify") {
			const base = String(context.flags.base ?? "HEAD");
			const result = context.flags.run
				? await client.runVerification({
						base,
						checkIds: values(context.flags.check),
					})
				: await client.planVerification({ base });
			write(result, context.flags);
			return ExitCode.success;
		}
		if (command === "git") return await gitCommand(client, args, context);
		if (command === "orchestrate")
			return await orchestrateCommand({
				client,
				args,
				flags: context.flags,
				env: context.env,
				json: context.json,
				jsonl: context.jsonl,
				emit: (kind, data) => writeEnvelope(data, context.flags, kind),
				signal,
				exit: ExitCode,
			});
		throw new UsageError(`unknown command: ${command}`);
	} finally {
		await client.stop();
	}
}

async function gitCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "status";
	if (action === "status") {
		write(
			await client.gitWorkspaceStatus({
				base:
					typeof context.flags.base === "string"
						? context.flags.base
						: undefined,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "pipeline") {
		write(
			await client.gitLabPipelineStatus({
				id: Number(required(args[1], "pipeline id")),
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "job-log") {
		write(
			await client.gitLabJobTrace({
				id: Number(required(args[1], "job id")),
				maxBytes: numericFlag(context.flags["max-bytes"]) ?? 65_536,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "retry-job") {
		if (!context.flags.confirm)
			throw new UsageError(
				"retry-job is a remote mutation and requires --confirm",
			);
		write(
			await client.retryGitLabJob({
				id: Number(required(args[1], "job id")),
				approved: true,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "mr") {
		const sourceBranch = required(args[1], "source branch");
		const targetBranch = required(args[2], "target branch");
		const title = required(args.slice(3).join(" "), "merge request title");
		if (!context.flags.confirm) {
			write(
				{
					preview: {
						sourceBranch,
						targetBranch,
						title,
						draft: !context.flags.ready,
					},
					executed: false,
					confirmationRequired: true,
				},
				context.flags,
			);
			return ExitCode.policyDenied;
		}
		write(
			await client.createGitLabMergeRequest({
				sourceBranch,
				targetBranch,
				title,
				description:
					typeof context.flags.description === "string"
						? context.flags.description
						: undefined,
				draft: !context.flags.ready,
				approved: true,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	let proposal: GitMutationProposal;
	if (action === "create-branch" || action === "switch-branch") {
		proposal = await client.prepareGitBranch({
			action: action === "create-branch" ? "create" : "switch",
			branch: required(args[1], "branch name"),
			startPoint:
				typeof context.flags.base === "string" ? context.flags.base : undefined,
		});
	} else if (action === "worktree") {
		proposal = await client.prepareGitWorktree({
			taskId: required(args[1], "task id"),
			base: String(context.flags.base ?? "HEAD"),
		});
	} else if (action === "commit") {
		const patchPath =
			typeof context.flags.patch === "string" ? context.flags.patch : undefined;
		if (!patchPath)
			throw new UsageError(
				"git commit requires --patch PATH containing the exact reviewed patch",
			);
		proposal = await client.prepareGitCommit({
			message: required(args.slice(1).join(" "), "commit message"),
			patch: await readFile(patchPath, "utf8"),
		});
	} else if (action === "push") {
		proposal = await client.prepareGitPush({
			remote: String(context.flags.remote ?? "origin"),
			branch:
				typeof context.flags.branch === "string"
					? context.flags.branch
					: undefined,
		});
	} else {
		throw new UsageError(
			"git supports status, create-branch, switch-branch, worktree, commit, push, mr, pipeline, job-log, and retry-job",
		);
	}
	if (!context.flags.confirm) {
		write(
			{ proposal, executed: false, confirmationRequired: true },
			context.flags,
		);
		return ExitCode.policyDenied;
	}
	const confirmation = (await client.confirmGitMutation({
		proposalId: proposal.id,
		digest: proposal.digest,
		confirmed: true,
	})) as { id?: string };
	if (!confirmation.id) throw new Error("daemon did not issue a confirmation");
	write(
		await client.executeGitMutation({
			proposalId: proposal.id,
			confirmationId: confirmation.id,
		}),
		context.flags,
	);
	return ExitCode.success;
}

async function runPrompt(
	client: HitchQuillClient,
	mode: string,
	prompt: string,
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const sessionId = String(context.flags.session ?? `cli-${randomUUID()}`);
	debug(context, `submitting ${mode} run ${sessionId}`);
	const attachments = await collectAttachments(
		prompt,
		values(context.flags.attach),
		context.workspace,
	);
	const handle = await client.prompt({
		sessionId,
		prompt,
		mode,
		context: attachments,
		images: [],
		criteria: values(context.flags.criterion),
		maxFixIterations: Number(context.flags["max-fix-iterations"] ?? 0),
		unattendedEligible: false,
		permissionMode: "auto",
		...(typeof context.flags.model === "string"
			? { model: context.flags.model }
			: {}),
		...(typeof context.flags.profile === "string"
			? { profileId: context.flags.profile }
			: {}),
		...(resolveEffort(context.flags.effort, context.env)
			? { reasoningEffort: resolveEffort(context.flags.effort, context.env) }
			: {}),
		...(typeof context.flags.context === "string"
			? { contextQuery: context.flags.context }
			: {}),
		...(contextLimitsFromFlags(context.flags)
			? { contextLimits: contextLimitsFromFlags(context.flags) }
			: {}),
	});
	debug(context, `run accepted ${handle.runId}`);
	write({ type: "accepted", sessionId, runId: handle.runId }, context.flags);
	return consumeRun(client, handle, context, signal);
}

async function consumeRun(
	client: HitchQuillClient,
	handle: RunHandle,
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const abort = () => void handle.cancel().catch(() => undefined);
	signal.addEventListener("abort", abort, { once: true });
	const interrupt = () => abort();
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	let failed = false;
	let cancelled = false;
	debug(context, `following run ${handle.runId}`);
	// Sub-agents ask under their own run id, which this run's stream never
	// carries; answer them here or the parent waits on the child forever.
	// Prompts are one at a time so several children cannot fight over stdin.
	let childApprovals = Promise.resolve();
	const answered = new Set<string>();
	const answerChild = (
		sessionId: string,
		runId: string,
		event: Extract<AgentEvent, { type: "approval_request" }>,
	) => {
		const key = `${runId}\0${event.requestId}`;
		if (sessionId !== handle.sessionId || answered.has(key)) return;
		answered.add(key);
		childApprovals = childApprovals.then(async () => {
			renderEvent({ ...event, runId } as AgentEvent, context);
			await decide(client, sessionId, runId, event, context);
		});
	};
	const stopChildApprovals = client.onChildApprovalRequest(answerChild);
	// A request raised before the listener existed is only in the list.
	void client
		.listApprovals()
		.then(({ items }) => {
			for (const item of items)
				if (item.parentRunId && item.runId !== handle.runId)
					answerChild(item.sessionId, item.runId, {
						type: "approval_request",
						requestId: item.requestId,
						reason: item.reason,
						effect: item.effect,
						permissionMode: item.permissionMode,
						permissionSource: item.permissionSource,
						parentRunId: item.parentRunId,
						...(item.command ? { command: item.command } : {}),
						...(item.args ? { args: item.args } : {}),
					});
		})
		.catch(() => undefined);
	try {
		for await (const event of handle.events) {
			if (event.type === "approval_request")
				await decide(client, handle.sessionId, handle.runId, event, context);
			if (event.type === "plan_proposal")
				await decidePlan(client, event, context);
			if (event.type === "clarification_request")
				await answerQuestion(client, handle.sessionId, handle.runId, event);
			renderEvent(event, context);
			if (event.type === "error") {
				failed = true;
				cancelled ||= event.cancelled;
			}
		}
		return cancelled
			? ExitCode.cancelled
			: failed
				? ExitCode.failure
				: ExitCode.success;
	} finally {
		stopChildApprovals();
		signal.removeEventListener("abort", abort);
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", interrupt);
	}
}

/** Which chat `hqai chat` opens: `--resume ID` (or `--session ID` of a
 * chat that exists) that one, `--continue` the most recent, `--resume`
 * alone a picker, else a new one. */
export async function chatToOpen(
	client: Pick<HitchQuillClient, "getSession" | "listSessionSummaries">,
	flags: Flags,
): Promise<{ sessionId: string; resume: boolean; pick: boolean }> {
	const fresh = {
		sessionId: `cli-${randomUUID()}`,
		resume: false,
		pick: false,
	};
	const named =
		typeof flags.resume === "string"
			? flags.resume
			: typeof flags.session === "string"
				? flags.session
				: undefined;
	if (named) {
		const session = await client.getSession(named).catch(() => undefined);
		if (session) return { sessionId: session.id, resume: true, pick: false };
		if (typeof flags.resume === "string")
			throw new UsageError(`no chat ${named}`);
		return { ...fresh, sessionId: named };
	}
	if (flags.continue) {
		const [latest] = (await client.listSessionSummaries({ limit: 50 }))
			.slice()
			.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
		return latest ? { sessionId: latest.id, resume: true, pick: false } : fresh;
	}
	return { ...fresh, pick: flags.resume === true };
}

function debug(context: CliContext, message: string): void {
	if (context.flags.verbose && !context.quiet)
		process.stderr.write(`[hitchquill] ${message}\n`);
}

/**
 * A model that proposes a plan waits for an answer. A terminal gets asked; a
 * run with no terminal has nobody to ask and would wait until its time limit,
 * so the plan is approved there. Approving a plan only lets the model start
 * editing: each edit and command still goes through its own approval.
 */
export async function decidePlan(
	client: HitchQuillClient,
	event: Extract<AgentEvent, { type: "plan_proposal" }>,
	_context: CliContext,
): Promise<void> {
	let approved = true;
	if (process.stdin.isTTY && process.stderr.isTTY) {
		const input = createInterface({
			input: process.stdin,
			output: process.stderr,
		});
		try {
			const answer = await input.question(
				`\n${event.plan}\n\nApprove this plan? [y/N] `,
			);
			approved = /^y(?:es)?$/i.test(answer.trim());
		} finally {
			input.close();
		}
	}
	await client.decidePlan({
		sessionId: event.sessionId,
		requestId: event.requestId,
		decision: approved ? "approve" : "reject",
		...(approved ? {} : { feedback: "The plan was not approved." }),
	});
}

/**
 * The agent asked the person a question. A terminal gets asked; a run with no
 * terminal has nobody to ask and would wait for ever, so the recommended
 * option is taken and the agent is told nobody was there.
 */
export async function answerQuestion(
	client: HitchQuillClient,
	sessionId: string,
	runId: string,
	event: Extract<AgentEvent, { type: "clarification_request" }>,
): Promise<void> {
	let answer: string | undefined;
	if (process.stdin.isTTY && process.stderr.isTTY) {
		const input = createInterface({
			input: process.stdin,
			output: process.stderr,
		});
		try {
			const options = event.options.length
				? ` (${event.options.join(" / ")}; Enter for ${event.recommendedOption})`
				: "";
			answer =
				(await input.question(`\n${event.question}${options} `)).trim() ||
				event.recommendedOption ||
				undefined;
		} finally {
			input.close();
		}
	}
	await client.answerClarification({
		sessionId,
		runId,
		requestId: event.requestId,
		answer:
			answer ??
			`${event.recommendedOption || "Use your best judgement"} (${NON_INTERACTIVE_QUESTION})`,
	});
}

/** Told to the model when a headless run cannot ask anyone its question. */
export const NON_INTERACTIVE_QUESTION =
	"This run is non-interactive, so nobody can answer questions; the recommended option was used. Carry on, and say in your final message what you assumed.";

async function decide(
	client: HitchQuillClient,
	sessionId: string,
	runId: string,
	event: Extract<AgentEvent, { type: "approval_request" }>,
	context: CliContext,
): Promise<void> {
	const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
	const approved = await approve(event, context);
	await client.decideApproval({
		sessionId,
		runId,
		requestId: event.requestId,
		decision: approved ? "approve" : "deny",
		choice: approved ? "this-time" : "deny",
		...(!approved && !interactive ? { reason: NON_INTERACTIVE_DENIAL } : {}),
	});
}

/** Shown to the model when a headless run cannot ask anyone to approve. */
export const NON_INTERACTIVE_DENIAL =
	"This run is non-interactive (no terminal), so approvals cannot be granted; do not retry this action. Report that it needs approval.";

async function approve(
	event: Extract<AgentEvent, { type: "approval_request" }>,
	_context: CliContext,
): Promise<boolean> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
	const input = createInterface({
		input: process.stdin,
		output: process.stderr,
	});
	try {
		const answer = await input.question(
			`Approve ${event.effect}${event.command ? `: ${event.command} ${(event.args ?? []).join(" ")}` : ""}? [y/N] `,
		);
		return /^y(?:es)?$/i.test(answer.trim());
	} finally {
		input.close();
	}
}

async function sessionsCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "list" || action === "search") {
		const result =
			action === "search"
				? await client.searchSessions({
						query: required(args.slice(1).join(" "), "query"),
					})
				: await client.listSessions({
						query:
							typeof context.flags.query === "string"
								? context.flags.query
								: undefined,
					});
		write(result, context.flags);
		return ExitCode.success;
	}
	if (action === "rewind" || action === "compact")
		return await runGroup(() =>
			sessionsRewindCompact(client, action, args.slice(1), commandIo(context)),
		);
	const sessionId = required(args[1], "session id");
	if (action === "open")
		write(await client.getSession(sessionId), context.flags);
	else if (action === "fork")
		write(await client.forkSession({ sessionId }), context.flags);
	else if (action === "delete")
		write(
			await client.deleteSession({
				sessionId,
				includeChildren: Boolean(context.flags.children),
			}),
			context.flags,
		);
	else if (action === "export") {
		const result = await client.exportSession({
			sessionId,
			format: context.flags.format === "markdown" ? "markdown" : "json",
			shareSafe: true,
		});
		if (context.json || context.jsonl) write(result, context.flags);
		else process.stdout.write(result.content);
	} else throw new UsageError(`unknown sessions action: ${action}`);
	return ExitCode.success;
}

function commandIo(context: CliContext): CommandIo {
	return {
		json: context.json,
		env: context.env,
		workspace: context.workspace,
		flags: context.flags,
		emit: (value, text) =>
			write(
				context.json || context.jsonl || !text ? value : text,
				context.flags,
			),
	};
}

/** Command groups in `commands/` report bad input with their own error type. */
async function runGroup(run: () => Promise<number>): Promise<number> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof CommandUsageError) throw new UsageError(error.message);
		throw error;
	}
}

async function agentsCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "list") write(await client.listSubagents({}), context.flags);
	else if (action === "attach")
		write(
			await client.getSubagentEvents({
				runId: required(args[1], "agent run id"),
				cursor: Number(context.flags.cursor ?? 0),
				limit: 1_000,
			}),
			context.flags,
		);
	else if (action === "cancel")
		write(
			await client.cancelSubagent({ runId: required(args[1], "agent run id") }),
			context.flags,
		);
	else throw new UsageError(`unknown agents action: ${action}`);
	return ExitCode.success;
}

async function harnessesCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "list";
	const scope = String(context.flags.scope ?? "workspace") as
		| "team"
		| "user"
		| "workspace"
		| "chat";
	if (!["team", "user", "workspace", "chat"].includes(scope)) {
		throw new UsageError(
			"harness scope must be team, user, workspace, or chat",
		);
	}
	const scopeId = String(
		context.flags["scope-id"] ??
			(scope === "workspace" ? context.workspace : ""),
	);
	const scopes = scopeId ? { [scope]: scopeId } : {};
	if (action === "list") {
		write(await client.listHarnesses(scopes), context.flags);
	} else if (action === "capabilities") {
		write(
			await client.getHarnessCapabilities(required(args[1], "harness id")),
			context.flags,
		);
	} else if (action === "inspect") {
		const harnessId = required(args[1], "harness id");
		const harness = (await client.listHarnesses(scopes)).find(
			(item) => item.manifest.id === harnessId,
		);
		if (!harness) throw new UsageError(`harness not found: ${harnessId}`);
		write(harness, context.flags);
	} else if (action === "test" || action === "conformance") {
		write(
			await client.testHarness(required(args[1], "harness id"), scopes),
			context.flags,
		);
	} else if (action === "select") {
		if (!scopeId) throw new UsageError("--scope-id is required for this scope");
		write(
			await client.selectHarness({
				scope,
				scopeId,
				harnessId: required(args[1], "harness id"),
			}),
			context.flags,
		);
	} else if (
		action === "import" ||
		action === "add" ||
		action === "install" ||
		action === "update"
	) {
		if (!scopeId) throw new UsageError("--scope-id is required for this scope");
		const path = required(args[1], "registration JSON file");
		const registration = JSON.parse(await readFile(path, "utf8")) as {
			scope?: typeof scope;
			scopeId?: string;
			registration?: unknown;
			manifest?: unknown;
			[key: string]: unknown;
		};
		const payload =
			registration.registration !== undefined
				? registration
				: {
						scope,
						scopeId,
						registration,
					};
		const candidate = payload as {
			registration?: {
				manifest?: { trust?: string };
				trustConfirmedAt?: string;
			};
		};
		if (
			candidate.registration?.manifest?.trust === "user-local-unverified" &&
			!candidate.registration.trustConfirmedAt
		) {
			if (!context.flags.trust) {
				throw new UsageError(
					"local unverified harness import requires --trust after reviewing its executable, capabilities, roots, and network access",
				);
			}
			candidate.registration.trustConfirmedAt = new Date().toISOString();
		}
		write(
			await client.registerHarness(
				payload as Parameters<HitchQuillClient["registerHarness"]>[0],
			),
			context.flags,
		);
	} else if (action === "remove") {
		if (!scopeId) throw new UsageError("--scope-id is required for this scope");
		write(
			await client.removeHarness({
				scope,
				scopeId,
				harnessId: required(args[1], "harness id"),
			}),
			context.flags,
		);
	} else {
		throw new UsageError(
			"unknown harnesses action; use list, capabilities, inspect, test, conformance, select, import, install, update, or remove",
		);
	}
	return ExitCode.success;
}

async function providerCommand(
	client: HitchQuillClient,
	command: string,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "configure")
		throw new UsageError(
			"provider credentials must be configured through environment or OS credential storage",
		);
	const profile = providerProfile(context.env);
	if (action === "test")
		write(await client.testProvider({ profile }), context.flags);
	else if (action === "list")
		write((await client.listProviderModels({ profile })).models, context.flags);
	else throw new UsageError(`unknown ${command} action: ${action}`);
	return ExitCode.success;
}

async function contextCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "search";
	if (action === "limits") {
		const sessionId =
			args[1] || String(context.flags.session ?? "") || undefined;
		write(
			await client.getContextUsage({
				sessionId,
				model:
					typeof context.flags.model === "string"
						? context.flags.model
						: undefined,
				modelContextWindow: numericFlag(context.flags["model-context-window"]),
				modelOutputLimit: numericFlag(context.flags["model-output-limit"]),
				attachmentTokens: numericFlag(context.flags["attachment-tokens"]) ?? 0,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "set") {
		const scope = String(args[1] ?? "chat");
		if (!["global", "workspace", "chat"].includes(scope))
			throw new UsageError(
				"context set scope must be global, workspace, or chat",
			);
		const limits = contextLimitsFromFlags(context.flags);
		if (!limits)
			throw new UsageError("context set requires at least one limit flag");
		write(
			await client.setContextLimits({
				scope: scope as "global" | "workspace" | "chat",
				sessionId:
					scope === "chat"
						? required(
								args[2] ??
									(typeof context.flags.session === "string"
										? context.flags.session
										: undefined),
								"session id",
							)
						: undefined,
				limits,
			}),
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "compact") {
		const operation = args[1] ?? "preview";
		const sessionId = required(
			args[2] ??
				(typeof context.flags.session === "string"
					? context.flags.session
					: undefined),
			"session id",
		);
		if (operation === "preview") {
			write(
				await client.previewCompaction({
					sessionId,
					model:
						typeof context.flags.model === "string"
							? context.flags.model
							: undefined,
					kind:
						context.flags.provider === true
							? "provider-summary"
							: "deterministic-compaction",
					targetTokens: numericFlag(context.flags.target),
				}),
				context.flags,
			);
		} else {
			const compactionId =
				args[3] ??
				(typeof context.flags.compaction === "string"
					? context.flags.compaction
					: undefined);
			if (operation === "edit")
				write(
					await client.editCompaction({
						sessionId,
						compactionId: required(compactionId, "compaction id"),
						content: required(args.slice(4).join(" "), "summary content"),
					}),
					context.flags,
				);
			else if (operation === "approve")
				write(
					await client.approveCompaction({
						sessionId,
						compactionId: required(compactionId, "compaction id"),
					}),
					context.flags,
				);
			else if (operation === "rollback")
				write(
					await client.rollbackCompaction({ sessionId, compactionId }),
					context.flags,
				);
			else throw new UsageError(`unknown context compact action: ${operation}`);
		}
		return ExitCode.success;
	}
	const query = required(
		action === "search" ? args.slice(1).join(" ") : args.join(" "),
		"context query",
	);
	write(await client.searchContext({ query }), context.flags);
	return ExitCode.success;
}

async function terminalCommand(
	client: HitchQuillClient,
	args: string[],
	context: CliContext,
): Promise<number> {
	const action = args[0] ?? "list";
	if (action === "list")
		write(
			await client.listTerminals({ owner: "agent", includeExited: true }),
			context.flags,
		);
	else if (action === "create") {
		const executable = required(args[1], "command");
		write(
			await client.createTerminal({
				command: executable,
				args: args.slice(2),
				cwd:
					typeof context.flags.cwd === "string" ? context.flags.cwd : undefined,
				title:
					typeof context.flags.title === "string"
						? context.flags.title
						: undefined,
				reuseKey:
					typeof context.flags.reuse === "string"
						? context.flags.reuse
						: undefined,
				owner: "agent",
			}),
			context.flags,
		);
	} else {
		const id = required(args[1], "terminal id");
		if (action === "attach" || action === "snapshot")
			write(
				await client.snapshotTerminal({
					terminalId: id,
					cursor: Number(context.flags.cursor ?? 0),
				}),
				context.flags,
			);
		else if (action === "write")
			write(
				await client.writeTerminal({
					terminalId: id,
					data: args.slice(2).join(" "),
				}),
				context.flags,
			);
		else if (action === "restart")
			write(await client.restartTerminal(id), context.flags);
		else if (action === "close")
			write(await client.closeTerminal(id), context.flags);
		else throw new UsageError(`unknown terminal action: ${action}`);
	}
	return ExitCode.success;
}

async function remoteRun(
	args: string[],
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const baseUrl = context.env.HITCHQUILL_API_URL;
	if (!baseUrl)
		throw new UsageError("HITCHQUILL_API_URL is required for remote mode");
	assertSecureApiUrl(baseUrl);
	const agent = HitchQuillAgent.create({
		baseUrl,
		token: context.env.HITCHQUILL_API_TOKEN,
	});
	const action =
		args[0] === "status" || args[0] === "cancel" ? args.shift() : "run";
	if (action === "status")
		write(await agent.get(required(args[0], "run id")), context.flags);
	else if (action === "cancel") {
		await agent.cancel(required(args[0], "run id"));
		write({ cancelled: true, runId: args[0] }, context.flags);
	} else {
		const run = await agent.run({
			repository: required(
				String(context.flags.repository ?? ""),
				"--repository",
			),
			objective: required(
				String(context.flags.objective ?? args.join(" ")),
				"--objective",
			),
			owner: required(String(context.flags.owner ?? ""), "--owner"),
			baseRef:
				typeof context.flags["base-ref"] === "string"
					? context.flags["base-ref"]
					: undefined,
		});
		write(run, context.flags);
		if (context.flags.follow) {
			for await (const event of agent.stream(run.id, { signal }))
				writeEnvelope(event, { jsonl: true }, "event");
		}
	}
	return ExitCode.success;
}

/** Asks a yes-or-no question on the terminal. In a script, or with no one
 * there to answer, it answers no without asking. */
async function offer(question: string, yesByDefault = true): Promise<boolean> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
	const input = createInterface({
		input: process.stdin,
		output: process.stderr,
	});
	try {
		const answer = (
			await input.question(`${question} ${yesByDefault ? "[Y/n]" : "[y/N]"} `)
		).trim();
		return answer === "" ? yesByDefault : /^y(?:es)?$/i.test(answer);
	} finally {
		input.close();
	}
}

/** Runs a command the person agreed to, with its output and prompts on this
 * terminal (a sign-in may ask questions). Resolves to its exit code. */
function runShown(
	command: string,
	args: string[],
	cwd: string,
): Promise<number> {
	process.stderr.write(`$ ${[command, ...args].join(" ")}\n`);
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd, stdio: "inherit" });
		child.on("error", (error) => {
			process.stderr.write(
				`hitchquill: could not run ${command}: ${error.message}\n`,
			);
			resolve(127);
		});
		child.on("exit", (code) => resolve(code ?? 1));
	});
}

/** Opens a URL in the default browser. The URL is printed too, so a failure
 * here only means clicking it by hand. */
function openInBrowser(url: string): Promise<boolean> {
	const opener =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", "", url]]
				: ["xdg-open", [url]];
	return new Promise((resolve) =>
		// Not opening is not fatal: the person can follow the printed link, so
		// the sign-in waits either way.
		execFile(opener[0] as string, opener[1] as string[], () => resolve(true)),
	);
}

/** The MCP config files the editor loads: the person's own, then the
 * repository's. Missing or unreadable ones are skipped. */
async function readMcpConfigFiles(
	workspace: string,
	env: NodeJS.ProcessEnv,
): Promise<McpConfigFile[]> {
	const home = env.HITCHQUILL_STATE_HOME ?? env.HOME ?? env.USERPROFILE ?? "";
	const sources = [
		...(home
			? [
					{
						path: join(home, ".hitchquill", "mcp.json"),
						scope: "user" as const,
					},
				]
			: []),
		...[".cursor/mcp.json", ".vscode/mcp.json"].map((relative) => ({
			path: join(workspace, relative),
			scope: "workspace" as const,
		})),
	];
	const files: McpConfigFile[] = [];
	for (const { path, scope } of sources) {
		try {
			const parsed = JSON.parse(await readFile(path, "utf8")) as {
				mcpServers?: McpConfigFile["servers"];
			};
			files.push({ scope, servers: parsed.mcpServers ?? {} });
		} catch {
			// Not there, or not valid JSON: the editor reports those.
		}
	}
	return files;
}

/** `hqai cloud shell ID`: this terminal becomes a shell on the task's pod,
 * in its checkout, until the shell exits. */
async function cloudShell(agent: HitchQuillAgent, id: string): Promise<number> {
	const stdin = process.stdin;
	const raw = stdin.isTTY;
	return new Promise<number>((resolve, reject) => {
		const restore = () => {
			if (raw) stdin.setRawMode(false);
			stdin.pause();
			process.stdout.off("resize", resize);
		};
		let terminal: Awaited<ReturnType<HitchQuillAgent["openCloudTerminal"]>>;
		const resize = () =>
			terminal?.resize(process.stdout.columns || 80, process.stdout.rows || 24);
		agent
			.openCloudTerminal(id, {
				onOutput: (data) => process.stdout.write(data),
				onExit: ({ code, message }) => {
					restore();
					if (message) process.stderr.write(`\n${message}\n`);
					resolve(code ?? (message ? ExitCode.failure : ExitCode.success));
				},
			})
			.then((opened) => {
				terminal = opened;
				if (raw) stdin.setRawMode(true);
				stdin.setEncoding("utf8");
				stdin.on("data", (data: string) => opened.write(data));
				stdin.resume();
				process.stdout.on("resize", resize);
				resize();
			}, reject);
	});
}

/** How often `hqai cloud logs --follow` looks for new text. The environment
 * variable is a test seam. */
function logPollMs(env: NodeJS.ProcessEnv): number {
	const set = Number(env.HITCHQUILL_CLOUD_LOG_POLL_MS);
	return Number.isFinite(set) && set > 0 ? set : 3_000;
}

/** Waits `ms`, or until the person presses Ctrl-C. */
function sleepUntil(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", done);
			resolve();
		}, ms);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", done, { once: true });
	});
}

/** `hqai cloud logs ID`: what the task did and printed, kept after its pod is
 * gone: the agent's activity (the default) or, with --pod, what the pod itself
 * wrote to its output (what `kubectl logs` shows). */
async function cloudLogs(
	agent: HitchQuillAgent,
	args: string[],
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const flags = context.flags;
	// A flag with no value takes the next word, so `logs --pod ID` would read
	// ID as the value of --pod.
	const swallowed = [flags.pod, flags.follow].find(
		(value) => typeof value === "string" && value !== "false",
	);
	const id = required(
		args[1] ?? (typeof swallowed === "string" ? swallowed : undefined),
		"task id",
	);
	const on = (value: Flags[string] | undefined) =>
		value !== undefined && value !== false && value !== "false";
	const stream = on(flags.pod) ? "pod" : "activity";
	const following = on(flags.follow);
	const query =
		typeof flags.search === "string" ? flags.search.trim() : undefined;
	if (flags.search !== undefined && !query)
		throw new UsageError("--search needs the text to look for");
	if (following && query)
		throw new UsageError("--follow cannot be combined with --search");
	const tail = numericFlag(flags.tail);
	const limit = numericFlag(flags.limit);
	for (const [name, value] of [
		["--tail", tail],
		["--limit", limit],
	] as const)
		if (value !== undefined && !(Number.isInteger(value) && value > 0))
			throw new UsageError(`${name} must be a whole number above 0`);
	// The server serves at most 200 chunks a page.
	const count = Math.min(tail ?? limit ?? 100, 200);
	const json = Boolean(flags.json || flags.jsonl);
	const quiet = Boolean(flags.quiet);
	const out = (lines: string[]) => {
		if (!quiet && lines.length > 0)
			process.stdout.write(`${lines.join("\n")}\n`);
	};
	const say = (text: string) => {
		if (!quiet) process.stderr.write(`${text}\n`);
	};
	try {
		if (query) {
			const page = await agent.readCloudTaskLog(id, {
				q: query,
				limit: Math.min(limit ?? tail ?? 200, 200),
				stream,
			});
			if (!("matches" in page))
				throw new Error("unexpected answer from the server");
			if (json) {
				write(page, flags);
				return ExitCode.success;
			}
			if (page.matches.length === 0) say(`Nothing matches "${query}".`);
			out(formatMatches(page.matches));
			if (page.truncated) say("More lines match; narrow the search.");
			return ExitCode.success;
		}
		const first = await agent.readCloudTaskLog(id, {
			tail: true,
			limit: count,
			stream,
		});
		if (!("chunks" in first))
			throw new Error("unexpected answer from the server");
		const emit = (chunks: typeof first.chunks) => {
			if (json) {
				for (const chunk of chunks) writeEnvelope(chunk, flags, "event");
			} else out(formatChunks(chunks));
		};
		if (!following) {
			if (json) write(first, flags);
			else {
				if (first.truncated)
					say("(The start of this log was dropped to keep the newest part.)");
				emit(first.chunks);
			}
			if (first.chunks.length === 0) {
				say(
					`No ${stream === "pod" ? "pod output" : "activity log"} was kept for this task: it may predate logs, have expired, or have printed nothing yet.`,
				);
				return ExitCode.failure;
			}
			return ExitCode.success;
		}
		emit(first.chunks);
		let next = first.next;
		while (!signal.aborted) {
			// Whether it has ended is read before the last look at the log, so what
			// it wrote at the very end is not missed.
			const ended = !isLiveStatus((await agent.getCloudTask(id)).run.status);
			for (;;) {
				const more = await agent.readCloudTaskLog(id, {
					after: next,
					limit: 200,
					stream,
				});
				if (!("chunks" in more)) break;
				emit(more.chunks);
				next = more.next;
				if (more.chunks.length < 200) break;
			}
			if (ended) return ExitCode.success;
			await sleepUntil(logPollMs(context.env), signal);
		}
		return ExitCode.success;
	} catch (error) {
		// The server says "not found" for a task that is not the person's too.
		if (error instanceof HitchQuillApiError && error.status === 404) {
			say(
				"No such cloud task, or its log was not kept. Check the id with: hqai cloud list",
			);
			return ExitCode.failure;
		}
		throw error;
	}
}

/** What a running task is doing now, from the newest part of its activity log.
 * Never throws: the status command works without it. */
async function cloudNow(
	agent: HitchQuillAgent,
	id: string,
): Promise<ReturnType<typeof nowSummary>> {
	try {
		const page = await agent.readCloudTaskLog(id, {
			tail: true,
			limit: 40,
			stream: "activity",
		});
		return "chunks" in page ? nowSummary(page.chunks) : undefined;
	} catch {
		return undefined;
	}
}

async function cloudCommand(
	args: string[],
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const baseUrl = required(
		context.env.HITCHQUILL_API_URL,
		"HITCHQUILL_API_URL",
	);
	assertSecureApiUrl(baseUrl);
	const agent = HitchQuillAgent.create({
		baseUrl,
		token: required(context.env.HITCHQUILL_API_TOKEN, "HITCHQUILL_API_TOKEN"),
	});
	const action = args[0] ?? "list";
	const follow = async (id: string, from = 0): Promise<number> => {
		let last: number = ExitCode.success;
		let lastSubAgents = "";
		for await (const event of agent.followCloudTask(id, {
			cursor: from,
			signal,
		})) {
			if (context.flags.json || context.flags.jsonl)
				writeEnvelope(event, context.flags, "event");
			else {
				const line = describeEvent(event);
				if (line) process.stdout.write(`${line}\n`);
				// Sub-agents: said when their counts change, and what it means when
				// some are waiting for an approval nothing has answered.
				const counts = subAgentCountsOf(event.payload);
				const sub = subAgentLine(counts);
				if (sub && sub !== lastSubAgents) {
					lastSubAgents = sub;
					process.stdout.write(`  Sub-agents: ${sub}\n`);
					const note = subAgentWaitingNote(counts);
					if (note) process.stdout.write(`  ${note}\n`);
				}
			}
			const type = event.type.replace(/^agent-run\./, "");
			if (type === "failed") last = ExitCode.failure;
			if (type === "cancelled") last = ExitCode.cancelled;
		}
		return last;
	};
	if (action === "list") {
		write(
			{
				tasks: await agent.listCloudTasks({
					...(typeof context.flags.chat === "string"
						? { chatId: context.flags.chat }
						: {}),
				}),
			},
			context.flags,
		);
		return ExitCode.success;
	}
	if (action === "status") {
		const id = required(args[1], "task id");
		const task = await agent.getCloudTask(id);
		const counts = subAgentCountsOf(task.run);
		const now = isLiveStatus(task.run.status)
			? await cloudNow(agent, id)
			: undefined;
		if (context.flags.json || context.flags.jsonl)
			write(
				{
					...task,
					...(counts
						? { subAgents: { ...counts, summary: subAgentLine(counts) } }
						: {}),
					...(now ? { now: now.now, lastSaid: now.lastSaid } : {}),
				},
				context.flags,
			);
		else {
			write(task, context.flags);
			// Beside the record, not in it: standard output stays valid JSON.
			if (!context.flags.quiet) {
				if (counts) {
					process.stderr.write(`Sub-agents: ${subAgentLine(counts)}\n`);
					const note = subAgentWaitingNote(counts);
					if (note) process.stderr.write(`${note}\n`);
				}
				if (now) {
					process.stderr.write(`Now: ${now.now}\n`);
					if (now.lastSaid)
						process.stderr.write(`Last said: "${now.lastSaid}"\n`);
				}
			}
		}
		return ExitCode.success;
	}
	if (action === "cancel") {
		await agent.cancelCloudTask(required(args[1], "task id"));
		write({ cancelled: true, taskId: args[1] }, context.flags);
		return ExitCode.success;
	}
	if (action === "profiles") {
		write(await agent.listCloudProfiles(), context.flags);
		return ExitCode.success;
	}
	if (action === "follow") return follow(required(args[1], "task id"));
	if (action === "logs") return cloudLogs(agent, args, context, signal);
	if (action === "shell")
		return cloudShell(agent, required(args[1], "task id"));
	if (action !== "run")
		throw new UsageError(
			"cloud action must be run, list, status, cancel, follow, logs, shell or profiles",
		);

	const objective = await promptInput(args.slice(1), context);
	let repository =
		typeof context.flags.repository === "string"
			? context.flags.repository
			: undefined;
	let snapshotFrom: string | undefined;
	let baseRef =
		typeof context.flags["base-ref"] === "string"
			? context.flags["base-ref"]
			: undefined;
	if (!repository) {
		// TODO: repo-less cloud tasks: see CLOUD_NEEDS_PROJECT.
		const local = await inspectLocalRepository(context.workspace).catch(() => {
			throw new UsageError(CLOUD_NEEDS_PROJECT);
		});
		// By default what is here is pushed to a branch of its own and the task
		// starts from that (see pushSnapshot), so unpushed commits and
		// uncommitted changes are included. --no-snapshot, or naming a
		// --base-ref, starts from what the remote already has.
		snapshotFrom =
			context.flags["no-snapshot"] || baseRef !== undefined
				? undefined
				: context.workspace;
		// A named --base-ref says exactly what to start from: nothing here is
		// relevant to it.
		if (!snapshotFrom && baseRef === undefined) {
			if (!local.pushed)
				throw new UsageError(
					"the current commit has not been pushed, so the cloud cannot fetch it. Push it first, or leave out --no-snapshot and HitchQuill will push a snapshot for you.",
				);
			if (local.dirty && !context.flags["ignore-local-changes"])
				throw new UsageError(
					"there are uncommitted changes, which the cloud task will not see. Commit and push them, or pass --ignore-local-changes to start from the last pushed state anyway.",
				);
		}
		repository = local.repository;
		baseRef ??= local.baseRef;
	} else repository = httpsRepositoryUrl(repository);
	const host = new URL(repository).hostname;
	let gitCredential = await readGlabCredential(host, { env: context.env });
	if (
		!gitCredential &&
		(await offer(
			`The cloud task pushes as you, so it needs your GitLab sign-in for ${host}. Sign in now?`,
		)) &&
		(await runShown(
			"glab",
			["auth", "login", "--hostname", host],
			context.workspace,
		)) === 0
	)
		gitCredential = await readGlabCredential(host, { env: context.env });
	if (!gitCredential)
		throw new UsageError(
			`no GitLab token found for ${host}; run glab auth login --hostname ${host}`,
		);
	let profile =
		typeof context.flags.profile === "string"
			? context.flags.profile
			: undefined;
	const available = await agent.listCloudProfiles();
	// Send the package-feed logins this computer already has for local builds,
	// but only the ones the deployment accepts, and say which.
	const forwarded = pickEnvironment(available.forwardedEnv, context.env);
	if (Object.keys(forwarded).length > 0)
		process.stderr.write(
			`sending ${Object.keys(forwarded).join(", ")} to the task (values are not shown)\n`,
		);
	if (!profile && available.profiles.some((p) => p.name !== "default")) {
		const needs = await toolchainHint(context.workspace);
		const other = available.profiles.find((p) => p.name !== "default")?.name;
		if (
			needs &&
			other &&
			(await offer(
				`This looks like a ${needs} repository, and the default pod has only git and Node. Run it in the ${other} pod?`,
			))
		)
			profile = other;
		else if (needs)
			process.stderr.write(
				`this looks like a ${needs} repository; the default pod has only git and Node. Try --profile ${other} (hqai cloud profiles lists them)\n`,
			);
	}
	const author = await readGitAuthor(context.workspace);
	// The person's MCP servers that can work from a pod go with the task. The
	// CLI reads the same config files the editor does, but not the tokens the
	// editor saved for them, so a server that needs one is sent without it.
	const mcp = context.flags["no-mcp"]
		? { servers: [], skipped: [] }
		: await chooseCloudMcpServers(
				await readMcpConfigFiles(context.workspace, context.env),
				{ trusted: true, saved: async () => undefined },
			);
	const mcpNote = describeCloudMcp(mcp);
	if (mcpNote) process.stderr.write(`${mcpNote}\n`);
	// The person's HitchQuill memory goes with the task, so its agent follows the
	// same preferences, branch names included. --no-memory sends none.
	const memory = context.flags["no-memory"]
		? undefined
		: await readUserMemory(
				(context.env.HITCHQUILL_STATE_HOME ?? context.env.HOME)
					? {
							path: join(
								context.env.HITCHQUILL_STATE_HOME ?? String(context.env.HOME),
								".hitchquill",
								"MEMORY.md",
							),
						}
					: {},
			);
	if (memory)
		process.stderr.write(
			`sending your HitchQuill memory with the task${memoryMentionsBranches(memory) ? " (it may name its branch by it; hqai cloud status shows the name)" : ""}\n`,
		);
	// The task's own Databricks sign-in, made in the browser now: a sign-in of
	// its own, so renewing it in the pod never signs anything here out. Only at
	// a terminal, where someone can finish it; a deployment with a model proxy
	// needs none.
	const databricksHost =
		(typeof context.flags["databricks-host"] === "string"
			? context.flags["databricks-host"]
			: undefined) ?? context.env.DATABRICKS_HOST;
	let modelCredential:
		| Awaited<ReturnType<typeof signInToDatabricks>>
		| undefined;
	if (databricksHost && process.stdin.isTTY && process.stderr.isTTY) {
		process.stderr.write(
			"Opening your browser to give the task its own Databricks sign-in…\n",
		);
		modelCredential = await signInToDatabricks({
			workspaceUrl: databricksHost.startsWith("https://")
				? databricksHost
				: `https://${databricksHost}`,
			openBrowser: (url) => {
				process.stderr.write(`If it does not open, go to:\n  ${url}\n`);
				return openInBrowser(url);
			},
		});
	}
	// Last, once the task can really start, so a missing sign-in leaves no
	// branch behind: push what is here for the task to start from.
	if (snapshotFrom) {
		const snapshot = await pushSnapshot(snapshotFrom);
		baseRef = snapshot.commit;
		if (snapshot.branch)
			process.stderr.write(
				`pushed a snapshot of your work to ${snapshot.branch}${snapshot.included ? ` (${snapshot.included} uncommitted file${snapshot.included === 1 ? "" : "s"} included)` : ""}\n${
					snapshot.leftOut.length
						? `left out (look like secrets, or are very large): ${snapshot.leftOut.join(", ")}\n`
						: ""
				}`,
			);
	}
	const spendBudgetUsd = numericFlag(context.flags.budget);
	if (
		spendBudgetUsd !== undefined &&
		!(spendBudgetUsd > 0 && spendBudgetUsd <= MAX_CLOUD_BUDGET_USD)
	)
		throw new UsageError(
			`--budget is a dollar amount up to $${MAX_CLOUD_BUDGET_USD}, like --budget 20`,
		);
	const result = await agent.startCloudTask({
		...(author ? { author } : {}),
		...(mcp.servers.length > 0 ? { mcpServers: mcp.servers } : {}),
		...(memory ? { memory } : {}),
		...(modelCredential
			? {
					modelCredential: {
						provider: "databricks" as const,
						workspaceUrl: modelCredential.workspaceUrl,
						refreshToken: modelCredential.refreshToken,
						clientId: modelCredential.clientId,
					},
				}
			: {}),
		...(profile ? { profile } : {}),
		...(Object.keys(forwarded).length > 0 ? { forwardedEnv: forwarded } : {}),
		repository,
		...(baseRef ? { baseRef } : {}),
		objective,
		gitCredential,
		...(typeof context.flags.model === "string"
			? { modelId: context.flags.model }
			: {}),
		...(typeof context.flags.chat === "string"
			? { chatId: context.flags.chat }
			: {}),
		...(context.flags["read-only"]
			? { permissionMode: "read-only" as const }
			: {}),
		...(numericFlag(context.flags["token-budget"])
			? { tokenBudget: numericFlag(context.flags["token-budget"]) }
			: {}),
		...(spendBudgetUsd ? { spendBudgetUsd } : {}),
	});
	for (const warning of result.warnings)
		process.stderr.write(`warning: ${warning}\n`);
	write(
		{
			taskId: result.run.id,
			...(result.jobName ? { pod: result.jobName } : {}),
			branch: `hitchquill/${result.run.id}`,
			status: result.run.status,
		},
		context.flags,
	);
	return context.flags.follow ? follow(result.run.id) : ExitCode.success;
}

async function remoteBudget(
	args: string[],
	context: CliContext,
	signal: AbortSignal,
): Promise<number> {
	const baseUrl = required(
		context.env.HITCHQUILL_API_URL,
		"HITCHQUILL_API_URL",
	);
	assertSecureApiUrl(baseUrl);
	const token = required(
		context.env.HITCHQUILL_API_TOKEN,
		"HITCHQUILL_API_TOKEN",
	);
	const action = args[0] ?? "list";
	const headers: Record<string, string> = {
		authorization: `Bearer ${token}`,
	};
	let response: Response;
	if (action === "status" || action === "list") {
		response = await fetch(
			`${baseUrl.replace(/\/+$/, "")}/v1/budget-bumps/mine`,
			{
				headers,
				signal,
			},
		);
	} else if (action === "request") {
		headers["content-type"] = "application/json";
		const amount = required(
			String(context.flags["amount-micros"] ?? ""),
			"--amount-micros",
		);
		const scopeType = String(context.flags["scope-type"] ?? "user");
		const scopeId = required(
			String(context.flags["scope-id"] ?? ""),
			"--scope-id",
		);
		const reason = required(
			String(context.flags.reason ?? args.slice(1).join(" ")),
			"--reason",
		);
		response = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/budget-bumps`, {
			method: "POST",
			headers,
			signal,
			body: JSON.stringify({
				idempotencyKey: String(
					context.flags["idempotency-key"] ?? randomUUID(),
				),
				scopeType,
				scopeId,
				amountMicros: amount,
				periodType: String(context.flags.period ?? "monthly"),
				reason,
				permanent: Boolean(context.flags.permanent),
			}),
		});
	} else {
		throw new UsageError("budget action must be list, status, or request");
	}
	const body = (await response.json()) as unknown;
	if (!response.ok) throw new RpcError(response.status, JSON.stringify(body));
	write(body, context.flags);
	return ExitCode.success;
}

/** What the usage, auto, effort, support and feedback commands (src/commands) need. */
function extraCommandHost(
	context: CliContext,
	signal: AbortSignal,
): import("./commands/index.js").CommandHost {
	return {
		flags: context.flags,
		env: context.env,
		workspace: context.workspace,
		json: context.json || context.jsonl,
		signal,
		print: (data, text) =>
			write(context.json || context.jsonl ? data : text, context.flags),
		usageError: (message) => new UsageError(message),
		withClient: async (fn) => {
			const client = createLocalClient(context);
			try {
				await client.initialize({
					protocolVersion: "0.1",
					clientInfo: { name: "hitchquill-cli", version: CLI_VERSION },
					capabilities: {
						jsonl: context.jsonl || context.json,
						interactiveApprovals: false,
						transcriptUpload: false,
						traceId: String(context.flags["trace-id"] ?? randomUUID()),
					},
				});
				return await fn(client);
			} finally {
				await client.stop();
			}
		},
	};
}

/**
 * The daemon runs local-only (no publishing, nothing sent to a server) unless
 * a HitchQuill server is known: HITCHQUILL_ARTIFACT_SERVER_URL or HITCHQUILL_API_URL, or
 * one an organisation's build baked in.
 */
export function localOnlyFlag(
	env: NodeJS.ProcessEnv,
	buildServerUrl: string | undefined = process.env.HITCHQUILL_BUILD_SERVER_URL,
): { HITCHQUILL_LOCAL_ONLY?: string } {
	if (env.HITCHQUILL_LOCAL_ONLY !== undefined) return {};
	const known =
		env.HITCHQUILL_ARTIFACT_SERVER_URL?.trim() ||
		env.HITCHQUILL_API_URL?.trim() ||
		buildServerUrl?.trim();
	return known ? {} : { HITCHQUILL_LOCAL_ONLY: "1" };
}

function createLocalClient(context: CliContext): HitchQuillClient {
	const configured = context.env.HITCHQUILL_DAEMON_COMMAND;
	const daemonEntry = fileURLToPath(
		new URL("./hitchquill-agent.js", import.meta.url),
	);
	if (!configured && context.env.HITCHQUILL_DAEMON_PERSISTENT !== "false") {
		return new HitchQuillClient(
			supervisedTransport({
				workspace: context.workspace,
				daemonEntry,
				env: {
					...context.env,
					...localOnlyFlag(context.env),
					HITCHQUILL_COMMAND_POLICY:
						context.env.HITCHQUILL_COMMAND_POLICY === "sandbox"
							? "sandbox"
							: "always-ask",
				},
				onLog: (message) => debug(context, message),
			}),
		);
	}
	const command = configured ?? process.execPath;
	const args = configured
		? splitCommandArgs(context.env.HITCHQUILL_DAEMON_ARGS)
		: [daemonEntry, ...splitCommandArgs(context.env.HITCHQUILL_DAEMON_ARGS)];
	const transport = new StdioDaemonTransport({
		command,
		args,
		cwd: context.workspace,
		env: {
			...context.env,
			...localOnlyFlag(context.env),
			HITCHQUILL_COMMAND_POLICY:
				context.env.HITCHQUILL_COMMAND_POLICY === "sandbox"
					? "sandbox"
					: "always-ask",
		},
		onStderr: (data) => debug(context, `daemon: ${data.trimEnd()}`),
	});
	if (context.flags.verbose) {
		// Messages carry provider profiles (tokens, client secrets): never
		// print those.
		transport.onMessage((message) =>
			debug(context, `rpc: ${JSON.stringify(redactForLog(message))}`),
		);
	}
	return new HitchQuillClient(transport);
}

function providerProfile(env: NodeJS.ProcessEnv): ProviderProfile {
	if (env.HITCHQUILL_PROVIDER === "databricks") {
		const workspaceUrl = env.DATABRICKS_HOST;
		if (!workspaceUrl) {
			throw new UsageError(
				"DATABRICKS_HOST is required for the Databricks provider",
			);
		}
		const auth = env.DATABRICKS_TOKEN
			? ({ type: "databricks-pat", token: env.DATABRICKS_TOKEN } as const)
			: env.DATABRICKS_CLIENT_ID && env.DATABRICKS_CLIENT_SECRET
				? ({
						type: "databricks-oauth-m2m",
						clientId: env.DATABRICKS_CLIENT_ID,
						clientSecret: env.DATABRICKS_CLIENT_SECRET,
						scope: env.DATABRICKS_OAUTH_SCOPE ?? "all-apis",
					} as const)
				: env.DATABRICKS_CONFIG_PROFILE
					? ({
							type: "databricks-cli",
							profile: env.DATABRICKS_CONFIG_PROFILE,
						} as const)
					: undefined;
		if (!auth) {
			throw new UsageError(
				"Set DATABRICKS_CONFIG_PROFILE, DATABRICKS_TOKEN, or DATABRICKS_CLIENT_ID and DATABRICKS_CLIENT_SECRET",
			);
		}
		return {
			kind: "databricks",
			id: env.HITCHQUILL_PROVIDER_PROFILE ?? "cli-databricks",
			workspaceUrl,
			apiMode:
				env.DATABRICKS_API_MODE === "unity-ai-gateway"
					? "unity-ai-gateway"
					: "serving-endpoints",
			endpointNamePrefix:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX === undefined
					? "databricks-"
					: env.HITCHQUILL_DATABRICKS_ENDPOINT_PREFIX || undefined,
			endpointTask:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_TASK === undefined
					? "llm/v1/chat"
					: env.HITCHQUILL_DATABRICKS_ENDPOINT_TASK || undefined,
			endpointTagKey: env.HITCHQUILL_DATABRICKS_ENDPOINT_TAG_KEY || undefined,
			endpointTagValue:
				env.HITCHQUILL_DATABRICKS_ENDPOINT_TAG_VALUE || undefined,
			onlyReadyEndpoints:
				env.HITCHQUILL_DATABRICKS_ONLY_READY_ENDPOINTS !== "false",
			defaultModel: env.HITCHQUILL_MODEL,
			reasoningEffortModels: [],
			auth,
		};
	}
	const baseUrl = env.HITCHQUILL_OPENAI_BASE_URL ?? "http://127.0.0.1:11434/v1";
	return {
		kind: "local",
		id: env.HITCHQUILL_PROVIDER_PROFILE ?? "cli-local",
		server: "openai-compatible",
		baseUrl,
		defaultModel: env.HITCHQUILL_MODEL,
		manualContextWindow: env.HITCHQUILL_MODEL_CONTEXT_WINDOW
			? Number(env.HITCHQUILL_MODEL_CONTEXT_WINDOW)
			: undefined,
		manualOutputLimit: env.HITCHQUILL_MODEL_OUTPUT_LIMIT
			? Number(env.HITCHQUILL_MODEL_OUTPUT_LIMIT)
			: undefined,
		allowExternal:
			!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/.test(baseUrl),
		auth: env.HITCHQUILL_OPENAI_API_KEY
			? {
					type: "api-key",
					apiKey: env.HITCHQUILL_OPENAI_API_KEY,
					header: "Authorization",
					scheme: "Bearer",
				}
			: { type: "none" },
	};
}

function renderEvent(event: AgentEvent, context: CliContext): void {
	if (context.json || context.jsonl) {
		writeEnvelope(event, context.flags, "event");
		return;
	}
	if (event.type === "text") process.stdout.write(event.text);
	else if (event.type === "error") process.stderr.write(`${event.message}\n`);
	else if (!context.quiet && event.type !== "done")
		process.stderr.write(`[${event.type}]\n`);
}

function write(value: unknown, flags: Flags): void {
	if (flags.quiet) return;
	if (flags.json || flags.jsonl) writeEnvelope(value, flags, "result");
	else if (typeof value === "string") process.stdout.write(`${value}\n`);
	else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeEnvelope(
	value: unknown,
	flags: Flags,
	kind: "result" | "event" | "error",
	stream: NodeJS.WritableStream = process.stdout,
): void {
	if (flags["schema-version"] === "0" || flags["legacy-json"]) {
		stream.write(`${JSON.stringify(value)}\n`);
		return;
	}
	if (
		flags.json &&
		!flags.jsonl &&
		stream === process.stdout &&
		kind !== "error"
	) {
		jsonRecords.push({ kind, data: value });
		return;
	}
	stream.write(
		`${JSON.stringify({
			schemaVersion: "1.0",
			kind,
			sequence: outputSequence++,
			data: value,
		})}\n`,
	);
}

function flushJson(flags: Flags): void {
	if (
		!flags.json ||
		flags.jsonl ||
		flags["schema-version"] === "0" ||
		flags["legacy-json"] ||
		jsonRecords.length === 0
	) {
		return;
	}
	const records = jsonRecords;
	jsonRecords = [];
	process.stdout.write(
		`${JSON.stringify({
			schemaVersion: "1.0",
			kind: "result",
			sequence: outputSequence++,
			data: { records },
		})}\n`,
	);
}

function writeError(
	error: unknown,
	context: CliContext,
	exitCode: number,
): void {
	const message = error instanceof Error ? error.message : String(error);
	if (context.json || context.jsonl)
		writeEnvelope(
			{ error: { message, exitCode } },
			context.flags,
			"error",
			process.stderr,
		);
	else process.stderr.write(`hqai: ${message}\n`);
}

function parseArguments(argv: string[]): {
	command?: string;
	positionals: string[];
	flags: Flags;
} {
	const flags: Flags = {};
	const positionals: string[] = [];
	let command: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		// Short options only before the command: after it, "-r" may belong to
		// the program `hqai run` starts.
		const item =
			(!command && SHORT_FLAGS[argv[index] as string]) ||
			(argv[index] as string);
		if (item === "--") {
			positionals.push(...argv.slice(index + 1));
			break;
		}
		if (item.startsWith("--")) {
			const [rawName, inline] = item.slice(2).split("=", 2);
			if (!rawName) throw new UsageError("empty option name");
			const name = rawName === "no-color" ? "color" : rawName;
			const next = argv[index + 1];
			let value: string | boolean;
			if (inline !== undefined) value = inline;
			else if (next && !next.startsWith("-")) {
				index += 1;
				value = next;
			} else value = rawName !== "no-color";
			if (flags[name] === undefined) flags[name] = value;
			else flags[name] = [...values(flags[name]), String(value)];
		} else if (!command) command = item;
		else positionals.push(item);
	}
	return { command, positionals, flags };
}

function values(value: Flags[string] | undefined): string[] {
	if (Array.isArray(value)) return value;
	if (typeof value === "string") return [value];
	return [];
}

function numericFlag(value: Flags[string] | undefined): number | undefined {
	if (typeof value !== "string") return undefined;
	const parsed = Number(value);
	if (!Number.isFinite(parsed))
		throw new UsageError(`invalid numeric value: ${value}`);
	return parsed;
}

function contextLimitsFromFlags(flags: Flags): ContextLimits | undefined {
	const limits: ContextLimits = {
		maxInputTokens: numericFlag(flags["input-budget"]),
		reservedOutputTokens: numericFlag(flags["output-reserve"]),
		compactionThresholdPercent: numericFlag(flags.threshold),
		targetPostCompactionTokens: numericFlag(flags.target),
		minRecentTurns: numericFlag(flags["retained-turns"]),
		totalAttachmentTokens: numericFlag(flags["attachment-budget"]),
		perAttachmentTokens: numericFlag(flags["per-attachment-budget"]),
		strategy:
			typeof flags.compaction === "string"
				? (flags.compaction as ContextLimits["strategy"])
				: undefined,
		allowProviderSummaries:
			flags["provider-summaries"] === undefined
				? undefined
				: flags["provider-summaries"] === true ||
					flags["provider-summaries"] === "true",
	};
	return Object.values(limits).some((value) => value !== undefined)
		? limits
		: undefined;
}

async function promptInput(
	args: string[],
	context: CliContext,
): Promise<string> {
	const direct = args.join(" ").trim();
	if (direct) return direct;
	if (!process.stdin.isTTY) {
		let value = "";
		for await (const chunk of process.stdin) value += chunk.toString();
		return required(value.trim(), "prompt on stdin");
	}
	if (context.json || context.jsonl)
		throw new UsageError("prompt is required in noninteractive JSON mode");
	const input = createInterface({
		input: process.stdin,
		output: process.stderr,
	});
	try {
		return required((await input.question("Prompt: ")).trim(), "prompt");
	} finally {
		input.close();
	}
}

function required(value: string | undefined, label: string): string {
	if (!value) throw new UsageError(`${label} is required`);
	return value;
}

function exitCodeFor(error: unknown, signal: AbortSignal): number {
	if (signal.aborted) return ExitCode.cancelled;
	if (error instanceof UsageError) return ExitCode.usage;
	if (/timed out|timeout/i.test(String(error))) return ExitCode.timeout;
	if (
		error instanceof RpcError &&
		/denied|approval|policy|sandbox|not allowed/i.test(error.message)
	)
		return ExitCode.policyDenied;
	if (/ENOENT|unavailable|ECONNREFUSED/i.test(String(error)))
		return ExitCode.unavailable;
	return ExitCode.failure;
}

function splitCommandArgs(value: string | undefined): string[] {
	if (!value?.trim()) return [];
	return value.trim().split(/\s+/);
}

async function collectAttachments(
	prompt: string,
	explicitPaths: string[],
	workspace: string,
): Promise<Array<{ path: string; content: string; reason: string }>> {
	const mentioned = [...prompt.matchAll(/(?:^|\s)@([^\s]+)/g)].map((match) =>
		(match[1] ?? "").replace(/[),.;:]+$/, ""),
	);
	const requested = [
		...new Set([...explicitPaths, ...mentioned].filter(Boolean)),
	];
	if (requested.length === 0) return [];
	const root = await realpath(workspace);
	const attachments = [];
	let totalBytes = 0;
	for (const requestedPath of requested) {
		const candidate = resolve(root, requestedPath);
		const actual = await realpath(candidate);
		if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
			throw new UsageError(`attachment escapes workspace: ${requestedPath}`);
		}
		const info = await stat(actual);
		if (!info.isFile())
			throw new UsageError(`attachment is not a file: ${requestedPath}`);
		if (info.size > 1_000_000)
			throw new UsageError(`attachment exceeds 1 MB: ${requestedPath}`);
		totalBytes += info.size;
		if (totalBytes > 4_000_000)
			throw new UsageError("attachments exceed the 4 MB total limit");
		attachments.push({
			path: requestedPath,
			content: await readFile(actual, "utf8"),
			reason: mentioned.includes(requestedPath)
				? "cli-mention"
				: "cli-attachment",
		});
	}
	return attachments;
}

async function loadReviewInstructions(workspace: string): Promise<string> {
	const root = await realpath(workspace);
	const sections: string[] = [];
	let remaining = 12_000;
	for (const path of [
		"HITCHQUILL_REVIEW.md",
		".hitchquill/review.md",
		"BUGBOT.md",
	]) {
		try {
			const actual = await realpath(resolve(root, path));
			if (actual !== root && !actual.startsWith(`${root}${sep}`)) continue;
			const info = await stat(actual);
			if (!info.isFile()) continue;
			const content = (await readFile(actual, "utf8")).slice(0, remaining);
			if (!content) continue;
			sections.push(`### ${path}\n${content}`);
			remaining -= content.length;
			if (remaining <= 0) break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sections.join("\n\n");
}

/** Every command, for shell completion. Keep it in step with helpText(). */
export const COMMANDS = [
	// Chats
	"chat",
	"tui",
	"ask",
	"plan",
	"agent",
	"debug",
	"run",
	"steer",
	"interrupt",
	"emergency-stop",
	"resume",
	"follow",
	"rewind",
	"sessions",
	"memory",
	// Work
	"review",
	"verify",
	"git",
	"terminal",
	"agents",
	"orchestrate",
	"auto",
	"schedule",
	"artifacts",
	"canvas",
	"cloud",
	// Setup
	"harnesses",
	"models",
	"providers",
	"effort",
	"skills",
	"connectors",
	"mcp",
	"context",
	"config",
	"doctor",
	"update",
	"install-command",
	// Money
	"budget",
	"usage",
	// Help
	"support",
	"feedback",
	"completion",
	"version",
	"help",
] as const;

/** The command and its other names; completion covers each. */
const COMMAND_NAMES = ["hqai", "hitchquill", "hitchq", "hquill"] as const;

function completionScript(shell: string): string {
	const commands = COMMANDS.join(" ");
	const names = COMMAND_NAMES.join(" ");
	if (shell === "fish")
		return COMMAND_NAMES.map(
			(name) => `complete -c ${name} -f -a '${commands}'\n`,
		).join("");
	if (shell === "zsh")
		return `#compdef ${names}\n_arguments '1:command:(${commands})'\n`;
	if (shell === "powershell")
		return `Register-ArgumentCompleter -CommandName ${COMMAND_NAMES.join(",")} -ScriptBlock { '${commands}'.Split(' ') | ForEach-Object { [CompletionResult]::new($_,$_,0,$_) } }\n`;
	return `complete -W "${commands}" ${names}\n`;
}

function helpText(): string {
	return `Usage: hitchquill [command] [options]

Chats
  (no command)               in a terminal, opens the full-screen chat like \`chat\`;
                             without a terminal (pipes, scripts), --json or --help, prints this help
  chat | tui                 persistent full-screen session (screen-reader flat mode)
  ask | plan | agent | debug | run   one prompt in that mode
  steer | interrupt | emergency-stop | resume | follow   control a running chat
                             a new chat gets a worktree of its own; --here works in this folder
  chat commands: /changes /undo /worktree /bg /image /open /cloud /schedule /usage /model
                 /rename /search /rewind [N [--code]] /fork /compact /mode /perm /attach FILE /skill NAME
  sessions list|search|open|fork|rewind|compact|delete|export
  memory list|add TEXT [--project]|rm ID   what HitchQuill remembers about you and the project

Work
  review [--mode quick|deep|security] [--scope branch|staged|uncommitted]
  review --fix FINDING --session ID --run ID
  verify [--base REF] [--run] [--check ID]
  git status|create-branch|switch-branch|worktree|commit|push [--confirm]
  terminal create|list|attach|snapshot|write|restart|close
  agents list|attach|cancel
  orchestrate "<objective>"|--plan-file FILE; orchestrate attach|status ID; orchestrate list   multi-step plans (--help for options)
  auto show | edit [--set CATEGORY=family:weight,...] [--strategy weighted|economy] [--on|--off] [--reset]
  schedule list|add|edit|run|pause|resume|logs|rm   tasks that start on a schedule
  artifacts list|open|publish   what chats made (decks, docs, canvases, pages)
  canvas run NAME | list     show a canvas in your browser, sandboxed
  cloud run|list|status|follow|cancel|shell|logs|profiles   tasks on the server

Setup
  harnesses list|capabilities|inspect|test|conformance|select|import|install|update|remove
  models | providers         choose the model; effort sets how hard it thinks
  skills list|enable|disable NAME [--trust]; connectors list|enable|disable|sign-in [NAME]; mcp
  effort [none|low|medium|high|xhigh|max|default]   default reasoning effort; --effort LEVEL for one run
  context; config; doctor
  update                     says which hitchquill this is; the one bundled with an app
                             updates with the app (exits 4: nothing is updated here)
  install-command            puts hqai on the PATH (~/.local/bin), running the HitchQuill
                             app's copy first, then HitchQuill Code's

Money
  budget list; budget request --amount-micros N --scope-type user --scope-id ID --reason TEXT
  usage [--month|--day|--days N] [--by model|day|chat|repo]   your spend (the app's record, every repo), usage limit
  usage --check [--full]     check the dashboard against this computer

Help
  support [--chat ID] [--no-copy]   print and copy the support report (never message text or titles)
  feedback "message" [--attach FILE ...] [--chat ID] [--dry-run]; feedback list
  completion <shell>         shell completion (bash, zsh, fish, powershell)
  version; help

Output
  Global options: --workspace PATH --model ID --profile ID --session ID
    --json --jsonl --timeout MS --quiet --no-color --screen-reader
    --reduced-motion --trace-id ID

Schedules take --cron as a cron line ("30 9 * * 1-5") or words ("weekdays at 9:30",
"every 2 hours"), --tz ZONE, --trusted for tasks that may edit and run commands,
and --cloud for tasks that run on the server while your computer is off. edit takes
--prompt, --name, --cron, --permissions, --model, --effort, --folder, --no-project.
run of a trusted task with no sandbox here needs --unrestricted after the name.
Publishing asks first (--yes skips the question); a canvas never gets the network.

Prompts may be arguments or stdin. --json emits one versioned final document;
--jsonl emits versioned ordered envelopes. --schema-version 0 preserves v0 output.
Noninteractive approvals fail closed. HITCHQUILL_DAEMON_COMMAND selects the local daemon;
Git mutations first print an immutable proposal and require --confirm to execute.
HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN select authenticated remote Agent/Run mode.
HitchQuill never uploads local transcripts.

Cloud tasks run in Kubernetes while your computer is off, using your own GitLab
token from glab. They need HITCHQUILL_API_URL and HITCHQUILL_API_TOKEN:
  hqai cloud run "<objective>" [--chat ID] [--follow] [--read-only] [--token-budget N] [--budget USD] [--databricks-host URL] [--no-snapshot] [--no-mcp] [--no-memory]
  hqai cloud list [--chat ID] | status ID | follow ID | cancel ID | shell ID | profiles
  hqai cloud logs ID [--pod] [--follow] [--search TEXT] [--tail N] [--limit N]
    what the task did (default) or, with --pod, what its pod printed (as kubectl
    logs shows), kept after the pod is gone; --follow keeps reading until it ends
  status also says what the task is doing now and its sub-agents, on stderr
  --profile NAME picks the pod's tools (default: git and Node only); package
  feed logins already in your environment are sent with the task.
The task starts from your last pushed commit and pushes to hitchquill/<task id>.
`;
}

class UsageError extends Error {}

function assertSecureApiUrl(value: string): void {
	try {
		secureApiUrl(value);
	} catch (error) {
		throw new UsageError((error as Error).message);
	}
}

if (isMainModule()) {
	main().then((code) => {
		process.exitCode = code;
	});
}

function isMainModule(): boolean {
	if (!process.argv[1]) return false;
	try {
		return (
			realpathSync(process.argv[1]) ===
			realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
}
