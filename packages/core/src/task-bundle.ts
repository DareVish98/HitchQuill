/**
 * The files a cloud task brings with it when there is no git repository to
 * clone, and the files it hands back: one gzip-compressed tar, built here by the
 * app, checked here by the server (which never trusts a client's archive) and
 * unpacked here by the pod. Only plain files travel: no links, no devices, no
 * absolute paths or ".." (see `normalizeBundlePath`), so unpacking one cannot
 * write outside the folder it is given.
 */
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/** What the server accepts, and so what the app refuses to build beyond. */
export const BUNDLE_MAX_COMPRESSED_BYTES = 50 * 1024 * 1024;
export const BUNDLE_MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const BUNDLE_MAX_FILES = 20_000;
export const BUNDLE_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** The folder a task with no repository saves what it makes into, and the
 * report that is always there. */
export const BUNDLE_OUTPUT_FOLDER = "outputs";
export const BUNDLE_REPORT_FILE = "REPORT.md";

/** What a task with no repository is told about where it is, added to its
 * instructions (by the app for a task started by hand, by the server for a
 * scheduled one). */
export const BUNDLE_TASK_NOTE =
	"Your files are in the current folder: copies of the files the person chose on their computer, not a git repository, so there is no branch or merge request. " +
	"Changes you make to those copies are not sent back. " +
	`Put your answer in ${BUNDLE_OUTPUT_FOLDER}/${BUNDLE_REPORT_FILE} (what you did, what you found, anything that needs the person), ` +
	`and any other file the person should keep in the ${BUNDLE_OUTPUT_FOLDER}/ folder: that folder is what they get back.`;

/** Where a task with no repository puts its answer. */
export const BUNDLE_OUTPUT_NOTE =
	`Put your answer in ${BUNDLE_OUTPUT_FOLDER}/${BUNDLE_REPORT_FILE} (what you did, what you found, anything that needs the person), ` +
	`and any other file the person should keep in the ${BUNDLE_OUTPUT_FOLDER}/ folder: that folder is what they get back.`;

/** What a task with no files at all is told: an empty workspace. */
export const EMPTY_TASK_NOTE = `You start in an empty folder: no repository and no files were brought. ${BUNDLE_OUTPUT_NOTE}`;

/** The record of where each file came from, kept inside the bundle (and never
 * unpacked): the pod does not have the person's computer, so a path in the
 * instructions has to be mapped to where the file is now. */
export const BUNDLE_MANIFEST_FILE = ".hitchquill-manifest.json";

export type BundleManifest = {
	version: 1;
	/** The person's home folder, so "~/x" in instructions can be mapped. */
	home?: string;
	files: Array<{ path: string; from: string }>;
};

/** A problem with a bundle that the person can be told in these words. */
export class BundleError extends Error {}

export type BundleFile = { path: string; data: Buffer; mode?: number };
export type BundleEntry = { path: string; size: number };

export type BundleLimits = {
	maxCompressedBytes?: number;
	maxUncompressedBytes?: number;
	maxFiles?: number;
	maxFileBytes?: number;
};

const BLOCK = 512;

/**
 * A path inside a bundle: relative, forward slashes, no empty or "." or ".."
 * parts, nothing a shell or a file system would read as something else.
 * Throws BundleError rather than guessing.
 */
export function normalizeBundlePath(path: string): string {
	if (typeof path !== "string" || path.length === 0)
		throw new BundleError("a file in the bundle has no name");
	if (path.includes("\0"))
		throw new BundleError("a file name in the bundle holds a null character");
	if (path.includes("\\"))
		throw new BundleError(`"${path}" uses a backslash in its path`);
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path))
		throw new BundleError(`"${path}" is an absolute path`);
	const parts = path.split("/").filter((part) => part !== "");
	if (parts.length === 0)
		throw new BundleError("a file in the bundle has no name");
	if (parts.some((part) => part === "." || part === ".."))
		throw new BundleError(`"${path}" climbs out of the bundle`);
	return parts.join("/");
}

function octal(value: number, width: number): Buffer {
	const text = value.toString(8).padStart(width - 1, "0");
	if (text.length > width - 1)
		throw new BundleError("a number does not fit in a tar header");
	return Buffer.from(`${text}\0`, "latin1");
}

