import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

export type SlashCommand = { name: string; args?: string; description: string };

/** Every chat command, with what it does: the menu that opens on "/". */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
	{ name: "/help", description: "Commands and keyboard shortcuts" },
	{
		name: "/clear",
		description: "Start a new chat (the old one stays in /resume)",
	},
	{ name: "/resume", args: "[ID]", description: "Pick up an earlier chat" },
	{
		name: "/rewind",
		args: "[N] [--code]",
		description: "Rewind the chat (and files) to before a message",
	},
	{
		name: "/fork",
		args: "[TITLE]",
		description: "Copy this chat and continue in the copy",
	},
	{ name: "/compact", description: "Shrink the chat's context now" },
	{
		name: "/config",
		description: "Settings: vim mode, notifications, status line, model",
	},
	{
		name: "/init",
		description: "Write AGENTS.md: how to build, test and work in this repo",
	},
	{
		name: "/review",
		args: "[quick|deep|security] [uncommitted|staged|branch]",
		description: "Review changes for bugs (read-only)",
	},
	{ name: "/vim", description: "Turn vim mode on or off" },
	{
		name: "/statusline",
		args: "[COMMAND|off]",
		description: "Show a command's output under the prompt",
	},
	{ name: "/hooks", description: "The hooks that run in this project" },
	{
		name: "/plugins",
		args: "[enable|disable ID]",
		description: "Installed plugins; turn one on or off",
	},
	{ name: "/context", description: "How full the context window is" },
	{ name: "/cost", description: "What this chat has spent" },
	{ name: "/status", description: "Session, model, mode and permissions" },
	{
		name: "/mode",
		args: "[ask|plan|agent|debug]",
		description: "Show or set the chat mode",
	},
	{
		name: "/model",
		args: "[ID]",
		description: "Show or set the model (blank: Auto)",
	},
	{
		name: "/effort",
		args: "[low|medium|high|xhigh|max]",
		description: "Show or set thinking effort",
	},
	{
		name: "/perm",
		args: "[MODE|grants]",
		description: "Show or set the permission mode",
	},
	{
		name: "/permission",
		args: "[always-ask|sandbox|always-run]",
		description: "Set the global command policy",
	},
	{
		name: "/attach",
		args: "FILE",
		description: "Add a file to your next message",
	},
	{
		name: "/skill",
		args: "[NAME]",
		description: "Add a skill to your next message",
	},
	{
		name: "/memory",
		args: "[TEXT]",
		description: "List memory, or add a rule (also: # TEXT)",
	},
	{
		name: "/changes",
		args: "[FILE]",
		description: "Review this chat's changes; keep or undo each hunk",
	},
	{
		name: "/diff",
		description: "What changed in the workspace (git diff --stat)",
	},
	{ name: "/undo", description: "Undo the last edit HitchQuill made" },
	{
		name: "/worktree",
		args: "[new|here]",
		description: "Where this chat works: its own worktree, or here",
	},
	{
		name: "/bg",
		description: "Background commands and sub-agents; stop or message them",
	},
	{
		name: "/image",
		args: "[FILE]",
		description: "Attach an image (blank: the clipboard's; also ctrl+v)",
	},
	{
		name: "/open",
		args: "[PATH|URL]",
		description: "Open what HitchQuill made",
	},
	{
		name: "/cloud",
		args: "[OBJECTIVE]",
		description: "Start a cloud task, or list this chat's",
	},
	{
		name: "/schedule",
		description: "Your scheduled tasks",
	},
	{
		name: "/usage",
		description: "What you have spent, by model and repository",
	},
	{ name: "/rename", args: "TITLE", description: "Rename this chat" },
	{
		name: "/search",
		args: "TEXT",
		description: "Find text in this chat, or in your other chats",
	},
	{
		name: "/notify",
		args: "[on|off]",
		description: "Desktop notification when a long run ends",
	},
	{ name: "/copy", description: "Copy the last answer to the clipboard" },
	{
		name: "/export",
		args: "[FILE]",
		description: "Save the transcript to a file",
	},
	{ name: "/queue", description: "Messages waiting for the current run" },
	{ name: "/checkpoint", description: "Recent file checkpoints" },
	{ name: "/agents", description: "This chat's sub-agents (same as /bg)" },
	{ name: "/mcp", description: "MCP servers" },
	{
		name: "/session",
		args: "[ID]",
		description: "Show or switch the session id",
	},
	{ name: "/stop", description: "Stop the current run (also: Esc)" },
	{ name: "/exit", description: "Leave (also: Ctrl-D, or Ctrl-C twice)" },
	{ name: "/quit", description: "Leave" },
];

