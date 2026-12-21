/**
 * Library → Memory: the rules HitchQuill suggests from idle chats (only once
 * the person switches it on, and only what they accept is used), the ones
 * they accepted, and their own notes (~/.hitchquill/MEMORY.md, which the
 * daemon reads every turn).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	acceptEntry,
	dismissEntry,
	forgetAllLearned,
	type LearnedEntry,
	learningActive,
	memoryLines,
	pendingSuggestions,
	promoteToHandwritten,
	pruneLearned,
	readLearnedMemory,
	removeEntry,
	updateLearnedMemory,
	withFileLock,
} from "@hitchquill/core/learned-memory";
import {
	flag,
	id,
	optionalOneOf,
	optionalText,
	RequestError,
	text,
} from "./check.js";
import { failed, homeFolder, type Reply } from "./library-common.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** HitchQuill reads this many characters of the person's own memory a turn. */
export const OWN_MEMORY_LIMIT = 4_000;

/** Whether the organisation lets HitchQuill suggest memory (its policy comes
 * from the team server; with none, it is the person's own choice). */
let allowed = true;
export function setMemoryAllowed(next: boolean): void {
	allowed = next;
}

const row = (entry: LearnedEntry) => ({
	id: entry.id,
	text: entry.text,
	scope: entry.scope,
	seen: entry.observations,
});

async function ownPath(): Promise<string> {
	const directory = join(homedir(), ".hitchquill");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return join(directory, "MEMORY.md");
}

export async function memoryData(context: HostContext) {
	const root = await homeFolder(context);
	const file = pruneLearned(await readLearnedMemory());
	const own = await readFile(await ownPath(), "utf8").catch(() => "");
	const visible = (entry: LearnedEntry) =>
		entry.scope === "personal" || entry.workspace === root;
	return {
		allowed,
		enabled: allowed && learningActive(file),
		suggestions: allowed ? pendingSuggestions(file, root).map(row) : [],
		accepted: allowed
			? file.entries
					.filter((entry) => entry.status === "active" && visible(entry))
					.map(row)
			: [],
		own: {
			rules: memoryLines(own).length,
			chars: own.length,
			limit: OWN_MEMORY_LIMIT,
			text: own,
		},
	};
}

/** Suggestions waiting, for the number beside Memory. */
export async function pendingMemory(context: HostContext): Promise<number> {
	if (!allowed) return 0;
	try {
		const file = await readLearnedMemory();
		return learningActive(file)
			? pendingSuggestions(file, await homeFolder(context)).length
			: 0;
	} catch {
		return 0;
	}
}

async function changed(context: HostContext, text?: string): Promise<Reply> {
	return {
		...(text ? { notice: { text, tone: "ok" as const } } : {}),
		refresh: ["memory"],
		memoryCount: await pendingMemory(context),
	};
}

const entryId = (input: Record<string, unknown>) => id(input.id, "id");

export const memoryHandlers: Handlers = {
	"library.memorySetLearning": handler(
		(input) => ({ on: flag(input.value, "value") }),
		async ({ on }, context) => {
			if (on && !allowed)
				return failed("Your organisation has not turned on suggested memory.");
			const done = await updateLearnedMemory((file) => {
				if (on && file.blocked) return false;
				file.enabled = on;
				return true;
			});
			if (!done)
				return failed("Your organisation has not turned on suggested memory.", [
					"memory",
				]);
			return changed(context);
		},
	),
	"library.memoryAccept": handler(
		(input) => ({ id: entryId(input) }),
		async ({ id: entry }, context) => {
			await updateLearnedMemory((file) => void acceptEntry(file, entry));
			return changed(context);
		},
	),
	"library.memoryEdit": handler(
		(input) => {
			const rule = text(input.text, "rule", { max: 300 }).trim();
			if (rule.length < 8)
				throw new RequestError("Write one specific rule, 8 to 300 characters.");
			return {
				id: entryId(input),
				text: rule,
				scope:
					optionalOneOf(input.scope, "scope", [
						"personal",
						"project",
					] as const) ?? "personal",
			};
		},
		async ({ id: entry, text: rule, scope }, context) => {
			const root = await homeFolder(context);
			await updateLearnedMemory(
				(file) =>
					void acceptEntry(file, entry, {
						text: rule,
						scope,
						workspace: root,
					}),
			);
			return changed(context);
		},
	),
	"library.memoryDismiss": handler(
		(input) => ({ id: entryId(input) }),
		async ({ id: entry }, context) => {
			await updateLearnedMemory((file) => void dismissEntry(file, entry));
			return changed(context);
		},
	),
	"library.memoryForget": handler(
		(input) => ({ id: entryId(input) }),
		async ({ id: entry }, context) => {
			await updateLearnedMemory((file) => void removeEntry(file, entry));
			return changed(context);
		},
	),
	"library.memoryPromote": handler(
		(input) => ({ id: entryId(input) }),
		async ({ id: entry }, context) => {
			const found = (await readLearnedMemory()).entries.find(
				(item) => item.id === entry,
			);
			if (!found) return changed(context);
			if (found.scope !== "personal")
				return failed(
					"Only rules that apply everywhere can move into your own memory.",
				);
			const path = await ownPath();
			const result = await withFileLock(path, async () => {
				const outcome = promoteToHandwritten(
					await readFile(path, "utf8").catch(() => ""),
					found.text,
				);
				if ("error" in outcome) return outcome;
				await writeOwn(path, outcome.text);
				return outcome;
			});
			if ("error" in result)
				return failed(
					result.error === "duplicate"
						? "Your memory already says this."
						: "Your memory is full. Edit or remove an older rule first.",
				);
			await updateLearnedMemory((file) => void removeEntry(file, entry));
			return changed(context, "Moved to your memory.");
		},
	),
	"library.memoryForgetAll": handler(
		() => ({}),
		async (_params, context) => {
			await updateLearnedMemory((file) => void forgetAllLearned(file));
			return changed(context, "Forgot everything HitchQuill learned.");
		},
	),
	"library.memoryOpenOwn": handler(
		(input) => ({
			rules: optionalText(input.rules, "rules", OWN_MEMORY_LIMIT * 4) ?? "",
		}),
		async ({ rules }, context) => {
			if (rules.length > OWN_MEMORY_LIMIT)
				return failed(
					`HitchQuill reads the first ${OWN_MEMORY_LIMIT.toLocaleString("en-US")} characters. Shorten your notes first.`,
				);
			const path = await ownPath();
			await withFileLock(path, () => writeOwn(path, rules));
			return changed(context, "Your memory is saved.");
		},
	),
};

async function writeOwn(path: string, body: string): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, body, { encoding: "utf8", mode: 0o600 });
	await rename(temporary, path);
}