/** The name and prefix fields for a path: ustar keeps up to 100 + 155. */
function splitName(path: string): { name: string; prefix: string } {
	const bytes = Buffer.byteLength(path, "utf8");
	if (bytes <= 100) return { name: path, prefix: "" };
	for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
		const prefix = path.slice(0, at);
		const name = path.slice(at + 1);
		if (
			Buffer.byteLength(prefix, "utf8") <= 155 &&
			Buffer.byteLength(name, "utf8") <= 100
		)
			return { name, prefix };
	}
	throw new BundleError(`"${path}" is too long a path for a bundle`);
}

function header(path: string, size: number, mode: number): Buffer {
	const { name, prefix } = splitName(path);
	const block = Buffer.alloc(BLOCK);
	block.write(name, 0, 100, "utf8");
	octal(mode & 0o777, 8).copy(block, 100);
	octal(0, 8).copy(block, 108);
	octal(0, 8).copy(block, 116);
	octal(size, 12).copy(block, 124);
	// A fixed time: the same files make the same bundle, and nothing about when
	// they were last touched leaves the computer.
	octal(0, 12).copy(block, 136);
	block.fill(0x20, 148, 156);
	block.write("0", 156, "latin1");
	block.write("ustar\0", 257, "latin1");
	block.write("00", 263, "latin1");
	block.write(prefix, 345, 155, "utf8");
	let sum = 0;
	for (const byte of block) sum += byte;
	Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "latin1").copy(
		block,
		148,
	);
	return block;
}

export type PackedBundle = {
	/** The gzip-compressed tar. */
	data: Buffer;
	sha256: string;
	entries: BundleEntry[];
	uncompressedBytes: number;
};

/** Packs files into a bundle, refusing what the server would refuse. */
export function packBundle(
	files: readonly BundleFile[],
	limits: BundleLimits = {},
): PackedBundle {
	const maxFiles = limits.maxFiles ?? BUNDLE_MAX_FILES;
	const maxFile = limits.maxFileBytes ?? BUNDLE_MAX_FILE_BYTES;
	const maxTotal = limits.maxUncompressedBytes ?? BUNDLE_MAX_UNCOMPRESSED_BYTES;
	if (files.length > maxFiles)
		throw new BundleError(
			`${files.length} files is more than the ${maxFiles} a task can bring`,
		);
	const seen = new Set<string>();
	const chunks: Buffer[] = [];
	const entries: BundleEntry[] = [];
	let total = 0;
	for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
		const path = normalizeBundlePath(file.path);
		if (seen.has(path))
			throw new BundleError(`"${path}" is in the bundle twice`);
		seen.add(path);
		if (file.data.length > maxFile)
			throw new BundleError(
				`"${path}" is over ${Math.round(maxFile / 1024 / 1024)} MB`,
			);
		total += file.data.length;
		if (total > maxTotal)
			throw new BundleError("the files are more than a task can bring");
		chunks.push(header(path, file.data.length, file.mode ?? 0o644), file.data);
		const pad = (BLOCK - (file.data.length % BLOCK)) % BLOCK;
		if (pad) chunks.push(Buffer.alloc(pad));
		entries.push({ path, size: file.data.length });
	}
	chunks.push(Buffer.alloc(BLOCK * 2));
	const data = gzipSync(Buffer.concat(chunks), { level: 6 });
	return {
		data,
		sha256: createHash("sha256").update(data).digest("hex"),
		entries,
		uncompressedBytes: total,
	};
}

type ParsedEntry = BundleEntry & { offset: number; mode: number };

function readOctal(block: Buffer, start: number, end: number): number {
	const text = block
		.subarray(start, end)
		.toString("latin1")
		.replace(/\0.*$/s, "")
		.trim();
	if (text === "") return 0;
	if (!/^[0-7]+$/.test(text)) throw new BundleError("the archive is damaged");
	return Number.parseInt(text, 8);
}

