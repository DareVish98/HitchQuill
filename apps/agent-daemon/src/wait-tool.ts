import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProcessManager } from "@hitchquill/core";
import type { ToolRequest as ProtocolToolRequest } from "@hitchquill/protocol";

/**
 * `wait_for`: wait inside the daemon for a condition instead of letting the
 * model poll. A `sleep 60 && glab ci status` loop costs one model call per
 * poll, each re-sending the whole conversation; a wait costs one call total.
 * Polls run here with no model involvement, and the model gets back one
 * compact result: the outcome, the state transitions seen, and the last
 * output.
 */

export type WaitForRequest = Extract<ProtocolToolRequest, { tool: "waitFor" }>;

export type WaitOutcome =
	| "succeeded"
	| "failed"
	| "changed"
	| "stable"
	| "timed_out";

export type WaitResult = {
	outcome: WaitOutcome;
	polls: number;
	elapsedMs: number;
	transitions: Array<{ atSeconds: number; summary: string }>;
	lastOutput: string;
};

export type CommandPoll = {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
};

export type WaitDeps = {
	runCommand(
		command: string,
		args: string[],
		cwd: string | undefined,
		timeoutMs: number,
		/** How much output to keep. A poll keeps 64 KB; a GitLab job list for
		 * a big pipeline is several times that and is useless cut in half. */
		outputCapBytes?: number,
	): Promise<CommandPoll>;
	statFile(
		path: string,
	): Promise<{ mtimeMs: number; size: number } | undefined>;
	/** The end of a file (its last 64 KB), for a file wait with a pattern. */
	readFile?(path: string): Promise<string | undefined>;
	processStatus(id: string):
		| {
				status: string;
				exitCode?: number | null;
				output?: string;
				/** More of the output (its last 256 KB), for patterns. */
				text?: string;
				command?: string;
		  }
		| undefined;
	/** This chat's background commands still running, so a wait on what one
	 * of them serves (a local server, a file it writes) ends if it dies. */
	backgroundProcessIds?(): string[];
	taskStatus(
		id: string,
	): { status: string; error?: string; result?: string } | undefined;
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	now(): number;
};

export const WAIT_MAX_SECONDS = 3_600;

/** Commands that read a file named in their arguments, and how many
 * non-flag arguments that takes (grep: a pattern and a file). Without the file
 * they read their input, which a poll never has. */
const FILE_READERS = new Map<string, number>([
	["cat", 1],
	["head", 1],
	["tail", 1],
	["wc", 1],
	["grep", 2],
	["egrep", 2],
	["rg", 2],
	["jq", 2],
]);

const CI_STATUS =
	/^(?:gh\s+(?:pr\s+checks|run\s+view|run\s+list)|glab\s+(?:ci\s+(?:status|view|get|list)|mr\s+view))\b/;

/** Pending words in CI status output; when none remain the pipeline settled. */
const CI_PENDING =
	/\b(?:running|pending|created|waiting(?:_for_resource)?|queued|in[_ ]progress|preparing|scheduled|manual\s+pending)\b/i;
/** Output of a command that was invoked wrongly rather than one reporting a
 * status: usage text, rejected flags, a missing binary. A missing file is not
 * here: waiting for a log to appear is a normal wait. */
const BROKEN_COMMAND =
	/^\s*usage:|illegal option|invalid option|unrecognized option|unknown (?:flag|shorthand flag|option)|command not found/im;
/** Failed words in CI status output; `gh pr checks` prints a bare "fail". */
const CI_FAILED =
	/\b(?:fail(?:ed|ure|ing)?|canceled|cancelled|error(?:ed)?)\b/i;

function commandLine(request: WaitForRequest): string {
	return [request.command ?? "", ...request.args].join(" ").trim();
}

export function isCiStatusCommand(request: WaitForRequest): boolean {
	return CI_STATUS.test(commandLine(request));
}

/** A pipeline that already ended badly, as `glab ci status` / `gh run view`
 * print it: jobs still listed as "created" in it will never start. */
const PIPELINE_ENDED_BADLY =
	/\bpipeline\s+(?:state|status)\s*:\s*(failed|canceled|cancelled|skipped)\b/i;

/** GitLab job / pipeline statuses that are still on their way. "manual" is
 * not here: it waits for a person, who may still start it. */
const GITLAB_ACTIVE = new Set([
	"created",
	"waiting_for_resource",
	"preparing",
	"pending",
	"running",
	"scheduled",
]);
const GITLAB_BAD = new Set(["failed", "canceled", "cancelled", "skipped"]);
/** GitHub conclusions that count as passing. */
const GITHUB_GOOD = new Set(["success", "neutral"]);

export type CiApiState = {
	/** Set once the status can no longer change by waiting. */
	done?: "succeeded" | "failed";
	/** Why it failed, in words the person and the model understand. */
	reason?: string;
};

type CiItem = Record<string, unknown>;

function itemName(item: CiItem): string {
	const name = typeof item.name === "string" ? item.name : undefined;
	return name ? `"${name}"` : "it";
}

/** One GitLab job / pipeline or GitHub run / job / check run. */
function ciItemState(item: CiItem): CiApiState | undefined {
	const status =
		typeof item.status === "string" ? item.status.toLowerCase() : undefined;
	if (!status) return undefined;
	if ("conclusion" in item) {
		// GitHub: status queued / in_progress / completed, then a conclusion.
		if (status !== "completed") return {};
		const conclusion = String(item.conclusion ?? "").toLowerCase();
		return GITHUB_GOOD.has(conclusion)
			? { done: "succeeded" }
			: {
					done: "failed",
					reason: `${itemName(item)} ended ${conclusion || "without success"}`,
				};
	}
	if (status === "success") return { done: "succeeded" };
	if (GITLAB_BAD.has(status))
		return {
			done: "failed",
			reason:
				status === "skipped"
					? `${itemName(item)} was skipped, usually because an earlier job in its pipeline failed`
					: item.allow_failure === true && status === "failed"
						? `${itemName(item)} failed but is allowed to fail, so GitLab shows it as a warning and the pipeline goes on without it`
						: `${itemName(item)} ${status}`,
		};
	// A job that has not started, in a pipeline that already failed: the
	// stage it waits for will never come.
	const pipeline = item.pipeline as CiItem | undefined;
	const pipelineStatus =
		typeof pipeline?.status === "string"
			? pipeline.status.toLowerCase()
			: undefined;
	if (status === "created" && pipelineStatus && GITLAB_BAD.has(pipelineStatus))
		return {
			done: "failed",
			reason: `${itemName(item)} can never start: its pipeline already ${pipelineStatus} (an earlier job failed)`,
		};
	if (GITLAB_ACTIVE.has(status) || status === "manual") return {};
	return undefined;
}

/** A list of jobs / runs: settled once none is still on its way; failed if
 * any that must pass did not. */
function ciListState(items: CiItem[]): CiApiState | undefined {
	const states = items.map((item) => ({ item, state: ciItemState(item) }));
	if (!states.length || states.some(({ state }) => !state)) return undefined;
	const active = states.some(({ item, state }) => {
		if (state?.done) return false;
		const status = String(item.status).toLowerCase();
		return status !== "manual";
	});
	if (active) return {};
	const bad = states.find(
		({ item, state }) =>
			state?.done === "failed" &&
			item.allow_failure !== true &&
			String(item.status).toLowerCase() !== "skipped",
	);
	return bad
		? {
				done: "failed",
				reason: `${bad.state?.reason}, and nothing in the list is still running`,
			}
		: { done: "succeeded" };
}

/** What a CI API response (`glab api …/jobs/<id>`, `gh api …/runs/<id>`, a
 * list of jobs, or a bare status from --jq) says about the wait, or
 * undefined when the output is not one. Lets a wait that only looked for
 * success also end when the job failed, was skipped or canceled, or can
 * never start because an earlier job failed. */
