/**
 * What a support report says, shared by the editor extension (Copy details for
 * support) and the `hqai support` command. Pure functions: no message text
 * and no chat titles, credentials removed.
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [removed]"],
	[
		/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
		"[token removed]",
	],
	[
		/\b(?:sk|pk|ghp|gho|glpat|xox[abp]|dapi)[-_][A-Za-z0-9_-]{12,}/gi,
		"[key removed]",
	],
	[
		/\b(authorization|api[-_]?key|token|secret|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
		"$1$2[removed]",
	],
	[/\b[A-Fa-f0-9]{32,}\b/g, "[hex removed]"],
	[/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[long value removed]"],
];

/** Removes anything that looks like a credential, and the user's home path. */
export function scrubLine(line: string, home?: string): string {
	let out = line;
	for (const [pattern, replacement] of SECRET_PATTERNS)
		out = out.replace(pattern, replacement);
	if (home && home.length > 1) out = out.split(home).join("~");
	return out.length > 400 ? `${out.slice(0, 400)}…` : out;
}

export type ExitInfo = {
	code?: number | null;
	signal?: string | null;
	phase?: string;
	message?: string;
	at: string;
};

export function supportDetails(input: {
	appVersion: string;
	edition: string;
	platform: string;
	readiness?: {
		phase?: string;
		state?: string;
		errorCode?: string;
		message?: string;
	};
	lastExit?: ExitInfo;
	log: readonly string[];
	/** From chatSupportLines: this chat's own state, when asked from a chat. */
	chat?: readonly string[];
	now?: Date;
}): string {
	const lines = [
		"HitchQuill support details",
		`When: ${(input.now ?? new Date()).toISOString()}`,
		`Version: ${input.appVersion}`,
		`Edition: ${input.edition}`,
		`System: ${input.platform}`,
	];
	const r = input.readiness;
	if (r)
		lines.push(
			`State: ${r.state ?? "unknown"}${r.phase ? ` (${r.phase})` : ""}${r.errorCode ? `, ${r.errorCode}` : ""}`,
		);
	if (input.lastExit) {
		const e = input.lastExit;
		lines.push(
			`Last stop: ${e.at}, exit ${e.code ?? "none"}, signal ${e.signal ?? "none"}${e.phase ? `, during ${e.phase}` : ""}`,
		);
	}
	if (input.chat?.length) lines.push("", "This chat:", ...input.chat);
	lines.push("", "Recent log (credentials removed):", ...input.log);
	return lines.join("\n");
}

export type SupportRun = {
	id: string;
	status: string;
	model?: string;
	startedAt?: string;
	updatedAt?: string;
	error?: string;
};
export type SupportChat = {
	id: string;
	title?: string;
	parentSessionId?: string;
	updatedAt?: string;
	messages?: readonly unknown[];
	runs?: readonly SupportRun[];
	steeringQueue?: readonly unknown[];
	contextMetadata?: Record<string, unknown>;
};

/**
 * What a support report needs about one chat: ids, how its runs ended and, for
 * an orchestrator, how each child stands. No message text and no title, so
 * nothing the person wrote leaves the computer; errors are scrubbed like the
 * log. `active` says whether the daemon is driving the chat right now, which
 * is what tells a hang from a chat that simply stopped.
 */
export function chatSupportLines(
	chat: SupportChat,
	options: {
		children?: readonly SupportChat[];
		active?: boolean;
		now?: Date;
		home?: string;
	} = {},
): string[] {
	const now = (options.now ?? new Date()).getTime();
	const ago = (iso?: string) => {
		const at = iso ? Date.parse(iso) : Number.NaN;
		if (!Number.isFinite(at)) return "unknown";
		const seconds = Math.max(0, Math.round((now - at) / 1_000));
		if (seconds < 120) return `${seconds}s ago`;
		const minutes = Math.round(seconds / 60);
		return minutes < 120
			? `${minutes}m ago`
			: `${(minutes / 60).toFixed(1)}h ago`;
	};
	const meta = chat.contextMetadata ?? {};
	const role =
		meta.orchestrationParent === true
			? "orchestrator"
			: meta.orchestrationChild === true
				? "orchestration step"
				: "chat";
	const lines = [
		`Chat: ${chat.id} (${role})`,
		`Messages: ${chat.messages?.length ?? 0}, queued: ${chat.steeringQueue?.length ?? 0}, last activity ${ago(chat.updatedAt)}`,
	];
	if (options.active !== undefined)
		lines.push(`Daemon is driving it now: ${options.active ? "yes" : "no"}`);
	if (chat.parentSessionId) lines.push(`Parent chat: ${chat.parentSessionId}`);
	const runLine = (run: SupportRun) =>
		scrubLine(
			`  ${run.id} ${run.status}${run.model ? ` on ${run.model}` : ""}, started ${ago(run.startedAt)}, updated ${ago(run.updatedAt)}${run.error ? `: ${run.error}` : ""}`,
			options.home,
		);
	const runs = (chat.runs ?? []).slice(-5);
	if (runs.length) lines.push("Latest runs:", ...runs.map(runLine));
	if (options.children?.length) {
		lines.push("Steps:");
		for (const child of options.children) {
			const last = child.runs?.at(-1);
			const childMeta = child.contextMetadata ?? {};
			const note =
				typeof childMeta.orchestrationBlocked === "string"
					? ` not started (${childMeta.orchestrationBlocked})`
					: childMeta.orchestrationHeld &&
							childMeta.orchestrationStarted !== true
						? " waiting for earlier steps"
						: "";
			lines.push(
				scrubLine(
					`  ${child.id} ${last?.status ?? "queued"}${note}, last activity ${ago(child.updatedAt)}${last?.error ? `: ${last.error}` : ""}`,
					options.home,
				),
			);
		}
	}
	return lines;
}