function readString(block: Buffer, start: number, end: number): string {
	const slice = block.subarray(start, end);
	const nul = slice.indexOf(0);
	return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function parseTar(tar: Buffer, limits: BundleLimits): ParsedEntry[] {
	const maxFiles = limits.maxFiles ?? BUNDLE_MAX_FILES;
	const maxFile = limits.maxFileBytes ?? BUNDLE_MAX_FILE_BYTES;
	const entries: ParsedEntry[] = [];
	const seen = new Set<string>();
	let offset = 0;
	while (offset + BLOCK <= tar.length) {
		const block = tar.subarray(offset, offset + BLOCK);
		if (block.every((byte) => byte === 0)) break;
		if (readString(block, 257, 263) !== "ustar")
			throw new BundleError(
				"the archive is not in the format HitchQuill makes",
			);
		let sum = 0;
		for (let index = 0; index < BLOCK; index++)
			sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
		if (readOctal(block, 148, 156) !== sum)
			throw new BundleError("the archive is damaged (a header check failed)");
		const type = String.fromCharCode(block[156] ?? 0);
		const size = readOctal(block, 124, 136);
		const mode = readOctal(block, 100, 108);
		const prefix = readString(block, 345, 500);
		const name = readString(block, 0, 100);
		const full = prefix ? `${prefix}/${name}` : name;
		offset += BLOCK;
		const padded = Math.ceil(size / BLOCK) * BLOCK;
		if (type === "5") {
			// A folder: nothing to write, the files inside make it.
			normalizeBundlePath(full);
			continue;
		}
		if (type !== "0" && type !== "\0")
			throw new BundleError(
				`"${full}" is a link or a special file, which a bundle cannot hold`,
			);
		const path = normalizeBundlePath(full);
		if (seen.has(path))
			throw new BundleError(`"${path}" is in the bundle twice`);
		seen.add(path);
		if (size > maxFile)
			throw new BundleError(
				`"${path}" is over ${Math.round(maxFile / 1024 / 1024)} MB`,
			);
		if (offset + size > tar.length)
			throw new BundleError("the archive ends early");
		entries.push({ path, size, mode, offset });
		if (entries.length > maxFiles)
			throw new BundleError(`more than ${maxFiles} files`);
		offset += padded;
	}
	// Anything left that is not the zero blocks ending the archive is damage
	// (text that is not a tar at all ends up here).
	if (offset < tar.length && !tar.subarray(offset).every((byte) => byte === 0))
		throw new BundleError("the archive is damaged");
	return entries;
}

export type InspectedBundle = {
	entries: BundleEntry[];
	uncompressedBytes: number;
	sha256: string;
};

function unzip(data: Buffer, limits: BundleLimits): Buffer {
	const maxCompressed =
		limits.maxCompressedBytes ?? BUNDLE_MAX_COMPRESSED_BYTES;
	const maxTotal = limits.maxUncompressedBytes ?? BUNDLE_MAX_UNCOMPRESSED_BYTES;
	if (data.length > maxCompressed)
		throw new BundleError(
			`the bundle is ${Math.ceil(data.length / 1024 / 1024)} MB; a task can bring up to ${Math.floor(maxCompressed / 1024 / 1024)} MB`,
		);
	if (data.length < 2 || data[0] !== 0x1f || data[1] !== 0x8b)
		throw new BundleError("the bundle is not a gzip file");
	try {
		// The cap stops a small archive that expands enormously (a zip bomb).
		return gunzipSync(data, {
			maxOutputLength: maxTotal + BLOCK * 3 + maxTotal / 8,
		});
	} catch (error) {
		if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
			throw new BundleError("the files are more than a task can bring");
		throw new BundleError("the bundle could not be unpacked");
	}
}

/**
 * Checks a bundle without writing anything: the format, every path, the
 * counts and the sizes. What the server runs on every upload.
 */
export function inspectBundle(
	data: Buffer,
	limits: BundleLimits = {},
): InspectedBundle {
	const maxTotal = limits.maxUncompressedBytes ?? BUNDLE_MAX_UNCOMPRESSED_BYTES;
	const tar = unzip(data, limits);
	const all = parseTar(tar, limits);
	const entries = all.filter((entry) => entry.path !== BUNDLE_MANIFEST_FILE);
	if (entries.length === 0) throw new BundleError("the bundle holds no files");
	let total = 0;
	for (const entry of all) total += entry.size;
	if (total > maxTotal)
		throw new BundleError("the files are more than a task can bring");
	return {
		entries: entries.map(({ path, size }) => ({ path, size })),
		uncompressedBytes: total,
		sha256: createHash("sha256").update(data).digest("hex"),
	};
}

/** Writes a bundle's files under `directory` (created if needed). Nothing is
 * written outside it: every path was checked, and each is checked again here. */
export async function extractBundle(
	data: Buffer,
	directory: string,
	limits: BundleLimits = {},
): Promise<BundleEntry[]> {
	const tar = unzip(data, limits);
	// The manifest says where files came from; it is not one of the files.
	const entries = parseTar(tar, limits).filter(
		(entry) => entry.path !== BUNDLE_MANIFEST_FILE,
	);
	const root = resolve(directory);
	await mkdir(root, { recursive: true, mode: 0o700 });
	for (const entry of entries) {
		const target = resolve(root, ...entry.path.split("/"));
		if (target !== root && !target.startsWith(root + sep))
			throw new BundleError(
				`"${entry.path}" would be written outside the folder`,
			);
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(
			target,
			tar.subarray(entry.offset, entry.offset + entry.size),
			{
				mode: 0o600,
			},
		);
		// Only whether it can run is kept; nobody else gets any access.
		await chmod(target, entry.mode & 0o111 ? 0o700 : 0o600);
	}
	return entries.map(({ path, size }) => ({ path, size }));
}

/** The manifest inside a bundle, when it has one that reads. Never throws on a
 * damaged or missing manifest: the files are still usable without it. */
export function readBundleManifest(
	data: Buffer,
	limits: BundleLimits = {},
): BundleManifest | undefined {
	try {
		const tar = unzip(data, limits);
		const entry = parseTar(tar, limits).find(
			(item) => item.path === BUNDLE_MANIFEST_FILE,
		);
		if (!entry) return undefined;
		const parsed = JSON.parse(
			tar.subarray(entry.offset, entry.offset + entry.size).toString("utf8"),
		) as Partial<BundleManifest>;
		if (parsed.version !== 1 || !Array.isArray(parsed.files)) return undefined;
		const files = parsed.files.filter(
			(file): file is { path: string; from: string } =>
				typeof file?.path === "string" && typeof file?.from === "string",
		);
		return {
			version: 1,
			...(typeof parsed.home === "string" ? { home: parsed.home } : {}),
			files,
		};
	} catch {
		return undefined;
	}
}

const NOTE_ROWS = 100;

/**
 * What a task is told about its files, added to its instructions: where they
 * are now, and for each one the path it had on the person's computer, because
 * the instructions may name a file by that path ("follow ~/signals/PROMPT.md").
 */
export function describeFilesNote(args: {
	manifest?: BundleManifest;
	/** The files' paths when there is no manifest. */
	paths?: readonly string[];
	/** Where the bundle was unpacked ("/workspace", "/workspace/attachments"). */
	root: string;
	/** A repository is also cloned (in /workspace), so these are extras. */
	withRepository?: boolean;
}): string {
	const root = args.root.replace(/\/+$/, "");
	const files =
		args.manifest?.files ??
		(args.paths ?? []).map((p) => ({ path: p, from: "" }));
	const lines: string[] = [];
	lines.push(
		args.withRepository
			? `Besides the repository, the person brought some files: copies, in ${root}/ (outside the repository, never committed). `
			: `Your files are copies of what the person chose, in ${root}/ (no branch or merge request). `,
	);
	const mapped = files.filter((file) => file.from);
	if (mapped.length > 0) {
		lines.push(
			"\nPath on the person's computer -> path here:\n",
			...mapped
				.slice(0, NOTE_ROWS)
				.map((file) => `${file.from} -> ${root}/${file.path}\n`),
		);
		if (mapped.length > NOTE_ROWS)
			lines.push(
				`...and ${mapped.length - NOTE_ROWS} more files, listed the same way in ${root}/.\n`,
			);
		if (args.manifest?.home)
			lines.push(
				`"~/" means the person's home folder, ${args.manifest.home}.\n`,
			);
		lines.push(
			"A path in the instructions that is on the person's computer refers to the same file at the path listed here.\n",
		);
	}
	// A skill the person chose to bring is read before the work starts.
	const skills = new Set<string>();
	for (const file of files) {
		const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file.path);
		if (match?.[1]) skills.add(match[1]);
	}
	for (const name of skills)
		lines.push(
			`The skill "${name}" is in ${root}/skills/${name}/: read its SKILL.md first and follow it.\n`,
		);
	return lines.join("").trim();
}