export function ciApiState(output: string): CiApiState | undefined {
	const text = output.trim();
	if (/^[a-z_]+$/i.test(text)) {
		const status = text.toLowerCase();
		if (status === "success") return { done: "succeeded" };
		if (GITLAB_BAD.has(status))
			return {
				done: "failed",
				reason:
					status === "skipped"
						? "the job was skipped, usually because an earlier job failed"
						: `it ${status}`,
			};
		if (GITLAB_ACTIVE.has(status) || status === "manual") return {};
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (Array.isArray(value))
		return value.every((item) => item && typeof item === "object")
			? ciListState(value as CiItem[])
			: undefined;
	if (!value || typeof value !== "object") return undefined;
	const object = value as CiItem;
	for (const key of ["jobs", "check_runs", "workflow_runs"])
		if (Array.isArray(object[key]) && !("status" in object))
			return ciListState(object[key] as CiItem[]);
	return ciItemState(object);
}

/** `gh api <path>` / `glab api <path>` as a plain GET: the shared
 * classifier never accepts `api` (it can send any method), but a wait on a
 * job's status is the natural poll, and refusing it pushed the model into
 * hand-written poller scripts. Only flags that cannot change the method or
 * send a body are allowed: no -X/--method, -f/-F/--field/--raw-field,
 * --input or headers, and no GraphQL (a query can be a mutation). */
export function isApiGet(command: string, args: string[]): boolean {
	if (!/^(?:gh|glab)$/.test(command) || args[0] !== "api") return false;
	const positionals: string[] = [];
	for (let index = 1; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (/^(?:--paginate|-i|--include|--silent)$/.test(arg)) continue;
		if (/^(?:-q|--jq|--hostname)$/.test(arg)) {
			index++;
			continue;
		}
		if (/^(?:--jq|--hostname)=/.test(arg)) continue;
		if (arg.startsWith("-")) return false;
		positionals.push(arg);
	}
	return (
		positionals.length === 1 && !/^\/?graphql\b/i.test(positionals[0] ?? "")
	);
}

/** Takes flags from `args` one by one: `cluster` lists the short flags
 * that stand alone, `valued` those (short or long) that take the next arg.
 * Returns the positionals, or undefined if any other flag appears. A
 * `--long=value` form is accepted for each valued long flag. */
function onlyFlags(
	args: string[],
	cluster: string,
	valued: string[],
	plain: string[] = [],
	valueOk: (flag: string, value: string) => boolean = () => true,
): string[] | undefined {
	const positionals: string[] = [];
	const short = new RegExp(
		`^-[${cluster}]*([${valued
			.filter((flag) => /^-[a-zA-Z]$/.test(flag))
			.map((flag) => flag[1])
			.join("")}])?(.*)$`,
	);
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (!arg.startsWith("-") || arg === "-") {
			positionals.push(arg);
			continue;
		}
		if (plain.includes(arg)) continue;
		if (arg.startsWith("--")) {
			const [flag, inline] = arg.split(/=(.*)/s, 2) as [string, string?];
			if (!valued.includes(flag)) return undefined;
			const value = inline ?? args[++index];
			if (value === undefined || !valueOk(flag, value)) return undefined;
			continue;
		}
		const match = short.exec(arg);
		if (!match) return undefined;
		if (match[1]) {
			const value = match[2] || args[++index];
			if (value === undefined || !valueOk(`-${match[1]}`, value))
				return undefined;
		} else if (match[2]) return undefined;
	}
	return positionals;
}

const SINK = /^(?:-|\/dev\/null)$/;

/** Status probes a wait naturally polls that the shared classifier does
 * not accept: an HTTP health check (GET only, nothing written but to
 * /dev/null), a port or process check, DNS, git ls-remote, docker/helm
 * status. Each is limited to the forms that cannot change anything. */
