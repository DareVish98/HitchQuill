import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type {
	CommandSandboxBackend,
	SandboxExecution,
} from "./command-policy.js";

export type ProcessChunk = {
	processId: string;
	stream: "stdout" | "stderr";
	data: string;
	sequence: number;
};

export type ProcessResult = {
	id: string;
	command: string;
	args: string[];
	cwd: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	cancelled: boolean;
	truncated: boolean;
	startedAt: string;
	completedAt: string;
};

export type ProcessManagerOptions = {
	workspaceRoot: string;
	allowedCommands?: string[];
	allowedCwds?: string[];
	allowedEnvironment?: string[];
	defaultTimeoutMs?: number;
	maxTimeoutMs?: number;
	maxOutputBytes?: number;
	onChunk?: (chunk: ProcessChunk) => void;
	sandboxBackend?: CommandSandboxBackend;
	sandboxNetworkHosts?: string[];
	/** How many finished processes (with their output) are kept for later
	 * inspection or restart; the oldest are dropped first. Default 100. */
	maxCompleted?: number;
	/** How long a finished process is kept, in milliseconds. Default 1 hour. */
	completedTtlMs?: number;
	/** After the process exits, how long to wait for its output streams to
	 * close before finishing anyway (a background grandchild can hold them
	 * open forever). Default 1500. */
	streamGraceMs?: number;
};

export type ProcessStart = {
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	outputCapBytes?: number;
	sandbox?: boolean | SandboxExecution;
};

export type ManagedProcessSnapshot = {
	id: string;
	status: "running" | "exited" | "cancelled" | "failed";
	command: string;
	args: string[];
	cwd: string;
	output: ProcessChunk[];
	nextCursor: number;
	exit?: ProcessResult;
};

type ActiveProcess = {
	child: ChildProcessWithoutNullStreams;
	cancelled: boolean;
	result: Promise<ProcessResult>;
	input: ProcessStart;
	cwd: string;
	output: ProcessChunk[];
};

export class ProcessManager {
	private readonly active = new Map<string, ActiveProcess>();
	private readonly completed = new Map<string, ManagedProcessSnapshot>();
	/** What each finished process was started with, so a restart keeps its
	 * sandbox, environment, timeout and output cap. */
	private readonly completedInputs = new Map<string, ProcessStart>();
	private readonly completedAt = new Map<string, number>();

	constructor(private readonly options: ProcessManagerOptions) {}

	/** Remembers a finished process, forgetting the oldest beyond the limits so
	 * a long-lived daemon does not hold every run's output for good. */
	private remember(
		id: string,
		snapshot: ManagedProcessSnapshot,
		input: ProcessStart,
	): void {
		this.completed.set(id, snapshot);
		this.completedInputs.set(id, { ...input, args: [...(input.args ?? [])] });
		this.completedAt.set(id, Date.now());
		const ttl = this.options.completedTtlMs ?? 60 * 60_000;
		const max = Math.max(1, this.options.maxCompleted ?? 100);
		for (const [key, finished] of this.completedAt) {
			if (Date.now() - finished > ttl) this.forget(key);
			else break; // oldest first: the rest are newer
		}
		while (this.completed.size > max) {
			const oldest = this.completed.keys().next().value;
			if (oldest === undefined) break;
			this.forget(oldest);
		}
	}

	private forget(id: string): boolean {
		this.completedInputs.delete(id);
		this.completedAt.delete(id);
		return this.completed.delete(id);
	}

