import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat, unlink } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { stripAnsi } from "./text.js";

/**
 * What the terminal chat needs to do the things the app does with buttons and
 * panels: run the CLI's own commands (cloud, schedule, usage), review the
 * chat's changes hunk by hunk, attach images and tell the person a run ended.
 */

export type CliResult = { code: number; stdout: string; stderr: string };

/** Runs this CLI (`hitchquill ARGS`) with no terminal of its own, so it never
 * prompts and its output comes back here instead of over the chat. */
export function runCli(
	args: string[],
	options: { cwd: string; entry?: string; env?: NodeJS.ProcessEnv },
): Promise<CliResult> {
	const entry = options.entry ?? process.argv[1];
	if (!entry)
		return Promise.resolve({
			code: 1,
			stdout: "",
			stderr: "The hqai command could not be found.",
		});
	return new Promise((done) => {
		const child = spawn(
			process.execPath,
			[...process.execArgv, entry, ...args],
			{
				cwd: options.cwd,
				env: { ...process.env, ...options.env, NO_COLOR: "1" },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) =>
			done({ code: 1, stdout, stderr: stderr || error.message }),
		);
		child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
	});
}

/** The JSON record a `--json` command printed (its last JSON line or block). */
export function jsonOf(stdout: string): unknown {
	const text = stdout.trim();
	if (!text) return undefined;
	try {
		return unwrap(JSON.parse(text));
	} catch {
		for (const line of text.split("\n").reverse()) {
			try {
				return unwrap(JSON.parse(line));
			} catch {
				// Not JSON: a progress line.
			}
		}
	}
	return undefined;
}

/** `--json` wraps results as {schemaVersion, kind, data}; the data is what
 * matters. (`--legacy-json` prints the data alone.) */
function unwrap(value: unknown): unknown {
	if (
		value &&
		typeof value === "object" &&
		"data" in value &&
		"kind" in value &&
		"schemaVersion" in value
	)
		return (value as { data: unknown }).data;
	return value;
}

/** What a failed command said, in one short paragraph. */
export function failureOf(result: CliResult): string {
	const said = stripAnsi(result.stderr || result.stdout).trim();
	const parsed = jsonOf(said) as { message?: string; error?: unknown } | null;
	const message =
		(parsed && typeof parsed === "object"
			? (parsed.message ??
				(typeof parsed.error === "string"
					? parsed.error
					: (parsed.error as { message?: string } | undefined)?.message))
			: undefined) ?? said;
	return message.length > 600
		? `${message.slice(0, 599)}…`
		: message || "failed";
}

// ---------------------------------------------------------------------------
// The chat's changes, as files and hunks

export type Hunk = {
	header: string;
	lines: string[];
	added: number;
	removed: number;
};

export type FileChange = {
	path: string;
	/** The file's header lines (diff --git, index, ---/+++). */
	head: string[];
	hunks: Hunk[];
	status: "modified" | "added" | "deleted" | "renamed" | "binary";
	added: number;
	removed: number;
};

/** Splits `git diff` output into files and their hunks. */
export function parseDiff(diff: string): FileChange[] {
	const files: FileChange[] = [];
	let file: FileChange | undefined;
	let hunk: Hunk | undefined;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			file = {
				path: match?.[2] ?? line.slice(11),
				head: [line],
				hunks: [],
				status: "modified",
				added: 0,
				removed: 0,
			};
			hunk = undefined;
			files.push(file);
			continue;
		}
		if (!file) continue;
		if (line.startsWith("@@")) {
			hunk = { header: line, lines: [], added: 0, removed: 0 };
			file.hunks.push(hunk);
			continue;
		}
		if (!hunk) {
			if (line.startsWith("new file mode")) file.status = "added";
			else if (line.startsWith("deleted file mode")) file.status = "deleted";
			else if (line.startsWith("rename to ")) {
				file.status = "renamed";
				file.path = line.slice(10);
			} else if (line.startsWith("Binary files")) file.status = "binary";
			file.head.push(line);
			continue;
		}
		if (line === "" && hunk.lines.length === 0) continue;
		hunk.lines.push(line);
		if (line.startsWith("+")) {
			hunk.added += 1;
			file.added += 1;
		} else if (line.startsWith("-")) {
			hunk.removed += 1;
			file.removed += 1;
		}
	}
	// git ends each diff with a newline; a trailing "" is not a context line.
	for (const each of files)
		for (const part of each.hunks)
			while (part.lines.at(-1) === "") part.lines.pop();
	return files;
}

