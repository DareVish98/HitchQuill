import { createHash, randomBytes } from "node:crypto";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { secureWorkspacePath } from "@hitchquill/core";
import type {
	ArtifactListResult,
	ArtifactSetLiveVersionResult,
	ArtifactSummary,
	ArtifactVersionsResult,
	ArtifactVisibility,
} from "@hitchquill/protocol";
import { SIGN_IN_PAGE_HEADERS, signInPage } from "./sign-in-page.js";

// An organisation build bakes its server in (scripts/bundle-cli.mjs).
export const DEFAULT_ARTIFACT_SERVER_URL =
	process.env.HITCHQUILL_BUILD_SERVER_URL || "http://localhost:4310";
export const ARTIFACT_MAX_VERSION_BYTES = 256 * 1024 * 1024;
export const ARTIFACT_MAX_FILES = 255;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Uploading a page of tens of megabytes takes longer than a lookup. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

const SUPPORTED_EXTENSIONS = new Set([
	"html",
	"htm",
	"css",
	"js",
	"mjs",
	"json",
	"map",
	"txt",
	"md",
	"svg",
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"avif",
	"ico",
	"woff",
	"woff2",
	"ttf",
	"otf",
	"pdf",
	"mp4",
	"mov",
	"mp3",
	"wav",
	"m4a",
]);

export class ArtifactSignInRequiredError extends Error {
	constructor(serverUrl: string) {
		super(
			`Not signed in to HitchQuill Artifacts at ${serverUrl}. Run "HitchQuill: Sign in to HitchQuill Artifacts" and retry.`,
		);
		this.name = "ArtifactSignInRequiredError";
	}
}

/** What a failed `fetch` was really about. Node reports every network failure
 * as "fetch failed" and keeps the reason in `cause`. */
export function describeNetworkFailure(
	serverUrl: string,
	error: unknown,
): string {
	let host = serverUrl;
	try {
		host = new URL(serverUrl).host;
	} catch {
		// Show the address as typed.
	}
	const cause = (error as { cause?: { code?: string; message?: string } })
		?.cause;
	const code = cause?.code ?? (error as { name?: string })?.name ?? "";
	const detail = cause?.message ?? (error as Error)?.message ?? "";
	const reason = /ENOTFOUND|EAI_AGAIN/.test(code)
		? "its address doesn't resolve. Check your network or VPN."
		: /ECONNREFUSED/.test(code)
			? "the connection was refused. The server may be down."
			: /ECONNRESET|UND_ERR_SOCKET|EPIPE/.test(code)
				? "the connection was cut off. The server or a proxy closed it."
				: /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|TimeoutError|AbortError/.test(code)
					? "it didn't answer in time."
					: /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|ERR_TLS/.test(
								code,
							)
						? `its certificate isn't trusted by HitchQuill's runtime (${code}). If your company inspects HTTPS, set NODE_EXTRA_CA_CERTS to its root certificate.`
						: `${detail || "the request failed"}${code ? ` (${code})` : ""}.`;
	return `Couldn't reach ${host}: ${reason}`;
}

export class ArtifactServerError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** The parsed JSON the server answered with, when it sent any. */
		readonly body?: unknown,
	) {
		super(message);
		this.name = "ArtifactServerError";
	}
}

export type ArtifactBundle = {
	/** Entry file name relative to the bundle root (the entry's directory). */
	entryPath: string;
	html: string;
	files: Record<string, { contentType?: string; base64: string }>;
	/** Workspace-relative path of every included file, entry first. */
	sources: string[];
	/** Relative references that were not included and why. */
	skipped: string[];
	sizeBytes: number;
	title?: string;
};

export type ServerArtifact = {
	id: string;
	url: string;
	title: string;
	description?: string;
	visibility: ArtifactVisibility;
	version: number;
	latestVersion?: number;
	owner: string;
	createdAt: string;
	updatedAt: string;
};

export function normalizeArtifactServerUrl(value: string | undefined): string {
	const raw = value?.trim() || DEFAULT_ARTIFACT_SERVER_URL;
	const url = new URL(raw);
	const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
		throw new Error("HitchQuill artifact server URL must use https");
	if (url.username || url.password)
		throw new Error(
			"HitchQuill artifact server URL must not contain credentials",
		);
	return url.origin;
}

/**
 * Reads an HTML entry plus the relative assets it references (src/href and CSS
 * url()). Assets must live in or below the entry's directory, inside the
 * workspace, with a server-supported extension. Remote URLs are left alone.
 */