	async start(
		input: ProcessStart,
	): Promise<{ id: string; result: Promise<ProcessResult> }> {
		if (
			this.options.allowedCommands?.length &&
			!this.options.allowedCommands.includes(input.command)
		)
			throw new Error(`command is not allowed: ${input.command}`);
		const cwd = await this.safeCwd(input.cwd);
		const requestedEnvironment: Record<string, string> = {};
		for (const [key, value] of Object.entries(input.env ?? {})) {
			if (!this.options.allowedEnvironment?.includes(key))
				throw new Error(`environment variable is not allowed: ${key}`);
			requestedEnvironment[key] = value;
		}
		let command = input.command;
		let args = input.args ?? [];
		let launchCwd = cwd;
		let env: NodeJS.ProcessEnv = { ...process.env, ...requestedEnvironment };
		if (input.sandbox) {
			const backend = this.options.sandboxBackend;
			if (!backend?.available) {
				throw new Error(
					backend?.limitation ??
						"sandbox requested but no constrained backend is available",
				);
			}
			const sandbox =
				typeof input.sandbox === "object"
					? input.sandbox
					: { profile: "workspace-write" as const };
			const launch = await backend.prepare({
				command,
				args,
				cwd,
				workspaceRoot: this.options.workspaceRoot,
				env: requestedEnvironment,
				networkHosts: this.options.sandboxNetworkHosts ?? [],
				profile: sandbox.profile,
				writablePaths: sandbox.writablePaths ?? [],
			});
			command = launch.command;
			args = launch.args;
			launchCwd = launch.cwd;
			env = launch.env;
		}
		// Reads such as `git status` must not rewrite .git/index while the agent
		// works: Code's Git extension watches it and flashes its sync icon each
		// time. Writes (add, commit) still take their locks.
		env = { GIT_OPTIONAL_LOCKS: "0", ...env };
		const id = randomUUID();
		const startedAt = new Date().toISOString();
		const child = spawn(command, args, {
			cwd: launchCwd,
			env,
			stdio: "pipe",
			shell: false,
			detached: process.platform !== "win32",
		});
		const active: ActiveProcess = {
			child,
			cancelled: false,
			result: Promise.resolve(undefined as never),
			input: { ...input, args: [...(input.args ?? [])] },
			cwd,
			output: [],
		};
		const timeoutMs = Math.min(
			input.timeoutMs ?? this.options.defaultTimeoutMs ?? 60_000,
			this.options.maxTimeoutMs ?? 10 * 60_000,
		);
		const cap = Math.max(
			1,
			Math.min(
				input.outputCapBytes ?? this.options.maxOutputBytes ?? 1_000_000,
				this.options.maxOutputBytes ?? 1_000_000,
			),
		);
		active.result = new Promise<ProcessResult>((resolveResult, reject) => {
			let stdout = "";
			let stderr = "";
			let bytes = 0;
			let sequence = 0;
			let timedOut = false;
			let truncated = false;
			const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
				const remaining = cap - bytes;
				if (remaining <= 0) {
					truncated = true;
					return;
				}
				const accepted = chunk.subarray(0, remaining);
				bytes += accepted.byteLength;
				if (accepted.byteLength < chunk.byteLength) truncated = true;
				const data = accepted.toString();
				if (stream === "stdout") stdout += data;
				else stderr += data;
				const event = {
					processId: id,
					stream,
					data,
					sequence: sequence++,
				} satisfies ProcessChunk;
				active.output.push(event);
				this.options.onChunk?.(event);
			};
			child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
			child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
			let hardStop: NodeJS.Timeout | undefined;
			const timer = setTimeout(() => {
				timedOut = true;
				this.killTree(child);
				// A process that cannot be killed (stuck in the kernel on a hung
				// mount) never emits exit; finish without it so nothing waits for
				// ever on this result.
				hardStop = setTimeout(() => finish(null, "SIGKILL"), 10_000);
				hardStop.unref();
			}, timeoutMs);
			let finished = false;
			let exitTimer: NodeJS.Timeout | undefined;
			child.once("error", (error) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				if (exitTimer) clearTimeout(exitTimer);
				this.active.delete(id);
				this.remember(
					id,
					{
						id,
						status: "failed",
						command: input.command,
						args: input.args ?? [],
						cwd,
						output: [...active.output],
						nextCursor: active.output.length,
					},
					input,
				);
				reject(error);
			});
			// `close` waits for every output stream to end, and a background
			// grandchild that inherited them can hold them open for ever. So once
			// the process itself has exited, wait a short grace for the output and
			// then finish with what has arrived.
			child.once("exit", (exitCode, signal) => {
				exitTimer = setTimeout(
					() => finish(exitCode, signal),
					this.options.streamGraceMs ?? 1_500,
				);
			});
			child.once("close", (exitCode, signal) => finish(exitCode, signal));
			const finish = (
				exitCode: number | null,
				signal: NodeJS.Signals | null,
			) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				if (exitTimer) clearTimeout(exitTimer);
				if (hardStop) clearTimeout(hardStop);
				this.active.delete(id);
				child.stdout.destroy();
				child.stderr.destroy();
				const result = {
					id,
					command: input.command,
					args: input.args ?? [],
					cwd,
					exitCode,
					signal,
					stdout,
					stderr,
					timedOut,
					cancelled: active.cancelled,
					truncated,
					startedAt,
					completedAt: new Date().toISOString(),
				} satisfies ProcessResult;
				this.remember(
					id,
					{
						id,
						status: active.cancelled
							? "cancelled"
							: exitCode === 0
								? "exited"
								: "failed",
						command: input.command,
						args: input.args ?? [],
						cwd,
						output: [...active.output],
						nextCursor: active.output.length,
						exit: result,
					},
					input,
				);
				resolveResult(result);
			};
		});
		this.active.set(id, active);
		return { id, result: active.result };
	}

	async run(input: ProcessStart): Promise<ProcessResult> {
		return (await this.start(input)).result;
	}

	cancel(id: string): boolean {
		const active = this.active.get(id);
		if (!active) return false;
		active.cancelled = true;
		this.killTree(active.child);
		return true;
	}

	list(): string[] {
		return [...this.active.keys()];
	}

	listSnapshots(includeExited = true): ManagedProcessSnapshot[] {
		const running = [...this.active.entries()].map(([id, item]) => ({
			id,
			status: "running" as const,
			command: item.input.command,
			args: item.input.args ?? [],
			cwd: item.cwd,
			output: [...item.output],
			nextCursor: item.output.length,
		}));
		return includeExited ? [...running, ...this.completed.values()] : running;
	}

	snapshot(
		id: string,
		cursor = 0,
		limitBytes = 1_000_000,
	): ManagedProcessSnapshot | undefined {
		const snapshot = this.listSnapshots(true).find((item) => item.id === id);
		if (!snapshot) return undefined;
		let bytes = 0;
		const output = snapshot.output.slice(cursor).filter((chunk) => {
			bytes += Buffer.byteLength(chunk.data);
			return bytes <= limitBytes;
		});
		return { ...snapshot, output };
	}

	write(id: string, data: string): boolean {
		const active = this.active.get(id);
		if (!active?.child.stdin.writable) return false;
		active.child.stdin.write(data);
		return true;
	}

	endInput(id: string, data?: string): boolean {
		const active = this.active.get(id);
		if (!active?.child.stdin.writable) return false;
		active.child.stdin.end(data);
		return true;
	}

	async restart(
		id: string,
	): Promise<{ id: string; result: Promise<ProcessResult> }> {
		const active = this.active.get(id);
		const completed = this.completed.get(id);
		// A finished process is restarted exactly as it was started: with its
		// sandbox, environment, timeout and output cap, never with fewer limits.
		const input =
			active?.input ??
			this.completedInputs.get(id) ??
			(completed
				? {
						command: completed.command,
						args: completed.args,
						cwd: completed.cwd,
					}
				: undefined);
		if (!input) throw new Error(`unknown process: ${id}`);
		if (active) this.cancel(id);
		return this.start(input);
	}

	close(id: string): boolean {
		if (this.cancel(id)) return true;
		return this.forget(id);
	}

	/** Stops the process and everything it started: SIGTERM to its group, then
	 * SIGKILL to the whole group (not only the leader) if anything is still
	 * running after a grace period. */
	private killTree(child: ChildProcessWithoutNullStreams): void {
		const group = process.platform !== "win32" ? child.pid : undefined;
		if (child.exitCode !== null && !group) return;
		try {
			if (group) process.kill(-group, "SIGTERM");
			else child.kill("SIGTERM");
		} catch {
			child.kill("SIGTERM");
		}
		const timer = setTimeout(() => {
			try {
				if (group) {
					process.kill(-group, 0); // throws once the group is gone
					process.kill(-group, "SIGKILL");
				} else if (child.exitCode === null) child.kill("SIGKILL");
			} catch {
				// Nothing left to stop.
			}
		}, 2_000);
		timer.unref();
	}

	private async safeCwd(candidate = "."): Promise<string> {
		const root = await realpath(this.options.workspaceRoot);
		const cwd = resolve(root, candidate);
		if (cwd !== root && !cwd.startsWith(`${root}${sep}`))
			throw new Error("cwd is outside the workspace");
		const actual = await realpath(cwd);
		if (actual !== root && !actual.startsWith(`${root}${sep}`))
			throw new Error("cwd escapes the workspace");
		if (this.options.allowedCwds?.length) {
			const allowed = this.options.allowedCwds.map((entry) =>
				resolve(root, entry),
			);
			if (
				!allowed.some(
					(entry) => actual === entry || actual.startsWith(`${entry}${sep}`),
				)
			)
				throw new Error("cwd is not allowlisted");
		}
		return actual;
	}
}
