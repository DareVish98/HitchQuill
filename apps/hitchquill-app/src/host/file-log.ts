// A small log kept on disk (in the app's data folder), so what happened can
// be read after the fact: the console is gone once the app quits.
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** Past this the log moves to `<file>.1` (one older copy) and starts over. */
const MAX_BYTES = 1_000_000;

/** A log function that writes timestamped lines to `path`, one at a time. */
export function fileLog(
	path: string,
	echo: (line: string) => void = () => undefined,
): (message: string) => void {
	let queue = Promise.resolve();
	return (message) => {
		const line = `${new Date().toISOString()} ${message.replace(/\s+/g, " ").slice(0, 2_000)}\n`;
		echo(line.trimEnd());
		queue = queue
			.then(async () => {
				await mkdir(dirname(path), { recursive: true });
				const size = await stat(path).then(
					(info) => info.size,
					() => 0,
				);
				if (size > MAX_BYTES) await rename(path, `${path}.1`);
				await appendFile(path, line, { mode: 0o600 });
			})
			.catch(() => undefined);
	};
}
