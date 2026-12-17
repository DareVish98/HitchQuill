import { open } from "node:fs/promises";
import {
	chatSupportLines,
	type ExitInfo,
	type SupportChat,
	scrubLine,
	supportDetails,
} from "@hitchquill/core/support";

export type { ExitInfo, SupportChat };
export { chatSupportLines, scrubLine, supportDetails };

/**
 * What happens when the daemon dies. Plain data and pure functions, so the
 * rules can be tested without the editor: when to retry, what a business user
 * is told, what goes into a support report, and what is sent to the server
 * about a crash (never any chat content or log text).
 */

/** Failures a timer cannot fix: retrying only repeats them. */
const PERMANENT = /SESSION_STORE_KEY_(?:MISSING|INVALID|MISMATCH)/;

export const BUSINESS_SLOW_RETRY_MS = 60_000;

export function retryPlan(input: {
	business: boolean;
	/** Consecutive failures so far, starting at 1. */
	attempt: number;
	failure?: string;
}): { retry: boolean; delayMs: number } {
	if (input.failure && PERMANENT.test(input.failure))
		return { retry: false, delayMs: 0 };
	const delayMs = Math.min(
		2_000 * 2 ** (Math.max(1, input.attempt) - 1),
		input.business ? BUSINESS_SLOW_RETRY_MS : 30_000,
	);
	// Nobody should be left with a daemon that stays down, so HitchQuill keeps
	// trying (and restarts the daemon when it cannot connect); only a failure
	// a timer cannot fix stops it, above.
	return { retry: true, delayMs };
}

export type BannerAction = { label: string; type: string };

/** The connection banner above the composer. */
export function connectionBanner(input: {
	business: boolean;
	state: "connected" | "disconnected" | "reconnecting";
	detail?: string;
	reconnected?: boolean;
}): {
	text: string;
	kind: "info" | "warning" | "error";
	action?: BannerAction;
} {
	const { business, state } = input;
	if (state === "connected")
		return input.reconnected
			? {
					text: business
						? "HitchQuill is back. Your chats are safe."
						: "Reconnected to the HitchQuill daemon.",
					kind: "info",
				}
			: { text: "", kind: "info" };
	if (state === "reconnecting")
		return {
			text: business
				? "HitchQuill lost its connection and is reconnecting. Your chats are safe."
				: (input.detail ?? "Reconnecting to the HitchQuill daemon…"),
			kind: "warning",
		};
	return business
		? {
				text: "HitchQuill can't reconnect right now. Your chats are safe. Restarting usually fixes it.",
				kind: "warning",
				action: { label: "Restart HitchQuill", type: "restartHitchQuill" },
			}
		: {
				text:
					input.detail ??
					"Draft saved locally. Configure a HitchQuill model provider when you are ready to send.",
				kind: "info",
				action: { label: "Provider setup", type: "provider" },
			};
}

/** Startup failures in words a business user can act on. */
export function plainStartupMessage(
	errorCode: string | undefined,
	fallback: string | undefined,
): string {
	if (errorCode?.startsWith("SESSION_STORE_KEY"))
		return "HitchQuill can't open your saved chats right now.";
	if (errorCode?.startsWith("CREDENTIAL_"))
		return "HitchQuill can't reach your computer's secure storage. Unlock it and try again.";
	if (errorCode === "DAEMON_RESTART_LIMIT_REACHED")
		return "HitchQuill keeps stopping.";
	return fallback
		? "HitchQuill could not finish starting."
		: "HitchQuill could not start.";
}

/** The recovery choices a business user sees; the rest are for developers. */
export function businessRecoveryActions(actions: readonly string[]): string[] {
	return actions.filter((action) => action === "retry-credential-access");
}

/** The most recent daemon log lines, held in memory only. */
export class LogTail {
	private readonly buffer: string[] = [];
	private partial = "";

	constructor(private readonly capacity = 80) {}

	push(chunk: string): void {
		const text = this.partial + chunk;
		const lines = text.split(/\r?\n/);
		this.partial = lines.pop() ?? "";
		for (const line of lines) if (line.trim()) this.buffer.push(line);
		if (this.buffer.length > this.capacity)
			this.buffer.splice(0, this.buffer.length - this.capacity);
	}

