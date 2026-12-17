import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** On a Mac, a daemon whose parent is gone (reparented to launchd, pid 1) was
 * started by an app that has since quit. macOS no longer counts it as part of
 * the app it came from, so it is checked for Accessibility, Automation and
 * Screen Recording as its own helper binary, which has no grant: Chrome and
 * other apps cannot be controlled from it even though the app itself is
 * allowed. A new app must not reconnect to one; it starts its own. */
export async function isOrphanedDaemon(
	pid: number,
	platform: NodeJS.Platform = process.platform,
	exec: (file: string, args: string[]) => Promise<{ stdout: string }> = (
		file,
		args,
	) => run(file, args),
): Promise<boolean> {
	if (platform !== "darwin" || !Number.isInteger(pid) || pid <= 1) return false;
	try {
		const { stdout } = await exec("/bin/ps", [
			"-o",
			"ppid=",
			"-p",
			String(pid),
		]);
		return Number.parseInt(stdout.trim(), 10) === 1;
	} catch {
		// Unknown: keep the daemon rather than stop one that may be in use.
		return false;
	}
}