// ---------------------------------------------------------------- choosing files

export type BundleExclusion = {
	/** Path from the bundle's base, with forward slashes. */
	path: string;
	reason:
		| "secret"
		| "dependencies or build output"
		| "too large"
		| "link"
		| "unreadable"
		| "too many files";
};

export type BundlePlan = {
	/** The folder the paths are relative to. */
	base: string;
	files: Array<{ path: string; absolute: string; size: number; mode: number }>;
	totalBytes: number;
	left: BundleExclusion[];
	/** The plan was cut short: more than `BUNDLE_MAX_FILES` files. */
	truncated: boolean;
};

/** Folders that are dependencies, build output, caches or hold sign-ins. */
const SKIPPED_FOLDERS = new Set([
	".git",
	".hg",
	".svn",
	".hitchquill",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".tox",
	"dist",
	"build",
	"out",
	"target",
	".next",
	".nuxt",
	".turbo",
	".parcel-cache",
	".gradle",
	".cache",
	"coverage",
	"obj",
]);

/** Folders whose whole content is a credential store. */
const SECRET_FOLDERS = new Set([
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".azure",
	".databricks",
]);

const SECRET_FILE =
	/^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|tfstate|kdbx)|.*\.(?:token|tokens)|tokens?\.(?:json|txt|ya?ml)|.*(?:^|[._-])(?:password|passwd|apikey|api-key|api_key|secret|secrets|credentials?)(?:[._-].*)?\.(?:json|txt|ya?ml|env|ini|cfg|conf|toml))$/i;

