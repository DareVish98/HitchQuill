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
import * as vscode from "vscode";
import { showForm, showModalWarning } from "./dialogs";
import { memoryRuleDecision, prepareMemoryRule } from "./memoryRule";

const MEMORY_TEMPLATE = `# HitchQuill memory

Write preferences here that HitchQuill should follow across chats and repositories.
Keep instructions short and specific; HitchQuill reads the first 4,000 characters on each turn.
Do not put passwords, tokens, or other secrets here.

<!-- Examples (remove this comment and edit to suit your preferences):
- Do not post progress updates on Jira tickets unless I ask.
- Keep merge request descriptions short and focused on the change and verification.
-->
`;

/** HitchQuill reads this many characters of personal memory on each turn. */
export const MEMORY_READ_LIMIT = 4_000;
const MEMORY_EDIT_LIMIT = 20_000;

/**
 * Personal memory as a dialog: the current text in a box, Save writes it. No
 * file or editor tab is involved, so nobody has to know where it lives.
 */
export async function openUserMemory(): Promise<void> {
	const directory = join(homedir(), ".hitchquill");
	const path = join(directory, "MEMORY.md");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const current = await readFile(path, "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return MEMORY_TEMPLATE;
			throw error;
		},
	);
	const form = await showForm({
		title: "HitchQuill memory",
		prompt:
			"Preferences HitchQuill should follow in every chat. Keep them short and specific, and do not put passwords or keys here.",
		accept: "Save",
		fields: [
			{
				id: "memory",
				label: "Memory",
				hint: `HitchQuill reads only the first ${MEMORY_READ_LIMIT.toLocaleString("en-US")} characters on each turn. Anything after that is shown in red and is ignored.`,
				type: "textarea",
				editor: { limit: MEMORY_READ_LIMIT },
				rows: 18,
				value: current,
				optional: true,
			},
		],
		validate: (values) =>
			(values.memory ?? "").length > MEMORY_EDIT_LIMIT
				? {
						memory: `That is longer than ${MEMORY_EDIT_LIMIT.toLocaleString("en-US")} characters. Trim it before saving.`,
					}
				: undefined,
	});
	if (form === undefined) return;
	const text = form.memory ?? "";
	if (text === current) return;
	// Write beside the file, then swap it in, so a crash never leaves half a memory.
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
	await rename(temporary, path);
	const over = text.length > MEMORY_READ_LIMIT;
	void vscode.window.showInformationMessage(
		over
			? `Memory saved. HitchQuill only reads the first ${MEMORY_READ_LIMIT.toLocaleString("en-US")} characters, so move the most important things to the top.`
			: "Memory saved. HitchQuill will use it from the next message.",
	);
}

/** Chat content is only a draft. The user edits, chooses scope, and confirms
 * the exact rule before it is persisted. Suggested memory (learnedMemory.ts) is
 * a separate, opt-in store that is likewise unused until the user accepts it. */
export async function saveApprovedMemory(
	selection: string | undefined,
	workspaceRoot: string | undefined,
): Promise<void> {
	const form = await showForm({
		title: "Remember a rule",
		prompt:
			"Write one short, durable instruction. Review it before saving; do not include secrets.",
		accept: "Review",
		fields: [
			{
				id: "rule",
				label: "Rule",
				type: "textarea",
				rows: 4,
				value: selection?.trim().replace(/\s+/g, " ").slice(0, 500) ?? "",
			},
			{
				id: "scope",
				label: "Where should HitchQuill remember this?",
				hint: "Choose the smallest useful scope.",
				type: "select",
				value: "personal",
				options: [
					{
						value: "personal",
						label: "Personal",
						description: "All HitchQuill chats and repositories",
					},
					...(workspaceRoot
						? [
								{
									value: "project",
									label: "Project",
									description: "Chats in this repository",
								},
							]
						: []),
				],
			},
		],
		validate: (values) => {
			const length = (values.rule ?? "").trim().length;
			return length < 8
				? { rule: "Write a specific instruction (at least 8 characters)." }
				: length > 500
					? { rule: "Keep this rule under 500 characters." }
					: undefined;
		},
	});
	if (!form) return;
	const rule = prepareMemoryRule(form.rule);
	const scope = {
		value: form.scope,
		label: form.scope === "project" ? "Project" : "Personal",
	};
	const accepted = await showModalWarning(
		`Save this ${scope.label.toLowerCase()} instruction?`,
		{ modal: true, detail: rule },
		"Save rule",
	);
	if (accepted !== "Save rule") return;
	let path: string;
	if (scope.value === "project") {
		if (!workspaceRoot)
			throw new Error("No repository is available for project memory.");
		const root = await realpath(workspaceRoot);
		const hitchquillDirectory = join(root, ".hitchquill");
		await mkdir(hitchquillDirectory, { recursive: true });
		const hitchquillActual = await realpath(hitchquillDirectory);
		const hitchquillInside = relative(root, hitchquillActual);
		if (
			!hitchquillInside ||
			hitchquillInside.startsWith("..") ||
			isAbsolute(hitchquillInside)
		)
			throw new Error("Project memory directory is outside the repository.");
		const directory = join(hitchquillActual, "rules");
		await mkdir(directory, { recursive: true });
		const actual = await realpath(directory);
		const inside = relative(root, actual);
		if (!inside || inside.startsWith("..") || isAbsolute(inside))
			throw new Error("Project rules directory is outside the repository.");
		path = join(actual, "saved-memory.md");
	} else {
		const directory = join(homedir(), ".hitchquill");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		path = join(directory, "MEMORY.md");
	}
	const fileInfo = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (scope.value === "project" && fileInfo?.isSymbolicLink())
		throw new Error("Project memory file must not be a symlink.");
	const previous = await readFile(path, "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return "";
			throw error;
		},
	);
	const decision = memoryRuleDecision(
		previous,
		rule,
		scope.value === "personal",
	);
	if (decision === "duplicate") {
		void vscode.window.showInformationMessage(
			"HitchQuill already remembers this rule.",
		);
		return;
	}
	if (decision === "full") {
		await openUserMemory();
		void vscode.window.showWarningMessage(
			"Personal memory is full. Edit or remove an older rule before adding this one.",
		);
		return;
	}
	if (!fileInfo)
		await writeFile(path, `# HitchQuill ${scope.value} memory\n\n${rule}\n`, {
			flag: "wx",
		});
	else
		await appendFile(
			path,
			`${previous ? (previous.endsWith("\n") ? "" : "\n") : `# HitchQuill ${scope.value} memory\n\n`}${rule}\n`,
		);
	const openChoice = await vscode.window.showInformationMessage(
		`HitchQuill saved a ${scope.value} rule for future turns.`,
		"Open memory",
	);
	if (openChoice === "Open memory")
		await vscode.window.showTextDocument(
			await vscode.workspace.openTextDocument(vscode.Uri.file(path)),
		);
}
