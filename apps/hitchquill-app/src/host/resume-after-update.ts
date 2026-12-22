/**
 * Chats an update cut short pick up again when the app opens. The Mac
 * installer (`/install-app`) has to stop every folder's background agent,
 * since they run the old copy: each saves its chats as it stops and marks the
 * turns that were going "interrupted". Before stopping them it writes
 * `resume-after-update` next to their registries: "stopped <unix seconds>",
 * then one folder per line. At launch the app starts those folders' agents
 * again and resumes each chat whose last turn the stop interrupted.
 */
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";

export const RESUME_MARKER = "resume-after-update";

/** A marker older than this is from an update whose app was never opened
 * again; its chats are left for the person to resume. */
const MARKER_MAX_AGE_MS = 24 * 3_600_000;
/** Clocks of the installer and the agent's last write may differ a little. */
const SKEW_MS = 60_000;

export function resumeMarkerPath(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(
		env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
		RESUME_MARKER,
	);
}

export function parseResumeMarker(
	text: string,
): { stoppedAt: number; folders: string[] } | undefined {
	const [first, ...rest] = text.split("\n");
	const match = /^stopped (\d+)$/.exec(first?.trim() ?? "");
	if (!match) return undefined;
	const folders = [...new Set(rest.map((line) => line.trim()).filter(Boolean))];
	return { stoppedAt: Number(match[1]) * 1000, folders };
}

type Client = Pick<HitchQuillClient, "listSessions" | "resumeSession">;

/** Resumes the chats the update interrupted; returns how many. */
export async function resumeAfterUpdate(deps: {
	markerPath: string;
	client(folder: string): Promise<Client>;
	log(message: string): void;
	now?: number;
}): Promise<number> {
	const text = await readFile(deps.markerPath, "utf8").catch(() => undefined);
	if (text === undefined) return 0;
	// Once: a chat that fails to resume is not tried at every launch.
	await unlink(deps.markerPath).catch(() => undefined);
	const marker = parseResumeMarker(text);
	const now = deps.now ?? Date.now();
	if (!marker || now - marker.stoppedAt > MARKER_MAX_AGE_MS) return 0;
	let resumed = 0;
	for (const folder of marker.folders) {
		try {
			const client = await deps.client(folder);
			const sessions = await client.listSessions({
				limit: 1000,
				messageTail: 1,
			});
			for (const session of sessions) {
				// An orchestration's steps are its orchestrator's to restart.
				if (session.contextMetadata?.orchestrationChild === true) continue;
				const last = session.runs.at(-1);
				if (
					last?.status !== "interrupted" ||
					Date.parse(last.updatedAt) < marker.stoppedAt - SKEW_MS
				)
					continue;
				try {
					const handle = await client.resumeSession({
						sessionId: session.id,
						intent: "resume",
					});
					void (async () => {
						try {
							for await (const _event of handle.events) {
								// The chat's own view follows the run.
							}
						} catch {
							// The chat shows how it ended.
						}
					})();
					resumed += 1;
				} catch (error) {
					deps.log(`could not resume ${session.id}: ${String(error)}`);
				}
			}
		} catch (error) {
			deps.log(`could not reopen ${folder}: ${String(error)}`);
		}
	}
	return resumed;
}
