export const daemonStartupPhases = [
	"spawning",
	"credential-bootstrap",
	"storage-open",
	"protocol-initialized",
	"provider-checked",
	"ready",
] as const;

export type DaemonStartupPhase = (typeof daemonStartupPhases)[number];
export type DaemonReadinessState =
	| "starting"
	| "ready"
	| "degraded"
	| "failed"
	| "stopped";
export type DaemonRecoveryAction =
	| "retry-credential-access"
	| "import-recovery-key"
	| "archive-unreadable-store"
	| "create-new-store"
	| "configure-provider"
	| "open-diagnostics";

export type DaemonReadiness = {
	phase: DaemonStartupPhase;
	state: DaemonReadinessState;
	errorCode?: string;
	message?: string;
	diagnosticsReference?: string;
	recoveryActions: DaemonRecoveryAction[];
};

export type StartupFailure = Required<
	Pick<
		DaemonReadiness,
		"errorCode" | "message" | "diagnosticsReference" | "recoveryActions"
	>
>;

const HISTORY_ACTIONS: DaemonRecoveryAction[] = [
	"retry-credential-access",
	"import-recovery-key",
	"archive-unreadable-store",
	"create-new-store",
	"open-diagnostics",
];

/** Maps raw startup failures to stable UI errors. Known failures get a fixed
 * message; anything else shows its first line so people can act on it, and
 * the full error stays in the output channel. */
export function classifyStartupFailure(error: unknown): StartupFailure {
	const message = error instanceof Error ? error.message : String(error);
	for (const code of [
		"SESSION_STORE_KEY_MISSING",
		"SESSION_STORE_KEY_INVALID",
		"SESSION_STORE_KEY_MISMATCH",
	] as const) {
		if (message.includes(code)) {
			return {
				errorCode: code,
				message:
					code === "SESSION_STORE_KEY_MISSING"
						? "HitchQuill cannot access the key for encrypted chat history."
						: code === "SESSION_STORE_KEY_INVALID"
							? "The selected HitchQuill history recovery key is invalid."
							: "HitchQuill can't open this project's saved chats right now. Try again; if it keeps happening, restore the recovery key or start a fresh history.",
				diagnosticsReference: "hitchquill://diagnostics/session-store",
				recoveryActions: [...HISTORY_ACTIONS],
			};
		}
	}
	const credentialReason =
		error && typeof error === "object" && "reason" in error
			? String((error as { reason?: unknown }).reason)
			: undefined;
	if (
		credentialReason === "locked" ||
		credentialReason === "cancelled" ||
		credentialReason === "timeout" ||
		credentialReason === "unavailable"
	) {
		return {
			errorCode: `CREDENTIAL_${credentialReason.toUpperCase()}`,
			message:
				credentialReason === "locked"
					? "Secure credential storage is locked. Unlock it, then retry."
					: credentialReason === "cancelled"
						? "Credential access was cancelled. Retry when you are ready."
						: credentialReason === "timeout"
							? "Credential access timed out. Check for an operating-system prompt, then retry."
							: "Secure credential storage is unavailable.",
			diagnosticsReference: "hitchquill://diagnostics/credentials",
			recoveryActions: ["retry-credential-access", "open-diagnostics"],
		};
	}
	return {
		errorCode: "DAEMON_INITIALIZATION_FAILED",
		// The first line only (e.g. "spawn node ENOENT", an exit code): enough
		// to act on; the full error stays in the output channel.
		message: `HitchQuill could not finish starting: ${firstLine(message)}`,
		diagnosticsReference: "hitchquill://diagnostics/daemon",
		recoveryActions: ["open-diagnostics"],
	};
}

function firstLine(message: string): string {
	const line = message.split("\n")[0].trim() || "unknown error";
	const brief = line.length > 160 ? `${line.slice(0, 157)}…` : line;
	return /[.!?…]$/.test(brief) ? brief : `${brief}.`;
}

export class RestartFailureLimiter {
	private signature?: string;
	private count = 0;

	constructor(
		private readonly maxIdenticalFailures = 3,
		private readonly baseDelayMs = 2_000,
	) {}

	record(error: unknown): { retry: boolean; attempt: number; delayMs: number } {
		const signature = stableFailureSignature(error);
		if (signature !== this.signature) {
			this.signature = signature;
			this.count = 0;
		}
		this.count++;
		return {
			retry: this.count < this.maxIdenticalFailures,
			attempt: this.count,
			delayMs: Math.min(this.baseDelayMs * 2 ** (this.count - 1), 30_000),
		};
	}

	reset(): void {
		this.signature = undefined;
		this.count = 0;
	}
}

function stableFailureSignature(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message
		.replace(/\b\d+\b/g, "#")
		.replace(/0x[a-f0-9]+/gi, "0x#")
		.slice(0, 500);
}
