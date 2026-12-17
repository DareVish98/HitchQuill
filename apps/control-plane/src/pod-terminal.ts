import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type { KubeConnection } from "./kube-client.js";

/**
 * A terminal on a remote task's pod, for the person who started the task.
 *
 * The app connects to the control plane with a WebSocket and a short-lived
 * ticket (a browser-style WebSocket cannot send an Authorization header); the
 * control plane opens a Kubernetes exec into the pod's worker container and
 * passes bytes both ways. The person never talks to the cluster.
 *
 * App <-> control plane:
 * - from the app, text frames of JSON: {"type":"input","data":"ls\r"} and
 *   {"type":"resize","cols":120,"rows":30}
 * - to the app, binary frames are terminal output, and text frames are JSON:
 *   {"type":"ready"} once the shell is attached, {"type":"exit","code":0}
 *   or {"type":"exit","message":"why it could not open or ended"}
 *
 * Control plane <-> Kubernetes uses the v4.channel.k8s.io exec protocol: the
 * first byte of each binary message is the channel (0 stdin, 1 stdout,
 * 2 stderr, 3 status, 4 resize).
 */

export const TICKET_PURPOSE = "remote-task-terminal";
export const TERMINAL_PATH = "/v1/remote-tasks/terminal";
/** How long a ticket can wait before it is used. */
export const TICKET_SECONDS = 60;
/** A terminal nobody types in for this long is closed. */
export const IDLE_MS = 30 * 60_000;
/** No terminal stays open longer than this. */
export const MAX_SESSION_MS = 4 * 60 * 60_000;
/** Terminals one task may have open at once. */
export const MAX_PER_TASK = 3;
const MAX_INPUT_BYTES = 64 * 1024;

/** Opens a shell in the task's checkout: the worker clones into
 * $TMPDIR/hitchquill-worker-*\/workspace. bash when the image has it (the
 * toolchain image does), sh otherwise (the default image is Alpine). */
export const SHELL_COMMAND = [
	"/bin/sh",
	"-c",
	[
		'dir=$(ls -d "${TMPDIR:-/tmp}"/hitchquill-worker-*/workspace 2>/dev/null | head -n 1)',
		'cd "${dir:-/workspace}" 2>/dev/null || cd /workspace',
		"export TERM=xterm-256color",
		"export PS1='cloud:\\w\\$ '",
		"if command -v bash >/dev/null 2>&1; then exec bash --norc -i; else exec sh -i; fi",
	].join("; "),
];

export type TerminalTicket = {
	tenantId: string;
	userId: string;
	runId: string;
	expiresAt: number;
};

/** Where an exec goes. */
export type PodTarget = { namespace: string; pod: string; container: string };

/** Opens the Kubernetes side of an exec. Tests hand in a local server. */
export type ExecOpener = (target: PodTarget, command: string[]) => WebSocket;

export function kubeExecOpener(connection: KubeConnection): ExecOpener {
	return (target, command) => {
		const base = new URL(connection.baseUrl);
		base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
		const query = new URLSearchParams({
			container: target.container,
			stdin: "true",
			stdout: "true",
			stderr: "true",
			tty: "true",
		});
		for (const part of command) query.append("command", part);
		const url = `${base.origin}/api/v1/namespaces/${encodeURIComponent(target.namespace)}/pods/${encodeURIComponent(target.pod)}/exec?${query}`;
		return new WebSocket(url, ["v4.channel.k8s.io"], {
			headers: { authorization: `Bearer ${connection.token()}` },
			...(connection.ca ? { ca: connection.ca } : {}),
			handshakeTimeout: 15_000,
		});
	};
}

/** The exit code from an exec's status message, when it has one. */
export function execStatus(text: string): { code?: number; message?: string } {
	try {
		const status = JSON.parse(text) as {
			status?: string;
			message?: string;
			reason?: string;
			details?: { causes?: Array<{ reason?: string; message?: string }> };
		};
		if (status.status === "Success") return { code: 0 };
		const exit = status.details?.causes?.find((c) => c.reason === "ExitCode");
		if (exit?.message && /^\d+$/.test(exit.message))
			return { code: Number(exit.message) };
		return { message: status.message ?? status.reason ?? "the shell ended" };
	} catch {
		return { message: "the shell ended" };
	}
}

function sendJson(socket: WebSocket, value: unknown): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

