import { kubectlSubcommand } from "@hitchquill/core";

const NAME = /^[A-Za-z0-9_.:@/-]+$/;

/** Subcommands that open a session or stay running until stopped: a tool call
 * cannot answer or interrupt them, so they would only hang. */
const NEVER_ONE_SHOT: Record<string, string> = {
	edit: "kubectl edit opens an editor; use `kubectl patch`, or `kubectl get -o yaml` then `kubectl apply -f`",
	attach:
		"kubectl attach opens an interactive stream; use `kubectl logs` or `kubectl exec -- <command>`",
	"port-forward":
		"kubectl port-forward runs until stopped, so it cannot be used from a tool call",
	proxy:
		"kubectl proxy runs until stopped, so it cannot be used from a tool call",
};

export type KubectlInput = {
	args: string[];
	context?: string;
	namespace?: string;
	cwd?: string;
	timeoutMs?: number;
};

export type KubectlRun = {
	command: "kubectl";
	args: string[];
	cwd?: string;
	timeoutMs: number;
	/** Said to the model after the output, when the command was narrowed. */
	note?: string;
};

/** Lines of a pod's log read when the request names no range. */
export const DEFAULT_LOG_TAIL = 500;

function checkedName(
	label: string,
	value: string | undefined,
): string | undefined {
	if (value === undefined || value === "") return undefined;
	if (value.startsWith("-") || !NAME.test(value) || value.length > 200)
		throw new Error(`"${value}" is not a valid ${label} name`);
	return value;
}

/**
 * The command to run for a kubectl request, or an error saying why it cannot
 * be run from a tool call. Arguments stay a list (no shell is involved). Whether
 * the command asks for approval is decided afterwards, as for any command, by the
 * chat's permission mode.
 */
export function kubectlRun(input: KubectlInput): KubectlRun {
	if (input.args.some((arg) => arg.includes("\0")))
		throw new Error("an argument contains an invalid character");
	const sub = kubectlSubcommand(input.args);
	if (!sub)
		throw new Error("give kubectl a command, such as get, describe or apply");
	const rest = input.args.slice(sub.index + 1);
	const advice = NEVER_ONE_SHOT[sub.name];
	if (advice) throw new Error(advice);
	const interactive = (arg: string) =>
		arg === "--stdin" ||
		arg === "--tty" ||
		/^-[a-zA-Z]*[it][a-zA-Z]*$/.test(arg);
	if (
		["exec", "run", "debug"].includes(sub.name) &&
		rest
			.slice(0, rest.indexOf("--") < 0 ? rest.length : rest.indexOf("--"))
			.some(interactive)
	)
		throw new Error(
			`kubectl ${sub.name} cannot be interactive here (no -i/-t); run one command with \`-- <command>\``,
		);
	if (
		sub.name === "logs" &&
		rest.some(
			(arg) =>
				arg === "-f" || arg === "--follow" || arg.startsWith("--follow="),
		)
	)
		throw new Error(
			"kubectl logs --follow never ends; read recent lines with --tail=200 and ask again later",
		);
	if (
		["get", "describe", "events"].includes(sub.name) &&
		rest.some((arg) => arg === "-w" || /^--watch(-only)?(=|$)/.test(arg))
	)
		throw new Error(
			"--watch never ends; read the current state, or use wait_for to wait for a condition",
		);
	const context = checkedName("context", input.context);
	const namespace = checkedName("namespace", input.namespace);
	const lookups = new Set([
		"get",
		"describe",
		"top",
		"logs",
		"events",
		"version",
		"api-resources",
		"api-versions",
	]);
	const addTimeout =
		lookups.has(sub.name) &&
		!input.args.some((arg) => /^--request-timeout(=|$)/.test(arg));
	// A whole pod log can be hundreds of thousands of lines, and almost always
	// only the end matters. Say so rather than silently narrowing.
	const addTail =
		sub.name === "logs" &&
		!rest.some((arg) =>
			/^(--tail|--since|--since-time|--limit-bytes)(=|$)/.test(arg),
		);
	return {
		command: "kubectl",
		args: [
			...(context ? [`--context=${context}`] : []),
			...(namespace ? [`--namespace=${namespace}`] : []),
			...input.args,
			...(addTimeout ? ["--request-timeout=60s"] : []),
			...(addTail ? [`--tail=${DEFAULT_LOG_TAIL}`] : []),
		],
		...(input.cwd ? { cwd: input.cwd } : {}),
		timeoutMs: input.timeoutMs ?? 120_000,
		...(addTail
			? {
					note: `[kubectl logs showed the last ${DEFAULT_LOG_TAIL} lines because no range was given. Use --tail=N, --since=10m or --since-time to see more or a different part.]`,
				}
			: {}),
	};
}
