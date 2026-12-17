import { cp, lstat, mkdir, rename, rm } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";

/** Where a deleted file goes, so a delete can be undone. */
export const TRASH_DIRECTORY = join(".hitchquill", "trash");

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

/** Paths that are never moved or deleted: the workspace itself, its git data,
 * and the trash. Callers have already confined `path` to a workspace root. */
export function assertEditablePath(root: string, path: string): void {
	const target = resolve(path);
	const base = resolve(root);
	if (target === base)
		throw new Error(
			"this is the workspace folder itself; pick something inside it",
		);
	// Compared without regard to case (macOS and Windows treat `.GIT` as
	// `.git`) and at any depth: a nested clone or a submodule has its own.
	const inside = relative(base, target)
		.split(sep)
		.map((part) => part.toLowerCase());
	if (inside.includes(".git"))
		throw new Error("git's own data is never moved or deleted by a tool");
	// HitchQuill's own folder (sessions, checkpoints, the trash) is not for a tool
	// to move or delete, and the trash is inside it.
	if (
		inside[0] === ".hitchquill" &&
		(inside.length === 1 || inside[1] === "trash")
	)
		throw new Error(
			"the .hitchquill folder and its trash are managed by HitchQuill; leave them as they are",
		);
}

async function moveAcrossDevices(from: string, to: string): Promise<void> {
	try {
		await rename(from, to);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
		await cp(from, to, { recursive: true, errorOnExist: true, force: false });
		await rm(from, { recursive: true, force: true });
	}
}

/** Moves (renames) a file or folder, creating the destination's parents.
 * Never overwrites: an existing destination is an error. */
export async function movePath(from: string, to: string): Promise<void> {
	if (!(await exists(from))) throw new Error(`nothing at ${from}`);
	if (await exists(to))
		throw new Error(
			`${to} already exists; choose another name or remove it first`,
		);
	if (resolve(to).startsWith(`${resolve(from)}${sep}`))
		throw new Error("a folder cannot be moved into itself");
	await mkdir(dirname(to), { recursive: true });
	await moveAcrossDevices(from, to);
}

/** "Deletes" by moving into `<root>/.hitchquill/trash/<stamp>/`, keeping the
 * path relative to the root, and returns where it went. */
export async function trashPath(
	root: string,
	path: string,
	now: Date = new Date(),
): Promise<{ trashedTo: string }> {
	if (!(await exists(path))) throw new Error(`nothing at ${path}`);
	// The trash is inside `<root>/.hitchquill`: deleting that folder, or the
	// workspace, would be moving a folder into itself.
	const trashRoot = resolve(root, TRASH_DIRECTORY);
	const doomed = resolve(path);
	if (trashRoot === doomed || trashRoot.startsWith(`${doomed}${sep}`))
		throw new Error("a folder cannot be moved into the trash it holds");
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const within = relative(resolve(root), resolve(path));
	const keep = within && !within.startsWith("..") && !isAbsolute(within);
	const trashedTo = join(
		root,
		TRASH_DIRECTORY,
		stamp,
		keep ? within : basename(path),
	);
	await mkdir(dirname(trashedTo), { recursive: true });
	await moveAcrossDevices(path, trashedTo);
	return { trashedTo };
}

/** Creates a folder and any missing parents. Fine if it already exists. */
export async function makeDirectory(
	path: string,
): Promise<{ created: boolean }> {
	const had = await exists(path);
	if (had && !(await lstat(path)).isDirectory())
		throw new Error(`${path} exists and is a file`);
	await mkdir(path, { recursive: true });
	return { created: !had };
}
