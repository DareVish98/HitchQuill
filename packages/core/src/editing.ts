import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
	type CheckpointStore,
	diffText,
	secureWorkspacePath,
} from "./index.js";

export function contentHash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

export type ApplyPatchEdit = {
	kind: "applyPatch";
	path: string;
	patch: string;
	expectedHash?: string;
};

export type SearchReplaceEdit = {
	kind: "searchReplace";
	path: string;
	search: string;
	replace: string;
	replaceAll?: boolean;
	expectedHash?: string;
};

export type WriteFileEdit = {
	/** Backwards-compatible full-file replacement. */
	kind: "writeFile";
	path: string;
	content: string;
	expectedHash?: string;
};

export type FileEdit = ApplyPatchEdit | SearchReplaceEdit | WriteFileEdit;

export type CanonicalFileDiff = {
	path: string;
	beforeHash: string;
	afterHash: string;
	before: string;
	after: string;
	unified: string;
};

export type EditBatchPreview = {
	id: string;
	files: CanonicalFileDiff[];
};

export type AcceptedHunkSelection = {
	path: string;
	hunkIndexes: number[];
};

type PreparedEdit = CanonicalFileDiff & {
	absolute: string;
	/** Only search-and-replace edits to a file may be followed by more of them. */
	chainable: boolean;
};

function normalizeNewlines(value: string): string {
	return value.replace(/\r\n/g, "\n");
}

/**
 * Applies a strict unified diff. Every context/removal line must match and all
 * hunks must consume monotonically increasing source ranges.
 */
export function applyUnifiedPatch(source: string, patch: string): string {
	const lines = normalizeNewlines(patch).split("\n");
	const hunks: Array<{ oldStart: number; lines: string[] }> = [];
	for (let index = 0; index < lines.length; index++) {
		const header = lines[index]?.match(
			/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@(?: .*)?$/,
		);
		if (!header) continue;
		const body: string[] = [];
		for (index++; index < lines.length; index++) {
			const line = lines[index] ?? "";
			if (line.startsWith("@@ ")) {
				index--;
				break;
			}
			if (
				line.startsWith("--- ") ||
				line.startsWith("+++ ") ||
				line === "\\ No newline at end of file"
			)
				continue;
			if (line && ![" ", "+", "-"].includes(line[0] ?? "")) {
				throw new Error(`invalid patch line: ${line}`);
			}
			body.push(line);
		}
		hunks.push({ oldStart: Number(header[1]), lines: body });
	}
	if (!hunks.length) throw new Error("patch contains no valid hunks");

	// A new file ends with a newline unless the patch says otherwise.
	const sourceHasNewline =
		source === ""
			? !lines.includes("\\ No newline at end of file")
			: source.endsWith("\n");
	const sourceLines = normalizeNewlines(source).split("\n");
	if (sourceHasNewline || source === "") sourceLines.pop();
	const output: string[] = [];
	let cursor = 0;
	for (const hunk of hunks) {
		const start = Math.max(0, hunk.oldStart - 1);
		if (start < cursor || start > sourceLines.length)
			throw new Error("patch hunk is out of range or overlaps");
		output.push(...sourceLines.slice(cursor, start));
		cursor = start;
		for (const raw of hunk.lines) {
			if (raw === "") continue;
			const marker = raw[0];
			const text = raw.slice(1);
			if (marker === " " || marker === "-") {
				if (sourceLines[cursor] !== text) {
					throw new Error(
						`patch context mismatch at line ${cursor + 1}: expected ${JSON.stringify(text)}`,
					);
				}
				if (marker === " ") output.push(text);
				cursor++;
			} else if (marker === "+") {
				output.push(text);
			}
		}
	}
	output.push(...sourceLines.slice(cursor));
	return `${output.join("\n")}${sourceHasNewline ? "\n" : ""}`;
}

/**
 * Rebuilds a patch batch from server-authored previews and client-selected
 * hunk indexes. Paths, indexes, and duplicates are validated here so a client
 * cannot use the review protocol to apply content that was not previewed.
 */
export function editsForAcceptedHunks(
	files: CanonicalFileDiff[],
	selections: AcceptedHunkSelection[],
): FileEdit[] {
	const filesByPath = new Map(files.map((file) => [file.path, file]));
	const seen = new Set<string>();
	const edits: FileEdit[] = [];
	for (const selection of selections) {
		if (seen.has(selection.path))
			throw new Error(`duplicate hunk selection: ${selection.path}`);
		seen.add(selection.path);
		const file = filesByPath.get(selection.path);
		if (!file) throw new Error(`unknown preview path: ${selection.path}`);
		const hunks = unifiedHunks(file.unified);
		const indexes = [...new Set(selection.hunkIndexes)].sort((a, b) => a - b);
		for (const index of indexes) {
			if (!hunks[index])
				throw new Error(`unknown hunk ${index} for ${selection.path}`);
		}
		if (indexes.length === 0) continue;
		edits.push({
			kind: "applyPatch",
			path: file.path,
			patch: [
				`--- a/${file.path}`,
				`+++ b/${file.path}`,
				...indexes.map((index) => hunks[index]),
			].join("\n"),
			expectedHash: file.beforeHash,
		});
	}
	return edits;
}

