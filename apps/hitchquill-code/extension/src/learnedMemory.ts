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
	setLearningBlocked,
	updateLearnedMemory,
	withFileLock,
} from "@hitchquill/core/learned-memory";
import * as vscode from "vscode";
import { showForm, showModalWarning } from "./dialogs";
import { learnedMemoryAllowed } from "./edition";
import { statusName } from "./statusName";

/** HitchQuill reads this many characters of the person's own memory on each turn. */
const OWN_MEMORY_LIMIT = 4_000;

/** One rule as the Library's Memory section draws it. */
export type MemoryRow = {
	id: string;
	text: string;
	scope: "personal" | "project";
	/** How many times HitchQuill noticed it. */
	seen: number;
};

/** Everything the Memory section shows. */
export type MemoryView = {
	/** False while the organisation has not turned suggested memory on. */
	allowed: boolean;
	/** The person's switch. */
	enabled: boolean;
	suggestions: MemoryRow[];
	accepted: MemoryRow[];
	/** The rules the person wrote themselves, and how much of the limit they use. */
	own: { rules: number; chars: number; limit: number };
};

const row = (entry: LearnedEntry): MemoryRow => ({
	id: entry.id,
	text: entry.text,
	scope: entry.scope,
	seen: entry.observations,
});

async function handwrittenPath(): Promise<string> {
	const directory = join(homedir(), ".hitchquill");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return join(directory, "MEMORY.md");
}

/** Applies the organisation's policy to the stored setting, so the learner and
 * the CLI follow it too. Called when the policy is read. */
export async function applyLearnedMemoryPolicy(
	allowed: boolean,
): Promise<void> {
	await setLearningBlocked(!allowed);
}

// ---- the count every badge shows ----------------------------------------------

let pending = 0;
const changed = new vscode.EventEmitter<number>();

/** Fires when the number of suggestions waiting changes. */
export const onPendingMemoryChanged = changed.event;

/** Suggestions waiting for the person, or 0 while learning is off or not allowed. */
export function pendingMemoryCount(): number {
	return learnedMemoryAllowed() ? pending : 0;
}

export async function refreshPendingMemory(
	workspaceRoot: string | undefined,
): Promise<void> {
	let next = 0;
	try {
		const file = await readLearnedMemory();
		next = learningActive(file)
			? pendingSuggestions(file, workspaceRoot).length
			: 0;
	} catch {
		next = 0;
	}
	if (next === pending) return;
	pending = next;
	changed.fire(next);
}

/** Keeps the count fresh (the learner writes from another process), and shows
 * a status bar badge while suggestions are waiting. */
export function startLearnedMemoryStatus(
	context: vscode.ExtensionContext,
	workspaceRoot: () => string | undefined,
): void {
	const item = vscode.window.createStatusBarItem(
		vscode.StatusBarAlignment.Right,
		89,
	);
	item.name = statusName("memory suggestions");
	item.command = {
		command: "hitchquill.openLibrary",
		title: "Open Memory",
		arguments: ["memory"],
	};
	const draw = () => {
		const count = pendingMemoryCount();
		if (!count) {
			item.hide();
			return;
		}
		item.text = `$(sparkle) ${count}`;
		item.tooltip = `HitchQuill has ${count} memory suggestion${count === 1 ? "" : "s"}. Nothing is used until you accept it. Click to review.`;
		item.show();
	};
	const refresh = () => void refreshPendingMemory(workspaceRoot()).then(draw);
	refresh();
	const timer = setInterval(refresh, 60_000);
	context.subscriptions.push(item, changed, onPendingMemoryChanged(draw), {
		dispose: () => clearInterval(timer),
	});
}

// ---- reading ------------------------------------------------------------------

export async function readMemoryView(
	workspaceRoot: string | undefined,
): Promise<MemoryView> {
	const allowed = learnedMemoryAllowed();
	const file = pruneLearned(await readLearnedMemory());
	const own = await readFile(await handwrittenPath(), "utf8").catch(() => "");
	const visible = (entry: LearnedEntry) =>
		entry.scope === "personal" || entry.workspace === workspaceRoot;
	return {
		allowed,
		enabled: allowed && learningActive(file),
		suggestions: allowed
			? pendingSuggestions(file, workspaceRoot).map(row)
			: [],
		accepted: allowed
			? file.entries
					.filter((entry) => entry.status === "active" && visible(entry))
					.map(row)
			: [],
		own: {
			rules: memoryLines(own).length,
			chars: own.length,
			limit: OWN_MEMORY_LIMIT,
		},
	};
}

// ---- the person's decisions -----------------------------------------------------

