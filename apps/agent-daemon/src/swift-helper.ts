import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * Small macOS helpers written in Swift (drawing the agent's cursor onto a
 * recording, recording one window at full resolution). They need the Swift
 * compiler that comes with Apple's command line tools, which git on a Mac
 * already needs. Each is compiled once, in the background, and kept in the
 * cache folder; without the compiler the caller falls back to what it did
 * before.
 */

const run = promisify(execFile);

export type SwiftExec = (
	file: string,
	args: string[],
	options?: { timeout?: number },
) => Promise<unknown>;

export const defaultSwiftExec: SwiftExec = (file, args, options) =>
	run(file, args, { timeout: options?.timeout ?? 120_000 });

export type SwiftHelperOptions = {
	exec?: SwiftExec;
	cacheDir?: string;
	platform?: string;
};

const compiling = new Map<string, Promise<string | undefined>>();

/** Compiles the helper if it is not there yet (a few seconds to half a minute
 * the first time) and returns its path, or undefined when the Swift compiler
 * is not installed. Safe to call again while it runs. */
export function prepareSwiftHelper(
	name: string,
	source: string,
	options: SwiftHelperOptions = {},
): Promise<string | undefined> {
	if ((options.platform ?? process.platform) !== "darwin")
		return Promise.resolve(undefined);
	const exec = options.exec ?? defaultSwiftExec;
	const cacheDir =
		options.cacheDir ?? join(homedir(), "Library", "Caches", "HitchQuill");
	const id = createHash("sha256").update(source).digest("hex").slice(0, 12);
	const target = join(cacheDir, `${name}-${id}`);
	const existing = compiling.get(target);
	if (existing) return existing;
	const job = (async (): Promise<string | undefined> => {
		if ((await stat(target).catch(() => undefined))?.isFile()) return target;
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-swift-"));
		try {
			await mkdir(cacheDir, { recursive: true });
			const file = join(dir, `${name}.swift`);
			await writeFile(file, source);
			const built = join(dir, name);
			await exec("swiftc", ["-O", "-swift-version", "5", "-o", built, file], {
				timeout: 300_000,
			});
			// Moved into place whole, so a second HitchQuill never runs half a file.
			const staged = `${target}.${process.pid}`;
			await writeFile(staged, await readFile(built), { mode: 0o755 });
			await rename(staged, target);
			return target;
		} catch {
			return undefined;
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	})();
	compiling.set(target, job);
	// Try again next time if it failed (for example the tools were installed
	// since), but never compile twice at once.
	void job.then((path) => {
		if (!path) compiling.delete(target);
	});
	return job;
}
