import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

/**
 * What a chat made for the person: decks, documents, spreadsheets, canvases,
 * published pages, images. This is the "Made for you" list in the Review panel.
 * Pure helpers plus one folder scan, so it can be tested without the editor.
 */
export type DeliverableKind =
	| "presentation"
	| "document"
	| "spreadsheet"
	| "pdf"
	| "canvas"
	| "page"
	| "image";

export type Deliverable = {
	/** Stable per file or URL, so the same file is one row however often it is touched. */
	id: string;
	kind: DeliverableKind;
	title: string;
	/** A file on this computer (absent for a published page). */
	path?: string;
	/** A shareable link, for a published page. */
	url?: string;
	action: "created" | "updated";
	at: number;
	/** The link it was published at, once the person has published it. */
	shared?: string;
	/** When that link was made, to tell a file changed since from one that is current. */
	sharedAt?: number;
	/** The chat that made it, so reopening that chat can list it again. */
	chatId?: string;
	/** True while it is being published; shown, never saved. */
	publishing?: boolean;
	/** True when the file has changed since it was published. Decided from what
	 * the server published when it can be asked; shown, never saved. */
	changed?: boolean;
	/** True when the file was moved to the Trash but its published page is still
	 * live, so only the page is left to show; shown, never saved. */
	fileTrashed?: boolean;
};

/** When a file was last changed, or nothing if it cannot be read. */
export function fileModifiedAt(path: string | undefined): number | undefined {
	if (!path) return undefined;
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

/**
 * A published file the person (or another chat, or a script) has edited since.
 * The list only hears of a change from a tool event, so a file edited another
 * way kept saying "Published". The file's own modification time settles it.
 */
export function reflectFileEdit(
	item: Deliverable,
	modifiedAt: number | undefined,
): Deliverable {
	const link = item.shared ?? item.url;
	if (!link || !item.path || modifiedAt === undefined) return item;
	const publishedAt = item.sharedAt ?? item.at;
	if (modifiedAt <= publishedAt + 1500) return item;
	return {
		...item,
		action: "updated",
		sharedAt: publishedAt,
		at: Math.max(item.at, modifiedAt),
	};
}

/** True when a published row has changed since it was published (the same rule the row uses to say so). */
export function changedSincePublishing(item: Deliverable): boolean {
	if (typeof item.changed === "boolean") return item.changed;
	return (
		Boolean(item.shared ?? item.url) &&
		item.sharedAt !== undefined &&
		item.at > item.sharedAt + 1500
	);
}

/** What the artifact server recorded when it published a file. */
export type PublishedRecord = {
	/** The server's id for it, needed to take the page down. */
	id?: string;
	url: string;
	updatedAt: string;
	sourceSha256?: string;
	sourceSizeBytes?: number;
};

/** What a file looks like now. */
export type LocalFile = { hash?: string; size?: number; modifiedAt?: number };

/**
 * Whether a file differs from what was published: its contents against the
 * server's fingerprint, or its size where an older publish recorded no
 * fingerprint. Nothing when neither can be compared.
 */
export function editedSincePublished(
	published: PublishedRecord,
	local: LocalFile | undefined,
): boolean | undefined {
	if (!local) return undefined;
	if (published.sourceSha256)
		return local.hash === undefined
			? undefined
			: local.hash !== published.sourceSha256;
	if (published.sourceSizeBytes !== undefined)
		return local.size === undefined
			? undefined
			: local.size !== published.sourceSizeBytes;
	return undefined;
}

/**
 * A row's published state from what the server says, which is the truth: the
 * list's own times are not. A file edited after it was published moves its
 * own "last touched" time forward, so a row that lost its publish time (it
 * is not kept when the chat is reopened) could never tell the edit from the
 * publish. Without a server answer, the file's modification time is used.
 */
export function applyPublishedState(
	item: Deliverable,
	published: PublishedRecord | undefined,
	local: LocalFile | undefined,
): Deliverable {
	const edited = published ? editedSincePublished(published, local) : undefined;
	if (!published || edited === undefined)
		return reflectFileEdit(item, local?.modifiedAt);
	if (!edited) return { ...item, changed: false };
	const publishedAt = Date.parse(published.updatedAt);
	return {
		...item,
		action: "updated",
		changed: true,
		...(Number.isFinite(publishedAt) ? { sharedAt: publishedAt } : {}),
		at: Math.max(item.at, local?.modifiedAt ?? 0),
	};
}

/** SHA-256 of a file, or nothing for one that cannot be read or is too large to be worth it. */
export function fileFingerprint(
	path: string,
	size?: number,
): string | undefined {
	if (size !== undefined && size > 64_000_000) return undefined;
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return undefined;
	}
}