export function isStatusProbe(command: string, args: string[]): boolean {
	switch (command) {
		case "curl": {
			const urls = onlyFlags(
				args,
				"sSfLkIiv",
				[
					"-w",
					"--write-out",
					"-o",
					"--output",
					"-m",
					"--max-time",
					"--connect-timeout",
					"-H",
					"--header",
					"-A",
					"--user-agent",
					"--retry",
					"-u",
					"--user",
				],
				[
					"--silent",
					"--show-error",
					"--fail",
					"--fail-with-body",
					"--location",
					"--insecure",
					"--head",
					"--include",
					"--compressed",
				],
				(flag, value) => !/^(?:-o|--output)$/.test(flag) || SINK.test(value),
			);
			return (
				urls !== undefined &&
				urls.length > 0 &&
				urls.every((url) => /^https?:\/\//.test(url))
			);
		}
		case "wget": {
			const urls = onlyFlags(
				args,
				"qS",
				["-O", "-T"],
				["--spider", "--quiet", "--server-response"],
				(flag, value) => flag !== "-O" || value === "-",
			);
			// Without -O - or --spider wget saves the page to a file.
			return (
				urls !== undefined &&
				urls.length > 0 &&
				urls.every((url) => /^https?:\/\//.test(url)) &&
				args.some((arg) => /^(?:--spider|-[qS]*O-?)$/.test(arg))
			);
		}
		case "nc": {
			const rest = onlyFlags(args, "zvnu46", ["-w", "-G"]);
			return (
				rest !== undefined &&
				rest.length >= 2 &&
				args.some((arg) => /^-[a-zA-Z]*z/.test(arg))
			);
		}
		case "lsof":
			// +r / -r repeat forever.
			return !args.some((arg) => /^[+-]r/.test(arg));
		case "pgrep":
		case "ps":
		case "test":
		case "[":
		case "pg_isready":
			return true;
		case "dig":
		case "host":
		case "nslookup":
			// nslookup with no name goes interactive and never ends.
			return args.some((arg) => !arg.startsWith("-") && !arg.startsWith("+"));
		case "ping":
			return args.some((arg) => /^-[a-zA-Z]*c/.test(arg));
		case "git":
			return (
				args[0] === "ls-remote" &&
				!args.some((arg) => /^(?:-u|--upload-pack)/.test(arg))
			);
		case "docker":
		case "podman":
			return (
				/^(?:ps|inspect|images|version|info)$/.test(args[0] ?? "") ||
				(args[0] === "logs" &&
					!args.some((arg) => /^(?:-f|--follow|-[a-zA-Z]*f)$/.test(arg)))
			);
		case "helm":
			return /^(?:status|list|ls|history|get)$/.test(args[0] ?? "");
		case "systemctl":
			return /^(?:is-active|is-failed|status)$/.test(args[0] ?? "");
		default:
			return false;
	}
}

/** Rejects a wait the daemon cannot run unattended. `isReadOnly` is the
 * shared read-only command classifier: polls are never approved one by one,
 * so only commands that cannot change state may be polled. */
export function validateWaitRequest(
	request: WaitForRequest,
	isReadOnly: (command: string, args: string[]) => boolean,
): void {
	if (request.condition === "command") {
		if (!request.command)
			throw new Error("wait_for condition=command needs a command.");
		if (
			!isReadOnly(request.command, request.args) &&
			!isApiGet(request.command, request.args) &&
			!isStatusProbe(request.command, request.args)
		)
			throw new Error(
				/^(?:ba|z)?sh$/.test(request.command)
					? `wait_for polls one command, not a shell script: \`${commandLine(request)}\` is refused because a script can change anything. Poll the status command itself (e.g. command "glab", args ["api", "projects/<id>/jobs/<job>"]; or "curl", ["-sf", "<url>"]) and match its output with success_pattern / failure_pattern instead of piping it through grep or jq. To wait on a script, run it with run_in_background and wait with condition "process".`
					: `wait_for only polls read-only status commands; \`${commandLine(request)}\` can change state. Run it once with run, then wait on a read-only status check.`,
			);
		const operands = request.args.filter((arg) => !arg.startsWith("-"));
		const needs = FILE_READERS.get(request.command);
		if (
			needs !== undefined &&
			operands.length < needs &&
			// grep -r searches a folder by itself.
			!(
				/grep$/.test(request.command) &&
				request.args.some((arg) => /^-[a-zA-Z]*[rR]/.test(arg))
			)
		)
			throw new Error(
				`wait_for: \`${commandLine(request)}\` names no file, so it would read nothing and the wait could never succeed. Put the file in args, e.g. command "${request.command}", args [${needs > 1 ? '"PATTERN", ' : ""}".hitchquill/deploy.log"].`,
			);
		// A list that arrived as text and was not unpacked: no file is named
		// like that, so every poll would fail with "No such file".
		// Only the file operands: a grep pattern or jq filter may well hold
		// brackets ("[Dd]one", ".[0]").
		const files = operands.slice((needs ?? 1) - 1);
		const listLike = files.find((arg) =>
			/^\[\s*["']|["']\s*,?\s*\]$/.test(arg),
		);
		if (needs !== undefined && listLike)
			throw new Error(
				`wait_for: \`${request.command}\` was given ${listLike}, which still has list brackets or quotes around it, so no such file exists. Send args as a JSON array of plain strings, e.g. [".hitchquill/deploy.log"].`,
			);
		for (const pattern of [request.successPattern, request.failurePattern])
			if (pattern) new RegExp(pattern);
	}
	if (request.condition === "file") {
		if (!request.path) throw new Error("wait_for condition=file needs a path.");
		for (const pattern of [request.successPattern, request.failurePattern])
			if (pattern) new RegExp(pattern);
	}
	if (request.condition === "process") {
		if (!request.processId)
			throw new Error("wait_for condition=process needs a process_id.");
		for (const pattern of [request.successPattern, request.failurePattern])
			if (pattern) new RegExp(pattern);
	}
	if (request.condition === "task" && !request.taskId)
		throw new Error("wait_for condition=task needs a task_id.");
	if (request.condition === "ci_job") {
		if (!request.ciProject || !request.ciPipelineId)
			throw new Error(
				'wait_for condition=ci_job needs ci_project ("group/project" or its id) and ci_pipeline_id; add ci_job (the job\'s name) to wait for one job, or leave it out to wait for the whole pipeline and its child pipelines.',
			);
		if (!ciPipelineNumber(request.ciPipelineId))
			throw new Error(
				"wait_for ci_pipeline_id must be the pipeline's number (e.g. 5919972) or its URL.",
			);
	}
}

/** The pipeline's number, from the number itself or a pipeline URL. */
export function ciPipelineNumber(value: string): string | undefined {
	const text = value.trim();
	if (/^\d+$/.test(text)) return text;
	return /\/pipelines\/(\d+)/.exec(text)?.[1];
}

/** The longest this wait is expected to take, for cache-TTL decisions. */
export function expectedWaitMs(request: WaitForRequest): number {
	return Math.min(request.timeoutSeconds, WAIT_MAX_SECONDS) * 1_000;
}

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Output with volatile numbers (durations, timestamps, counters) removed, so
 * "running for 3m12s" → "running for 3m13s" is not a state change. */
function normalized(output: string): string {
	return output
		.replace(ANSI_COLOR, "")
		.replace(
			/\d+(?:[.:]\d+)*\s*(?:ms|s|m|h|sec|min|seconds?|minutes?)\b/gi,
			"#",
		)
		.replace(/\b\d{4}-\d\d-\d\d[T ][\d:.]+Z?\b/g, "#")
		.replace(/\b\d+\b/g, "#")
		.replace(/[ \t]+/g, " ")
		.trim();
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function summaryLine(output: string, previous: string | undefined): string {
	const lines = output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const before = new Set(
		(previous ?? "").split(/\r?\n/).map((line) => normalized(line.trim())),
	);
	const changed = lines.filter((line) => !before.has(normalized(line)));
	const text = (changed.length ? changed : lines).slice(0, 4).join(" | ");
	return text.length > 240 ? `${text.slice(0, 237)}…` : text || "(no output)";
}

function tail(text: string, max = 2_000): string {
	return text.length > max ? `…${text.slice(-max)}` : text;
}

type PollState = {
	done?: WaitOutcome;
	signature: string;
	output: string;
};

/** What a poll learned beyond its state: whether its command failed with an
 * error that waiting does not fix (sign-in, permission, not found). */
type PollInfo = {
	persistentError: boolean;
	stuck?: string;
	/** A process wait: the output of the process while it is still running. */
	processText?: string;
};

/** States that do not clear by waiting: a pod that keeps crashing or cannot
 * pull its image, a rollout past its deadline, a failed release, unit or
 * container. Seen this many polls running, they end the wait. */
const STUCK_STATE =
	/\b(CrashLoopBackOff|ImagePullBackOff|ErrImagePull|InvalidImageName|CreateContainerConfigError|CreateContainerError|RunContainerError|OOMKilled|ProgressDeadlineExceeded|exceeded its progress deadline|STATUS:\s*failed|Active:\s*failed|\(unhealthy\)|Exited \([1-9]\d*\)|Degraded)\b/i;
const STUCK_POLLS = 3;

/** Commands that start a server or watcher, which runs until stopped. */
const SERVER_COMMAND =
	/\b(?:dotnet\s+(?:run|watch)|(?:npm|pnpm|bun)\s+(?:run\s+)?(?:dev|start|serve|watch)|yarn\s+(?:run\s+)?(?:dev|start|serve|watch)|next\s+(?:dev|start)|vite(?!\s+build)(?:\s|$)|nuxt\s+dev|ng\s+serve|rails\s+(?:s|server)\b|uvicorn|gunicorn|hypercorn|flask\s+run|manage\.py\s+runserver|http\.server|spring-boot:run|bootRun|docker(?:-|\s+)compose\s+up(?![^;&|]*\s(?:-d|--detach)\b)|kubectl\s+port-forward|hugo\s+server|jekyll\s+serve|webpack\s+serve|nodemon|tsx\s+watch|serve\s+-|func\s+start|azurite)\b/i;

export function isServerCommand(commandLine: string): boolean {
	return SERVER_COMMAND.test(commandLine);
}

/** The line a server prints once it takes requests. */
const SERVER_READY =
	/now listening on|application started\. press ctrl\+c|listening (?:on|at) (?:port\s+)?(?:https?:\/\/|\[?::|0\.0\.0\.0|127\.0\.0\.1|localhost|:?\d{2,5}\b)|server (?:is )?(?:running|listening|started|ready) (?:on|at)|\bready in \d|\blocal:\s+https?:\/\/|uvicorn running on|running on https?:\/\/|started server on|ready - started server|compiled successfully|webpack compiled|forwarding from (?:127\.0\.0\.1|\[::1\])|started \S+ in \d+(?:\.\d+)? seconds|tomcat started on port|development server at https?:\/\//i;

/** The output line holding `index`, trimmed for a result. */
function lineAround(text: string, index: number): string {
	const start = text.lastIndexOf("\n", index) + 1;
	const end = text.indexOf("\n", index);
	const line = text.slice(start, end === -1 ? undefined : end).trim();
	return line.length > 240 ? `${line.slice(0, 237)}…` : line;
}

/** A wait on something local (a file, a localhost URL or port) that a
 * background command of this chat is likely serving or writing. */
function waitsOnLocal(request: WaitForRequest): boolean {
	if (request.condition === "file") return true;
	if (request.condition !== "command") return false;
	return [request.command ?? "", ...request.args].some((arg) =>
		/(?:^|[/@\s:])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/]|$)/i.test(
			arg,
		),
	);
}

/** How long one status command may run. */
function pollTimeoutMs(request: WaitForRequest): number {
	return Math.min(120_000, Math.max(10_000, request.intervalSeconds * 1_000));
}

/** Grace past a poll's own limit before the wait stops waiting for it. */
const POLL_GRACE_MS = 15_000;

/** `promise`, or `fallback` once `ms` pass: nothing a poll awaits can hold
 * the wait past its deadline, whatever the process or file system does. */
function bounded<T>(
	promise: Promise<T>,
	ms: number,
	fallback: () => T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise.finally(() => clearTimeout(timer)),
		new Promise<T>((resolve) => {
			timer = setTimeout(() => resolve(fallback()), ms);
			timer.unref?.();
		}),
	]);
}

/** Errors that waiting will not fix: an expired sign-in, no permission, a
 * job or project that does not exist. Three identical ones end the wait. */
const PERSISTENT_ERROR =
	/\b(?:401|403|404|unauthori[sz]ed|forbidden|not found|permission denied|access denied|authentication (?:failed|required)|token (?:has )?expired|invalid token|could not resolve host|no such host|name or service not known)\b/i;
const PERSISTENT_ERROR_POLLS = 3;

/* ---------- ci_job: a GitLab job, wherever in the pipeline tree it runs ---------- */

/** Pipeline statuses after which no new job appears in it. "manual" is the
 * state of a pipeline with only jobs a person must start. */
const PIPELINE_TERMINAL = new Set([
	"success",
	"failed",
	"canceled",
	"cancelled",
	"skipped",
	"manual",
]);
const CI_MAX_PIPELINES = 20;
const CI_MAX_DEPTH = 4;
const CI_PAGES = 5;

function gitlabProjectPath(project: string): string {
	const trimmed = project
		.trim()
		.replace(/^https?:\/\/[^/]+\//, "")
		.replace(/\.git$/, "")
		.replace(/\/-\/.*$/, "")
		.replace(/^\/+|\/+$/g, "");
	return /^\d+$/.test(trimmed) ? trimmed : encodeURIComponent(trimmed);
}

/** A GitLab job or bridge list is about 1.5 KB a job, so a 100-job page is
 * over 150 KB: far past the 64 KB a poll keeps. */
const CI_READ_CAP_BYTES = 8_000_000;

type CiTree = {
	/** Every pipeline looked at: [id, status, depth]. */
	pipelines: Array<{ id: string; status: string; parent?: string }>;
	jobs: Array<{
		name: string;
		status: string;
		id: number;
		pipeline: string;
		allowFailure: boolean;
	}>;
	error?: { text: string; persistent: boolean };
};

/** The pipeline, and the child pipelines its trigger (bridge) jobs started,
 * and theirs: a job a parent's own job list does not show runs in one of them. */
async function readCiTree(
	request: WaitForRequest,
	deps: WaitDeps,
): Promise<CiTree> {
	const project = gitlabProjectPath(request.ciProject ?? "");
	const limit = pollTimeoutMs(request);
	const tree: CiTree = { pipelines: [], jobs: [] };
	const get = async (path: string): Promise<unknown | undefined> => {
		const result = await bounded(
			deps.runCommand(
				"glab",
				["api", path],
				request.cwd,
				limit,
				CI_READ_CAP_BYTES,
			),
			limit + POLL_GRACE_MS,
			() => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
		);
		const text = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`;
		if (result.exitCode !== 0) {
			tree.error = {
				text: text.trim() || "glab api failed",
				persistent: PERSISTENT_ERROR.test(text),
			};
			return undefined;
		}
		try {
			return JSON.parse(result.stdout) as unknown;
		} catch {
			const cut = result.stdout.length >= CI_READ_CAP_BYTES * 0.99;
			tree.error = {
				text: cut
					? `glab api ${path} returned more than ${Math.round(CI_READ_CAP_BYTES / 1_000_000)} MB, which is too much to read`
					: `glab api ${path} did not return JSON: ${text.trim().slice(0, 200)}`,
				persistent: cut,
			};
			return undefined;
		}
	};
	const list = async (path: string): Promise<CiItem[] | undefined> => {
		const all: CiItem[] = [];
		for (let page = 1; page <= CI_PAGES; page++) {
			const part = await get(
				`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
			);
			if (!Array.isArray(part)) return part === undefined ? undefined : all;
			all.push(...(part as CiItem[]));
			if (part.length < 100) break;
		}
		return all;
	};
	const queue: Array<{ id: string; depth: number; parent?: string }> = [
		{ id: ciPipelineNumber(request.ciPipelineId ?? "") ?? "", depth: 0 },
	];
	const seen = new Set<string>();
	while (queue.length && seen.size < CI_MAX_PIPELINES) {
		const next = queue.shift();
		if (!next || seen.has(next.id)) continue;
		seen.add(next.id);
		const info = (await get(`projects/${project}/pipelines/${next.id}`)) as
			| CiItem
			| undefined;
		if (!info) return tree;
		const status = String(info.status ?? "unknown").toLowerCase();
		tree.pipelines.push({ id: next.id, status, parent: next.parent });
		const jobs = await list(`projects/${project}/pipelines/${next.id}/jobs`);
		if (!jobs) return tree;
		for (const job of jobs)
			tree.jobs.push({
				name: String(job.name ?? ""),
				status: String(job.status ?? "").toLowerCase(),
				id: Number(job.id ?? 0),
				pipeline: next.id,
				allowFailure: job.allow_failure === true,
			});
		const bridges = await list(
			`projects/${project}/pipelines/${next.id}/bridges`,
		);
		if (!bridges) return tree;
		for (const bridge of bridges) {
			const child = (bridge.downstream_pipeline as CiItem | null | undefined)
				?.id;
			// A trigger job is a job too: a wait on it ends with it.
			tree.jobs.push({
				name: String(bridge.name ?? ""),
				status: String(bridge.status ?? "").toLowerCase(),
				id: Number(bridge.id ?? 0),
				pipeline: next.id,
				allowFailure: bridge.allow_failure === true,
			});
			if (child !== undefined && next.depth < CI_MAX_DEPTH)
				queue.push({
					id: String(child),
					depth: next.depth + 1,
					parent: next.id,
				});
		}
	}
	return tree;
}

/** The whole pipeline and its child pipelines: done when every one has
 * finished, failed as soon as a job that must pass has failed. */
function pollCiPipeline(
	tree: CiTree,
	where: string,
	number: string,
): PollState {
	// The newest attempt of each job decides.
	const latest = new Map<string, CiTree["jobs"][number]>();
	for (const job of tree.jobs) {
		const key = `${job.pipeline}/${job.name}`;
		const old = latest.get(key);
		if (!old || job.id > old.id) latest.set(key, job);
	}
	const jobs = [...latest.values()];
	const bad = jobs.filter(
		(job) =>
			!job.allowFailure &&
			(job.status === "failed" || job.status === "canceled"),
	);
	const counts = new Map<string, number>();
	for (const job of jobs)
		counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
	const summary = [...counts.entries()]
		.map(([status, count]) => `${count} ${status}`)
		.join(", ");
	const output = `${summary || "no jobs yet"}\n${where}`;
	const signature = digest(normalized(output));
	if (bad.length)
		return {
			done: "failed",
			signature,
			output: `It can no longer succeed: ${bad
				.slice(0, 8)
				.map(
					(job) =>
						`${job.name} ${job.status}${job.pipeline === number ? "" : ` (child pipeline ${job.pipeline})`}`,
				)
				.join(", ")}.\n${output}`,
		};
	const settled =
		tree.pipelines.length > 0 &&
		tree.pipelines.every((pipeline) => PIPELINE_TERMINAL.has(pipeline.status));
	if (!settled) return { signature, output };
	const skipped = jobs.filter((job) => job.status === "skipped");
	const waitingOnPerson = jobs.filter((job) => job.status === "manual");
	const note = waitingOnPerson.length
		? `\nNot started (manual): ${waitingOnPerson
				.slice(0, 8)
				.map((job) => job.name)
				.join(", ")}`
		: "";
	const rootStatus = tree.pipelines[0]?.status;
	if (
		rootStatus === "failed" ||
		rootStatus === "canceled" ||
		rootStatus === "cancelled"
	)
		return {
			done: "failed",
			signature,
			output: `The pipeline ${rootStatus}.\n${output}${note}`,
		};
	return {
		done: "succeeded",
		signature,
		output: `${output}${skipped.length ? `\nSkipped: ${skipped.length}` : ""}${note}`,
	};
}

async function pollCiJob(
	request: WaitForRequest,
	deps: WaitDeps,
	info: PollInfo,
): Promise<PollState> {
	const wanted = request.ciJob ?? "";
	const number = ciPipelineNumber(request.ciPipelineId ?? "") ?? "";
	const tree = await readCiTree(request, deps);
	if (tree.error) {
		const output = `Could not read pipeline ${request.ciPipelineId}: ${tree.error.text}`;
		info.persistentError = tree.error.persistent;
		return { signature: digest(normalized(output)), output };
	}
	const where = tree.pipelines
		.map(
			(pipeline) =>
				`${pipeline.parent ? "child " : ""}pipeline ${pipeline.id} ${pipeline.status}`,
		)
		.join(", ");
	if (!wanted) return pollCiPipeline(tree, where, number);
	// A retried job keeps its old attempts; the newest decides.
	const found = tree.jobs
		.filter((job) => job.name === wanted)
		.sort((a, b) => b.id - a.id)[0];
	if (found) {
		const where2 =
			found.pipeline === number ? "" : ` (in child pipeline ${found.pipeline})`;
		// A job still "created" in a pipeline that already failed or was
		// canceled is blocked by an earlier job and will never start.
		const ownStatus = tree.pipelines.find(
			(pipeline) => pipeline.id === found.pipeline,
		)?.status;
		const state = ciItemState({
			name: wanted,
			status: found.status,
			allow_failure: found.allowFailure,
			pipeline: { status: ownStatus },
		});
		const output = `${wanted}: ${found.status}${where2}\n${where}`;
		const signature = digest(normalized(output));
		// A manual job is playable and will not start by itself: waiting would
		// never end. Hand back to the agent, which plays it if it is meant to.
		if (found.status === "manual")
			return {
				done: "changed",
				signature,
				output: `${wanted} is a manual job: it has not started and will not until it is played. If you are meant to run it, play it now (run \`glab api -X POST projects/${gitlabProjectPath(request.ciProject ?? "")}/jobs/${found.id}/play\`), then wait_for it again. If it needs someone's sign-off (a production deploy), ask the person.\n${output}`,
			};
		if (state?.done) {
			const reason =
				state.done === "failed"
					? `It can no longer succeed: ${state.reason}.\n`
					: "";
			return { done: state.done, signature, output: `${reason}${output}` };
		}
		// 		return { signature, output };
	}
	// Not there yet. Once every pipeline in the tree has settled no job will
	// appear, so waiting is over: say what is there instead of polling to the
	// timeout.
	const settled =
		tree.pipelines.length > 0 &&
		tree.pipelines.every((pipeline) => PIPELINE_TERMINAL.has(pipeline.status));
	const names = [...new Set(tree.jobs.map((job) => job.name))].slice(0, 30);
	if (settled) {
		const output = `No job named "${wanted}" exists in pipeline ${number} or its ${tree.pipelines.length - 1} child pipeline(s), and all of them have finished, so it will never appear. ${where}\nJobs seen: ${names.join(", ") || "none"}`;
		return { done: "failed", signature: digest(normalized(output)), output };
	}
	const output = `"${wanted}" has not been created yet. ${where}`;
	return { signature: digest(normalized(output)), output };
}

async function pollOnce(
	request: WaitForRequest,
	deps: WaitDeps,
	first: PollState | undefined,
	previous: PollState | undefined,
	info: PollInfo = { persistentError: false },
): Promise<PollState> {
	info.persistentError = false;
	info.stuck = undefined;
	info.processText = undefined;
	if (request.condition === "ci_job") return pollCiJob(request, deps, info);
	if (request.condition === "command") {
		const limit = pollTimeoutMs(request);
		const result = await bounded(
			deps.runCommand(request.command ?? "", request.args, request.cwd, limit),
			limit + POLL_GRACE_MS,
			() => ({ exitCode: null, stdout: "", stderr: "", timedOut: true }),
		);
		const output =
			`${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim();
		const signature = digest(normalized(output));
		// A status check that cannot finish within a poll will not finish in
		// the next one either: end the wait instead of polling to the timeout.
		if (result.timedOut && !first)
			return {
				done: "failed",
				signature,
				output: `The status command did not finish within a poll, so it cannot report a status. Use a command that prints the status and exits.${output ? `\n${output}` : ""}`,
			};
		// A status command that cannot run at all (bad flags, missing binary)
		// will never report success: end the wait now instead of at the timeout.
		if (
			result.exitCode !== null &&
			result.exitCode !== 0 &&
			BROKEN_COMMAND.test(output)
		)
			return {
				done: "failed",
				signature,
				output: `The status command itself failed, so waiting cannot succeed. Check its arguments.\n${output}`,
			};
		info.persistentError =
			result.exitCode !== null &&
			result.exitCode !== 0 &&
			PERSISTENT_ERROR.test(result.stderr || output);
		const fail = request.failurePattern
			? new RegExp(request.failurePattern, "im").test(output)
			: false;
		if (fail) return { done: "failed", signature, output };
		// A CI status that can no longer succeed ends the wait, even when the
		// model only said what success looks like: a deploy job waiting on a
		// build that failed would otherwise be polled to the timeout.
		const api =
			result.exitCode === 0 &&
			(isApiGet(request.command ?? "", request.args) ||
				request.command === "curl")
				? ciApiState(result.stdout)
				: undefined;
		const successMet =
			(request.successPattern &&
				new RegExp(request.successPattern, "im").test(output)) ||
			(request.successExitCode !== undefined &&
				result.exitCode === request.successExitCode);
		if ((request.until ?? "success") === "success" && !successMet) {
			const stuck = STUCK_STATE.exec(output);
			if (stuck) info.stuck = stuck[1];
		}
		if (
			(request.until ?? "success") === "success" &&
			!successMet &&
			api?.done === "failed"
		)
			return {
				done: "failed",
				signature,
				output: `It can no longer succeed: ${api.reason}.\n${output}`,
			};
		if (
			(request.until ?? "success") === "success" &&
			isCiStatusCommand(request) &&
			!successMet
		) {
			const ended = PIPELINE_ENDED_BADLY.exec(output);
			if (ended)
				return {
					done: "failed",
					signature,
					output: `It can no longer succeed: the pipeline already ${ended[1]?.toLowerCase()}, so jobs still waiting in it will never start.\n${output}`,
				};
		}
		if (request.until === "change")
			return {
				...(first && first.signature !== signature
					? { done: "changed" as const }
					: {}),
				signature,
				output,
			};
		if (request.until === "stable")
			return {
				...(previous && previous.signature === signature
					? { done: "stable" as const }
					: {}),
				signature,
				output,
			};
		if (request.successPattern)
			return {
				...(new RegExp(request.successPattern, "im").test(output)
					? { done: "succeeded" as const }
					: {}),
				signature,
				output,
			};
		if (request.successExitCode !== undefined)
			return {
				...(result.exitCode === request.successExitCode
					? { done: "succeeded" as const }
					: {}),
				signature,
				output,
			};
		// A CI API status with no pattern: done when it settles.
		if (api)
			return {
				...(api.done ? { done: api.done } : {}),
				signature,
				output,
			};
		if (isCiStatusCommand(request)) {
			// Settled when no job is pending any more; failed if any job failed.
			// Only a real status counts: an error ("401 Unauthorized") has no
			// pending jobs in it either. gh/glab may exit non-zero for a failed
			// pipeline, which is a real (failed) status.
			const reported =
				result.exitCode === 0 ||
				(CI_FAILED.test(output) && !PERSISTENT_ERROR.test(output));
			if (reported && output && !CI_PENDING.test(output))
				return {
					done: CI_FAILED.test(output) ? "failed" : "succeeded",
					signature,
					output,
				};
			return { signature, output };
		}
		return {
			...(result.exitCode === 0 ? { done: "succeeded" as const } : {}),
			signature,
			output,
		};
	}
	if (request.condition === "file") {
		const stat = await bounded(
			deps.statFile(request.path ?? ""),
			POLL_GRACE_MS,
			() => undefined,
		);
		const signature = stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
		const output = stat
			? `${request.path} exists (${stat.size} bytes)`
			: `${request.path} does not exist yet`;
		// With a pattern the file's content decides (a log reaching "DONE"):
		// any other write keeps waiting, and a file that already holds it is
		// done at once.
		if (request.successPattern || request.failurePattern) {
			const text =
				stat && deps.readFile
					? await bounded(
							deps.readFile(request.path ?? ""),
							POLL_GRACE_MS,
							() => undefined,
						)
					: undefined;
			if (text === undefined) return { signature, output };
			const content = text.trim() ? `${output}\n${text.trim()}` : output;
			if (
				request.failurePattern &&
				new RegExp(request.failurePattern, "im").test(text)
			)
				return { done: "failed", signature, output: content };
			if (
				request.successPattern &&
				new RegExp(request.successPattern, "im").test(text)
			)
				return { done: "succeeded", signature, output: content };
			return { signature, output: content };
		}
		const changed = first !== undefined && first.signature !== signature;
		return {
			...(stat && (changed || first?.signature === "missing")
				? { done: "changed" as const }
				: {}),
			signature,
			output,
		};
	}
	if (request.condition === "process") {
		const status = deps.processStatus(request.processId ?? "");
		if (!status)
			return {
				done: "failed",
				signature: "unknown",
				output: `No process ${request.processId} is known to the daemon.`,
			};
		const output = `${status.status}${status.exitCode !== undefined && status.exitCode !== null ? ` (exit ${status.exitCode})` : ""}${status.output ? `\n${status.output}` : ""}`;
		const text = status.text ?? status.output ?? "";
		const failed = request.failurePattern
			? new RegExp(request.failurePattern, "im").exec(text)
			: null;
		if (failed)
			return {
				done: "failed",
				signature: status.status,
				output: `Its output matched failure_pattern: ${lineAround(text, failed.index)}\n${output}`,
			};
		// A server never exits: waiting for it to finish waits to the
		// timeout. It is ready once it prints its ready line.
		const ready = request.successPattern
			? new RegExp(request.successPattern, "im").exec(text)
			: isServerCommand(status.command ?? "")
				? SERVER_READY.exec(text)
				: null;
		if (ready && status.status === "running")
			return {
				done: "succeeded",
				signature: status.status,
				output: `It is up: ${lineAround(text, ready.index)}\nIt keeps running in the background (process ${request.processId}); stop it when you no longer need it.\n${output}`,
			};
		if (status.status === "running") {
			info.processText = text;
			return { signature: status.status, output };
		}
		if (request.successPattern && status.exitCode === 0 && !ready)
			return {
				done: "failed",
				signature: status.status,
				output: `It ended (exit 0) without printing what success_pattern looks for.\n${output}`,
			};
		return {
			done:
				status.status === "exited" && status.exitCode === 0
					? "succeeded"
					: "failed",
			signature: status.status,
			output,
		};
	}
	const task = deps.taskStatus(request.taskId ?? "");
	if (!task)
		return {
			done: "failed",
			signature: "unknown",
			output: `No task ${request.taskId} belongs to this chat.`,
		};
	const output = `${task.status}${task.error ? `: ${task.error}` : ""}${task.result ? `\n${task.result}` : ""}`;
	if (/^(?:queued|pending|running|starting|waiting)/i.test(task.status))
		return { signature: task.status, output };
	return {
		done: /^(?:completed|succeeded|done)/i.test(task.status)
			? "succeeded"
			: "failed",
		signature: task.status,
		output,
	};
}

/** A line with its clock removed: "20:36:52 compile_rsbuild=absent" and the
 * same line a minute later are the same line. Other numbers stay, so a
 * counter or progress ("12/80") is not a repeat. */
function withoutClock(line: string): string {
	return line
		.replace(ANSI_COLOR, "")
		.replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?Z?\b/g, "")
		.replace(/\b\d{1,2}:\d\d(?::\d\d)?(?:\s?[ap]m)?\b/gi, "")
		.replace(/\[[^\]]*\]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** The last line of a background command's output and how many lines in a
 * row, ending there, say the same thing (clock aside). */
export function repeatedTail(
	text: string,
	normalize: (line: string) => string = (line) => line,
): { line: string; count: number } | undefined {
	const lines = text
		.split(/[\r\n]+/)
		.map(withoutClock)
		.map(normalize)
		.filter(Boolean);
	const last = lines.at(-1);
	if (!last) return undefined;
	let count = 0;
	for (
		let index = lines.length - 1;
		index >= 0 && lines[index] === last;
		index--
	)
		count++;
	return { line: last, count };
}

/** A background command that keeps printing the same status line is looping on
 * something that is not changing (a job it looks for in the wrong place, a
 * host that never answers). Five repeats, held for this long, end the wait. */
export const REPEAT_LINES = 5;

/** A status line saying that what is waited for is not there: "absent",
 * "not found", "no such job", "does not exist". Repeated for minutes, it will
 * not appear by waiting (it is looked for in the wrong place). */
const ABSENT_LINE =
	/\babsent\b|(?:[=:]\s*|\bis\s+|\bstatus\s+)(?:missing|not found|not present|unknown)(?![-\w/.])|\bno such (?:job|pipeline|run)\b|\bdoes not exist\b|\bnot (?:present|available)\b/i;
const digitsAway = (line: string): string => line.replace(/\d+/g, "#");
export const REPEAT_MS = 6 * 60_000;

export async function runWaitFor(
	request: WaitForRequest,
	deps: WaitDeps,
	signal: AbortSignal,
	onTransition?: (summary: string) => void,
): Promise<WaitResult> {
	const started = deps.now();
	const deadline = started + expectedWaitMs(request);
	const interval = request.intervalSeconds * 1_000;
	const transitions: WaitResult["transitions"] = [];
	let first: PollState | undefined;
	let previous: PollState | undefined;
	let polls = 0;
	const info: PollInfo = { persistentError: false };
	let errorStreak = 0;
	let stuckStreak = 0;
	let reported: string | undefined;
	let repeating: { line: string; since: number; polls: number } | undefined;
	// What the wait depends on: the process named with it, or (for a local
	// URL, port or file) this chat's background commands running now.
	const named = request.condition !== "process" && request.processId;
	const watched = named
		? [request.processId as string]
		: waitsOnLocal(request)
			? (deps.backgroundProcessIds?.() ?? []).filter(
					(id) => deps.processStatus(id)?.status === "running",
				)
			: [];
	const ended = () => {
		for (const id of watched) {
			const status = deps.processStatus(id);
			if (!status || status.status === "running") continue;
			// A named dependency ending at all is the end; another background
			// command only when it failed.
			if (named || status.exitCode !== 0) return { id, ...status };
		}
		return undefined;
	};
	for (;;) {
		if (signal.aborted) throw signal.reason ?? new Error("wait cancelled");
		// Read before the poll: a process that wrote the file and exited still
		// gets this poll to show it.
		const gone = ended();
		let state = await pollOnce(request, deps, first, previous, info);
		polls++;
		if (gone && !state.done) {
			const exit =
				gone.exitCode !== undefined && gone.exitCode !== null
					? `exit ${gone.exitCode}`
					: gone.status;
			const lines = gone.output
				? `\nIts last output:\n${tail(gone.output, 800)}`
				: "";
			state = {
				...state,
				done: "failed",
				output: `It can no longer happen: the background command it depends on${gone.command ? ` (\`${gone.command}\`)` : ""} ended (${exit}) first.${lines}\n${state.output}`,
			};
		}
		// A poll that keeps saying the same thing: a background command that
		// prints one line over and over, or any status that says what is
		// waited for is not there (absent, not found) poll after poll. Waiting
		// longer does not change what it looks at.
		if (!state.done) {
			let key: { line: string; count: number } | undefined;
			if (request.condition === "process" && info.processText !== undefined) {
				const exact = repeatedTail(info.processText);
				const absent = repeatedTail(info.processText, digitsAway);
				if (exact && exact.count >= REPEAT_LINES) key = exact;
				else if (
					absent &&
					absent.count >= REPEAT_LINES &&
					ABSENT_LINE.test(absent.line)
				)
					key = absent;
			} else if (
				request.condition === "command" &&
				(request.until ?? "success") === "success"
			) {
				const last = repeatedTail(state.output, digitsAway);
				if (last && ABSENT_LINE.test(last.line))
					key = { line: last.line, count: polls };
			}
			if (key) {
				if (repeating?.line !== key.line)
					repeating = { line: key.line, since: deps.now(), polls: 1 };
				else repeating.polls++;
				if (
					repeating.polls >= REPEAT_LINES &&
					deps.now() - repeating.since >= REPEAT_MS
				)
					state = {
						...state,
						done: "failed",
						output: `It is not progressing: "${key.line.slice(0, 160)}" for over ${Math.round(REPEAT_MS / 60_000)} minutes. What it waits for is not there and does not change, usually because it looks in the wrong place (a job that runs in a child pipeline, a wrong id, name or path), so waiting longer will not help.${request.condition === "process" ? ` It is still running (process ${request.processId}); stop it, then check what it is looking at.` : " Check what the status command looks at."}\n${state.output}`,
					};
			} else repeating = undefined;
		}
		stuckStreak = info.stuck && !state.done ? stuckStreak + 1 : 0;
		if (stuckStreak >= STUCK_POLLS)
			state = {
				...state,
				done: "failed",
				output: `It is stuck: ${info.stuck} for ${stuckStreak} polls running, which does not clear by waiting. Fix the cause and wait again.\n${state.output}`,
			};
		// The same sign-in / permission / not-found error three polls running
		// will not clear by itself: say so now instead of at the timeout.
		errorStreak =
			info.persistentError && !state.done
				? previous && previous.signature === state.signature
					? errorStreak + 1
					: 1
				: 0;
		if (errorStreak >= PERSISTENT_ERROR_POLLS)
			state = {
				...state,
				done: "failed",
				output: `The status command kept failing the same way (${errorStreak} polls), which waiting will not fix. Fix the cause (sign in, permissions, the job or path) and wait again.\n${state.output}`,
			};
		if (!previous || previous.signature !== state.signature) {
			const summary = summaryLine(state.output, previous?.output);
			transitions.push({
				atSeconds: Math.round((deps.now() - started) / 1_000),
				summary,
			});
			if (transitions.length > 20) transitions.splice(1, 1);
			onTransition?.(summary);
			reported = summary;
		} else if (request.condition === "process") {
			// A background command stays "running" while it prints: show the
			// person its latest line, without counting it as a state change.
			const latest = lastLine(state.output);
			if (latest && latest !== reported) {
				onTransition?.(latest);
				reported = latest;
			}
		}
		first ??= state;
		previous = state;
		const elapsedMs = deps.now() - started;
		if (state.done)
			return {
				outcome: state.done,
				polls,
				elapsedMs,
				transitions,
				lastOutput: tail(state.output),
			};
		if (deps.now() + interval > deadline)
			return {
				outcome: "timed_out",
				polls,
				elapsedMs,
				transitions,
				lastOutput: tail(state.output),
			};
		// Never sleep past the deadline (a long interval near the end).
		await deps.sleep(
			Math.max(0, Math.min(interval, deadline - deps.now())),
			signal,
		);
	}
}

const COLOUR_CODE = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`,
	"g",
);

function lastLine(text: string): string | undefined {
	return text
		.replace(COLOUR_CODE, "")
		.split(/[\r\n]+/)
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1);
}

function duration(ms: number): string {
	const seconds = Math.round(ms / 1_000);
	if (seconds < 90) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	return minutes < 90 ? `${minutes}m` : `${(minutes / 60).toFixed(1)}h`;
}

const OUTCOME_TEXT: Record<WaitOutcome, string> = {
	succeeded: "Condition met",
	failed: "Stopped: failure detected",
	changed: "Change detected",
	stable: "Output settled",
	timed_out: "Timed out before the condition was met",
};

/** The compact result the model sees. `polls:` is parsed by the provider for
 * savings accounting, so keep that token stable. */
export function formatWaitResult(
	request: WaitForRequest,
	result: WaitResult,
): string {
	const target =
		request.condition === "command"
			? `\`${commandLine(request)}\``
			: request.condition === "file"
				? `file ${request.path}`
				: request.condition === "process"
					? `process ${request.processId}`
					: `task ${request.taskId}`;
	const transitions = result.transitions
		.map((item) => `- +${duration(item.atSeconds * 1_000)}: ${item.summary}`)
		.join("\n");
	return [
		`${OUTCOME_TEXT[result.outcome]} after ${duration(result.elapsedMs)} waiting on ${target} (polls: ${result.polls}, every ${request.intervalSeconds}s).`,
		transitions ? `State changes:\n${transitions}` : "",
		`Last output:\n${result.lastOutput || "(no output)"}`,
		result.outcome === "timed_out"
			? "Call wait_for again to keep waiting, or report the current state."
			: "",
	]
		.filter(Boolean)
		.join("\n\n");
}

/** Polls a finished wait_for reported, from its formatted result. */
export function waitPollsFromResult(result: string): number | undefined {
	const match = result.match(/\(polls: (\d+), every \d+s\)/);
	return match ? Number(match[1]) : undefined;
}

/* ---------- model-facing definition ---------- */

export const WAIT_FOR_TOOL_DEFINITION = {
	type: "function" as const,
	function: {
		name: "wait_for",
		description:
			'Wait inside HitchQuill, without model calls, until a condition holds, then get one compact result (outcome, state changes, last output). Use it instead of sleep/poll loops with run: a GitLab job by name, or a whole pipeline (condition ci_job with ci_project, ci_pipeline_id and ci_job; leave ci_job out to wait for every job in the pipeline and its child pipelines: it finds the job in child pipelines too, and ends as failed when a job fails, is skipped, or can never appear; a manual job ends the wait at once with the command to play it, since it never starts by itself), CI pipelines or checks (e.g. command `glab` args ["ci","status"], or `gh` ["pr","checks"]; done when no job is pending), a read-only status command matching success_pattern / exit code or settling (until=stable) or changing (until=change), a file appearing or changing (or, with success_pattern / failure_pattern, its content matching), a background process (process_id) finishing, or, with success_pattern / failure_pattern, its output matching (a server is ready once it prints its ready line: a known server command such as dotnet run or npm run dev ends the wait on lines like "Now listening on" by itself, since a server never exits). A CI job or pipeline polled through its API (glab/gh api …/jobs/<id>, …/pipelines/<id>, …/runs/<id>) also ends, as failed, when it fails, is skipped or canceled, or can never start because an earlier job failed; for anything else give failure_pattern for every way it can fail, not only success_pattern. A wait also fails early when the background command it depends on ends (pass its process_id; a localhost URL or a file is tied to this chat’s running background commands by itself), and when a status stays stuck (CrashLoopBackOff, ImagePullBackOff, a failed release, unit or container). Not for a sub-agent in a chat: its result comes back by itself (task_id is only for a cloud task or an orchestration step). Only read-only commands can be polled. Max timeout 3600s.',
		parameters: {
			type: "object",
			properties: {
				condition: {
					type: "string",
					enum: ["command", "file", "process", "task", "ci_job"],
				},
				ci_project: {
					type: "string",
					description:
						'condition ci_job: the GitLab project path ("group/sub/project") or id.',
				},
				ci_pipeline_id: {
					type: "string",
					description:
						"condition ci_job: the pipeline's number or URL. The job may be in one of its child pipelines; HitchQuill looks there too.",
				},
				ci_job: {
					type: "string",
					description:
						"condition ci_job: the job's exact name (e.g. compile_rsbuild). Leave out to wait for the whole pipeline (all jobs, child pipelines included).",
				},
				description: {
					type: "string",
					description:
						'What you are waiting on, in 2-6 plain words the user understands (e.g. "the Anchor build pipeline", "the deploy job", "the preview to come up"). Shown instead of the command.',
				},
				command: { type: "string" },
				args: { type: "array", items: { type: "string" } },
				cwd: { type: "string" },
				success_pattern: {
					type: "string",
					description:
						"Regex; done when the command output (or, for condition file, the file's content) matches.",
				},
				failure_pattern: {
					type: "string",
					description:
						"Regex; stop early (failed) when the output (or the file's content) matches.",
				},
				success_exit_code: { type: "number" },
				until: {
					type: "string",
					enum: ["success", "stable", "change"],
					description:
						"success (default): pattern/exit code (CI status commands: no pending jobs); stable: output stops changing; change: output differs from the first poll.",
				},
				path: { type: "string" },
				process_id: {
					type: "string",
					description:
						"For condition process: the background command to wait for (with success_pattern / failure_pattern matched against its output). With command or file: the background command this depends on (the server a URL checks, the build writing a file); the wait fails as soon as it ends without the condition met.",
				},
				task_id: { type: "string" },
				interval_seconds: {
					type: "number",
					description: "Seconds between polls (5-600, default 30).",
				},
				timeout_seconds: {
					type: "number",
					description:
						"Give up after this many seconds (10-3600, default 1800).",
				},
			},
			required: ["condition"],
		},
	},
};

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function clampedInteger(
	value: unknown,
	min: number,
	max: number,
): number | undefined {
	const number = typeof value === "string" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number)) return undefined;
	return Math.min(max, Math.max(min, Math.round(number)));
}