/** Templates that look like secrets but hold none. */
const SECRET_TEMPLATE = /\.(?:example|sample|template|dist)$/i;

export function looksLikeSecretFile(name: string): boolean {
	return SECRET_FILE.test(name) && !SECRET_TEMPLATE.test(name);
}

export function folderIsSkipped(name: string): boolean {
	return SKIPPED_FOLDERS.has(name);
}

export type PlanOptions = BundleLimits & {
	/** What the paths are relative to; defaults to the common parent of the roots. */
	base?: string;
	/** Stops looking after this many entries (a home folder is enormous). */
	maxVisited?: number;
	/** Leave out dependency and build folders found inside what was chosen
	 * (default). A task's own outputs keep them: what it made is what it made. */
	skipBuildFolders?: boolean;
};

function commonParent(paths: readonly string[]): string {
	const parts = paths.map((path) => dirname(resolve(path)).split(sep));
	let common = parts[0] ?? [];
	for (const next of parts.slice(1)) {
		let at = 0;
		while (at < common.length && at < next.length && common[at] === next[at])
			at++;
		common = common.slice(0, at);
	}
	return common.join(sep) || sep;
}

/**
 * Walks the files and folders a person chose and says which would be sent and
 * which would stay behind and why. Reads only file information, never content:
 * the person sees this list before anything is read or uploaded.
 */
export async function planBundle(
	roots: readonly string[],
	options: PlanOptions = {},
): Promise<BundlePlan> {
	const maxFiles = options.maxFiles ?? BUNDLE_MAX_FILES;
	const maxFile = options.maxFileBytes ?? BUNDLE_MAX_FILE_BYTES;
	const maxVisited = options.maxVisited ?? 200_000;
	const absoluteRoots = roots.map((root) => resolve(root));
	// A chosen folder is named by itself ("notes/a.md"); chosen files sit
	// directly under their parent.
	const base = resolve(options.base ?? commonParent(absoluteRoots));
	const plan: BundlePlan = {
		base,
		files: [],
		totalBytes: 0,
		left: [],
		truncated: false,
	};
	const chosen = new Set<string>();
	let visited = 0;
	const rel = (absolute: string) =>
		relative(base, absolute).split(sep).join("/");
	const leave = (absolute: string, reason: BundleExclusion["reason"]) => {
		if (plan.left.length < 500) plan.left.push({ path: rel(absolute), reason });
	};
	const visit = async (absolute: string, explicit: boolean): Promise<void> => {
		if (plan.truncated) return;
		if (++visited > maxVisited) {
			plan.truncated = true;
			return;
		}
		let stats: Stats;
		try {
			stats = await lstat(absolute);
		} catch {
			leave(absolute, "unreadable");
			return;
		}
		const name = basename(absolute);
		if (stats.isSymbolicLink()) {
			leave(absolute, "link");
			return;
		}
		if (stats.isDirectory()) {
			// A folder the person chose by name is theirs to send, unless it holds
			// sign-ins; one found while walking is skipped when it is dependencies,
			// build output or a credential store.
			if (SECRET_FOLDERS.has(name)) {
				leave(absolute, "secret");
				return;
			}
			if (
				!explicit &&
				options.skipBuildFolders !== false &&
				SKIPPED_FOLDERS.has(name)
			) {
				leave(absolute, "dependencies or build output");
				return;
			}
			let names: string[];
			try {
				names = (await readdir(absolute)).sort();
			} catch {
				leave(absolute, "unreadable");
				return;
			}
			for (const child of names) await visit(join(absolute, child), false);
			return;
		}
		if (!stats.isFile()) {
			leave(absolute, "link");
			return;
		}
		if (looksLikeSecretFile(name)) {
			leave(absolute, "secret");
			return;
		}
		if (stats.size > maxFile) {
			leave(absolute, "too large");
			return;
		}
		const path = rel(absolute);
		if (path.startsWith("..") || chosen.has(path)) return;
		if (plan.files.length >= maxFiles) {
			leave(absolute, "too many files");
			plan.truncated = true;
			return;
		}
		chosen.add(path);
		plan.files.push({
			path,
			absolute,
			size: stats.size,
			mode: stats.mode & 0o777,
		});
		plan.totalBytes += stats.size;
	};
	for (const root of absoluteRoots) await visit(root, true);
	plan.files.sort((a, b) => (a.path < b.path ? -1 : 1));
	return plan;
}

