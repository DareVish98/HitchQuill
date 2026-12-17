import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface ChatFolder {
	id: string;
	name: string;
	parentId?: string;
	createdAt?: number;
	kind?: "orchestration";
	parentSessionId?: string;
	objective?: string;
}

export interface ChatFolderLayout {
	version: 1;
	folders: ChatFolder[];
	membership: Record<string, string>;
}

export function chatFolderPath(repoRoot: string): string {
	return join(repoRoot, ".hitchquill", "chat-folders.json");
}

export function readChatFolders(
	repoRoot: string,
	strict = false,
): ChatFolderLayout {
	const empty: ChatFolderLayout = { version: 1, folders: [], membership: {} };
	const path = chatFolderPath(repoRoot);
	if (!existsSync(path)) return empty;
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!value || typeof value !== "object")
			throw new Error("Invalid chat folder layout.");
		const data = value as Partial<ChatFolderLayout>;
		if (data.version !== 1 || !Array.isArray(data.folders))
			throw new Error("Unsupported chat folder layout.");
		const folders = data.folders.filter(
			(folder): folder is ChatFolder =>
				!!folder &&
				typeof folder.id === "string" &&
				typeof folder.name === "string" &&
				(folder.parentId === undefined ||
					typeof folder.parentId === "string") &&
				(folder.kind === undefined || folder.kind === "orchestration") &&
				(folder.parentSessionId === undefined ||
					typeof folder.parentSessionId === "string") &&
				(folder.objective === undefined ||
					typeof folder.objective === "string"),
		);
		const ids = new Set(folders.map((folder) => folder.id));
		const membership: Record<string, string> = {};
		if (data.membership && typeof data.membership === "object") {
			for (const [sessionId, folderId] of Object.entries(data.membership)) {
				if (typeof folderId === "string" && ids.has(folderId))
					membership[sessionId] = folderId;
			}
		}
		return { version: 1, folders, membership };
	} catch (error) {
		if (strict) throw error;
		return empty;
	}
}

export function createOrchestrationFolder(
	repoRoot: string,
	name: string,
	objective: string,
	parentSessionId: string,
): ChatFolder {
	const layout = readChatFolders(repoRoot, true);
	const folder: ChatFolder = {
		id: randomUUID(),
		name: name.trim(),
		createdAt: Date.now(),
		kind: "orchestration",
		objective: objective.trim(),
		parentSessionId,
	};
	if (!folder.name || !folder.objective || !parentSessionId)
		throw new Error("Orchestration name, objective, and parent are required.");
	layout.folders.push(folder);
	layout.membership[parentSessionId] = folder.id;
	writeChatFolders(repoRoot, layout);
	return folder;
}

export function writeChatFolders(
	repoRoot: string,
	layout: ChatFolderLayout,
): void {
	const path = chatFolderPath(repoRoot);
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(layout, null, 2)}\n`, "utf8");
	renameSync(temporary, path);
}

export function createChatFolder(
	repoRoot: string,
	name: string,
	parentId?: string,
): ChatFolder {
	const layout = readChatFolders(repoRoot, true);
	if (parentId && !layout.folders.some((folder) => folder.id === parentId))
		throw new Error("Parent folder no longer exists.");
	const folder = {
		id: randomUUID(),
		name: name.trim(),
		parentId,
		createdAt: Date.now(),
	};
	if (!folder.name) throw new Error("Folder name is required.");
	layout.folders.push(folder);
	writeChatFolders(repoRoot, layout);
	return folder;
}

export function moveChatFolder(
	repoRoot: string,
	folderId: string,
	parentId?: string,
): void {
	const layout = readChatFolders(repoRoot, true);
	const folder = layout.folders.find((entry) => entry.id === folderId);
	if (!folder) return;
	let ancestor = parentId;
	while (ancestor) {
		if (ancestor === folderId)
			throw new Error(
				"A folder cannot be moved into itself or one of its children.",
			);
		ancestor = layout.folders.find((entry) => entry.id === ancestor)?.parentId;
	}
	if (parentId && !layout.folders.some((entry) => entry.id === parentId))
		throw new Error("Target folder no longer exists.");
	folder.parentId = parentId;
	writeChatFolders(repoRoot, layout);
}

export function moveChatSession(
	repoRoot: string,
	sessionId: string,
	folderId?: string,
): void {
	const layout = readChatFolders(repoRoot, true);
	if (folderId && !layout.folders.some((folder) => folder.id === folderId))
		throw new Error("Target folder no longer exists.");
	if (folderId) layout.membership[sessionId] = folderId;
	else delete layout.membership[sessionId];
	writeChatFolders(repoRoot, layout);
}

/** Preserve a folder assignment made while a chat was still a local draft. */
export function bindDraftChatFolder(
	repoRoot: string,
	draftId: string,
	sessionId: string,
): void {
	if (draftId === sessionId) return;
	const layout = readChatFolders(repoRoot, true);
	const folderId = layout.membership[draftId];
	if (!folderId) return;
	layout.membership[sessionId] ??= folderId;
	delete layout.membership[draftId];
	writeChatFolders(repoRoot, layout);
}

export function renameChatFolder(
	repoRoot: string,
	folderId: string,
	name: string,
): void {
	const layout = readChatFolders(repoRoot, true);
	const folder = layout.folders.find((entry) => entry.id === folderId);
	if (!folder || !name.trim()) return;
	folder.name = name.trim();
	writeChatFolders(repoRoot, layout);
}

export function deleteChatFolder(repoRoot: string, folderId: string): void {
	const layout = readChatFolders(repoRoot, true);
	if (!layout.folders.some((folder) => folder.id === folderId)) return;
	const deleted = new Set([folderId]);
	for (let size = -1; size !== deleted.size; ) {
		size = deleted.size;
		for (const folder of layout.folders)
			if (folder.parentId && deleted.has(folder.parentId))
				deleted.add(folder.id);
	}
	layout.folders = layout.folders.filter((folder) => !deleted.has(folder.id));
	for (const [sessionId, id] of Object.entries(layout.membership))
		if (deleted.has(id)) delete layout.membership[sessionId];
	writeChatFolders(repoRoot, layout);
}
