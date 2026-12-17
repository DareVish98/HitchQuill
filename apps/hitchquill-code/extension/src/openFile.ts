import { closeSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";
import * as vscode from "vscode";
import { openFileInHitchQuillBrowser } from "./browserOpen";
import { isBusiness } from "./edition";

/** Types the operating system has an app for; everything else is tried as text first. */
const SYSTEM_OPENED = new Set([
	".pdf",
	".doc",
	".docx",
	".xls",
	".xlsx",
	".ppt",
	".pptx",
	".pages",
	".numbers",
	".key",
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".heic",
	".svg",
	".html",
	".htm",
	".mp3",
	".mp4",
	".mov",
	".wav",
	".zip",
]);

function looksLikeText(path: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(4096);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		return !buffer.subarray(0, read).includes(0);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Opens a file the way its owner would. Pages, PDFs and pictures open in
 * HitchQuill's own browser beside the chat; other files the system has an app for
 * open there; plain-text files without one (a `.brief`, say) open in the editor
 * instead of raising the system's "No application found" dialog; anything else
 * is shown in Finder.
 */
export async function openFileForUser(path: string): Promise<void> {
	if (await openFileInHitchQuillBrowser(path)) return;
	const uri = vscode.Uri.file(path);
	if (SYSTEM_OPENED.has(extname(path).toLowerCase())) {
		if (await vscode.env.openExternal(uri)) return;
	} else if (looksLikeText(path)) {
		// Business users read a Markdown file rendered, not as source.
		if (isBusiness() && /\.(md|markdown)$/i.test(path))
			try {
				await vscode.commands.executeCommand("markdown.showPreview", uri);
				return;
			} catch {
				/* no Markdown preview here: show the text instead */
			}
		await vscode.window.showTextDocument(uri, { preview: false });
		return;
	}
	await vscode.commands.executeCommand("revealFileInOS", uri);
}
