import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { gitReadOnly } from "./gitReadOnly";

/** Line totals a Board card and Chats row show for one chat. */
export type ChangeTotals = { added: number; deleted: number; files: number };

/**
 * Counts added and deleted lines in a unified diff. Hunk headers bound each
 * hunk, so a removed line whose text starts with "--" (or an added "++") is
 * never mistaken for a `---`/`+++` file header.
 */
export function countUnifiedDiff(diff: string): {
	added: number;
	deleted: number;
} {
	let added = 0;
	let deleted = 0;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split(/\r?\n/)) {
		if (oldLeft > 0 || newLeft > 0) {
			if (line.startsWith("+")) {
				added += 1;
				newLeft -= 1;
				continue;
			}
			if (line.startsWith("-")) {
				deleted += 1;
				oldLeft -= 1;
				continue;
			}
			if (line.startsWith(" ") || line === "") {
				oldLeft -= 1;
				newLeft -= 1;
				continue;
			}
			if (line.startsWith("\\")) continue; // "\ No newline at end of file"
			// Anything else ends a malformed hunk; fall through to headers.
			oldLeft = 0;
			newLeft = 0;
		}
		const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
			newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
		}
	}
	return { added, deleted };
}

/** Totals for one edit preview: per-file unified diffs when the daemon sent
 * them, else the combined diff. */
export function editPreviewTotals(preview: {
	path: string;
	diff: string;
	files?: Array<{ path: string; unified: string }>;
}): { added: number; deleted: number; paths: string[] } {
	if (preview.files?.length) {
		let added = 0;
		let deleted = 0;
		for (const file of preview.files) {
			const counts = countUnifiedDiff(file.unified);
			added += counts.added;
			deleted += counts.deleted;
		}
		return {
			added,
			deleted,
			paths: [...new Set(preview.files.map((file) => file.path))],
		};
	}
	return { ...countUnifiedDiff(preview.diff), paths: [preview.path] };
}

/** Sums `git diff --numstat` output. Binary files ("-\t-\tpath") count as a
 * changed file with no lines. */
export function parseNumstat(output: string): ChangeTotals {
	let added = 0;
	let deleted = 0;
	let files = 0;
	for (const line of output.split("\n")) {
		const match = /^(\d+|-)\t(\d+|-)\t./.exec(line);
		if (!match) continue;
		files += 1;
		if (match[1] !== "-") added += Number(match[1]);
		if (match[2] !== "-") deleted += Number(match[2]);
	}
	return { added, deleted, files };
}

/** Lines in a text file, the way git counts an added file. */
export function countTextLines(text: string): number {
	if (!text) return 0;
	const newlines = text.split("\n").length - 1;
	return text.endsWith("\n") ? newlines : newlines + 1;
}

/** Sums the edit previews a chat produced, one entry per edit request, so a
 * re-sent preview replaces itself instead of counting twice. */
export class EditPreviewLedger {
	private readonly sessions = new Map<
		string,
		Map<
			string,
			{
				added: number;
				deleted: number;
				paths: string[];
				files: Array<{ path: string; added: number; deleted: number }>;
			}
		>
	>();

	constructor(private readonly limit = 500) {}

	record(
		sessionId: string,
		preview: Parameters<typeof editPreviewTotals>[0] & { requestId: string },
	): void {
		let edits = this.sessions.get(sessionId);
		if (!edits) {
			edits = new Map();
			this.sessions.set(sessionId, edits);
		}
		edits.delete(preview.requestId);
		const totals = editPreviewTotals(preview);
		edits.set(preview.requestId, {
			...totals,
			files: preview.files?.length
				? preview.files.map((file) => ({
						path: file.path,
						...countUnifiedDiff(file.unified),
					}))
				: [
						{
							path: preview.path,
							added: totals.added,
							deleted: totals.deleted,
						},
					],
		});
		while (edits.size > this.limit) {
			const oldest = edits.keys().next().value;
			if (oldest === undefined) break;
			edits.delete(oldest);
		}
	}

	/** A rejected review never reached the files; stop counting it. */
	forget(sessionId: string, requestId: string): void {
		this.sessions.get(sessionId)?.delete(requestId);
	}

	totals(sessionId: string): ChangeTotals | undefined {
		const edits = this.sessions.get(sessionId);
		if (!edits?.size) return undefined;
		let added = 0;
		let deleted = 0;
		const paths = new Set<string>();
		for (const edit of edits.values()) {
			added += edit.added;
			deleted += edit.deleted;
			for (const path of edit.paths) paths.add(path);
		}
		return { added, deleted, files: paths.size };
	}

	/** Per-file +/− for the Review panel, in first-edited order. */
	files(
		sessionId: string,
	): Array<{ path: string; added: number; deleted: number }> {
		const byPath = new Map<
			string,
			{ path: string; added: number; deleted: number }
		>();
		for (const edit of this.sessions.get(sessionId)?.values() ?? [])
			for (const file of edit.files) {
				const entry = byPath.get(file.path) ?? {
					path: file.path,
					added: 0,
					deleted: 0,
				};
				entry.added += file.added;
				entry.deleted += file.deleted;
				byPath.set(file.path, entry);
			}
		return [...byPath.values()];
	}
}

type GitRunner = (
	args: string[],
	cwd: string,
	timeoutMs: number,
) => Promise<string>;

const runGit: GitRunner = async (args, cwd, timeoutMs) =>
	(
		await gitReadOnly(args, {
			cwd,
			timeout: timeoutMs,
			maxBuffer: 8 * 1024 * 1024,
		})
	).stdout;

