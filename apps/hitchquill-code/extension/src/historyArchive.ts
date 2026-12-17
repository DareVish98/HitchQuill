import { mkdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Setting aside chat history that a lost key guards.
 *
 * Chats saved by an earlier version are encrypted, and if the key to them is
 * gone (secure storage was reset, or the app was reinstalled) they can never be
 * opened and the daemon cannot start on them. They live in more than the one
 * `sessions.json`: the per-chat files under `sessions/`, the run database and
 * the task state are all tied to the same key, so starting fresh has to move
 * all of them. Nothing is deleted; it is all kept in one folder, in case the
 * key turns up.
 */
export function keyBoundHistoryPaths(storePath: string): string[] {
	const directory = dirname(storePath);
	return [
		storePath,
		join(directory, "sessions"),
		join(directory, "session-events.sqlite"),
		join(directory, "session-events.sqlite-wal"),
		join(directory, "session-events.sqlite-shm"),
		join(directory, "task-scheduler.json"),
	];
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

export async function archiveKeyBoundHistory(
	storePath: string,
	now: Date = new Date(),
): Promise<{ archivePath: string; moved: string[] }> {
	const present: string[] = [];
	for (const path of keyBoundHistoryPaths(storePath))
		if (await exists(path)) present.push(path);
	if (present.length === 0)
		throw new Error("There is no saved chat history to set aside.");
	const archivePath = `${storePath}.unreadable-${now
		.toISOString()
		.replace(/[:.]/g, "-")}`;
	await mkdir(archivePath, { recursive: true, mode: 0o700 });
	for (const path of present)
		await rename(path, join(archivePath, basename(path)));
	return { archivePath, moved: present };
}