/** A file's hash, size and modification time, hashed again only when it changes. */
export class FileStateCache {
	private readonly seen = new Map<
		string,
		{ mtimeMs: number; size: number; hash?: string }
	>();

	state(path: string): LocalFile | undefined {
		try {
			const info = statSync(path);
			const cached = this.seen.get(path);
			if (
				cached &&
				cached.mtimeMs === info.mtimeMs &&
				cached.size === info.size
			)
				return {
					hash: cached.hash,
					size: cached.size,
					modifiedAt: cached.mtimeMs,
				};
			const hash = fileFingerprint(path, info.size);
			this.seen.set(path, { mtimeMs: info.mtimeMs, size: info.size, hash });
			return { hash, size: info.size, modifiedAt: info.mtimeMs };
		} catch {
			return undefined;
		}
	}
}

const EXTENSIONS: Record<string, DeliverableKind> = {
	".pptx": "presentation",
	".ppt": "presentation",
	".key": "presentation",
	".odp": "presentation",
	".docx": "document",
	".doc": "document",
	".odt": "document",
	".rtf": "document",
	".md": "document",
	".txt": "document",
	".xlsx": "spreadsheet",
	".xls": "spreadsheet",
	".csv": "spreadsheet",
	".tsv": "spreadsheet",
	".ods": "spreadsheet",
	".pdf": "pdf",
	".html": "page",
	".htm": "page",
	".png": "image",
	".jpg": "image",
	".jpeg": "image",
	".gif": "image",
	".webp": "image",
	".svg": "image",
};

/** Source code and configuration are changes to review, not things made for someone. */
export function kindOfPath(path: string): DeliverableKind | undefined {
	if (/\.canvas\.tsx?$/i.test(path)) return "canvas";
	return EXTENSIONS[extname(path).toLowerCase()];
}

