import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boundToolResultForContext } from "@hitchquill/core";

/**
 * Large tool outputs: keep a bounded summary in the transcript (it is resent
 * on every later round) and save the full output to a session file the model
 * can page through with read_file, instead of re-running the
 * command to see more.
 */

export const SPILL_DIRECTORY = ".hitchquill/tool-results";

/** Tools whose output already lives in a file the model can re-read. */
const NO_SPILL = new Set(["readFile", "waitFor"]);

function safeSegment(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "session";
}

export async function spillToolResult(
	text: string,
	options: {
		workspaceRoot: string;
		sessionId: string;
		tool: string;
		/** Transcript cap in characters; the default matches
		 * boundToolResultForContext. */
		limit?: number;
	},
): Promise<string> {
	const limit = options.limit ?? 4_000;
	if (text.length <= limit || NO_SPILL.has(options.tool))
		return boundToolResultForContext(text, limit);
	const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
	const relative = `${SPILL_DIRECTORY}/${safeSegment(options.sessionId)}/${hash}.txt`;
	try {
		const directory = join(
			options.workspaceRoot,
			SPILL_DIRECTORY,
			safeSegment(options.sessionId),
		);
		await mkdir(directory, { recursive: true });
		await writeFile(join(options.workspaceRoot, relative), text, {
			encoding: "utf8",
			mode: 0o600,
		});
	} catch {
		// Saving is best effort; the bounded summary is still correct.
		return boundToolResultForContext(text, limit);
	}
	const lines = text.split("\n").length;
	// An absolute path: a step working in its own worktree read the relative one against the main folder and found nothing.
	const notice = `\n\nFull output saved to ${join(options.workspaceRoot, relative)} (${lines.toLocaleString("en-US")} lines, ${text.length.toLocaleString("en-US")} characters). Page through it with read_file (offset/limit) instead of re-running the command.`;
	return `${boundToolResultForContext(text, Math.max(1_000, limit - notice.length))}${notice}`;
}

/** Saves a full text next to the session's other spill files and returns its
 * workspace-relative path, or undefined when it could not be written. */
export async function saveFullOutput(
	text: string,
	options: { workspaceRoot: string; sessionId: string; name: string },
): Promise<string | undefined> {
	const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
	const relative = `${SPILL_DIRECTORY}/${safeSegment(options.sessionId)}/${safeSegment(options.name)}-${hash}.txt`;
	try {
		await mkdir(
			join(
				options.workspaceRoot,
				SPILL_DIRECTORY,
				safeSegment(options.sessionId),
			),
			{ recursive: true },
		);
		await writeFile(join(options.workspaceRoot, relative), text, {
			encoding: "utf8",
			mode: 0o600,
		});
		return relative;
	} catch {
		return undefined;
	}
}

/** Deletes every spill file a session wrote (called when it is deleted). */
export async function removeSessionToolResults(
	workspaceRoot: string,
	sessionId: string,
): Promise<void> {
	await rm(join(workspaceRoot, SPILL_DIRECTORY, safeSegment(sessionId)), {
		recursive: true,
		force: true,
	});
}

/** Retention in days (`hitchquill.cost.toolResultRetentionDays`); 0 keeps all. */
export function toolResultRetentionDays(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.HITCHQUILL_TOOL_RESULT_RETENTION_DAYS;
	if (raw === undefined || raw.trim() === "") return 14;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : 14;
}

/** Removes spill files older than `days`, and session folders left empty.
 * Returns how many files were removed. Best effort: errors are ignored. */
export async function pruneToolResults(
	workspaceRoot: string,
	days = toolResultRetentionDays(),
	now = Date.now(),
): Promise<number> {
	if (!(days > 0)) return 0;
	const cutoff = now - days * 86_400_000;
	const root = join(workspaceRoot, SPILL_DIRECTORY);
	let removed = 0;
	let sessions: string[];
	try {
		sessions = await readdir(root);
	} catch {
		return 0;
	}
	for (const session of sessions) {
		const directory = join(root, session);
		let files: string[];
		try {
			files = await readdir(directory);
		} catch {
			continue;
		}
		let kept = 0;
		for (const file of files) {
			const path = join(directory, file);
			try {
				if ((await stat(path)).mtimeMs < cutoff) {
					await rm(path, { force: true });
					removed++;
				} else kept++;
			} catch {
				kept++;
			}
		}
		if (kept === 0)
			await rm(directory, { recursive: true, force: true }).catch(() => {});
	}
	return removed;
}
