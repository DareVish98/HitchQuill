import { createHash } from "node:crypto";
import {
	appendFile,
	lstat,
	mkdir,
	readFile,
	realpath,
	rename,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
	acceptEntry,
	dismissEntry,
	forgetAllLearned,
	type LearnedEntry,
	learnedMemoryPath,
	learningActive,
	pendingSuggestions,
	promoteToHandwritten,
	pruneLearned,
	readLearnedMemory,
	removeEntry,
	updateLearnedMemory,
	withFileLock,
} from "@hitchquill/core/learned-memory";
import { type CommandIo, CommandUsageError, requireArg, table } from "./io.js";

/** HitchQuill reads this many characters of personal memory on each turn. */
export const MEMORY_READ_LIMIT = 4_000;

export type MemoryScope = "user" | "project";
export type MemoryRule = {
	id: string;
	scope: MemoryScope;
	text: string;
	/** Beyond the characters HitchQuill reads each turn (personal memory only). */
	ignored: boolean;
};

/** A rule's id is a short hash of its text, so it stays the same when other
 * rules are added or removed. */
export function ruleId(scope: MemoryScope, text: string): string {
	return `${scope === "user" ? "u" : "p"}-${createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 6)}`;
}

/** The rules in a memory file: its non-blank lines, minus headings and
 * `<!-- comments -->`. A leading "- " is the app's own bullet and is dropped. */
export function parseRules(content: string, scope: MemoryScope): MemoryRule[] {
	const rules: MemoryRule[] = [];
	let comment = false;
	let offset = 0;
	for (const line of content.split("\n")) {
		const end = offset + line.length;
		offset = end + 1;
		let text = line.trim();
		if (comment) {
			if (text.includes("-->")) comment = false;
			continue;
		}
		if (text.startsWith("<!--")) {
			if (!text.includes("-->")) comment = true;
			continue;
		}
		if (!text || text.startsWith("#")) continue;
		text = text.replace(/^[-*]\s*/, "");
		if (!text) continue;
		rules.push({
			id: ruleId(scope, text),
			scope,
			text,
			ignored: scope === "user" && end > MEMORY_READ_LIMIT,
		});
	}
	return rules;
}

/** Same checks as the app's Remember dialog. */
export function prepareRule(draft: string): string {
	const text = draft
		.trim()
		.replace(/^[-*]\s*/, "")
		.replace(/\s+/g, " ");
	if (text.length < 8 || text.length > 500)
		throw new CommandUsageError(
			"a memory rule must be between 8 and 500 characters",
		);
	return `- ${text}`;
}

export function removeRule(content: string, id: string): string | undefined {
	const kept: string[] = [];
	let removed = false;
	let comment = false;
	for (const line of content.split("\n")) {
		const text = line.trim();
		if (comment || text.startsWith("<!--")) {
			comment = !text.includes("-->");
			kept.push(line);
			continue;
		}
		const plain = text.replace(/^[-*]\s*/, "");
		const scope: MemoryScope = id.startsWith("u-") ? "user" : "project";
		if (
			!removed &&
			plain &&
			!text.startsWith("#") &&
			ruleId(scope, plain) === id
		) {
			removed = true;
			continue;
		}
		kept.push(line);
	}
	return removed ? kept.join("\n") : undefined;
}

export function userMemoryPath(env: NodeJS.ProcessEnv): string {
	return join(
		env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"MEMORY.md",
	);
}

/** Project rules live where the app writes them, inside the repository and
 * never through a symlink that leaves it. */
export async function projectMemoryPath(workspace: string): Promise<string> {
	const root = await realpath(workspace);
	const directory = join(root, ".hitchquill", "rules");
	await mkdir(directory, { recursive: true });
	const actual = await realpath(directory);
	const inside = relative(root, actual);
	if (!inside || inside.startsWith("..") || isAbsolute(inside))
		throw new Error("Project rules directory is outside the repository.");
	const path = join(actual, "saved-memory.md");
	if ((await lstat(path).catch(() => undefined))?.isSymbolicLink())
		throw new Error("Project memory file must not be a symlink.");
	return path;
}

async function readIfPresent(path: string): Promise<string> {
	return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
}

export async function listMemory(io: CommandIo): Promise<MemoryRule[]> {
	const user = parseRules(await readIfPresent(userMemoryPath(io.env)), "user");
	let project: MemoryRule[] = [];
	try {
		project = parseRules(
			await readIfPresent(
				join(
					await realpath(io.workspace),
					".hitchquill",
					"rules",
					"saved-memory.md",
				),
			),
			"project",
		);
	} catch {
		// No workspace folder yet: there is simply no project memory.
	}
	return [...user, ...project];
}