const EXCLUDE_HITCHQUILL = [
	".",
	":(exclude).hitchquill",
	":(exclude).hitchquill/**",
];
const MAX_UNTRACKED_FILES = 200;
const MAX_UNTRACKED_BYTES = 1024 * 1024;

type CacheEntry = {
	/** null once git has answered "nothing changed"; undefined until then. */
	totals?: ChangeTotals | null;
	checkedAt: number;
	stale: boolean;
	pending?: Promise<void>;
};

/**
 * Per-worktree `git diff --numstat <base>` totals for chats that run in an
 * isolated worktree. `get` never blocks: it returns the last value (or
 * undefined while unknown, null for "no changes") and schedules a refresh when the entry is missing, invalidated
 * or older than `ttlMs`. Refreshes run with bounded concurrency and a
 * timeout, and `onChanged` fires only when a total actually changes.
 */
export class WorktreeChangeStats {
	private readonly cache = new Map<string, CacheEntry>();
	private readonly queue: Array<() => Promise<void>> = [];
	private active = 0;
	private disposed = false;

	constructor(
		private readonly onChanged: () => void,
		private readonly options: {
			concurrency?: number;
			timeoutMs?: number;
			ttlMs?: number;
			git?: GitRunner;
			now?: () => number;
		} = {},
	) {}

	get(root: string, base?: string): ChangeTotals | null | undefined {
		const key = cacheKey(root, base);
		const entry = this.cache.get(key);
		const now = (this.options.now ?? Date.now)();
		if (
			!entry ||
			(!entry.pending &&
				(entry.stale || now - entry.checkedAt > (this.options.ttlMs ?? 30_000)))
		)
			this.schedule(key, root, base, entry);
		return entry?.totals;
	}

	/** A run finished or proposed an edit there: re-read on the next `get`. */
	invalidate(root: string): void {
		for (const [key, entry] of this.cache)
			if (key.startsWith(`${root}\0`)) entry.stale = true;
	}

	/** Resolves once every queued and running refresh has settled. */
	async idle(): Promise<void> {
		while (this.active > 0 || this.queue.length > 0) {
			await Promise.all([...this.cache.values()].map((entry) => entry.pending));
			await new Promise((resolve) => setImmediate(resolve));
		}
	}

	dispose(): void {
		this.disposed = true;
		this.queue.length = 0;
		this.cache.clear();
	}

	private schedule(
		key: string,
		root: string,
		base: string | undefined,
		previous: CacheEntry | undefined,
	): void {
		const entry: CacheEntry = previous ?? { checkedAt: 0, stale: true };
		this.cache.set(key, entry);
		entry.pending = new Promise<void>((resolve) => {
			this.queue.push(async () => {
				try {
					const totals = await this.read(root, base);
					if (this.disposed) return;
					const changed = !sameTotals(entry.totals, totals);
					entry.totals = totals;
					entry.checkedAt = (this.options.now ?? Date.now)();
					entry.stale = false;
					if (changed) this.onChanged();
				} catch {
					// Keep the last value; retry after the TTL.
					entry.checkedAt = (this.options.now ?? Date.now)();
					entry.stale = false;
				} finally {
					entry.pending = undefined;
					resolve();
				}
			});
			this.pump();
		});
	}

	private pump(): void {
		const limit = this.options.concurrency ?? 2;
		while (this.active < limit && this.queue.length > 0) {
			const job = this.queue.shift();
			if (!job) break;
			this.active += 1;
			void job().finally(() => {
				this.active -= 1;
				this.pump();
			});
		}
	}

	private async read(
		root: string,
		base: string | undefined,
	): Promise<ChangeTotals | null> {
		// A removed worktree has nothing left to count.
		const exists = await stat(root).then(
			(info) => info.isDirectory(),
			() => false,
		);
		if (!exists) return null;
		const git = this.options.git ?? runGit;
		const timeout = this.options.timeoutMs ?? 5_000;
		// allSettled, not all: if one command fails, the other must finish
		// before this refresh releases its concurrency slot, or a failed
		// refresh leaves a git process running outside the limit.
		const [trackedResult, untrackedResult] = await Promise.allSettled([
			git(
				[
					"diff-index",
					"--numstat",
					"-M",
					base || "HEAD",
					"--",
					...EXCLUDE_HITCHQUILL,
				],
				root,
				timeout,
			),
			git(
				[
					"ls-files",
					"--others",
					"--exclude-standard",
					"-z",
					"--",
					...EXCLUDE_HITCHQUILL,
				],
				root,
				timeout,
			),
		]);
		if (trackedResult.status === "rejected") throw trackedResult.reason;
		if (untrackedResult.status === "rejected") throw untrackedResult.reason;
		const tracked = trackedResult.value;
		const untracked = untrackedResult.value;
		const totals = parseNumstat(tracked);
		const newFiles = untracked.split("\0").filter(Boolean);
		totals.files += newFiles.length;
		for (const path of newFiles.slice(0, MAX_UNTRACKED_FILES)) {
			const file = join(root, path);
			const info = await stat(file).catch(() => undefined);
			if (!info?.isFile() || info.size > MAX_UNTRACKED_BYTES) continue;
			const text = await readFile(file, "utf8").catch(() => "");
			if (!text.includes("\0")) totals.added += countTextLines(text);
		}
		return totals.files || totals.added || totals.deleted ? totals : null;
	}
}

function cacheKey(root: string, base?: string): string {
	return `${root}\0${base ?? ""}`;
}

function sameTotals(
	a: ChangeTotals | null | undefined,
	b: ChangeTotals | null | undefined,
): boolean {
	if (!a || !b) return a === b;
	return (
		a?.added === b?.added && a?.deleted === b?.deleted && a?.files === b?.files
	);
}
