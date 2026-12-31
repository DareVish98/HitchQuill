// What `hqai chat` remembers between sessions (`/config`): vim mode,
// notifications, motion and a status line command. One small JSON file,
// ~/.hitchquill/cli-settings.json; the status line has the shape Claude
// Code's settings use, so a command written for one works in the other.
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CliSettings {
	vim?: boolean;
	notify?: boolean;
	reducedMotion?: boolean;
	statusLine?: { type: "command"; command: string };
}

export function settingsPath(home = homedir()): string {
	return join(home, ".hitchquill", "cli-settings.json");
}

/** The saved settings; nothing saved (or a file that does not parse) is {}. */
export async function loadSettings(
	path = settingsPath(),
): Promise<CliSettings> {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object") return {};
		const value = parsed as Record<string, unknown>;
		const settings: CliSettings = {};
		if (typeof value.vim === "boolean") settings.vim = value.vim;
		if (typeof value.notify === "boolean") settings.notify = value.notify;
		if (typeof value.reducedMotion === "boolean")
			settings.reducedMotion = value.reducedMotion;
		const line = value.statusLine as Record<string, unknown> | undefined;
		if (line && typeof line.command === "string" && line.command.trim())
			settings.statusLine = { type: "command", command: line.command };
		return settings;
	} catch {
		return {};
	}
}

/** Saves `settings` in one step, so a reader never sees half a file. */
export async function saveSettings(
	settings: CliSettings,
	path = settingsPath(),
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, `${JSON.stringify(settings, null, "\t")}\n`, {
		mode: 0o600,
	});
	await rename(temporary, path);
}

/** What a status line command reads on stdin, as JSON. The names follow
 * Claude Code's, where HitchQuill has the same thing. */
export interface StatusInput {
	session_id: string;
	cwd: string;
	model: { id: string; display_name: string };
	workspace: { current_dir: string; project_dir: string };
	cost: { total_cost_usd: number };
	mode: string;
	permission_mode?: string;
	version: string;
}

/** Keeps colours (SGR) and drops every other control sequence, so a status
 * line cannot move the cursor or clear the screen. */
export function cleanStatus(text: string): string {
	const first = text.split(/\r?\n/).find((line) => line.trim()) ?? "";
	return (
		first
			// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
			.replace(/\u001b\[[0-9;]*m/g, (sgr) => `\u0000${sgr.slice(1)}`)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
			.replace(/\u001b(\[[0-9;?]*[A-Za-z]|\][^\u0007]*\u0007|.)/g, "")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
			.replace(/[\u0001-\u0008\u000b-\u001f\u007f]/g, "")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
			.replace(/\u0000/g, "\u001b")
	);
}

/** Runs the status line command with `input` on stdin; its first line, or
 * undefined when it fails or takes longer than `timeoutMs`. */
export function runStatusLine(
	command: string,
	input: StatusInput,
	options: { cwd: string; timeoutMs?: number } = { cwd: process.cwd() },
): Promise<string | undefined> {
	return new Promise((done) => {
		let out = "";
		let settled = false;
		const finish = (value: string | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			done(value);
		};
		const child = spawn("/bin/sh", ["-c", command], {
			cwd: options.cwd,
			stdio: ["pipe", "pipe", "ignore"],
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(undefined);
		}, options.timeoutMs ?? 2_000);
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
			if (out.length > 4_096) child.kill("SIGKILL");
		});
		child.on("error", () => finish(undefined));
		child.on("close", (code) =>
			finish(code === 0 ? cleanStatus(out) || undefined : undefined),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(JSON.stringify(input));
	});
}