/** Model arguments (snake_case) → the protocol request shape. */
export function waitForRequestFromArgs(
	id: string,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const command = optionalString(args.command);
	// A model that sends args as one string ("-E DONE= log", or a JSON list
	// written out as text) still works.
	const listed = Array.isArray(args.args)
		? args.args.flatMap((item) => {
				// A list whose items are lists written out as text
				// (['["a.log"]']) is unpacked; any other item, a pattern such as
				// "[a b]" included, stays as it is.
				if (typeof item === "string" && item.trim().startsWith("["))
					try {
						const parsed: unknown = JSON.parse(item);
						if (Array.isArray(parsed)) return parsed.map(String);
					} catch {
						// Not a list.
					}
				return [String(item)];
			})
		: optionalString(args.args)
			? argumentList(String(args.args))
			: undefined;
	// A model that writes the whole command line into `command` still works.
	const split =
		command && !listed && /\s/.test(command.trim())
			? argumentList(command)
			: undefined;
	return {
		id,
		tool: "waitFor",
		condition: args.condition,
		...(optionalString(args.description)
			? { description: String(args.description).trim().slice(0, 120) }
			: {}),
		...(split
			? { command: split[0], args: split.slice(1) }
			: {
					...(command ? { command } : {}),
					// `cat` with the file in `path` instead of `args` reads the file.
					args:
						listed ??
						(args.condition === "command" &&
						command &&
						FILE_READERS.has(command) &&
						optionalString(args.path)
							? [String(args.path)]
							: []),
				}),
		...(optionalString(args.cwd) ? { cwd: args.cwd } : {}),
		...(optionalString(args.success_pattern ?? args.successPattern)
			? { successPattern: args.success_pattern ?? args.successPattern }
			: {}),
		...(optionalString(args.failure_pattern ?? args.failurePattern)
			? { failurePattern: args.failure_pattern ?? args.failurePattern }
			: {}),
		...(typeof (args.success_exit_code ?? args.successExitCode) === "number"
			? { successExitCode: args.success_exit_code ?? args.successExitCode }
			: {}),
		...(optionalString(args.until) ? { until: args.until } : {}),
		...(optionalString(args.path) ? { path: args.path } : {}),
		...(optionalString(args.process_id ?? args.processId)
			? { processId: args.process_id ?? args.processId }
			: {}),
		...(optionalString(args.task_id ?? args.taskId)
			? { taskId: args.task_id ?? args.taskId }
			: {}),
		...(optionalString(args.ci_project ?? args.ciProject)
			? { ciProject: String(args.ci_project ?? args.ciProject).trim() }
			: {}),
		...(optionalString(args.ci_pipeline_id ?? args.ciPipelineId) ||
		typeof (args.ci_pipeline_id ?? args.ciPipelineId) === "number"
			? {
					ciPipelineId: String(args.ci_pipeline_id ?? args.ciPipelineId).trim(),
				}
			: {}),
		...(optionalString(args.ci_job ?? args.ciJob)
			? { ciJob: String(args.ci_job ?? args.ciJob).trim() }
			: {}),
		...(clampedInteger(
			args.interval_seconds ?? args.intervalSeconds,
			5,
			600,
		) !== undefined
			? {
					intervalSeconds: clampedInteger(
						args.interval_seconds ?? args.intervalSeconds,
						5,
						600,
					),
				}
			: {}),
		...(clampedInteger(
			args.timeout_seconds ?? args.timeoutSeconds,
			10,
			WAIT_MAX_SECONDS,
		) !== undefined
			? {
					timeoutSeconds: clampedInteger(
						args.timeout_seconds ?? args.timeoutSeconds,
						10,
						WAIT_MAX_SECONDS,
					),
				}
			: {}),
	};
}