	lines(count = 40, home?: string): string[] {
		const all = this.partial.trim()
			? [...this.buffer, this.partial]
			: this.buffer;
		return all.slice(-count).map((line) => scrubLine(line, home));
	}
}

/**
 * The last lines of a daemon log file, credentials and the home folder
 * removed. The shared daemon writes straight to a file, not to the window, so
 * this is where its log reaches a support report. A missing file gives none.
 */
export async function tailLogFile(
	path: string | undefined,
	count = 40,
	home?: string,
	maxBytes = 64 * 1024,
): Promise<string[]> {
	if (!path) return [];
	const file = await open(path, "r").catch(() => undefined);
	if (!file) return [];
	try {
		const size = (await file.stat()).size;
		const length = Math.min(size, maxBytes);
		if (length === 0) return [];
		const buffer = Buffer.alloc(length);
		await file.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split(/\r?\n/);
		// A tail that starts mid-file begins with a cut-off line; drop it.
		if (size > length) lines.shift();
		return lines
			.filter((line) => line.trim())
			.slice(-count)
			.map((line) => scrubLine(line, home));
	} catch {
		return [];
	} finally {
		await file.close().catch(() => undefined);
	}
}

export type CrashEvent = {
	type: "daemon-crash" | "daemon-restart-failed" | "startup-failed";
	appVersion: string;
	edition: "business" | "developer";
	os: string;
	exitCode?: number;
	signal?: string;
	phase?: string;
	errorCode?: string;
	attempt?: number;
};

/** What the server hears about a crash: codes and counts, never any text from the daemon. */
export function crashEvent(input: {
	type: CrashEvent["type"];
	appVersion: string;
	edition: "business" | "developer";
	os: string;
	exit?: Pick<ExitInfo, "code" | "signal" | "phase">;
	errorCode?: string;
	attempt?: number;
}): CrashEvent {
	const clip = (value: string | null | undefined, max: number) =>
		value
			? value.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, max) || undefined
			: undefined;
	return {
		type: input.type,
		appVersion: clip(input.appVersion, 40) ?? "unknown",
		edition: input.edition,
		os: clip(input.os, 40) ?? "unknown",
		...(typeof input.exit?.code === "number"
			? { exitCode: input.exit.code }
			: {}),
		...(clip(input.exit?.signal, 20)
			? { signal: clip(input.exit?.signal, 20) }
			: {}),
		...(clip(input.exit?.phase, 40)
			? { phase: clip(input.exit?.phase, 40) }
			: {}),
		...(clip(input.errorCode, 64)
			? { errorCode: clip(input.errorCode, 64) }
			: {}),
		...(input.attempt !== undefined
			? { attempt: Math.min(1000, input.attempt) }
			: {}),
	};
}

/** At most `limit` reports per hour, so a crash loop cannot flood the server. */
export class CrashReportLimiter {
	private readonly times: number[] = [];

	constructor(
		private readonly limit = 10,
		private readonly windowMs = 60 * 60_000,
	) {}

	allow(now = Date.now()): boolean {
		while (this.times.length && now - (this.times[0] ?? 0) > this.windowMs)
			this.times.shift();
		if (this.times.length >= this.limit) return false;
		this.times.push(now);
		return true;
	}
}

/** Process-wide hooks: the transports report, the extension listens. */
export const recentDaemonLog = new LogTail();
let lastExit: ExitInfo | undefined;
const crashListeners = new Set<(exit: ExitInfo, attempt: number) => void>();

export function recordDaemonExit(
	exit: Omit<ExitInfo, "at">,
	attempt = 1,
): void {
	lastExit = { ...exit, at: new Date().toISOString() };
	for (const listener of crashListeners) listener(lastExit, attempt);
}

export function lastDaemonExit(): ExitInfo | undefined {
	return lastExit;
}

export function onDaemonCrash(
	listener: (exit: ExitInfo, attempt: number) => void,
): () => void {
	crashListeners.add(listener);
	return () => crashListeners.delete(listener);
}
