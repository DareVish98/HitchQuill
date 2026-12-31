// Which app this copy of the CLI ships in. The CLI is bundled in the HitchQuill
// app (<app>/Contents/Resources/app/dist/cli.js or dist/cli/) and in HitchQuill Code
// (<app>/Contents/Resources/app/extensions/hitchquill/cli/); either way it is
// replaced together with the app, and its version is the app's.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface BundledApp {
	/** The app's name as macOS shows it: "HitchQuill" or "HitchQuill Code". */
	name: string;
	/** The app's version (CFBundleShortVersionString). */
	version?: string;
	/** The .app folder. */
	path: string;
}

const BUNDLED = [
	/\/Contents\/Resources\/app\/dist\/cli\.js$/,
	/\/Contents\/Resources\/app\/dist\/cli\/[^/]+$/,
	/\/Contents\/Resources\/app\/extensions\/hitchquill\/cli\/[^/]+$/,
];

/** One string value of an XML property list, or undefined. */
export function plistString(xml: string, key: string): string | undefined {
	const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`<key>${escaped}</key>\\s*<string>([^<]*)</string>`,
	).exec(xml);
	return match?.[1];
}

/** The app around `entry` (a file: URL or path to the CLI's script), when the
 * CLI is the copy bundled in one; undefined for a checkout or an npm install. */
export function bundledApp(
	entry: string,
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): BundledApp | undefined {
	const file = (
		entry.startsWith("file:") ? fileURLToPath(entry) : entry
	).replace(/\\/g, "/");
	if (!BUNDLED.some((pattern) => pattern.test(file))) return undefined;
	const at = file.lastIndexOf("/Contents/Resources/app/");
	const contents = file.slice(0, at + "/Contents".length);
	const app = dirname(contents);
	let xml = "";
	try {
		xml = read(join(contents, "Info.plist"));
	} catch {
		// A copy whose Info.plist cannot be read still says where it lives.
	}
	const fromFolder =
		app
			.split("/")
			.pop()
			?.replace(/\.app$/, "") ?? "";
	return {
		name:
			plistString(xml, "CFBundleDisplayName") ??
			plistString(xml, "CFBundleName") ??
			fromFolder,
		version: plistString(xml, "CFBundleShortVersionString"),
		path: app,
	};
}

/** `hqai --version` for a person: the app's version first, like `claude`. */
export function versionLine(cliVersion: string, app?: BundledApp): string {
	if (app?.version) return `${app.version} (${app.name}) · CLI ${cliVersion}`;
	if (app) return `${cliVersion} (${app.name})`;
	return `${cliVersion} (hqai, not bundled with an app)`;
}
