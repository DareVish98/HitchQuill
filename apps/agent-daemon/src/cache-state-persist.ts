import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Keeps what the prompt cache depends on across a daemon restart: each chat's
 * messages as last sent (transcript-cache.ts) and its cache-lifetime history
 * (cache-ttl-policy.ts). Both lived only in memory, so every restart (an app
 * update, a window reload) rebuilt the next request of every open chat
 * differently from what the provider had cached, and paid to write all of it
 * again even when the cache was still warm.
 *
 * Off until the daemon turns it on (index.ts), so tests and embedders never
 * write to the user's home folder. Files are only readable by the user, and
 * any older than the longest cache lifetime are deleted: they cannot save
 * anything after that.
 */

/** Past this the provider's cache has expired whatever was sent. */
export const PERSIST_MAX_AGE_MS = 65 * 60_000;
const MAX_FILES = 128;

let directory: string | undefined;

export function persistCacheStateIn(dir: string | undefined): void {
	directory = dir;
	if (!dir) return;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		prune();
	} catch {
		directory = undefined;
	}
}

export function cacheStateDirectory(): string | undefined {
	return directory;
}

function fileFor(name: string): string | undefined {
	if (!directory) return undefined;
	const id = createHash("sha256").update(name).digest("hex").slice(0, 32);
	return join(directory, `${id}.json`);
}

/** Reads what was saved under `name`, if it is recent enough to matter. */
export function readCacheState<T>(
	name: string,
	now: number = Date.now(),
): T | undefined {
	const file = fileFor(name);
	if (!file) return undefined;
	try {
		const saved = JSON.parse(readFileSync(file, "utf8")) as {
			name?: string;
			savedAt?: number;
			value?: T;
		};
		if (saved.name !== name) return undefined;
		if (typeof saved.savedAt !== "number") return undefined;
		if (now - saved.savedAt > PERSIST_MAX_AGE_MS) return undefined;
		return saved.value;
	} catch {
		return undefined;
	}
}

const pending = new Map<string, () => unknown>();
let scheduled = false;
let writes = 0;

/**
 * Saves `value()` under `name` soon. Writes are coalesced: a chat that sends
 * many requests in a row is written once, with its latest state, off the
 * request path.
 */
export function writeCacheState(name: string, value: () => unknown): void {
	if (!directory) return;
	pending.set(name, value);
	if (scheduled) return;
	scheduled = true;
	setImmediate(flushCacheState).unref?.();
}

/** Writes everything pending now (also called at shutdown). */
export function flushCacheState(now: number = Date.now()): void {
	scheduled = false;
	const items = [...pending];
	pending.clear();
	for (const [name, value] of items) {
		const file = fileFor(name);
		if (!file) continue;
		try {
			const temporary = `${file}.${process.pid}.tmp`;
			writeFileSync(
				temporary,
				JSON.stringify({ name, savedAt: now, value: value() }),
				{ mode: 0o600 },
			);
			renameSync(temporary, file);
		} catch {
			// Losing this only costs one cache rebuild after a restart.
		}
	}
	writes += items.length;
	if (writes >= 50) {
		writes = 0;
		prune(now);
	}
}

/** Deletes expired files, and the oldest past MAX_FILES. */
function prune(now: number = Date.now()): void {
	if (!directory) return;
	try {
		const files = readdirSync(directory)
			.filter((name) => name.endsWith(".json") || name.endsWith(".tmp"))
			.map((name) => {
				const path = join(directory as string, name);
				return { path, mtime: statSync(path).mtimeMs };
			})
			.sort((a, b) => b.mtime - a.mtime);
		files.forEach((file, index) => {
			if (index >= MAX_FILES || now - file.mtime > PERSIST_MAX_AGE_MS)
				try {
					unlinkSync(file.path);
				} catch {}
		});
	} catch {}
}