/** Arguments a model wrote as one string: a JSON list written out as text
 * ('["-E", "DONE", "a log"]') or a shell-like line with quotes kept
 * together ('-E "DONE|FAIL" a.log'). */
export function argumentList(text: string): string[] {
	const trimmed = text.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (Array.isArray(parsed)) return parsed.map(String);
		} catch {
			// Not JSON after all: read it as a line.
		}
	}
	return [...trimmed.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
		(match) => match[1] ?? match[2] ?? match[3] ?? "",
	);
}

/** A command line that starts something detached and returns at once:
 * nohup, setsid, disown, or a lone `&` (not `&&`, `2>&1`, `&>` or an `&`
 * inside a URL). */
const DETACHED =
	/(?:^|[\s;(|&])(?:nohup|setsid|disown)\b|(?:^|[^&|<>])&(?=\s|$|;|\))/;

/** Why a foreground `run` is refused: it hides a long command behind nohup
 * or `&` (usually with its output in a log file), so the person cannot see
 * it run and nothing can tell when it ends. undefined when it is fine. */
export function detachedRunRefusal(
	command: string,
	args: string[],
): string | undefined {
	const line = [command, ...args].join(" ").replace(/&&/g, " ");
	if (!DETACHED.test(line)) return undefined;
	return 'This command starts something detached (nohup, setsid, disown or a trailing &) and returns at once, so the person cannot see what it does and nothing can tell when it ends. Run the long command itself with run_in_background: true, with no nohup, & or redirect to a log file: its output streams to the person, and wait_for with condition "process" and its processId waits for it.';
}

