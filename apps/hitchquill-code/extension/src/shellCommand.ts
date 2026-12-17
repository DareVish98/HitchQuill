// Keeps a `hqai` command (and its other names: hitchquill, hitchq, hquill) on the PATH that runs the CLI bundled in this app,
// so the terminal command is always the version that ships with the installed
// app, including after an in-app update or when the app is moved.
//
// The command is a small shell script in ~/.local/bin (no sudo, nothing in
// /usr/local/bin) that execs the bundled launcher at the app's current path.
// The extension rewrites it when its content is stale (the app lives somewhere
// else now) and never touches a `hqai` that HitchQuill Code did not write.
import { execFile } from "node:child_process";
import {
	accessSync,
	constants,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	readFile,
	readlink,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

/** Written on the second line of every shim; marks it as ours. */
const SHIM_MARKER = "# hitchquill-shim-version:";
const SHIM_VERSION = 1;
/** The command is `hqai`; these names run the same CLI. */
export const SHIM_ALIASES = ["hitchquill", "hitchq", "hquill"] as const;
/** Where the app puts its launcher, which the installer script also links. */
const BUNDLED_LAUNCHER = /[\\/]extensions[\\/]hitchquill[\\/]cli[\\/]hqai$/;

export type ShimStatus =
	/** Written for the first time. */
	| "installed"
	/** Was ours but stale (the app moved, or the shim format changed). */
	| "updated"
	/** Already right; nothing was written. */
	| "current"
	/** A `hqai` that HitchQuill Code did not write is there; left alone. */
	| "foreign"
	/** This build has no bundled CLI, or the platform has no shim. */
	| "unavailable"
	| "error";

export interface ShimResult {
	status: ShimStatus;
	/** The shim's path. */
	path: string;
	/** Whether the shim's folder is on PATH. */
	onPath: boolean;
	/** The `hqai` the terminal runs first when it is not ours or the bundled one. */
	shadowedBy?: string;
	detail?: string;
}

export interface ShimOptions {
	/** The bundled launcher, `<app>/.../extensions/hitchquill/cli/hqai`. */
	cli: string;
	/** Defaults to ~/.local/bin. */
	binDir?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
}

/** The script text for a shim that runs `cli`. */
export function shimContent(cli: string): string {
	const quoted = `'${cli.replace(/'/g, `'\\''`)}'`;
	return `#!/bin/sh
${SHIM_MARKER} ${SHIM_VERSION}
# Written by HitchQuill Code: runs the hqai CLI bundled with the installed app, so
# it always matches the app. HitchQuill Code rewrites it when the app moves; delete
# it to remove the command.
CLI=${quoted}
if [ ! -x "$CLI" ]; then
  echo "hqai: HitchQuill Code was not found at $CLI. Open HitchQuill Code once to repair this command." >&2
  exit 127
fi
exec "$CLI" "$@"
`;
}

function isShim(text: string): boolean {
	return text.split("\n", 4).some((line) => line.startsWith(SHIM_MARKER));
}

function sameDir(a: string, b: string): boolean {
	return resolve(a) === resolve(b);
}

function onPath(dir: string, env: NodeJS.ProcessEnv): boolean {
	return (env.PATH ?? "")
		.split(delimiter)
		.some((entry) => entry && sameDir(entry, dir));
}

function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The first executable named `hqai` on PATH, if any. */
export function firstOnPath(env: NodeJS.ProcessEnv): string | undefined {
	for (const entry of (env.PATH ?? "").split(delimiter)) {
		if (!entry) continue;
		const candidate = join(entry, "hqai");
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not here.
		}
	}
	return undefined;
}

/** Makes `<binDir>/hitchquill` run `cli`, unless something foreign is there. */
export async function installShim(options: ShimOptions): Promise<ShimResult> {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const binDir = options.binDir ?? join(home, ".local", "bin");
	const path = join(binDir, "hqai");
	const base = { path, onPath: onPath(binDir, env) };
	if ((options.platform ?? process.platform) === "win32")
		return {
			...base,
			status: "unavailable",
			detail: "The hqai command is not set up on Windows.",
		};
	try {
		statSync(options.cli);
	} catch {
		return {
			...base,
			status: "unavailable",
			detail:
				"This build of HitchQuill does not include the command-line tool.",
		};
	}
	const seen = firstOnPath(env);
	const shadowedBy =
		seen &&
		resolve(seen) !== resolve(path) &&
		realOrSelf(seen) !== realOrSelf(options.cli)
			? seen
			: undefined;
	const result = (status: ShimStatus, detail?: string): ShimResult => ({
		...base,
		status,
		...(shadowedBy ? { shadowedBy } : {}),
		...(detail ? { detail } : {}),
	});
	const main = await writeShim(path, options.cli);
	if (
		main.status === "installed" ||
		main.status === "updated" ||
		main.status === "current"
	) {
		// The other names (hitchquill, hitchq, hquill) get the same launcher.
		// A name something else already uses is left alone, quietly.
		for (const alias of SHIM_ALIASES)
			await writeShim(join(binDir, alias), options.cli);
	}
	return result(main.status, main.detail);
}

/** Writes one shim at `path`, unless something foreign is there. */
async function writeShim(
	path: string,
	cli: string,
): Promise<{ status: ShimStatus; detail?: string }> {
	const result = (status: ShimStatus, detail?: string) => ({
		status,
		...(detail ? { detail } : {}),
	});
	const binDir = dirname(path);
	const wanted = shimContent(cli);
	let existed = false;
	try {
		const info = await lstat(path);
		existed = true;
		if (info.isSymbolicLink()) {
			// The installer script links the bundled launcher itself. That one is
			// ours (a link to some other hqai, such as an npm install, is not).
			const target = await readlink(path);
			if (!BUNDLED_LAUNCHER.test(target))
				return result("foreign", `${path} is a link to ${target}.`);
			if (resolve(dirname(path), target) === resolve(cli))
				return result("current");
		} else if (info.isFile() && info.size < 8_192) {
			const text = await readFile(path, "utf8");
			if (!isShim(text)) return result("foreign", `${path} already exists.`);
			if (text === wanted) return result("current");
		} else {
			return result("foreign", `${path} already exists.`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			return result("error", (error as Error).message);
	}
	const name = path.slice(binDir.length + 1);
	const temporary = join(binDir, `.${name}.${process.pid}.${Date.now()}.tmp`);
	try {
		await mkdir(binDir, { recursive: true });
		await writeFile(temporary, wanted, { mode: 0o755 });
		await chmod(temporary, 0o755);
		// Replaces a stale shim or link in one step; a running `hqai` is not
		// cut off and nobody sees a half-written file.
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		return result("error", (error as Error).message);
	}
	return result(existed ? "updated" : "installed");
}

/**
 * The npm package folder (`.../node_modules/@hitchquill/cli`) a `hqai` command
 * resolves into, when it is the old npm install and nothing else.
 */
export function npmCliRoot(command: string): string | undefined {
	let real: string;
	try {
		real = realpathSync(command).replaceAll("\\", "/");
	} catch {
		return undefined;
	}
	const marker = "/node_modules/@hitchquill/cli/";
	const at = real.indexOf(marker);
	if (at < 0) return undefined;
	const root = real.slice(0, at + marker.length - 1);
	try {
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		return pkg?.name === "@hitchquill/cli" ? root : undefined;
	} catch {
		return undefined;
	}
}

export interface NpmRemoval {
	/** The package folders that were removed. */
	removed: string[];
	/** Ones that could not be removed, with why. */
	failed: Array<{ root: string; reason: string }>;
}

/** Every `hqai` an npm global install could have left: on PATH, and in each
 * nvm Node version (installs there are per version). */
export function npmCliCandidates(
	env: NodeJS.ProcessEnv,
	home: string,
	list: (dir: string) => string[],
): string[] {
	const found = new Set<string>();
	for (const entry of (env.PATH ?? "").split(delimiter))
		if (entry) found.add(join(entry, "hqai"));
	for (const version of list(join(home, ".nvm", "versions", "node")))
		found.add(join(home, ".nvm", "versions", "node", version, "bin", "hqai"));
	for (const fixed of ["/opt/homebrew/bin", "/usr/local/bin"])
		found.add(join(fixed, "hqai"));
	return [...found];
}

function runNpmUninstall(prefix: string): Promise<string | undefined> {
	return new Promise((done) => {
		execFile(
			join(prefix, "bin", "npm"),
			["uninstall", "-g", "@hitchquill/cli", "--prefix", prefix],
			{ timeout: 60_000 },
			(error) => done(error ? error.message : undefined),
		);
	});
}

/**
 * Removes an old `npm install -g @hitchquill/cli`, which would otherwise come
 * first on PATH and never follow app updates. Only a `hqai` that resolves
 * into the @hitchquill/cli package is touched; anything else is left alone.
 */
export async function removeOldNpmCli(
	options: {
		env?: NodeJS.ProcessEnv;
		home?: string;
		platform?: NodeJS.Platform;
		list?: (dir: string) => string[];
		uninstall?: (prefix: string) => Promise<string | undefined>;
	} = {},
): Promise<NpmRemoval> {
	const result: NpmRemoval = { removed: [], failed: [] };
	if ((options.platform ?? process.platform) === "win32") return result;
	const list =
		options.list ??
		((dir: string) => {
			try {
				return readdirSync(dir);
			} catch {
				return [];
			}
		});
	const uninstall = options.uninstall ?? runNpmUninstall;
	const roots = new Map<string, string>();
	for (const candidate of npmCliCandidates(
		options.env ?? process.env,
		options.home ?? homedir(),
		list,
	)) {
		const root = npmCliRoot(candidate);
		if (root && !roots.has(root)) roots.set(root, candidate);
	}
	for (const [root, command] of roots) {
		// <prefix>/lib/node_modules/@hitchquill/cli -> <prefix>
		const prefix = resolve(root, "..", "..", "..", "..");
		let reason = await uninstall(prefix);
		if (reason !== undefined) {
			// npm is missing or refused: take away the link and the package folder.
			try {
				await rm(command, { force: true });
				await rm(root, { recursive: true, force: true });
				reason = undefined;
			} catch (error) {
				reason = (error as Error).message;
			}
		}
		if (reason === undefined) result.removed.push(root);
		else result.failed.push({ root, reason });
	}
	return result;
}

/** The line to add to a shell startup file to put `binDir` first on PATH. */
export function pathLine(binDir: string, home = homedir()): string {
	const shown = sameDir(dirname(binDir), join(home, ".local"))
		? `$HOME/.local/bin`
		: binDir;
	return `export PATH="${shown}:$PATH"`;
}

/** What to tell the person about PATH, or nothing when the command just works. */
export function pathAdvice(
	result: ShimResult,
	home = homedir(),
): string | undefined {
	if (result.status === "unavailable" || result.status === "error")
		return undefined;
	const dir = dirname(result.path);
	if (!result.onPath)
		return `The hqai command is in ${dir}, which is not on your PATH. Add this line to ~/.zshrc (or your shell's startup file), then open a new terminal: ${pathLine(dir, home)}${
			result.shadowedBy
				? ` (The hqai that runs now is ${result.shadowedBy}, an older copy; this line puts the bundled one first.)`
				: ""
		}`;
	if (result.shadowedBy)
		return `Typing hqai in a terminal runs ${result.shadowedBy}, not the CLI bundled with HitchQuill Code, so it will not follow app updates. Remove it (for an npm install: npm uninstall -g @hitchquill/cli) or put ${dir} earlier in your PATH: ${pathLine(dir, home)}`;
	return undefined;
}