/** Whether a plan fits what the server accepts, or the reason it does not. */
export function planProblem(
	plan: BundlePlan,
	limits: BundleLimits = {},
): string | undefined {
	const maxTotal = limits.maxUncompressedBytes ?? BUNDLE_MAX_UNCOMPRESSED_BYTES;
	if (plan.truncated)
		return `That is more than ${BUNDLE_MAX_FILES} files. Choose a smaller folder, or only the files the task needs.`;
	if (plan.files.length === 0)
		return "None of the chosen files can be sent. Choose the files or folders the task needs.";
	if (plan.totalBytes > maxTotal)
		return `That is ${formatBytes(plan.totalBytes)}; a task can bring up to ${formatBytes(maxTotal)}. Choose fewer files or a smaller folder.`;
	return undefined;
}

/** Reads the planned files and packs them. Only here is any content read. */
export async function bundleFromPlan(
	plan: BundlePlan,
	limits: BundleLimits = {},
): Promise<PackedBundle> {
	const files: BundleFile[] = [];
	for (const file of plan.files)
		files.push({
			path: file.path,
			data: await readFile(file.absolute),
			mode: file.mode,
		});
	// Where each file came from, so a path in the instructions can be mapped.
	const manifest: BundleManifest = {
		version: 1,
		home: homedir(),
		files: plan.files.map((file) => ({ path: file.path, from: file.absolute })),
	};
	files.push({
		path: BUNDLE_MANIFEST_FILE,
		data: Buffer.from(JSON.stringify(manifest), "utf8"),
		mode: 0o644,
	});
	const packed = packBundle(files, limits);
	return {
		...packed,
		entries: packed.entries.filter(
			(entry) => entry.path !== BUNDLE_MANIFEST_FILE,
		),
	};
}

/** Several plans as one: each part's paths go under its own prefix ("skills/x"),
 * so a skill's folder sits beside the files and cannot collide with them. */
export function mergePlans(
	parts: ReadonlyArray<{ plan: BundlePlan; prefix?: string }>,
): BundlePlan {
	const merged: BundlePlan = {
		base: parts[0]?.plan.base ?? "",
		files: [],
		totalBytes: 0,
		left: [],
		truncated: false,
	};
	const seen = new Set<string>();
	for (const { plan, prefix } of parts) {
		const at = (path: string) => (prefix ? `${prefix}/${path}` : path);
		for (const file of plan.files) {
			const path = at(file.path);
			if (seen.has(path)) continue;
			seen.add(path);
			merged.files.push({ ...file, path });
			merged.totalBytes += file.size;
		}
		for (const left of plan.left)
			merged.left.push({ ...left, path: at(left.path) });
		merged.truncated ||= plan.truncated;
	}
	merged.files.sort((a, b) => (a.path < b.path ? -1 : 1));
	return merged;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024)
		return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