/** A shell loop that sleeps and polls a CI service: the hand-written wait that
 * wait_for replaces. */
const POLL_LOOP = /\b(?:while|until)\b[\s\S]*\bsleep\s+\d/;
const CI_CALL =
	/\b(?:glab|gh)\s+(?:api|ci|run|pr|mr|workflow)\b|\b(?:kubectl|helm|docker|curl|wget|aws|az|gcloud|psql|pgrep|nc|ssh)\s|\bgit\s+(?:fetch|ls-remote)\b|\[\[?\s+(?:!\s+)?-[efdsrz]\s|\btest\s+(?:!\s+)?-[efdsrz]\s|\bps\s|\bls\s|\bcat\s/;

/** Why a command is refused: it is (or runs) a script that loops with sleep
 * on `glab` / `gh`. Such a loop keeps looking at whatever it was written to
 * look at (the parent pipeline's jobs, one id) and runs for ever when that is
 * not where the job is. undefined when it is fine. */
export async function pollLoopRefusal(
	command: string,
	args: string[],
	cwd: string,
	readText: (path: string) => Promise<string | undefined> = async (path) => {
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile() || info.size > 64 * 1024) return undefined;
		return (await readFile(path, "utf8").catch(() => undefined)) ?? undefined;
	},
): Promise<string | undefined> {
	const parts = [command, ...args];
	const texts = [parts.join(" ")];
	for (const part of parts)
		if (/\.(?:sh|bash|zsh)$/.test(part)) {
			const text = await readText(resolve(cwd, part));
			if (text) texts.push(text);
		}
	const hit = texts.some((text) => POLL_LOOP.test(text) && CI_CALL.test(text));
	if (!hit) return undefined;
	return 'This is a hand-written poll loop (a while/until loop that sleeps and checks something). It only ever checks what it was written to check, so if that is not where the thing is (a job that runs in a child pipeline is not in the parent pipeline\'s job list) it prints the same line for ever and never ends. Use wait_for instead, which ends on success, on failure and when it can never happen: condition "ci_job" (ci_project, ci_pipeline_id, optionally ci_job) for GitLab jobs or a whole pipeline including child pipelines; condition "command" with success_pattern and failure_pattern for a status command; "file" for a file; "process" with its processId for a command started with run_in_background. For several steps (wait for a build, start a manual job, wait for that), do one step at a time: wait_for, then a run to start the next, then wait_for again.';
}

/** Output and errors sent to a file together (`> log 2>&1`, `&> log`). */
const LOGGED = /(?:^|[^0-9&>])(?:>>?\s*(?!&)[^\s&|;]+\s+2>&1|&>>?\s*[^\s&|;]+)/;

/** Output piped through `tail` or `head` (not `tail -f`): nothing comes out
 * until the command ends, or it is cut short. */
const TRIMMED = /\|\s*(?:tail|head)\b(?![^|;&]*\s-[a-zA-Z]*[fF])/;

/** Why a background `run` is refused: it sends all its output to a log
 * file, so its card shows nothing while it runs (the person sees "Waiting
 * for output…" until it ends). undefined when it is fine. */
export function loggedBackgroundRefusal(
	command: string,
	args: string[],
): string | undefined {
	const line = [command, ...args].join(" ");
	if (TRIMMED.test(line))
		return 'This background command pipes its output through tail or head, which holds every line back until the command ends, so the person sees nothing while it runs. Run it without the `| tail` / `| head`: its output streams to the person and is kept, and wait_for with condition "process" shows its last lines when it ends. (`| tee file` alone is fine.)';
	if (!LOGGED.test(line)) return undefined;
	return 'This background command sends all its output to a file (> file 2>&1 or &> file), so the person sees nothing while it runs. Run it without the redirect: its output streams to the person and is kept, and wait_for with condition "process" shows its last lines when it ends. To keep a copy, pipe through tee instead.';
}

/** System-prompt guidance for cost-efficient tool use. */
export const EFFICIENT_TOOL_USE_INSTRUCTION =
	'To wait for CI, a deploy, a background process or a file, call wait_for once (HitchQuill polls without model calls) instead of looping sleep and status commands with run. A command that can take more than a minute or two (a full test suite, a type check of a large project, a build, a dev server) runs with run_in_background, then wait_for with condition process and its processId: never nohup, a trailing &, output redirected to a log file or piped through tail or head, which hide what it does from the person. A server or watcher (dotnet run, npm run dev) never exits, so wait for it to be ready, not to finish: condition process with success_pattern on its ready line (e.g. "Now listening on") and failure_pattern on its startup errors, or a curl of its health URL with its process_id. When what you wait for comes after other steps (a deploy job after the build, a preview after the pipeline), wait on something that also ends when those fail: wait_for on the job\'s API status (HitchQuill ends it when the job fails, is skipped or can never start because an earlier job failed), or failure_pattern for every failed state. To wait for a GitLab job by name, or a whole pipeline, use wait_for condition ci_job (ci_project, ci_pipeline_id, and ci_job unless you want the whole pipeline): it finds the job even in a child pipeline, which a pipeline\'s own job list does not show. Never write your own while/sleep poll loop (around glab, gh, kubectl, curl or a file test); HitchQuill refuses it and wait_for does it properly. A wait whose status keeps saying "absent" or "missing" is ended after a few minutes. A poll script you write must exit on failed, canceled and skipped, and when its pipeline fails, never only on success, or it runs forever after an earlier job fails. The same holds for any wait: a health check or log for a server or build you started in the background passes that command\'s process_id, so the wait fails as soon as it dies instead of polling a port nothing will ever open. Request independent reads, searches, checks and edits together in one response: several search_replace calls (or one edit_batch) for edits that do not depend on each other, not one edit per response. Start a task by requesting everything you can already name in one response, such as the failing command together with the files it points to. Calls in one response run in order, so run the tests in the same response as the edits they check instead of spending a turn to start them. For wide searches across many files or directories, delegate to an explore Task, which returns a summary instead of raw results. When a tool result says its full output was saved to a file, page through that file with read_file instead of re-running the command. Keep each tool call\'s arguments short and plain: put a long script, prompt or document in a file with write_file and pass its path, since a long escaped value can be refused by the model service.';

/** One-line label for tool cards and subagent progress. */
export function describeWaitFor(request: WaitForRequest): string {
	if (request.description) return request.description;
	return request.condition === "command"
		? commandLine(request)
		: request.condition === "file"
			? `file ${request.path}`
			: request.condition === "process"
				? `process ${request.processId}`
				: request.condition === "ci_job"
					? request.ciJob
						? `job ${request.ciJob} in pipeline ${request.ciPipelineId}`
						: `pipeline ${request.ciPipelineId}`
					: `task ${request.taskId}`;
}

/** Daemon-backed dependencies: polls run through the daemon's process
 * managers with no shell, files resolve inside `root`. */
export function daemonWaitDeps(options: {
	root: string;
	/** Runs status polls; rooted at `root` (it enforces the cwd boundary). */
	runner: ProcessManager;
	/** Managers whose background processes a wait can watch. */
	processes: ProcessManager[];
	taskStatus: WaitDeps["taskStatus"];
	backgroundProcessIds?: () => string[];
}): WaitDeps {
	const root = resolve(options.root);
	const inside = (path: string) => {
		const target = resolve(root, path);
		if (target !== root && !target.startsWith(`${root}${sep}`))
			throw new Error("wait_for paths must be inside the workspace");
		return target;
	};
	return {
		async runCommand(command, args, cwd, timeoutMs, outputCapBytes) {
			const started = await options.runner.start({
				command,
				args,
				...(cwd ? { cwd } : {}),
				timeoutMs,
				outputCapBytes: outputCapBytes ?? 64_000,
			});
			// Nothing is ever typed into a poll: a command that reads its input
			// (`cat` with no file) gets end-of-input at once instead of hanging
			// until the poll's time limit, every poll.
			options.runner.endInput(started.id);
			const result = await started.result;
			return {
				exitCode: result.exitCode,
				stdout: result.stdout,
				stderr: result.stderr,
				timedOut: result.timedOut,
			};
		},
		async statFile(path) {
			try {
				const info = await stat(inside(path));
				return { mtimeMs: info.mtimeMs, size: info.size };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return undefined;
				throw error;
			}
		},
		async readFile(path) {
			try {
				const handle = await open(inside(path), "r");
				try {
					const { size } = await handle.stat();
					const length = Math.min(size, 64_000);
					const buffer = Buffer.alloc(length);
					await handle.read(buffer, 0, length, size - length);
					return buffer.toString("utf8");
				} finally {
					await handle.close();
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return undefined;
				throw error;
			}
		},
		processStatus(id) {
			for (const manager of options.processes) {
				const snapshot = manager.snapshot(id);
				if (!snapshot) continue;
				const output = snapshot.output
					.map((chunk) => chunk.data)
					.join("")
					.slice(-256_000);
				return {
					status: snapshot.status,
					exitCode: snapshot.exit?.exitCode,
					output: output.slice(-1_500),
					text: output,
					command: [snapshot.command, ...snapshot.args].join(" ").slice(0, 120),
				};
			}
			return undefined;
		},
		taskStatus: options.taskStatus,
		...(options.backgroundProcessIds
			? { backgroundProcessIds: options.backgroundProcessIds }
			: {}),
		async sleep(ms, signal) {
			await delay(ms, undefined, { signal });
		},
		now: () => Date.now(),
	};
}