/** A patch holding only some of a file's hunks, for `git apply`. */
export function patchOf(file: FileChange, hunks: readonly Hunk[]): string {
	return `${[...file.head, ...hunks.flatMap((hunk) => [hunk.header, ...hunk.lines])].join("\n")}\n`;
}

export function git(
	cwd: string,
	args: string[],
	input?: string,
): Promise<{ ok: boolean; out: string; stdout: string }> {
	return new Promise((done) => {
		const child = execFile(
			"git",
			args,
			{ cwd, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 },
			(error, stdout, stderr) =>
				done({
					ok: !error,
					out: error ? stderr || error.message : stdout,
					stdout,
				}),
		);
		if (input !== undefined) child.stdin?.end(input);
	});
}

/** The chat's changes against where it started: its worktree's base commit
 * when it has one (so committed work shows too), else HEAD. New files that are
 * not ignored are included, as the app's Changes tab shows them. */
export async function chatChanges(
	cwd: string,
	base?: string,
): Promise<FileChange[]> {
	const from =
		base && (await git(cwd, ["cat-file", "-e", base])).ok ? base : "HEAD";
	const tracked = await git(cwd, ["diff", "--no-color", "-M", from]);
	const files = tracked.ok ? parseDiff(tracked.out) : [];
	const untracked = await git(cwd, [
		"ls-files",
		"--others",
		"--exclude-standard",
	]);
	for (const path of untracked.out.split("\n").filter(Boolean).slice(0, 200)) {
		const shown = await git(cwd, [
			"diff",
			"--no-color",
			"--no-index",
			"/dev/null",
			path,
		]);
		// --no-index exits 1 when the files differ, which they always do.
		const [file] = parseDiff(shown.stdout);
		if (file) files.push({ ...file, path, status: "added" });
	}
	return files;
}

/** Undoes one hunk (or all of a file's hunks) in the working tree. */
export async function revertHunks(
	cwd: string,
	file: FileChange,
	hunks: readonly Hunk[],
	untracked: boolean,
): Promise<{ ok: boolean; message: string }> {
	if (file.status === "added" && hunks.length === file.hunks.length) {
		const removed = untracked
			? await unlink(resolve(cwd, file.path))
					.then(() => ({ ok: true, out: "" }))
					.catch((error: Error) => ({ ok: false, out: error.message }))
			: await git(cwd, ["rm", "-f", "--", file.path]);
		return {
			ok: removed.ok,
			message: removed.ok ? `Removed ${file.path}` : removed.out,
		};
	}
	const applied = await git(
		cwd,
		["apply", "-R", "--whitespace=nowarn", "-"],
		patchOf(file, hunks),
	);
	return {
		ok: applied.ok,
		message: applied.ok
			? `Reverted ${hunks.length === file.hunks.length ? "all changes in" : `${hunks.length} of ${file.hunks.length} changes in`} ${file.path}`
			: applied.out.trim(),
	};
}

// ---------------------------------------------------------------------------
// Images

const IMAGE_TYPES: Record<
	string,
	"image/png" | "image/jpeg" | "image/gif" | "image/webp"
> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type ImageAttachment = {
	id: string;
	mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
	dataBase64: string;
	name?: string;
	sizeBytes?: number;
};

