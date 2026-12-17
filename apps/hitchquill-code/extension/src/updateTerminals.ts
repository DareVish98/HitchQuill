import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** How many `hqai` commands are open in terminals, run from this app bundle
 * (not counting the daemons they started). Updating replaces their files, so
 * the restart stops them; the prompt says so first. */
export async function runningTerminalCommands(
	bundle: string,
	list: () => Promise<string> = async () =>
		(await execFileAsync("/usr/bin/pgrep", ["-fl", `${bundle}/Contents/`]))
			.stdout,
): Promise<number> {
	const cli = `${bundle}/Contents/Resources/app/extensions/hitchquill/cli/`;
	try {
		return (await list())
			.split("\n")
			.filter(
				(line) => line.includes(cli) && !line.includes("hitchquill-agent"),
			).length;
	} catch {
		// pgrep exits 1 when nothing matches.
		return 0;
	}
}