export async function collectArtifactBundle(
	workspaceRoot: string,
	path: string,
): Promise<ArtifactBundle> {
	if (!/\.html?$/i.test(path)) return collectFileBundle(workspaceRoot, path);
	const entryAbsolute = await secureWorkspacePath(workspaceRoot, path);
	const workspaceReal = await realpath(workspaceRoot);
	const root = dirname(entryAbsolute);
	const html = await readFile(entryAbsolute, "utf8");
	const entryPath = relative(root, entryAbsolute).split(sep).join("/");
	let sizeBytes = Buffer.byteLength(html, "utf8");
	if (sizeBytes > ARTIFACT_MAX_VERSION_BYTES)
		throw new Error("artifact exceeds the 256 MiB publish limit");
	const files: ArtifactBundle["files"] = {};
	const sources = [workspaceRelative(workspaceReal, entryAbsolute, path)];
	const skipped: string[] = [];
	const queue: Array<{ from: string; reference: string; optional?: boolean }> =
		[
			...htmlReferences(html).map((reference) => ({
				from: entryPath,
				reference,
			})),
			// Paths a page's script builds at run time (a media folder plus a name)
			// are guesses: kept when they fit, never a reason to fail the publish.
			...scriptReferences(html).map((reference) => ({
				from: entryPath,
				reference,
				optional: true,
			})),
		];
	const seen = new Set<string>([entryPath]);
	while (queue.length > 0) {
		const { from, reference, optional } = queue.shift() as {
			from: string;
			reference: string;
			optional?: boolean;
		};
		const target = resolveReference(from, reference);
		if (!target || seen.has(target)) {
			if (!target && !optional)
				skipped.push(`${reference} (outside the artifact folder)`);
			continue;
		}
		seen.add(target);
		if (target.endsWith("/")) {
			// A folder named in a script: every file in it, smallest first so the
			// most fit under the size limit.
			const found = await listFolder(root, target.slice(0, -1));
			found.sort((a, b) => a.size - b.size);
			for (const file of found)
				queue.push({ from: entryPath, reference: file.path, optional: true });
			continue;
		}
		const extension = target.split(".").pop()?.toLowerCase() ?? "";
		if (!target.includes(".") || !SUPPORTED_EXTENSIONS.has(extension)) {
			if (!optional || target.includes("."))
				skipped.push(`${target} (unsupported file type)`);
			continue;
		}
		let absolute: string;
		try {
			absolute = await secureWorkspacePath(root, target);
			await secureWorkspacePath(workspaceRoot, absolute);
		} catch {
			if (!optional) skipped.push(`${target} (outside the workspace)`);
			continue;
		}
		let content: Buffer;
		try {
			if (!(await stat(absolute)).isFile()) throw new Error("not a file");
			content = await readFile(absolute);
		} catch {
			if (!optional) skipped.push(`${target} (not found)`);
			continue;
		}
		if (Object.keys(files).length + 1 >= ARTIFACT_MAX_FILES) {
			if (optional) {
				skipped.push(`${target} (too many files)`);
				continue;
			}
			throw new Error(`artifacts are limited to ${ARTIFACT_MAX_FILES} files`);
		}
		if (sizeBytes + content.byteLength > ARTIFACT_MAX_VERSION_BYTES) {
			if (optional) {
				skipped.push(
					`${target} (${(content.byteLength / 1048576).toFixed(1)} MB: over the 256 MiB page limit)`,
				);
				continue;
			}
			throw new Error("artifact exceeds the 256 MiB publish limit");
		}
		sizeBytes += content.byteLength;
		files[target] = { base64: content.toString("base64") };
		sources.push(workspaceRelative(workspaceReal, absolute, target));
		if (extension === "css")
			for (const nested of cssReferences(content.toString("utf8")))
				queue.push({ from: target, reference: nested });
		else if (extension === "html" || extension === "htm")
			for (const nested of htmlReferences(content.toString("utf8")))
				queue.push({ from: target, reference: nested });
	}
	const title = html
		.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
		?.replace(/\s+/g, " ")
		.trim();
	return {
		entryPath,
		html,
		files,
		sources,
		skipped,
		sizeBytes,
		...(title ? { title: decodeEntities(title).slice(0, 200) } : {}),
	};
}

const BLOCKED_EXTENSIONS = new Set([
	"exe",
	"msi",
	"bat",
	"cmd",
	"com",
	"scr",
	"dll",
	"vbs",
	"ps1",
	"jar",
	"apk",
	"dmg",
	"pkg",
]);
const IMAGE_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"avif",
	"svg",
]);
const VIDEO_EXTENSIONS = new Set(["mp4", "mov"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "m4a"]);
const TEXT_EXTENSIONS = new Set(["txt", "md", "csv", "tsv", "json", "log"]);
const OFFICE_EXTENSIONS = new Set([
	"pptx",
	"ppt",
	"docx",
	"doc",
	"xlsx",
	"xls",
	"key",
	"pages",
	"numbers",
	"odt",
	"odp",
	"ods",
	"rtf",
]);
const TEXT_PREVIEW_BYTES = 256 * 1024;