/** Passes one app connection to and from one exec, until either ends. */
export function bridgeTerminal(
	client: WebSocket,
	exec: WebSocket,
	options: { idleMs?: number; maxMs?: number; onEnd?: () => void } = {},
): void {
	let ended = false;
	let idle: NodeJS.Timeout | undefined;
	const end = (message?: { code?: number; message?: string }) => {
		if (ended) return;
		ended = true;
		clearTimeout(idle);
		clearTimeout(limit);
		clearInterval(ping);
		if (message) sendJson(client, { type: "exit", ...message });
		client.close(1000);
		if (
			exec.readyState === WebSocket.OPEN ||
			exec.readyState === WebSocket.CONNECTING
		)
			exec.terminate();
		options.onEnd?.();
	};
	const touch = () => {
		clearTimeout(idle);
		idle = setTimeout(
			() => end({ message: "Closed after 30 minutes without typing." }),
			options.idleMs ?? IDLE_MS,
		);
		idle.unref?.();
	};
	const limit = setTimeout(
		() => end({ message: "Closed: a terminal stays open at most 4 hours." }),
		options.maxMs ?? MAX_SESSION_MS,
	);
	limit.unref?.();
	// Keeps proxies between the app and here from dropping a quiet terminal.
	const ping = setInterval(() => {
		if (client.readyState === WebSocket.OPEN) client.ping();
	}, 30_000);
	ping.unref?.();
	touch();

	// Typing before the exec is attached is held, not lost.
	const pending: Buffer[] = [];
	const toExec = (frame: Buffer) => {
		if (exec.readyState === WebSocket.OPEN) exec.send(frame);
		else pending.push(frame);
	};

	exec.on("open", () => {
		for (const frame of pending.splice(0)) exec.send(frame);
		sendJson(client, { type: "ready" });
	});
	exec.on("message", (data: Buffer, isBinary: boolean) => {
		const frame = Buffer.isBuffer(data) ? data : Buffer.from(data);
		if (!isBinary || frame.length === 0) return;
		const channel = frame[0];
		const body = frame.subarray(1);
		if (channel === 1 || channel === 2) {
			if (client.readyState === WebSocket.OPEN)
				client.send(body, { binary: true });
		} else if (channel === 3) end(execStatus(body.toString("utf8")));
	});
	exec.on("unexpected-response", (_request, response) => {
		end({
			message:
				response.statusCode === 403
					? "The cluster does not allow opening a terminal on this pod."
					: `The cluster refused the terminal (${response.statusCode}).`,
		});
	});
	exec.on("error", (error) =>
		end({ message: `Could not reach the pod: ${error.message}` }),
	);
	exec.on("close", () => end({ message: "The pod closed the terminal." }));

	client.on("message", (data: Buffer, isBinary: boolean) => {
		if (isBinary) return;
		const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
		if (Buffer.byteLength(text) > MAX_INPUT_BYTES) return;
		let message: {
			type?: string;
			data?: unknown;
			cols?: unknown;
			rows?: unknown;
		};
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (message.type === "input" && typeof message.data === "string") {
			touch();
			toExec(Buffer.concat([Buffer.from([0]), Buffer.from(message.data)]));
		} else if (message.type === "resize") {
			const cols = Number(message.cols);
			const rows = Number(message.rows);
			if (
				!Number.isInteger(cols) ||
				!Number.isInteger(rows) ||
				cols < 1 ||
				rows < 1 ||
				cols > 1000 ||
				rows > 1000
			)
				return;
			toExec(
				Buffer.concat([
					Buffer.from([4]),
					Buffer.from(JSON.stringify({ Width: cols, Height: rows })),
				]),
			);
		}
	});
	client.on("close", () => end());
	client.on("error", () => end());
}

export type TerminalServerOptions = {
	/** Opens a ticket; throws when it was tampered with. */
	openTicket: (ticket: string) => TerminalTicket;
	/** Where the task's pod is, or why there is no terminal to open. */
	target: (
		ticket: TerminalTicket,
	) => Promise<{ target: PodTarget } | { error: string }>;
	openExec: ExecOpener;
	now?: () => number;
	audit?: (ticket: TerminalTicket, event: "opened" | "closed") => void;
	idleMs?: number;
	maxMs?: number;
};

/** Accepts terminal connections on the control plane's HTTP server. */
export class TerminalServer {
	private readonly wss = new WebSocketServer({
		noServer: true,
		maxPayload: 1 << 20,
	});
	private readonly open = new Map<string, number>();

	constructor(private readonly options: TerminalServerOptions) {}

	/** For the HTTP server's "upgrade" event. True when it took the request. */
	handleUpgrade(
		request: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	): boolean {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname !== TERMINAL_PATH) return false;
		const refuse = (status: number, text: string) => {
			socket.write(
				`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
			);
			socket.destroy();
		};
		let ticket: TerminalTicket;
		try {
			ticket = this.options.openTicket(url.searchParams.get("ticket") ?? "");
		} catch {
			refuse(401, "Unauthorized");
			return true;
		}
		if (ticket.expiresAt < (this.options.now ?? Date.now)()) {
			refuse(401, "Unauthorized");
			return true;
		}
		this.wss.handleUpgrade(
			request,
			socket,
			head,
			(client) => void this.attach(client, ticket),
		);
		return true;
	}

	private async attach(
		client: WebSocket,
		ticket: TerminalTicket,
	): Promise<void> {
		const count = this.open.get(ticket.runId) ?? 0;
		if (count >= MAX_PER_TASK) {
			sendJson(client, {
				type: "exit",
				message: `This task already has ${MAX_PER_TASK} terminals open. Close one first.`,
			});
			client.close(1000);
			return;
		}
		this.open.set(ticket.runId, count + 1);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			const left = (this.open.get(ticket.runId) ?? 1) - 1;
			if (left > 0) this.open.set(ticket.runId, left);
			else this.open.delete(ticket.runId);
			this.options.audit?.(ticket, "closed");
		};
		let found: Awaited<ReturnType<TerminalServerOptions["target"]>>;
		try {
			found = await this.options.target(ticket);
		} catch (error) {
			found = {
				error: `Could not find the task's pod: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if ("error" in found) {
			sendJson(client, { type: "exit", message: found.error });
			client.close(1000);
			release();
			return;
		}
		if (client.readyState !== WebSocket.OPEN) {
			release();
			return;
		}
		this.options.audit?.(ticket, "opened");
		bridgeTerminal(client, this.options.openExec(found.target, SHELL_COMMAND), {
			...(this.options.idleMs ? { idleMs: this.options.idleMs } : {}),
			...(this.options.maxMs ? { maxMs: this.options.maxMs } : {}),
			onEnd: release,
		});
	}

	close(): void {
		for (const client of this.wss.clients) client.terminate();
		this.wss.close();
	}
}
