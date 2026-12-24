// Puts back the file modes the app needs to start, before Electron starts its
// helper processes. Something outside HitchQuill has been seen to leave a
// fresh install with its helper program and a few Info.plist files readable
// by their owner only (0600): the window then quits at once, because no
// helper (GPU, network) can start. The release itself is fine, so the app
// mends its own copy: it owns these files, and only the modes change.

import { chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const EXEC = 0o755;
const READ = 0o644;

/** The files a bundle needs in order to start, each with the mode it needs. */
export function startFiles(bundle: string): [path: string, mode: number][] {
	const contents = join(bundle, "Contents");
	const files: [string, number][] = [];
	const add = (dir: string) => {
		files.push([join(dir, "Info.plist"), READ], [join(dir, "PkgInfo"), READ]);
		files.push([join(dir, "_CodeSignature", "CodeResources"), READ]);
		const macos = join(dir, "MacOS");
		for (const name of list(macos)) files.push([join(macos, name), EXEC]);
	};
	add(contents);
	const frameworks = join(contents, "Frameworks");
	for (const name of list(frameworks))
		if (name.endsWith(".app")) add(join(frameworks, name, "Contents"));
	return files.filter(([path]) => existsSync(path));
}

function list(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/** Gives back what each start file is missing; returns the files it mended. */
export function repairBundle(bundle: string): string[] {
	const mended: string[] = [];
	for (const [path, mode] of startFiles(bundle)) {
		try {
			const now = statSync(path).mode & 0o777;
			if ((now & mode) === mode) continue;
			chmodSync(path, now | mode);
			mended.push(path);
		} catch {
			// A read-only volume or a copy owned by someone else: leave it.
		}
	}
	return mended;
}