/** Turns an Office file into a PDF for previewing; undefined when it can't. */
export type OfficeConverter = (
	source: string,
	outputDir: string,
) => Promise<string | undefined>;

async function runQuiet(
	file: string,
	args: string[],
	timeout: number,
): Promise<boolean> {
	const { execFile } = await import("node:child_process");
	return new Promise<boolean>((resolveRun) =>
		execFile(file, args, { timeout }, (error) => resolveRun(!error)),
	);
}

async function pdfBeside(outputDir: string, source: string) {
	const pdf = join(outputDir, `${basenameNoExt(source)}.pdf`);
	return (await stat(pdf)
		.then((entry) => entry.isFile())
		.catch(() => false))
		? pdf
		: undefined;
}

export const sofficeConverter: OfficeConverter = async (source, outputDir) => {
	const binary =
		process.platform === "darwin"
			? "/Applications/LibreOffice.app/Contents/MacOS/soffice"
			: "soffice";
	const ok = await runQuiet(
		binary,
		["--headless", "--convert-to", "pdf", "--outdir", outputDir, source],
		90_000,
	);
	return ok ? pdfBeside(outputDir, source) : undefined;
};

/** What the Microsoft Office apps on a Mac call their "save as PDF" step. */
const MAC_OFFICE_SCRIPTS: Record<string, string> = {
	word: `on run argv
	tell application "Microsoft Word"
		open POSIX file (item 1 of argv)
		set theDoc to active document
		save as theDoc file name (item 2 of argv) file format format PDF
		close theDoc saving no
	end tell
end run`,
	powerpoint: `on run argv
	tell application "Microsoft PowerPoint"
		open POSIX file (item 1 of argv)
		set thePres to active presentation
		save thePres in POSIX file (item 2 of argv) as save as PDF
		close thePres saving no
	end tell
end run`,
	excel: `on run argv
	tell application "Microsoft Excel"
		open POSIX file (item 1 of argv)
		set theBook to active workbook
		save workbook as theBook filename (item 2 of argv) file format PDF file format
		close theBook saving no
	end tell
end run`,
};

function macOfficeApp(
	extension: string,
): keyof typeof MAC_OFFICE_SCRIPTS | undefined {
	if (["docx", "doc", "rtf", "odt"].includes(extension)) return "word";
	if (["pptx", "ppt", "odp"].includes(extension)) return "powerpoint";
	if (["xlsx", "xls", "ods"].includes(extension)) return "excel";
	return undefined;
}

/**
 * Exports through the Microsoft Office apps installed on a Mac. It works on a
 * copy in the scratch folder so a document the person has open and is editing
 * is never closed or changed.
 */
export const macOfficeConverter: OfficeConverter = async (
	source,
	outputDir,
) => {
	if (process.platform !== "darwin") return undefined;
	const extension = source.split(".").pop()?.toLowerCase() ?? "";
	const app = macOfficeApp(extension);
	if (!app) return undefined;
	const copy = join(outputDir, `copy.${extension}`);
	await copyFile(source, copy);
	const output = join(outputDir, "copy.pdf");
	const ok = await runQuiet(
		"/usr/bin/osascript",
		["-e", MAC_OFFICE_SCRIPTS[app] as string, copy, output],
		180_000,
	);
	if (!ok) return undefined;
	const exported = await pdfBeside(outputDir, copy);
	if (!exported) return undefined;
	const named = join(outputDir, `${basenameNoExt(source)}.pdf`);
	await rename(exported, named);
	return named;
};

/** LibreOffice where it is installed, otherwise the Office apps on a Mac. */
export const defaultOfficeConverter: OfficeConverter = async (
	source,
	outputDir,
) =>
	(await sofficeConverter(source, outputDir)) ??
	(await macOfficeConverter(source, outputDir));