export type Suggestion = { value: string; label: string; detail?: string };

export function slashSuggestions(text: string): Suggestion[] {
	const typed = text.toLowerCase();
	const matches = SLASH_COMMANDS.filter((command) =>
		command.name.startsWith(typed),
	);
	const loose =
		typed.length > 1
			? SLASH_COMMANDS.filter(
					(command) =>
						!command.name.startsWith(typed) &&
						fuzzyScore(command.name, typed) > 0,
				)
			: [];
	return [...matches, ...loose].map((command) => ({
		value: command.name,
		label: command.args ? `${command.name} ${command.args}` : command.name,
		detail: command.description,
	}));
}

/** Files matching "@query", best first: a match in the file name beats one
 * in the folders, consecutive letters beat scattered ones. */
export function fileSuggestions(
	query: string,
	files: readonly string[],
): Suggestion[] {
	const typed = query.replace(/^@/, "").toLowerCase();
	const scored: Array<{ file: string; score: number }> = [];
	for (const file of files) {
		const score = typed ? fuzzyScore(file.toLowerCase(), typed) : 1;
		if (score > 0) scored.push({ file, score });
	}
	scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length);
	return scored
		.slice(0, 50)
		.map(({ file }) => ({ value: `@${file}`, label: `@${file}` }));
}

/** 0 when `query`'s letters are not all in `text` in order. */
export function fuzzyScore(text: string, query: string): number {
	if (!query) return 1;
	let score = 0;
	let position = 0;
	let run = 0;
	const base = text.lastIndexOf("/") + 1;
	for (const char of query) {
		const found = text.indexOf(char, position);
		if (found === -1) return 0;
		run = found === position ? run + 1 : 1;
		score += run * 2 + (found >= base ? 3 : 1);
		if (found === 0 || "/._-".includes(text[found - 1] ?? "")) score += 4;
		position = found + 1;
	}
	if (text.includes(query)) score += 20;
	if (text.slice(base).startsWith(query)) score += 30;
	return score;
}

/** The workspace's files for "@": git's list when it is a repository (it
 * knows what is ignored), else a bounded walk. Folders come too, ending
 * in "/". */
export async function workspaceFiles(
	workspace: string,
	limit = 20_000,
): Promise<string[]> {
	const tracked = await new Promise<string[] | undefined>((resolve) => {
		execFile(
			"git",
			["ls-files", "--cached", "--others", "--exclude-standard"],
			{ cwd: workspace, maxBuffer: 32 * 1024 * 1024, timeout: 5_000 },
			(error, stdout) =>
				resolve(error ? undefined : stdout.split("\n").filter(Boolean)),
		);
	});
	const files = tracked ?? (await walk(workspace, limit));
	const folders = new Set<string>();
	for (const file of files.slice(0, limit)) {
		const parts = file.split("/");
		for (let index = 1; index < parts.length; index++)
			folders.add(`${parts.slice(0, index).join("/")}/`);
	}
	return [...folders, ...files.slice(0, limit)];
}

async function walk(root: string, limit: number): Promise<string[]> {
	const found: string[] = [];
	const queue = [root];
	while (queue.length && found.length < limit) {
		const folder = queue.shift() as string;
		const entries = await readdir(folder, { withFileTypes: true }).catch(
			() => [],
		);
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const path = join(folder, entry.name);
			if (entry.isDirectory()) queue.push(path);
			else found.push(relative(root, path));
		}
	}
	return found;
}
