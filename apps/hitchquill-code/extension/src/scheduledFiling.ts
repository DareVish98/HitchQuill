import { statSync } from "node:fs";
import {
	type ChatFolder,
	type ChatFolderLayout,
	createChatFolder,
	moveChatSession,
	readChatFolders,
} from "./chatFolders";

/**
 * Where a scheduled task's chat is filed among the person's chat folders.
 * The rules, in order:
 *   1. A folder the person chose for this task, if it still exists.
 *   2. A folder named for the task, anywhere inside their "Scheduled tasks"
 *      folder (a sub-folder, or one inside a sub-folder; the nearest wins).
 *   3. The "Scheduled tasks" folder itself (`pickFilingFolder` only).
 * When a run's chat is filed (`fileScheduledChat`), a task with no folder of
 * its own gets one: "Scheduled tasks / <task name>", made as needed, so every
 * task's runs sit together even after their chosen folder was deleted or the
 * folders came from another install. Folders that group an orchestration are
 * never used.
 */

const FILING_NAMES = new Set(["scheduled tasks", "scheduled"]);

/** A task's choice to leave its chats unfiled, with the person's other chats. */
export const NO_FILING = "none";

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** Folders a chat can be filed in: everything except orchestration groups. */
function usable(layout: ChatFolderLayout): ChatFolder[] {
	return layout.folders.filter((folder) => folder.kind !== "orchestration");
}

function earliest(folders: ChatFolder[]): ChatFolder | undefined {
	return [...folders].sort(
		(a, b) =>
			(a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id),
	)[0];
}

/** How many folders deep `folder` is below `ancestor`, or undefined if it is not inside it. */
function depthBelow(
	folders: ChatFolder[],
	folder: ChatFolder,
	ancestor: ChatFolder,
): number | undefined {
	let depth = 0;
	let current: ChatFolder | undefined = folder;
	const seen = new Set<string>();
	while (current?.parentId && !seen.has(current.id)) {
		seen.add(current.id);
		depth++;
		if (current.parentId === ancestor.id) return depth;
		current = folders.find((entry) => entry.id === current?.parentId);
	}
	return undefined;
}

/** The "Scheduled tasks" folder: top level, by name (the oldest if there are several). */
export function schedulingRoot(
	layout: ChatFolderLayout,
): ChatFolder | undefined {
	return earliest(
		usable(layout).filter(
			(folder) => !folder.parentId && FILING_NAMES.has(norm(folder.name)),
		),
	);
}

/** The folder to file a task's new chat in, or undefined to leave it unfiled. */
export function pickFilingFolder(
	layout: ChatFolderLayout,
	task: { name: string; filingFolderId?: string },
): string | undefined {
	const folders = usable(layout);
	if (task.filingFolderId === NO_FILING) return undefined;
	if (task.filingFolderId) {
		const chosen = folders.find((folder) => folder.id === task.filingFolderId);
		if (chosen) return chosen.id;
		// The folder was deleted: fall back to the rules below.
	}
	const root = schedulingRoot(layout);
	if (!root) return undefined;
	const named = folders
		.map((folder) => ({ folder, depth: depthBelow(folders, folder, root) }))
		.filter(
			(entry): entry is { folder: ChatFolder; depth: number } =>
				entry.depth !== undefined &&
				norm(entry.folder.name) === norm(task.name),
		)
		.sort(
			(a, b) =>
				a.depth - b.depth ||
				(a.folder.createdAt ?? 0) - (b.folder.createdAt ?? 0) ||
				a.folder.id.localeCompare(b.folder.id),
		)[0];
	return (named?.folder ?? root).id;
}

/**
 * The folder for a task's chats inside "Scheduled tasks", making either (or
 * both) when it is not there yet. Returns its id.
 */
export function ensureTaskFolder(
	projectRoot: string,
	taskName: string,
): string {
	const layout = readChatFolders(projectRoot);
	const root =
		schedulingRoot(layout) ?? createChatFolder(projectRoot, "Scheduled tasks");
	const name = taskName.trim() || "Scheduled task";
	const there = usable(readChatFolders(projectRoot)).find(
		(folder) => folder.parentId === root.id && norm(folder.name) === norm(name),
	);
	return (there ?? createChatFolder(projectRoot, name, root.id)).id;
}

/** Every folder a person could choose, labelled by its path ("Scheduled tasks / Weekly"). */
export function filingChoices(
	layout: ChatFolderLayout,
): Array<{ id: string; label: string }> {
	const folders = usable(layout);
	const label = (folder: ChatFolder): string => {
		const names = [folder.name];
		const seen = new Set([folder.id]);
		let parent = folders.find((entry) => entry.id === folder.parentId);
		while (parent && !seen.has(parent.id)) {
			seen.add(parent.id);
			names.unshift(parent.name);
			parent = folders.find((entry) => entry.id === parent?.parentId);
		}
		return names.join(" / ");
	};
	return folders
		.map((folder) => ({ id: folder.id, label: label(folder) }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Files a chat the scheduler started: in the folder `pickFilingFolder` finds
 * for the task, or else in "Scheduled tasks / <task name>", made when it is
 * not there. Returns the folder it went into, or undefined when the task
 * leaves its chats unfiled. A problem with the folder file never stops a run,
 * and a file that cannot be read is never written over: the chat is simply
 * left where it is.
 */
export function fileScheduledChat(
	projectRoot: string,
	sessionId: string,
	task: { name: string; filingFolderId?: string },
): string | undefined {
	try {
		if (task.filingFolderId === NO_FILING) return undefined;
		// A project folder that is gone (moved, deleted, another machine's path)
		// is never made again just to hold a folder file.
		if (!statSync(projectRoot).isDirectory()) return undefined;
		const layout = readChatFolders(projectRoot, true);
		const picked = pickFilingFolder(layout, task);
		const ownFolder =
			picked &&
			(picked === task.filingFolderId || picked !== schedulingRoot(layout)?.id);
		const folderId = ownFolder
			? picked
			: ensureTaskFolder(projectRoot, task.name);
		moveChatSession(projectRoot, sessionId, folderId);
		return folderId;
	} catch {
		return undefined;
	}
}
