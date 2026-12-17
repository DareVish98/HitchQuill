import { readFile, realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** The largest screenshot a chat page is sent. */
export const SCREENSHOT_MAX_BYTES = 8_000_000;

/**
 * A screenshot the daemon saved: `.hitchquill/browser-artifacts/<run>/<id>.png`,
 * where <id> is the uuid it gave it.
 */
const SAVED_SCREENSHOT =
	/[\\/]\.hitchquill[\\/]browser-artifacts[\\/][^\\/]+[\\/][0-9a-f-]{36}\.(png|jpe?g)$/i;

/**
 * A screenshot for a chat's thumbnail, as a data URL, or nothing. The page asks
 * for it by the file name a tool result gave, so this only reads a PNG or JPEG of
 * the daemon's own shape in its own folder, both as named and after any link is
 * followed, within a size limit. Anything else, or a file that has expired,
 * gives nothing.
 */
export async function readScreenshot(uri: string): Promise<string | undefined> {
	let file: string;
	try {
		file = fileURLToPath(uri);
	} catch {
		return undefined;
	}
	if (!SAVED_SCREENSHOT.test(file)) return undefined;
	try {
		const real = await realpath(file);
		if (!SAVED_SCREENSHOT.test(real)) return undefined;
		if ((await stat(real)).size > SCREENSHOT_MAX_BYTES) return undefined;
		const data = await readFile(real);
		const mime = /\.png$/i.test(real) ? "image/png" : "image/jpeg";
		return `data:${mime};base64,${data.toString("base64")}`;
	} catch {
		return undefined;
	}
}