function unifiedHunks(unified: string): string[] {
	const lines = normalizeNewlines(unified).split("\n");
	const hunks: string[] = [];
	let current: string[] | undefined;
	for (const line of lines) {
		if (line.startsWith("@@ ")) {
			if (current) hunks.push(current.join("\n"));
			current = [line];
		} else if (current) {
			current.push(line);
		}
	}
	if (current) hunks.push(current.join("\n"));
	return hunks;
}

function searchReplace(
	source: string,
	search: string,
	replace: string,
	replaceAll = false,
): string {
	if (!search) throw new Error("search text must not be empty");
	const count = source.split(search).length - 1;
	if (count === 0) throw new Error("search text was not found");
	if (!replaceAll && count !== 1)
		throw new Error(`search text is ambiguous (${count} matches)`);
	return replaceAll
		? source.split(search).join(replace)
		: source.replace(search, replace);
}

export class AtomicEditManager {
	constructor(
		private readonly workspaceRoot: string,
		private readonly checkpoints: CheckpointStore,
		private readonly onCheckpoint?: (
			checkpointId: string,
		) => void | Promise<void>,
	) {}

	async preview(
		edits: FileEdit[],
		id: string = randomUUID(),
	): Promise<EditBatchPreview> {
		const prepared = await this.prepare(edits);
		return {
			id,
			files: prepared.map(({ absolute: _absolute, ...diff }) => diff),
		};
	}

	async apply(
		edits: FileEdit[],
		id: string = randomUUID(),
	): Promise<EditBatchPreview & { checkpointId: string }> {
		const prepared = await this.prepare(edits);
		if (!prepared.length) throw new Error("edit batch must not be empty");
		const checkpoint = await this.checkpoints.create(
			prepared.map((item) => item.path),
		);
		await this.onCheckpoint?.(checkpoint.id);
		const temporaries: Array<{ temporary: string; target: string }> = [];
		try {
			for (const item of prepared) {
				await mkdir(dirname(item.absolute), { recursive: true });
				const temporary = resolve(
					dirname(item.absolute),
					`.${randomUUID()}.hitchquill-edit`,
				);
				const file = await open(temporary, "wx", 0o600);
				try {
					await file.writeFile(item.after);
					await file.sync();
				} finally {
					await file.close();
				}
				temporaries.push({ temporary, target: item.absolute });
			}
			for (const item of temporaries) await rename(item.temporary, item.target);
		} catch (error) {
			await Promise.all(
				temporaries.map(({ temporary }) => rm(temporary, { force: true })),
			);
			await this.checkpoints.restore(checkpoint);
			throw error;
		}
		return {
			id,
			checkpointId: checkpoint.id,
			files: prepared.map(({ absolute: _absolute, ...diff }) => diff),
		};
	}

	private async prepare(edits: FileEdit[]): Promise<PreparedEdit[]> {
		const indexByPath = new Map<string, number>();
		const prepared: PreparedEdit[] = [];
		for (const edit of edits) {
			const earlierIndex = indexByPath.get(edit.path);
			if (earlierIndex !== undefined) {
				// Several search-and-replace edits to one file are applied in order,
				// each to the result of the one before. Anything else on a repeated
				// path is still refused: the second edit would overwrite the first.
				const earlier = prepared[earlierIndex] as PreparedEdit;
				if (edit.kind !== "searchReplace" || !earlier.chainable)
					throw new Error(`duplicate path in edit batch: ${edit.path}`);
				if (edit.expectedHash && edit.expectedHash !== earlier.beforeHash)
					throw new Error(`stale file: ${edit.path}`);
				earlier.after = searchReplace(
					earlier.after,
					edit.search,
					edit.replace,
					edit.replaceAll,
				);
				earlier.afterHash = contentHash(earlier.after);
				earlier.unified = diffText(edit.path, earlier.before, earlier.after);
				continue;
			}
			indexByPath.set(edit.path, prepared.length);
			const absolute = await secureWorkspacePath(this.workspaceRoot, edit.path);
			let before = "";
			try {
				before = await readFile(absolute, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const beforeHash = contentHash(before);
			if (edit.expectedHash && edit.expectedHash !== beforeHash) {
				throw new Error(`stale file: ${edit.path}`);
			}
			const after =
				edit.kind === "writeFile"
					? edit.content
					: edit.kind === "applyPatch"
						? applyUnifiedPatch(before, edit.patch)
						: searchReplace(before, edit.search, edit.replace, edit.replaceAll);
			prepared.push({
				chainable: edit.kind === "searchReplace",
				path: edit.path,
				absolute,
				before,
				after,
				beforeHash,
				afterHash: contentHash(after),
				unified: diffText(edit.path, before, after),
			});
		}
		return prepared;
	}
}