async function atomicWrite(path: string, text: string): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
	await rename(temporary, path);
}

export async function addMemory(
	io: CommandIo,
	text: string,
	scope: MemoryScope,
): Promise<{ added: boolean; rule: MemoryRule; reason?: string }> {
	const rule = prepareRule(text);
	const body = rule.slice(2);
	const path =
		scope === "project"
			? await projectMemoryPath(io.workspace)
			: userMemoryPath(io.env);
	if (scope === "user")
		await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
	const previous = await readIfPresent(path);
	const entry: MemoryRule = {
		id: ruleId(scope, body),
		scope,
		text: body,
		ignored: false,
	};
	if (
		previous
			.toLowerCase()
			.split("\n")
			.some((line) => line.trim() === rule.toLowerCase())
	)
		return { added: false, rule: entry, reason: "already remembered" };
	if (scope === "user" && previous.length + rule.length + 2 > MEMORY_READ_LIMIT)
		return {
			added: false,
			rule: entry,
			reason: `personal memory is full (HitchQuill reads ${MEMORY_READ_LIMIT} characters); remove an older rule first`,
		};
	const heading = `# HitchQuill ${scope === "project" ? "project" : "personal"} memory\n\n`;
	if (!previous) await writeFile(path, `${heading}${rule}\n`, { mode: 0o600 });
	else
		await appendFile(path, `${previous.endsWith("\n") ? "" : "\n"}${rule}\n`);
	return { added: true, rule: entry };
}

export async function removeMemory(
	io: CommandIo,
	id: string,
): Promise<boolean> {
	if (!/^[up]-[0-9a-f]{6}$/.test(id))
		throw new CommandUsageError(
			`not a memory id: ${id} (see: hqai memory list)`,
		);
	const path = id.startsWith("u-")
		? userMemoryPath(io.env)
		: await projectMemoryPath(io.workspace);
	const next = removeRule(await readIfPresent(path), id);
	if (next === undefined) return false;
	await atomicWrite(path, next);
	return true;
}

function learnedRows(entries: LearnedEntry[]): string[][] {
	return entries.map((entry) => [
		entry.id,
		entry.status,
		entry.scope,
		String(entry.observations),
		entry.text,
	]);
}

/** Suggestions HitchQuill wrote from how the person uses it. Nothing here reaches a
 * chat until it is accepted. */
