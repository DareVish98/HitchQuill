import { readdir, stat } from "node:fs/promises";
import path from "node:path";

/** Whether an unpacked Mac app has what it needs to start: its executable,
 * Info.plist and the Electron framework. A bundle missing any of them must
 * never replace the installed app. */
export async function macBundleComplete(bundlePath: string): Promise<boolean> {
	const name = path.basename(bundlePath, ".app");
	for (const [relative, directory] of [
		[`Contents/MacOS/${name}`, false],
		["Contents/Info.plist", false],
		["Contents/Frameworks/Electron Framework.framework", true],
	] as const) {
		const info = await stat(path.join(bundlePath, relative)).catch(
			() => undefined,
		);
		if (!info || (directory ? !info.isDirectory() : !info.isFile()))
			return false;
	}
	return true;
}

/**
 * The app a release zip unpacked to in `staging`. Release zips hold
 * `HitchQuill Code.app`, but the running copy may have another name (a build
 * renamed by hand, or one made under a different name). Looking for the
 * running bundle's name found nothing in that case, so every update ended in
 * "could not be prepared" though the download was fine. Takes the single app
 * at the top of the folder, or failing that one named like the running bundle.
 * The install script moves it onto the running app's path, so the installed
 * copy keeps its own name and place.
 */
export async function unpackedMacApp(
	staging: string,
	runningName: string,
): Promise<string | undefined> {
	const entries = await readdir(staging, { withFileTypes: true }).catch(
		() => [],
	);
	const apps = entries
		.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
		.map((entry) => path.join(staging, entry.name));
	if (apps.length === 1 && (await macBundleComplete(apps[0]))) return apps[0];
	const named = path.join(staging, runningName);
	return (await macBundleComplete(named)) ? named : undefined;
}