/** "Q3 results deck.pptx" -> "Q3 results deck"; "q3_results-deck.pptx" -> "Q3 results deck". */
export function titleOfPath(path: string): string {
	const name = basename(path).replace(/\.canvas\.tsx?$/i, "");
	const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
	const spaced = stem.replace(/[_-]+/g, " ").trim() || name;
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export const KIND_LABELS: Record<DeliverableKind, string> = {
	presentation: "Presentations",
	document: "Documents",
	spreadsheet: "Spreadsheets",
	pdf: "PDFs",
	canvas: "Canvases",
	page: "Pages",
	image: "Images",
};

/** Folders that hold tools' own files, generated output or scratch work. */
const NOT_MADE_FOLDERS = new Set([
	".hitchquill",
	".cursor",
	".vscode",
	".idea",
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
	".next",
	".cache",
]);
const SCRATCH_PREFIXES = [
	"/tmp/",
	"/private/tmp/",
	"/var/folders/",
	"/private/var/folders/",
];
/** Plain-text documents and data: in a repository these are edits to review, not things made. */
const REPO_TEXT = new Set([".md", ".txt", ".csv", ".tsv", ".rtf"]);

let developerView = false;

/** The developer view treats text files inside a repository as code changes. */
export function setDeveloperView(on: boolean): void {
	developerView = on;
}

function insideGitRepository(path: string): boolean {
	let folder = dirname(path);
	for (let depth = 0; depth < 20; depth++) {
		if (existsSync(join(folder, ".git"))) return true;
		const parent = dirname(folder);
		if (parent === folder) return false;
		folder = parent;
	}
	return false;
}

/**
 * Files git tracks and has not changed since the last commit. A checkout, a
 * pull or a new worktree writes every file in the repository afresh, so by
 * their times they all look made by the turn; a page the turn really edited
 * differs from the last commit, and a new one is not tracked at all. Two git
 * calls for the whole list, never one per file; if git cannot answer (no
 * repository, no commit yet, too slow) nothing is dropped.
 */
export function dropUnchangedTracked<T extends { path: string }>(
	folder: string,
	found: T[],
): T[] {
	if (found.length === 0 || !insideGitRepository(join(folder, "_")))
		return found;
	const git = (args: string[]): string[] =>
		execFileSync("git", [...args, "--", ...found.map((item) => item.path)], {
			cwd: folder,
			encoding: "utf8",
			timeout: 3000,
			maxBuffer: 4 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split("\0")
			.filter(Boolean)
			.map((path) => resolve(folder, path));
	try {
		const tracked = new Set(git(["ls-files", "-z"]));
		const changed = new Set(
			git(["diff", "--relative", "--name-only", "-z", "HEAD"]),
		);
		return found.filter(
			(item) => !(tracked.has(item.path) && !changed.has(item.path)),
		);
	} catch {
		return found;
	}
}

/** True when git already tracks the file, so writing it is an edit, not a new document. */
function trackedByGit(path: string): boolean {
	try {
		execFileSync("git", ["ls-files", "--error-unmatch", "--", path], {
			cwd: dirname(path),
			stdio: "ignore",
			timeout: 2000,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Files that are not something made for the person: HitchQuill's memory and rule
 * files, AGENTS.md and CLAUDE.md, tool and build folders, scratch folders, and,
 * for developers, plain-text documents inside a repository (those are changes,
 * listed under Changes). A file under an `artifacts` folder still counts, and
 * so does a plain-text document the chat has just created: a plan or brief the
 * person asked for is something made for them, not an edit to code. A file git
 * already tracks stays a change.
 */
export function isNotMadeForPerson(
	path: string,
	action?: "created" | "updated",
): boolean {
	const normal = path.replaceAll("\\", "/");
	const parts = normal.split("/");
	const name = parts.at(-1)?.toLowerCase() ?? "";
	// A worktree HitchQuill keeps in its own folder is a repository: only the
	// folders inside it count.
	const inside = normal
		.replace(/^.*\/\.hitchquill\/worktrees\/[^/]+\//, "")
		.split("/");
	if (
		inside.slice(0, -1).some((part) => NOT_MADE_FOLDERS.has(part)) ||
		name === "memory.md" ||
		name === "agents.md" ||
		name === "claude.md" ||
		SCRATCH_PREFIXES.some((prefix) => normal.startsWith(prefix)) ||
		// Claude's own folder in the home directory (a repository checked out
		// under a `.claude/worktrees` folder is still a repository).
		normal.startsWith(`${homedir().replaceAll("\\", "/")}/.claude/`)
	)
		return true;
	return (
		developerView &&
		REPO_TEXT.has(extname(name)) &&
		!parts.slice(0, -1).includes("artifacts") &&
		insideGitRepository(path) &&
		!(action === "created" && !trackedByGit(path))
	);
}

/** Newest first, one row per file or link; a created file stays "created" when touched again. */
export class DeliverableList {
	private readonly items = new Map<string, Deliverable>();
	/** File path -> the link it was published at. */
	private readonly links = new Map<string, string>();

	constructor(private readonly capacity = 200) {}

	addFile(
		path: string,
		action: "created" | "updated",
		at = Date.now(),
		kind = kindOfPath(path),
	): Deliverable | undefined {
		if (!kind || isNotMadeForPerson(path, action)) return undefined;
		return this.upsert({
			id: `file:${path}`,
			kind,
			title: titleOfPath(path),
			path,
			action,
			at,
		});
	}

	addPage(
		url: string,
		title: string,
		action: "created" | "updated",
		path?: string,
		at = Date.now(),
	): Deliverable {
		return this.upsert({
			id: `url:${url}`,
			kind: "page",
			title: title || (path ? titleOfPath(path) : url),
			url,
			...(path ? { path } : {}),
			action,
			at,
		});
	}

	private upsert(next: Deliverable): Deliverable {
		// A file and the page published from it are one thing. Once a file has a
		// link, however it got one (the chat published it, or the person did),
		// every row for that file shows the link instead of offering to publish.
		if (next.url && next.path) {
			this.links.set(next.path, next.url);
			const file = this.items.get(`file:${next.path}`);
			if (file) this.items.delete(file.id);
		}
		const publishing = Boolean(next.url);
		const linked = next.path ? this.links.get(next.path) : undefined;
		if (linked && !next.url) {
			// The file was changed again: that is the same row as its published page.
			const page = this.items.get(`url:${linked}`);
			if (page)
				next = {
					...next,
					id: page.id,
					kind: page.kind,
					title: page.title,
					...(page.url ? { url: page.url } : {}),
				};
			else if (!next.shared) next = { ...next, shared: linked };
		}
		const previous = this.items.get(next.id);
		const sharedAt = publishing
			? next.at
			: (next.sharedAt ?? previous?.sharedAt);
		const merged: Deliverable = {
			...next,
			action: previous?.action === "created" ? "created" : next.action,
			...(previous?.shared && !next.shared ? { shared: previous.shared } : {}),
			...(sharedAt !== undefined ? { sharedAt } : {}),
		};
		this.items.delete(next.id);
		this.items.set(next.id, merged);
		if (this.items.size > this.capacity)
			this.items.delete(this.items.keys().next().value as string);
		return merged;
	}

	/** Puts back a row that was recorded earlier (a chat reopened after a restart). */
	restore(item: Deliverable): void {
		if (!this.items.has(item.id)) this.upsert(item);
	}

	markShared(id: string, url: string): void {
		const item = this.items.get(id);
		if (!item) return;
		this.items.set(id, { ...item, shared: url, sharedAt: Date.now() });
		if (item.path) this.links.set(item.path, url);
	}

	get(id: string): Deliverable | undefined {
		return this.items.get(id);
	}

	/** Takes a row off the list, and forgets the link its file had. Returns the row. */
	remove(id: string): Deliverable | undefined {
		const item = this.items.get(id);
		if (!item) return undefined;
		this.items.delete(id);
		if (item.path) this.links.delete(item.path);
		return item;
	}

	/** The hosted link for a file this chat published, if any. */
	linkFor(path: string): string | undefined {
		return this.links.get(path);
	}

	list(): Deliverable[] {
		return [...this.items.values()].sort((a, b) => b.at - a.at);
	}

	clear(): void {
		this.items.clear();
		this.links.clear();
	}

	get size(): number {
		return this.items.size;
	}
}

const SKIP_DIRECTORIES = new Set([
	"node_modules",
	".git",
	".hitchquill",
	"__pycache__",
	".venv",
]);

/**
 * Files in a chat's own folder that look like something made for the person.
 * This catches what a command produced (a script that writes a deck), which no
 * file-write event describes. Shallow and bounded, so it is cheap to repeat.
 */
export function scanForDeliverables(
	folder: string,
	options: {
		startedAt: number;
		maxDepth?: number;
		limit?: number;
		/** Only files changed at or after this time (a whole workspace holds old
		 * files; a chat's own folder does not need it). */
		modifiedSince?: number;
	} = {
		startedAt: 0,
	},
): Array<{ path: string; action: "created" | "updated"; at: number }> {
	const found: Array<{
		path: string;
		action: "created" | "updated";
		at: number;
	}> = [];
	const limit = options.limit ?? 100;
	const walk = (directory: string, depth: number): void => {
		if (found.length >= limit) return;
		let names: string[];
		try {
			names = readdirSync(directory);
		} catch {
			return;
		}
		for (const name of names) {
			if (found.length >= limit) return;
			if (name.startsWith(".") && name !== ".") continue;
			const path = join(directory, name);
			let info: ReturnType<typeof statSync>;
			try {
				info = statSync(path);
			} catch {
				continue;
			}
			if (info.isDirectory()) {
				if (depth < (options.maxDepth ?? 3) && !SKIP_DIRECTORIES.has(name))
					walk(path, depth + 1);
			} else if (
				info.isFile() &&
				kindOfPath(path) &&
				!/\.canvas\.tsx?$/i.test(path) &&
				(options.modifiedSince === undefined ||
					info.mtimeMs >= options.modifiedSince)
			) {
				found.push({
					path,
					action: info.birthtimeMs >= options.startedAt ? "created" : "updated",
					at: info.mtimeMs,
				});
			}
		}
	};
	walk(folder, 0);
	return dropUnchangedTracked(folder, found);
}

/** Whether a file is already recorded as made by a chat other than the ones given. */
export function isRecordedForOtherChat(
	path: string,
	ownChatIds: Iterable<string | undefined>,
): boolean {
	const own = new Set<string>();
	for (const id of ownChatIds) if (id) own.add(id);
	return listRecordedDeliverables().some(
		(item) => item.path === path && item.chatId && !own.has(item.chatId),
	);
}

/** Drops files another chat has already been credited with. */
export function withoutOtherChatsFiles<T extends { path: string }>(
	files: T[],
	ownChatIds: Iterable<string | undefined>,
): T[] {
	const own = [...ownChatIds];
	return files.filter((file) => !isRecordedForOtherChat(file.path, own));
}

/**
 * Pages a script wrote, found by what changed since `since` in a folder that
 * belongs to one chat (its own folder or its own worktree, never a workspace
 * shared with other chats). A page another chat has been credited with is
 * left out: two chats in one tree must not claim each other's files.
 */
export function pagesScriptsMade(
	folder: string,
	since: number,
	ownChatIds: Iterable<string | undefined>,
): Array<{ path: string; action: "created" | "updated"; at: number }> {
	return withoutOtherChatsFiles(
		scanForDeliverables(folder, {
			startedAt: since,
			modifiedSince: since,
			maxDepth: 3,
			limit: 40,
		}),
		ownChatIds,
	).filter((file) => /\.html?$/i.test(file.path));
}

/** Where the people-made-things list is kept between chats and restarts. */
export interface DeliverableStore {
	get<T>(key: string, fallback: T): T;
	update(key: string, value: unknown): PromiseLike<void>;
}

const STORE_KEY = "hitchquill.deliverables.v1";
const STORE_LIMIT = 300;
let store: DeliverableStore | undefined;

export function useDeliverableStore(next: DeliverableStore | undefined): void {
	store = next;
}

/** Remembers files chats made (not links alone), newest first, so the Library
 * can list them for every chat, not just the one on screen. */
export function recordDeliverables(
	items: Deliverable[],
	chatId?: string,
): void {
	if (!store) return;
	const byPath = new Map<string, Deliverable>();
	for (const item of listRecordedDeliverables())
		if (item.path) byPath.set(item.path, item);
	for (const item of items) {
		if (!item.path) continue;
		const previous = byPath.get(item.path);
		byPath.set(item.path, {
			...previous,
			...item,
			...(chatId ? { chatId } : {}),
			...(item.shared || item.url || previous?.shared
				? { shared: item.shared ?? item.url ?? previous?.shared }
				: {}),
		});
	}
	const next = [...byPath.values()]
		.sort((a, b) => b.at - a.at)
		.slice(0, STORE_LIMIT);
	void store.update(STORE_KEY, next);
}

export function listRecordedDeliverables(chatId?: string): Deliverable[] {
	const all = store?.get<Deliverable[]>(STORE_KEY, []) ?? [];
	return chatId ? all.filter((item) => item.chatId === chatId) : all;
}

/** Forgets files in the saved record (deleted, or no longer wanted in the list). */
export function forgetRecordedDeliverables(paths: string[]): void {
	if (!store || paths.length === 0) return;
	const gone = new Set(paths);
	void store.update(
		STORE_KEY,
		listRecordedDeliverables().filter(
			(item) => !item.path || !gone.has(item.path),
		),
	);
}

/** A row without its link: what is left of a file once its published page is taken down. */
export function withoutLink(item: Deliverable): Deliverable {
	const { url: _url, shared: _shared, sharedAt: _sharedAt, ...rest } = item;
	return { ...rest, changed: undefined } as Deliverable;
}

/**
 * What a row shows when its file is gone from this computer: nothing, unless
 * the page published from it is still live, then the page alone.
 */
export function showWithoutFile(item: Deliverable): Deliverable | undefined {
	if (!item.path) return item;
	const link = item.shared ?? item.url;
	if (!link) return undefined;
	const { path: _path, changed: _changed, ...rest } = item;
	return { ...rest, url: link, fileTrashed: true };
}

export function markRecordedShared(
	path: string,
	url: string,
	at: number = Date.now(),
): void {
	if (!store) return;
	// With when it was published: a row that has only the link cannot tell a
	// later edit from the publish itself.
	void store.update(
		STORE_KEY,
		listRecordedDeliverables().map((item) =>
			item.path === path ? { ...item, shared: url, sharedAt: at } : item,
		),
	);
}

/**
 * Files a shell command names that look like something made for the person
 * ("python make_deck.py -o ~/Documents/q3.pptx"). This is how a file a command
 * wrote anywhere, not just in the chat's folder, is noticed without looking
 * through whole directories: only paths the command itself spelled out count.
 */
export function deliverablePathsInCommand(
	command: string,
	cwd: string | undefined,
	home: string,
): string[] {
	const found = new Set<string>();
	for (const raw of command.match(/"[^"]+"|'[^']+'|[^\s;&|<>()]+/g) ?? []) {
		let token = raw.replace(/^["']|["']$/g, "").replace(/^[A-Za-z_]+=/, "");
		if (!token || !kindOfPath(token) || /\.canvas\.tsx?$/i.test(token))
			continue;
		if (token.startsWith("~/")) token = join(home, token.slice(2));
		else if (!token.startsWith("/")) {
			if (!cwd) continue;
			token = join(cwd, token);
		}
		found.add(token);
	}
	return [...found];
}

/** Of the named files, those that exist and were written since `since`. */
export function filesWrittenSince(
	paths: Iterable<string>,
	since: number,
): Array<{ path: string; action: "created" | "updated"; at: number }> {
	const written: Array<{
		path: string;
		action: "created" | "updated";
		at: number;
	}> = [];
	for (const path of paths) {
		try {
			const info = statSync(path);
			if (info.isFile() && info.mtimeMs >= since)
				written.push({
					path,
					action: info.birthtimeMs >= since ? "created" : "updated",
					at: info.mtimeMs,
				});
		} catch {
			// Not there (the command failed, or the name was an example).
		}
	}
	return written;
}