async function learnedCommand(
	action: string,
	args: string[],
	io: CommandIo,
): Promise<number> {
	const path = learnedMemoryPath(io.env);
	if (action === "learning") {
		const setting = args[1];
		if (setting === "on" || setting === "off") {
			await updateLearnedMemory((file) => {
				if (setting === "on" && file.blocked)
					throw new CommandUsageError(
						"your organisation has not turned on learned memory",
					);
				file.enabled = setting === "on";
			}, path);
			io.emit(
				{ enabled: setting === "on" },
				setting === "on"
					? "Learning is on. HitchQuill reads your own messages from idle chats and suggests rules; nothing is used until you accept it (hqai memory suggestions)."
					: "Learning is off. HitchQuill reads no chats and uses no learned rules.",
			);
			return 0;
		}
		if (setting !== undefined)
			throw new CommandUsageError("use: hqai memory learning [on|off]");
		const file = await readLearnedMemory(path);
		io.emit(
			{
				enabled: learningActive(file),
				blocked: file.blocked === true,
				pending: pendingSuggestions(file).length,
			},
			`Learning is ${learningActive(file) ? "on" : file.blocked ? "off (not turned on by your organisation)" : "off"}. ${pendingSuggestions(file).length} suggestion(s) waiting.`,
		);
		return 0;
	}
	if (action === "suggestions" || action === "learned") {
		const file = pruneLearned(await readLearnedMemory(path));
		const entries =
			action === "suggestions" && io.flags.all !== true
				? pendingSuggestions(file)
				: file.entries.filter((entry) => entry.status !== "dismissed");
		io.emit(
			{ enabled: learningActive(file), suggestions: entries },
			entries.length
				? table([
						["ID", "STATUS", "SCOPE", "SEEN", "RULE"],
						...learnedRows(entries),
					])
				: learningActive(file)
					? "No suggestions yet. HitchQuill looks at idle chats and suggests rules here."
					: "Learning is off. Turn it on with: hqai memory learning on",
		);
		return 0;
	}
	if (action === "accept") {
		const id = requireArg(args[1], "suggestion id");
		const text = args.slice(2).join(" ").trim();
		const entry = await updateLearnedMemory(
			(file) =>
				acceptEntry(file, id, {
					text: text || undefined,
					scope: io.flags.project === true ? "project" : undefined,
					workspace: io.workspace,
				}),
			path,
		);
		io.emit({ accepted: entry }, `Accepted ${entry.id}: ${entry.text}`);
		return 0;
	}
	if (action === "dismiss") {
		const id = requireArg(args[1], "suggestion id");
		const entry = await updateLearnedMemory(
			(file) => dismissEntry(file, id),
			path,
		);
		io.emit(
			{ dismissed: entry },
			`Dismissed ${entry.id}. It will not be suggested again.`,
		);
		return 0;
	}
	if (action === "unlearn") {
		const id = requireArg(args[1], "learned id");
		const entry = await updateLearnedMemory(
			(file) => removeEntry(file, id),
			path,
		);
		io.emit({ removed: entry }, `Forgot ${entry.id}.`);
		return 0;
	}
	if (action === "promote") {
		const id = requireArg(args[1], "learned id");
		const file = await readLearnedMemory(path);
		const entry = file.entries.find((item) => item.id.startsWith(id));
		if (!entry) throw new CommandUsageError(`no learned memory ${id}`);
		if (entry.scope !== "personal")
			throw new CommandUsageError(
				"only personal rules can be moved into your own memory",
			);
		const memoryPath = userMemoryPath(io.env);
		await mkdir(join(memoryPath, ".."), { recursive: true, mode: 0o700 });
		// Under the lock, so a rule added at the same moment is not overwritten.
		const result = await withFileLock(memoryPath, async () => {
			const outcome = promoteToHandwritten(
				await readIfPresent(memoryPath),
				entry.text,
				MEMORY_READ_LIMIT,
			);
			if (!("error" in outcome)) await atomicWrite(memoryPath, outcome.text);
			return outcome;
		});
		if ("error" in result) {
			io.emit(
				{ promoted: false, reason: result.error },
				result.error === "duplicate"
					? "Your memory already says this."
					: `Your memory is full (HitchQuill reads ${MEMORY_READ_LIMIT} characters); remove an older rule first.`,
			);
			return result.error === "duplicate" ? 0 : 1;
		}
		await updateLearnedMemory((next) => removeEntry(next, entry.id), path);
		io.emit(
			{ promoted: true, id: entry.id },
			`Moved ${entry.id} into your memory.`,
		);
		return 0;
	}
	if (action === "forget-learned") {
		const count = await updateLearnedMemory(forgetAllLearned, path);
		io.emit({ forgotten: count }, `Forgot ${count} learned item(s).`);
		return 0;
	}
	return -1;
}

export async function memoryCommand(
	args: string[],
	io: CommandIo,
): Promise<number> {
	const action = args[0] ?? "list";
	const scope: MemoryScope =
		io.flags.project === true || io.flags.scope === "project"
			? "project"
			: "user";
	if (action === "list") {
		const rules = await listMemory(io);
		io.emit(
			{ rules },
			rules.length
				? table([
						["ID", "SCOPE", "RULE"],
						...rules.map((rule) => [
							rule.id,
							rule.scope === "user" ? "personal" : "project",
							rule.ignored
								? `${rule.text}  (past the limit; ignored)`
								: rule.text,
						]),
					])
				: 'No memory rules. Add one with: hqai memory add "..." [--project]',
		);
		return 0;
	}
	if (action === "add") {
		const result = await addMemory(
			io,
			requireArg(
				[
					typeof io.flags.project === "string" ? io.flags.project : "",
					...args.slice(1),
				]
					.join(" ")
					.trim() || undefined,
				"rule text",
			),
			scope,
		);
		io.emit(
			result,
			result.added
				? `Saved ${result.rule.id} (${scope === "project" ? "project" : "personal"}).`
				: `Not saved: ${result.reason}.`,
		);
		return result.added || result.reason === "already remembered" ? 0 : 1;
	}
	if (action === "rm" || action === "remove" || action === "delete") {
		const id = requireArg(args[1], "memory id");
		const removed = await removeMemory(io, id);
		io.emit(
			{ removed, id },
			removed ? `Removed ${id}.` : `No memory rule ${id}.`,
		);
		return removed ? 0 : 1;
	}
	const learned = await learnedCommand(action, args, io).catch((error) => {
		if (error instanceof CommandUsageError) throw error;
		throw new CommandUsageError(
			error instanceof Error ? error.message : String(error),
		);
	});
	if (learned >= 0) return learned;
	throw new CommandUsageError(`unknown memory action: ${action}`);
}