function basenameNoExt(path: string): string {
	const name = path.split(/[\\/]/).pop() ?? path;
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(0, dot) : name;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function safeFileName(name: string): string {
	const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
	return cleaned || "file";
}

/**
 * Publishes any non-HTML file by wrapping it in a generated page: the original
 * sits under files/ for download, with an inline preview where the browser can
 * show one (images, text, PDF, and Office files rendered to PDF).
 */
export async function collectFileBundle(
	workspaceRoot: string,
	path: string,
	convert: OfficeConverter = defaultOfficeConverter,
): Promise<ArtifactBundle> {
	const absolute = await secureWorkspacePath(workspaceRoot, path);
	const workspaceReal = await realpath(workspaceRoot);
	const extension = path.split(".").pop()?.toLowerCase() ?? "";
	if (BLOCKED_EXTENSIONS.has(extension))
		throw new Error(`.${extension} programs can't be published`);
	if (!(await stat(absolute)).isFile()) throw new Error("not a file");
	const content = await readFile(absolute);
	const name = safeFileName(absolute.split(sep).pop() ?? "file");
	const files: ArtifactBundle["files"] = {
		[`files/${name}`]: { base64: content.toString("base64") },
	};
	let sizeBytes = content.byteLength;
	const href = `files/${encodeURIComponent(name)}`;
	let preview = "";
	let head = "";
	if (IMAGE_EXTENSIONS.has(extension))
		preview = `<img src="${href}" alt="${escapeHtml(name)}">`;
	else if (VIDEO_EXTENSIONS.has(extension))
		preview = `<video src="${href}" controls preload="metadata"></video>`;
	else if (AUDIO_EXTENSIONS.has(extension))
		preview = `<audio src="${href}" controls preload="metadata"></audio>`;
	else if (TEXT_EXTENSIONS.has(extension))
		preview = `<pre>${escapeHtml(content.subarray(0, TEXT_PREVIEW_BYTES).toString("utf8"))}${content.byteLength > TEXT_PREVIEW_BYTES ? "\n\n… preview truncated, download for the full file" : ""}</pre>`;
	else if (extension === "pdf") {
		// The viewer reads this to show the PDF inline by default.
		head = `<meta name="hitchquill-inline-pdf" content="files/${name}">`;
		preview = `<p><a class="btn" href="${href}" target="_blank" rel="noopener">Open PDF</a></p>`;
	} else if (OFFICE_EXTENSIONS.has(extension)) {
		const scratch = await mkdtemp(join(tmpdir(), "hitchquill-publish-"));
		try {
			const pdf = await convert(absolute, scratch).catch(() => undefined);
			if (pdf) {
				const rendition = await readFile(pdf);
				const pdfName = `${name}.pdf`;
				files[`files/${pdfName}`] = { base64: rendition.toString("base64") };
				sizeBytes += rendition.byteLength;
				head = `<meta name="hitchquill-inline-pdf" content="files/${pdfName}">`;
				preview = `<p><a class="btn" href="files/${encodeURIComponent(pdfName)}" target="_blank" rel="noopener">Open preview</a></p>`;
			}
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}
	if (!preview)
		preview =
			'<p class="meta">There is no preview for this kind of file here. Download it to open it.</p>';
	if (sizeBytes > ARTIFACT_MAX_VERSION_BYTES)
		throw new Error("artifact exceeds the 256 MiB publish limit");
	const title = basenameNoExt(name);
	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
${head}
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:32px 16px;color:#1a1a1a}
h1{font-size:20px;margin:0 0 4px}.meta{color:#666;margin:0 0 20px}
.btn{display:inline-block;padding:8px 16px;border:1px solid #888;border-radius:6px;color:inherit;text-decoration:none}
img,video{max-width:100%}audio{width:100%}pre{white-space:pre-wrap;word-break:break-word;background:#f4f4f4;padding:16px;border-radius:6px}
@media(prefers-color-scheme:dark){body{background:#1a1a1a;color:#eee}pre{background:#2a2a2a}.meta{color:#aaa}}</style></head>
<body><h1>${escapeHtml(name)}</h1><p class="meta">${(content.byteLength / 1024).toFixed(0)} KB</p>
${preview}
<p><a class="btn" href="${href}?download=1" target="_blank" rel="noopener" download>Download</a></p></body></html>`;
	return {
		entryPath: "index.html",
		html,
		files,
		sources: [workspaceRelative(workspaceReal, absolute, path)],
		skipped: [],
		sizeBytes: sizeBytes + Buffer.byteLength(html, "utf8"),
		title: title.slice(0, 200),
	};
}

function workspaceRelative(
	workspaceRoot: string,
	absolute: string,
	fallback: string,
): string {
	const value = relative(workspaceRoot, absolute).split(sep).join("/");
	return value && !value.startsWith("..") ? value : fallback;
}

function htmlReferences(html: string): string[] {
	const references: string[] = [];
	// Script bodies are code, not markup: `video.src = x` is not an attribute.
	const withoutComments = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2");
	for (const match of withoutComments.matchAll(
		/\b(?:src|href|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
	))
		references.push((match[1] ?? match[2] ?? match[3] ?? "").trim());
	for (const match of withoutComments.matchAll(
		/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
	))
		for (const candidate of (match[1] ?? match[2] ?? "").split(","))
			references.push(candidate.trim().split(/\s+/)[0] ?? "");
	for (const style of withoutComments.matchAll(
		/<style[^>]*>([\s\S]*?)<\/style>/gi,
	))
		references.push(...cssReferences(style[1] ?? ""));
	return references.filter(isLocalReference);
}

/** File and folder paths written as string literals in a page's own scripts. */
function scriptReferences(html: string): string[] {
	const references: string[] = [];
	const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
	for (const script of withoutComments.matchAll(
		/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi,
	))
		for (const literal of (script[1] ?? "").matchAll(
			/(["'`])([^"'`\s\\]{1,200})\1/g,
		)) {
			const value = literal[2] ?? "";
			const extension = value.split(/[?#]/)[0]?.split(".").pop()?.toLowerCase();
			if (
				(value.endsWith("/") && value.length > 1) ||
				(value.includes(".") &&
					extension &&
					SUPPORTED_EXTENSIONS.has(extension))
			)
				references.push(value);
		}
	return [...new Set(references)].filter(isLocalReference);
}

/** Files below a folder of the artifact (a few levels deep), with their sizes. */
async function listFolder(
	root: string,
	folder: string,
	depth = 3,
): Promise<Array<{ path: string; size: number }>> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(join(root, folder), { withFileTypes: true });
	} catch {
		return [];
	}
	const found: Array<{ path: string; size: number }> = [];
	for (const entry of entries) {
		const path = `${folder}/${entry.name}`;
		if (entry.isFile()) {
			const size = await stat(join(root, path)).then(
				(info) => info.size,
				() => undefined,
			);
			if (size !== undefined) found.push({ path, size });
		} else if (entry.isDirectory() && depth > 0 && !entry.name.startsWith("."))
			found.push(...(await listFolder(root, path, depth - 1)));
	}
	return found;
}

function cssReferences(css: string): string[] {
	const references: string[] = [];
	for (const match of css.matchAll(
		/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi,
	))
		references.push((match[1] ?? match[2] ?? match[3] ?? "").trim());
	for (const match of css.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi))
		references.push((match[1] ?? match[2] ?? "").trim());
	return references.filter(isLocalReference);
}

function isLocalReference(reference: string): boolean {
	return (
		reference.length > 0 &&
		!reference.startsWith("#") &&
		!reference.startsWith("/") &&
		!reference.startsWith("\\") &&
		!/^[a-z][a-z0-9+.-]*:/i.test(reference) &&
		!reference.includes("${") &&
		!reference.includes("{{")
	);
}

/** Resolves `reference` against `from` (both bundle-relative); undefined when it escapes. */
function resolveReference(from: string, reference: string): string | undefined {
	const clean = reference.split(/[?#]/)[0] ?? "";
	if (!clean) return undefined;
	let decoded: string;
	try {
		decoded = decodeURIComponent(clean);
	} catch {
		return undefined;
	}
	const resolved = posix.normalize(posix.join(posix.dirname(from), decoded));
	if (
		resolved.startsWith("../") ||
		resolved === ".." ||
		posix.isAbsolute(resolved)
	)
		return undefined;
	return resolved.replace(/^\.\//, "");
}

function decodeEntities(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}

type RegistryEntry = {
	artifactId: string;
	serverUrl: string;
	url: string;
	version: number;
	visibility: ArtifactVisibility;
	title: string;
	publishedAt: string;
	/** Size of the source file when it was published, to tell same-named files apart. */
	sourceSizeBytes?: number;
	/** When the source file was last changed, and its SHA-256, as of this publish. */
	sourceModifiedAt?: string;
	sourceSha256?: string;
	/** Kept across republishes: when this file first got its link, and who made it. */
	firstPublishedAt?: string;
	publishedBy?: string;
};
type Registry = { version: 1; artifacts: Record<string, RegistryEntry> };

/**
 * Workspace-local map of source path -> published artifact so republishing a
 * file updates the same URL. Holds only identifiers and URLs, never tokens.
 */
export class ArtifactRegistry {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly path: string) {}

	static forWorkspace(workspaceRoot: string): ArtifactRegistry {
		return new ArtifactRegistry(
			join(workspaceRoot, ".hitchquill", "artifacts.json"),
		);
	}

	async get(
		sourcePath: string,
		serverUrl: string,
	): Promise<RegistryEntry | undefined> {
		const entry = (await this.read()).artifacts[sourcePath];
		return entry?.serverUrl === serverUrl ? entry : undefined;
	}

	/** The record for a file whatever server it was published to: a server
	 * that replaced an earlier one keeps its artifact ids, so updating that id
	 * keeps the link (and a 404 there publishes anew). */
	async getAnyServer(sourcePath: string): Promise<RegistryEntry | undefined> {
		return (await this.read()).artifacts[sourcePath];
	}

	async pathFor(artifactId: string): Promise<string | undefined> {
		return (await this.sourceFor(artifactId))?.path;
	}

	async sourceFor(
		artifactId: string,
	): Promise<({ path: string } & Partial<RegistryEntry>) | undefined> {
		const found = Object.entries((await this.read()).artifacts).find(
			([, entry]) => entry.artifactId === artifactId,
		);
		return found ? { ...found[1], path: found[0] } : undefined;
	}

	async set(sourcePath: string, entry: RegistryEntry): Promise<void> {
		await this.update((registry) => {
			for (const [path, existing] of Object.entries(registry.artifacts))
				if (existing.artifactId === entry.artifactId && path !== sourcePath)
					delete registry.artifacts[path];
			registry.artifacts[sourcePath] = entry;
		});
	}

	/** Keeps what a later update will send in step with the server. */
	async setVisibility(
		artifactId: string,
		visibility: ArtifactVisibility,
	): Promise<void> {
		await this.update((registry) => {
			for (const entry of Object.values(registry.artifacts))
				if (entry.artifactId === artifactId) entry.visibility = visibility;
		});
	}

	async remove(artifactId: string): Promise<void> {
		await this.update((registry) => {
			for (const [path, entry] of Object.entries(registry.artifacts))
				if (entry.artifactId === artifactId) delete registry.artifacts[path];
		});
	}

	/** Lookups treat an unreadable registry as empty. */
	private async read(): Promise<Registry> {
		return this.readForUpdate().catch(() => ({ version: 1, artifacts: {} }));
	}

	/** Only a missing file is empty. Any other read error fails the update
	 * instead of writing an empty registry over every published mapping
	 * (later publishes would then create new URLs instead of updating). A file
	 * that doesn't parse is kept aside, then replaced. */
	private async readForUpdate(): Promise<Registry> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { version: 1, artifacts: {} };
			throw error;
		}
		try {
			const parsed = JSON.parse(text) as Registry;
			if (parsed?.version === 1 && parsed.artifacts) return parsed;
		} catch {}
		await copyFile(this.path, `${this.path}.unreadable-${Date.now()}`);
		return { version: 1, artifacts: {} };
	}

	private update(mutate: (registry: Registry) => void): Promise<void> {
		const next = this.chain.then(async () => {
			const registry = await this.readForUpdate();
			mutate(registry);
			await mkdir(dirname(this.path), { recursive: true });
			const temporary = `${this.path}.${process.pid}.tmp`;
			await writeFile(temporary, `${JSON.stringify(registry, null, "\t")}\n`, {
				mode: 0o600,
			});
			await rename(temporary, this.path);
		});
		this.chain = next.catch(() => undefined);
		return next;
	}
}

export type ArtifactCredential = { token: string; expiresAt?: string };

/**
 * HTTP client for the control plane's /v1/artifacts API. The bearer token is a
 * HitchQuill-issued, artifact-scoped client token obtained through
 * {@link ArtifactClient.beginSignIn}. It is held in memory only; the host
 * persists it in OS secure storage and hands it back on daemon start.
 */
export class ArtifactClient {
	private credential?: ArtifactCredential;
	private signIn?: { server: Server; timer: NodeJS.Timeout };

	constructor(
		private serverUrlValue: string,
		credential: ArtifactCredential | undefined,
		private readonly fetchImpl: typeof globalThis.fetch,
		private readonly onCredential: (
			credential: ArtifactCredential | null,
		) => void,
		private readonly now: () => number = Date.now,
	) {
		this.credential = credential;
	}

	get serverUrl(): string {
		return this.serverUrlValue;
	}

	configure(input: { serverUrl?: string; token?: string | null }): void {
		if (input.serverUrl !== undefined) {
			// The app sends an empty address when the person removed their server:
			// from now on nothing is sent to one (HITCHQUILL_LOCAL_ONLY, read per call).
			if (!input.serverUrl.trim()) {
				process.env.HITCHQUILL_LOCAL_ONLY = "1";
				this.credential = undefined;
				return;
			}
			delete process.env.HITCHQUILL_LOCAL_ONLY;
			const next = normalizeArtifactServerUrl(input.serverUrl);
			if (next !== this.serverUrlValue) this.credential = undefined;
			this.serverUrlValue = next;
		}
		if (input.token !== undefined)
			this.credential = input.token ? { token: input.token } : undefined;
	}

	status(): { serverUrl: string; signedIn: boolean; expiresAt?: string } {
		const signedIn = Boolean(this.credential && !this.expired());
		return {
			serverUrl: this.serverUrlValue,
			signedIn,
			...(signedIn && this.credential?.expiresAt
				? { expiresAt: this.credential.expiresAt }
				: {}),
		};
	}

	signOut(): void {
		this.credential = undefined;
		this.onCredential(null);
	}

	async create(body: Record<string, unknown>): Promise<ServerArtifact> {
		return this.request("POST", "/v1/artifacts", body, UPLOAD_TIMEOUT_MS);
	}

	async update(
		id: string,
		body: Record<string, unknown>,
	): Promise<ServerArtifact> {
		return this.request(
			"PUT",
			`/v1/artifacts/${encodeURIComponent(id)}`,
			body,
			UPLOAD_TIMEOUT_MS,
		);
	}

	async list(cursor?: string, limit = 25): Promise<ArtifactListResult> {
		const query = new URLSearchParams({ limit: String(limit) });
		if (cursor) query.set("cursor", cursor);
		const page = await this.request<{
			items: ServerArtifact[];
			nextCursor?: string;
		}>("GET", `/v1/artifacts?${query}`);
		return {
			items: page.items.map(
				(item): ArtifactSummary => ({
					id: item.id,
					url: item.url,
					title: item.title,
					...(item.description ? { description: item.description } : {}),
					visibility: item.visibility,
					version: item.version,
					...(item.latestVersion ? { latestVersion: item.latestVersion } : {}),
					owner: item.owner,
					createdAt: item.createdAt,
					updatedAt: item.updatedAt,
				}),
			),
			...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		};
	}

	async delete(id: string): Promise<void> {
		await this.request("DELETE", `/v1/artifacts/${encodeURIComponent(id)}`);
	}

	/** The versions the owner can still go back to, newest first. */
	async versions(id: string): Promise<ArtifactVersionsResult> {
		const result = await this.request<{
			live: number;
			latest: number;
			versions: Array<{
				version: number;
				live: boolean;
				sizeBytes: number;
				fileCount: number;
				createdAt: string;
			}>;
		}>("GET", `/v1/artifacts/${encodeURIComponent(id)}/versions`);
		return {
			id,
			live: result.live,
			latest: result.latest,
			versions: result.versions.map((entry) => ({
				version: entry.version,
				live: entry.live,
				sizeBytes: entry.sizeBytes,
				fileCount: entry.fileCount,
				createdAt: entry.createdAt,
			})),
		};
	}

	/** Makes a kept version the live one, without publishing anything. */
	async setLiveVersion(
		id: string,
		version: number,
	): Promise<ArtifactSetLiveVersionResult> {
		const result = await this.request<{
			version: number;
			latestVersion?: number;
		}>("POST", `/v1/artifacts/${encodeURIComponent(id)}/live`, { version });
		return {
			id,
			version: result.version,
			latestVersion: result.latestVersion ?? result.version,
		};
	}

	/** Who can open an artifact, changed without publishing a new version. */
	async setVisibility(
		id: string,
		visibility: ArtifactVisibility,
	): Promise<ArtifactVisibility> {
		const result = await this.request<{ visibility: ArtifactVisibility }>(
			"PATCH",
			`/v1/artifacts/${encodeURIComponent(id)}/visibility`,
			{ visibility },
		);
		return result.visibility;
	}

	/** Authenticated JSON POST to another control-plane endpoint the token may call. */
	async post<T = unknown>(path: string, body: unknown): Promise<T> {
		return this.request<T>("POST", path, body);
	}

	/**
	 * Like `post`, but a refusal is an answer, not an error: it returns the HTTP
	 * status and the parsed body for any status the server sent, and takes a
	 * short timeout. For callers that act on the server's reason (the usage limit
	 * check). A network failure or a lost sign-in still throws.
	 */
	async postWithStatus(
		path: string,
		body: unknown,
		timeoutMs: number,
	): Promise<{ status: number; body: unknown }> {
		try {
			return {
				status: 200,
				body: await this.request<unknown>("POST", path, body, timeoutMs),
			};
		} catch (error) {
			if (error instanceof ArtifactServerError)
				return { status: error.status, body: error.body };
			throw error;
		}
	}

	/** Like `postWithStatus`, for a read: the server's answer whatever its status. */
	async getWithStatus(
		path: string,
		timeoutMs: number,
	): Promise<{ status: number; body: unknown }> {
		try {
			return {
				status: 200,
				body: await this.request<unknown>("GET", path, undefined, timeoutMs),
			};
		} catch (error) {
			if (error instanceof ArtifactServerError)
				return { status: error.status, body: error.body };
			throw error;
		}
	}

	/**
	 * Starts an RFC 8252 loopback + PKCE sign-in against the control plane's
	 * /auth/cli endpoints. Returns the URL the host must open in a browser; the
	 * token arrives on the loopback listener and is reported via onCredential.
	 */
	async beginSignIn(): Promise<{ authorizeUrl: string; expiresAt: string }> {
		this.cancelSignIn();
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const state = randomBytes(16).toString("base64url");
		const serverUrl = this.serverUrlValue;
		const server = createServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		server.unref();
		const port = (server.address() as { port: number }).port;
		const redirectUri = `http://127.0.0.1:${port}/callback`;
		const timer = setTimeout(() => this.cancelSignIn(), SIGN_IN_TIMEOUT_MS);
		timer.unref();
		this.signIn = { server, timer };
		server.on("request", (request, response) => {
			const url = new URL(request.url ?? "/", redirectUri);
			if (url.pathname !== "/callback") {
				response.writeHead(404).end();
				return;
			}
			const finish = (ok: boolean, detail: string) => {
				response.writeHead(ok ? 200 : 400, SIGN_IN_PAGE_HEADERS);
				response.end(signInPage(ok ? { ok: true } : { ok: false, detail }));
				this.cancelSignIn();
			};
			if (url.searchParams.get("state") !== state) {
				finish(false, "state mismatch");
				return;
			}
			const code = url.searchParams.get("code");
			if (!code) {
				finish(false, "authorization code missing");
				return;
			}
			void this.fetchImpl(`${serverUrl}/auth/cli/token`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					grant_type: "authorization_code",
					code,
					code_verifier: verifier,
					redirect_uri: redirectUri,
				}),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			})
				// A network failure says why ("its certificate isn't trusted"),
				// not the runtime's bare "fetch failed".
				.catch((error: unknown) => {
					throw new Error(describeNetworkFailure(serverUrl, error));
				})
				.then(async (tokenResponse) => {
					if (!tokenResponse.ok)
						throw new Error(`token exchange returned ${tokenResponse.status}`);
					const json = (await tokenResponse.json()) as {
						access_token?: unknown;
						expires_in?: unknown;
					};
					if (typeof json.access_token !== "string" || !json.access_token)
						throw new Error("token response missing access_token");
					const expiresIn =
						typeof json.expires_in === "number" && json.expires_in > 0
							? json.expires_in
							: 3600;
					const credential = {
						token: json.access_token,
						expiresAt: new Date(this.now() + expiresIn * 1000).toISOString(),
					};
					if (serverUrl === this.serverUrlValue) this.credential = credential;
					this.onCredential(credential);
					finish(true, "");
				})
				.catch((error: unknown) =>
					finish(
						false,
						`${error instanceof Error ? error.message : String(error)}`.replace(
							/\.?$/,
							".",
						),
					),
				);
		});
		const authorize = new URL(`${serverUrl}/auth/cli/authorize`);
		authorize.search = new URLSearchParams({
			redirect_uri: redirectUri,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
		}).toString();
		return {
			authorizeUrl: authorize.toString(),
			expiresAt: new Date(this.now() + SIGN_IN_TIMEOUT_MS).toISOString(),
		};
	}

	dispose(): void {
		this.cancelSignIn();
	}

	private cancelSignIn(): void {
		if (!this.signIn) return;
		clearTimeout(this.signIn.timer);
		this.signIn.server.close();
		this.signIn.server.closeAllConnections?.();
		this.signIn = undefined;
	}

	private expired(): boolean {
		const expiresAt = this.credential?.expiresAt;
		return Boolean(expiresAt && Date.parse(expiresAt) <= this.now());
	}

	private async request<T>(
		method: string,
		path: string,
		body?: unknown,
		timeoutMs: number = REQUEST_TIMEOUT_MS,
	): Promise<T> {
		if (this.expired()) {
			this.credential = undefined;
			this.onCredential(null);
		}
		// Nothing goes to a server that was never configured.
		if (process.env.HITCHQUILL_LOCAL_ONLY === "1")
			throw new Error(
				"HitchQuill is running without a server. Set hitchquill.artifacts.serverUrl to publish or share.",
			);
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.serverUrlValue}${path}`, {
				method,
				headers: {
					accept: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...(this.credential
						? { authorization: `Bearer ${this.credential.token}` }
						: {}),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				redirect: "manual",
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			throw new Error(describeNetworkFailure(this.serverUrlValue, error));
		}
		if (
			response.status === 401 ||
			(response.status >= 300 && response.status < 400)
		) {
			if (this.credential) {
				this.credential = undefined;
				this.onCredential(null);
			}
			throw new ArtifactSignInRequiredError(this.serverUrlValue);
		}
		const text = await response.text();
		let json: unknown;
		try {
			json = text ? JSON.parse(text) : {};
		} catch {
			json = {};
		}
		if (!response.ok) {
			const message =
				json && typeof json === "object" && "error" in json
					? String((json as { error: unknown }).error)
					: text.slice(0, 500);
			throw new ArtifactServerError(
				response.status,
				`HitchQuill artifact server returned ${response.status}: ${message}`,
				json,
			);
		}
		return json as T;
	}
}
