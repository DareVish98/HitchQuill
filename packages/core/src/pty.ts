import { randomUUID } from "node:crypto";
import { chmod, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import type { IPty } from "node-pty";
import type { ProcessChunk, ProcessResult, ProcessStart } from "./process.js";

const { spawn } = createRequire(import.meta.url)(
	"node-pty",
) as typeof import("node-pty");

export type PtyStart = ProcessStart & {
	columns?: number;
	rows?: number;
};

type PtyRecord = {
	id: string;
	pty: IPty;
	input: PtyStart;
	cwd: string;
	startedAt: string;
	status: "running" | "exited" | "cancelled" | "failed";
	cancelled: boolean;
	output: ProcessChunk[];
	firstCursor: number;
	nextCursor: number;
	outputBytes: number;
	ports: Map<number, PtyPort>;
	portScanTail: string;
	exit?: ProcessResult;
};

export type PtySnapshot = {
	id: string;
	kind: "pty";
	status: PtyRecord["status"];
	command: string;
	args: string[];
	cwd: string;
	columns: number;
	rows: number;
	output: ProcessChunk[];
	firstCursor: number;
	nextCursor: number;
	truncated: boolean;
	exit?: ProcessResult;
	ports: PtyPort[];
};

export type PtyPort = {
	port: number;
	url: string;
	host: "localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]";
	firstSeenAt: string;
};

export type PtyManagerOptions = {
	workspaceRoot: string;
	allowedCommands?: string[];
	allowedCwds?: string[];
	allowedEnvironment?: string[];
	maxScrollbackBytes?: number;
	/** How many exited terminals (with their scrollback) are kept; the oldest
	 * are dropped first. Default 50. */
	maxCompleted?: number;
	onChunk?: (chunk: ProcessChunk) => void;
};

/**
 * Cross-platform terminal manager backed by node-pty (Unix PTYs and Windows
 * ConPTY). Commands are always spawned directly: shell parsing is deliberately
 * excluded so policy checks apply to the executable that is actually launched.
 */
export class PtyManager {
	private readonly records = new Map<string, PtyRecord>();

	constructor(private readonly options: PtyManagerOptions) {}

	async start(input: PtyStart): Promise<{ id: string }> {
		await ensureSpawnHelperExecutable();
		if (
			this.options.allowedCommands?.length &&
			!this.options.allowedCommands.includes(input.command)
		) {
			throw new Error(`command is not allowed: ${input.command}`);
		}
		const cwd = await this.safeCwd(input.cwd);
		const requestedEnvironment: Record<string, string> = {};
		for (const [key, value] of Object.entries(input.env ?? {})) {
			if (!this.options.allowedEnvironment?.includes(key)) {
				throw new Error(`environment variable is not allowed: ${key}`);
			}
			requestedEnvironment[key] = value;
		}
		if (input.sandbox) {
			throw new Error(
				"PTY sandbox launch is unavailable; refusing an unsandboxed fallback",
			);
		}
		const id = randomUUID();
		const columns = input.columns ?? 80;
		const rows = input.rows ?? 24;
		const terminal = spawn(input.command, input.args ?? [], {
			name: process.env.TERM ?? "xterm-256color",
			cols: columns,
			rows,
			cwd,
			env: { ...process.env, ...requestedEnvironment } as Record<
				string,
				string
			>,
		});
		const record: PtyRecord = {
			id,
			pty: terminal,
			input: { ...input, args: [...(input.args ?? [])], columns, rows },
			cwd,
			startedAt: new Date().toISOString(),
			status: "running",
			cancelled: false,
			output: [],
			firstCursor: 0,
			nextCursor: 0,
			outputBytes: 0,
			ports: new Map(),
			portScanTail: "",
		};
		this.records.set(id, record);
		terminal.onData((data) => this.append(record, data));
		terminal.onExit(({ exitCode, signal }) => {
			if (record.status !== "running") return;
			record.status = record.cancelled
				? "cancelled"
				: exitCode === 0
					? "exited"
					: "failed";
			record.exit = {
				id,
				command: input.command,
				args: input.args ?? [],
				cwd,
				exitCode,
				signal: signal ? (`SIG${signal}` as NodeJS.Signals) : null,
				stdout: record.output.map((chunk) => chunk.data).join(""),
				stderr: "",
				timedOut: false,
				cancelled: record.cancelled,
				truncated: record.firstCursor > 0,
				startedAt: record.startedAt,
				completedAt: new Date().toISOString(),
			};
			this.evictExited();
		});
		return { id };
	}

	/** Drops the oldest exited terminals beyond the limit, so a long-lived
	 * daemon does not keep every finished terminal's scrollback for good. */
	private evictExited(): void {
		const max = Math.max(1, this.options.maxCompleted ?? 50);
		const exited = [...this.records.values()].filter(
			(item) => item.status !== "running",
		);
		for (const stale of exited.slice(0, Math.max(0, exited.length - max)))
			this.records.delete(stale.id);
	}

	write(id: string, data: string): boolean {
		const record = this.records.get(id);
		if (record?.status !== "running") return false;
		record.pty.write(data);
		return true;
	}

	resize(id: string, columns: number, rows: number): boolean {
		const record = this.records.get(id);
		if (record?.status !== "running") return false;
		record.pty.resize(columns, rows);
		record.input.columns = columns;
		record.input.rows = rows;
		return true;
	}

	signal(id: string, signal: NodeJS.Signals): boolean {
		const record = this.records.get(id);
		if (record?.status !== "running") return false;
		record.pty.kill(signal);
		return true;
	}

	snapshot(
		id: string,
		cursor = 0,
		limitBytes = 1_000_000,
	): PtySnapshot | undefined {
		const record = this.records.get(id);
		if (!record) return undefined;
		let bytes = 0;
		const output = record.output.filter((chunk) => {
			if (chunk.sequence < Math.max(cursor, record.firstCursor)) return false;
			const size = Buffer.byteLength(chunk.data);
			if (bytes + size > limitBytes) return false;
			bytes += size;
			return true;
		});
		return {
			id,
			kind: "pty",
			status: record.status,
			command: record.input.command,
			args: record.input.args ?? [],
			cwd: record.cwd,
			columns: record.input.columns ?? 80,
			rows: record.input.rows ?? 24,
			output,
			firstCursor: record.firstCursor,
			nextCursor: record.nextCursor,
			truncated: cursor < record.firstCursor,
			exit: record.exit,
			ports: [...record.ports.values()].sort(
				(left, right) => left.port - right.port,
			),
		};
	}

	list(includeExited = true): PtySnapshot[] {
		return [...this.records.keys()]
			.map((id) => this.snapshot(id) as PtySnapshot)
			.filter((item) => includeExited || item.status === "running");
	}

	async restart(id: string): Promise<{ id: string }> {
		const record = this.records.get(id);
		if (!record) throw new Error(`unknown terminal: ${id}`);
		if (record.status === "running") await this.terminate(record);
		return this.start(record.input);
	}

	async close(id: string): Promise<boolean> {
		const record = this.records.get(id);
		if (!record) return false;
		if (record.status === "running") await this.terminate(record);
		return this.records.delete(id);
	}

	async closeAll(): Promise<void> {
		await Promise.all([...this.records.keys()].map((id) => this.close(id)));
	}

	private append(record: PtyRecord, data: string): void {
		const chunk = {
			processId: record.id,
			stream: "stdout" as const,
			data,
			sequence: record.nextCursor++,
		};
		record.output.push(chunk);
		for (const port of discoverPorts(`${record.portScanTail}${data}`)) {
			if (!record.ports.has(port.port)) record.ports.set(port.port, port);
		}
		record.portScanTail = `${record.portScanTail}${data}`.slice(-512);
		record.outputBytes += Buffer.byteLength(data);
		const cap = this.options.maxScrollbackBytes ?? 4_000_000;
		while (record.outputBytes > cap && record.output.length > 1) {
			const removed = record.output.shift();
			if (!removed) break;
			record.outputBytes -= Buffer.byteLength(removed.data);
			record.firstCursor = removed.sequence + 1;
		}
		this.options.onChunk?.(chunk);
	}

	private async terminate(record: PtyRecord): Promise<void> {
		record.cancelled = true;
		record.pty.kill("SIGTERM");
		await new Promise<void>((resolveDone) => {
			const timer = setTimeout(() => {
				if (record.status === "running") record.pty.kill("SIGKILL");
				resolveDone();
			}, 2_000);
			timer.unref();
			const check = setInterval(() => {
				if (record.status === "running") return;
				clearInterval(check);
				clearTimeout(timer);
				resolveDone();
			}, 10);
			check.unref();
		});
	}

	private async safeCwd(candidate = "."): Promise<string> {
		const root = await realpath(this.options.workspaceRoot);
		const cwd = resolve(root, candidate);
		if (cwd !== root && !cwd.startsWith(`${root}${sep}`)) {
			throw new Error("cwd is outside the workspace");
		}
		const actual = await realpath(cwd);
		if (actual !== root && !actual.startsWith(`${root}${sep}`)) {
			throw new Error("cwd escapes the workspace");
		}
		if (this.options.allowedCwds?.length) {
			const allowed = this.options.allowedCwds.map((entry) =>
				resolve(root, entry),
			);
			if (
				!allowed.some(
					(entry) => actual === entry || actual.startsWith(`${entry}${sep}`),
				)
			) {
				throw new Error("cwd is not allowlisted");
			}
		}
		return actual;
	}
}

function discoverPorts(text: string): PtyPort[] {
	const found = new Map<number, PtyPort>();
	const pattern =
		/https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?:\/[^\s]*)?/g;
	for (const match of text.matchAll(pattern)) {
		const port = Number(match[2]);
		if (port < 1 || port > 65_535 || found.has(port)) continue;
		const host = match[1] as PtyPort["host"];
		const raw = match[0];
		found.set(port, {
			port,
			host,
			url: raw.replace("0.0.0.0", "127.0.0.1"),
			firstSeenAt: new Date().toISOString(),
		});
	}
	return [...found.values()].sort((left, right) => left.port - right.port);
}

let helperReady: Promise<void> | undefined;

function ensureSpawnHelperExecutable(): Promise<void> {
	if (process.platform === "win32") return Promise.resolve();
	helperReady ??= (async () => {
		const require = createRequire(import.meta.url);
		const entry = require.resolve("node-pty");
		const helper = resolve(
			dirname(dirname(entry)),
			"prebuilds",
			`${process.platform}-${process.arch}`,
			"spawn-helper",
		);
		await chmod(helper, 0o755).catch(() => undefined);
	})();
	return helperReady;
}
