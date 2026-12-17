import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as vscode from "vscode";

/** A file this big is trashed without Undo: keeping a copy in memory is not worth it. */
const UNDO_LIMIT_BYTES = 50 * 1024 * 1024;

export type Trashed = {
	path: string;
	/** What the file held, kept so Undo can put it back; absent for a very large file. */
	bytes?: Buffer;
};

/** Moves a file to the Trash (never a permanent delete), remembering enough to undo it. */
export async function moveToTrash(path: string): Promise<Trashed> {
	let bytes: Buffer | undefined;
	try {
		if ((await stat(path)).size <= UNDO_LIMIT_BYTES)
			bytes = await readFile(path);
	} catch {
		/* a file that cannot be read is still moved */
	}
	await vscode.workspace.fs.delete(vscode.Uri.file(path), { useTrash: true });
	return { path, ...(bytes ? { bytes } : {}) };
}

/** Puts a trashed file back where it was. The copy left in the Trash is harmless. */
export async function restoreFromTrash(item: Trashed): Promise<boolean> {
	if (!item.bytes) return false;
	await mkdir(dirname(item.path), { recursive: true });
	await writeFile(item.path, item.bytes);
	return true;
}

/**
 * Says what was moved, with Undo when the file can be put back. Not awaited:
 * the notification stays up until it is dismissed, and nothing waits on it.
 */
export function offerUndo(
	text: string,
	trashed: Trashed,
	afterUndo: () => void,
): void {
	if (!trashed.bytes) {
		void vscode.window.showInformationMessage(text);
		return;
	}
	void vscode.window
		.showInformationMessage(text, "Undo")
		.then(async (choice) => {
			if (choice !== "Undo") return;
			try {
				if (await restoreFromTrash(trashed)) afterUndo();
			} catch (error) {
				void vscode.window.showErrorMessage(
					`Couldn't put the file back: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});
}