export function isImagePath(path: string): boolean {
	return extname(path).toLowerCase() in IMAGE_TYPES;
}

/** An image file as a prompt attachment. */
export async function readImage(path: string): Promise<ImageAttachment> {
	const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];
	if (!mimeType)
		throw new Error("Only PNG, JPEG, GIF and WebP images can be attached.");
	const size = (await stat(path)).size;
	if (size > MAX_IMAGE_BYTES)
		throw new Error(
			`${basename(path)} is ${(size / 1024 / 1024).toFixed(1)} MB; images up to 5 MB can be attached.`,
		);
	const data = await readFile(path);
	return {
		id: randomUUID(),
		mimeType,
		dataBase64: data.toString("base64"),
		name: basename(path),
		sizeBytes: data.length,
	};
}

/** The image on the clipboard (macOS: through AppleScript; Linux: wl-paste
 * or xclip), or undefined when there is none. */
export async function clipboardImage(): Promise<ImageAttachment | undefined> {
	const read = (command: string, args: string[]) =>
		new Promise<Buffer | undefined>((done) => {
			execFile(
				command,
				args,
				{ encoding: "buffer", maxBuffer: MAX_IMAGE_BYTES * 2, timeout: 5_000 },
				(error, stdout) =>
					done(error || !stdout?.length ? undefined : (stdout as Buffer)),
			);
		});
	let data: Buffer | undefined;
	if (process.platform === "darwin") {
		const hex = await read("osascript", [
			"-e",
			"try",
			"-e",
			"set png to the clipboard as «class PNGf»",
			"-e",
			"return png",
			"-e",
			"end try",
		]);
		const text = hex?.toString("utf8").trim() ?? "";
		const match = /«data PNGf([0-9A-Fa-f]+)»/.exec(text);
		if (match?.[1]) data = Buffer.from(match[1], "hex");
	} else if (process.platform === "linux") {
		data =
			(await read("wl-paste", ["--type", "image/png"])) ??
			(await read("xclip", [
				"-selection",
				"clipboard",
				"-t",
				"image/png",
				"-o",
			]));
	}
	if (!data?.length || data.length > MAX_IMAGE_BYTES) return undefined;
	return {
		id: randomUUID(),
		mimeType: "image/png",
		dataBase64: data.toString("base64"),
		name: "pasted-image.png",
		sizeBytes: data.length,
	};
}

// ---------------------------------------------------------------------------
// Opening things and telling the person

/** Opens a file or link with the system's default app. */
export function openExternal(target: string): Promise<boolean> {
	const [command, args] =
		process.platform === "darwin"
			? ["open", [target]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", "", target]]
				: ["xdg-open", [target]];
	return new Promise((done) => {
		const child = spawn(command, args as string[], {
			stdio: "ignore",
			detached: true,
		});
		child.on("error", () => done(false));
		child.on("spawn", () => {
			child.unref();
			done(true);
		});
	});
}

/** A desktop notification (macOS Notification Center, notify-send), plus an
 * OSC 9 one that iTerm2, WezTerm and Windows Terminal show themselves. */
export function notifyDesktop(title: string, body: string): void {
	const clean = (text: string) => text.replace(/["\\\n\r]/g, " ").slice(0, 200);
	const program = process.env.TERM_PROGRAM ?? "";
	if (
		program === "iTerm.app" ||
		program === "WezTerm" ||
		process.env.WT_SESSION
	) {
		// These terminals show OSC 9 as a notification themselves.
		process.stdout.write(`\u001b]9;${clean(`${title}: ${body}`)}\u0007`);
		return;
	}
	if (process.platform === "darwin")
		execFile(
			"osascript",
			[
				"-e",
				`display notification "${clean(body)}" with title "${clean(title)}"`,
			],
			() => undefined,
		);
	else if (process.platform === "linux")
		execFile("notify-send", [clean(title), clean(body)], () => undefined);
}