/** The switch is the opt-in, so what is read and what is not sits beside it. */
export async function setLearning(
	on: boolean,
	workspaceRoot: string | undefined,
): Promise<string | undefined> {
	if (on && !learnedMemoryAllowed())
		return "Your organisation has not turned on suggested memory.";
	const ok = await updateLearnedMemory((file) => {
		if (on && file.blocked) return false;
		file.enabled = on;
		return true;
	});
	await refreshPendingMemory(workspaceRoot);
	return ok
		? undefined
		: "Your organisation has not turned on suggested memory.";
}

async function change(
	workspaceRoot: string | undefined,
	apply: Parameters<typeof updateLearnedMemory>[0],
): Promise<void> {
	try {
		await updateLearnedMemory(apply);
	} catch (error) {
		void vscode.window.showWarningMessage(
			error instanceof Error ? error.message : String(error),
		);
	}
	await refreshPendingMemory(workspaceRoot);
}

export const acceptSuggestion = (id: string, ws: string | undefined) =>
	change(ws, (file) => void acceptEntry(file, id));

export const dismissSuggestion = (id: string, ws: string | undefined) =>
	change(ws, (file) => void dismissEntry(file, id));

export const forgetLearned = (id: string, ws: string | undefined) =>
	change(ws, (file) => void removeEntry(file, id));

/** Accepting is a decision about one exact sentence, so it can be reworded and
 * its scope chosen first. */
export async function editAndAccept(
	id: string,
	workspaceRoot: string | undefined,
): Promise<void> {
	const entry = (await readLearnedMemory()).entries.find(
		(item) => item.id === id,
	);
	if (!entry) return;
	const form = await showForm({
		title: "Edit suggested rule",
		prompt:
			"HitchQuill will follow this rule from the next message. Keep it short and specific; do not include secrets.",
		accept: "Accept",
		fields: [
			{
				id: "rule",
				label: "Rule",
				type: "textarea",
				rows: 4,
				value: entry.text,
			},
			{
				id: "scope",
				label: "Where should HitchQuill use this?",
				type: "select",
				value:
					entry.scope === "project" && workspaceRoot ? "project" : "personal",
				options: [
					{
						value: "personal",
						label: "Everywhere",
						description: "All HitchQuill chats and repositories",
					},
					...(workspaceRoot
						? [
								{
									value: "project",
									label: "This project",
									description: "Chats in this repository",
								},
							]
						: []),
				],
			},
		],
		validate: (values) => {
			const length = (values.rule ?? "").trim().length;
			return length < 8 || length > 300
				? { rule: "Write one specific rule, 8 to 300 characters." }
				: undefined;
		},
	});
	if (!form) return;
	await change(
		workspaceRoot,
		(file) =>
			void acceptEntry(file, id, {
				text: form.rule,
				scope: form.scope === "project" ? "project" : "personal",
				workspace: workspaceRoot,
			}),
	);
}

/** Moves an accepted personal rule into the rules the person wrote. */
export async function promoteLearned(
	id: string,
	workspaceRoot: string | undefined,
): Promise<string | undefined> {
	const entry = (await readLearnedMemory()).entries.find(
		(item) => item.id === id,
	);
	if (!entry) return undefined;
	if (entry.scope !== "personal")
		return "Only rules that apply everywhere can move into your own memory.";
	const path = await handwrittenPath();
	// Under the lock, so a rule saved at the same moment is not overwritten.
	const result = await withFileLock(path, async () => {
		const outcome = promoteToHandwritten(
			await readFile(path, "utf8").catch(() => ""),
			entry.text,
		);
		if ("error" in outcome) return outcome;
		const temporary = `${path}.${process.pid}.tmp`;
		await writeFile(temporary, outcome.text, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, path);
		return outcome;
	});
	if ("error" in result)
		return result.error === "duplicate"
			? "Your memory already says this."
			: "Your memory is full. Edit or remove an older rule first.";
	await change(workspaceRoot, (file) => void removeEntry(file, id));
	return undefined;
}

/** Asks first: it removes every suggestion and every rule accepted from one. */
export async function forgetEverything(
	workspaceRoot: string | undefined,
): Promise<boolean> {
	const sure = await showModalWarning(
		"Forget everything HitchQuill learned?",
		{
			modal: true,
			detail:
				"Every suggestion and every rule you accepted from a suggestion is removed. Rules you wrote yourself are not touched.",
		},
		"Forget",
	);
	if (sure !== "Forget") return false;
	await change(workspaceRoot, (file) => void forgetAllLearned(file));
	return true;
}
