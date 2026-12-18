import { createHash, randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import type pg from "pg";
import type { ArtifactBlobStore } from "./artifact-blob-store.js";
import { StoreError } from "./usage-store.js";

export const ARTIFACT_MAX_VERSION_BYTES = 256 * 1024 * 1024;
export const ARTIFACT_MAX_FILES = 255;
/** Files at least this large go to object storage when it is configured. */
export const ARTIFACT_BLOB_MIN_BYTES = 1024 * 1024;
/** Versions kept per artifact (the live one is always kept as well). */
export const ARTIFACT_KEEP_VERSIONS_DEFAULT = 10;

export function artifactKeepVersions(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const configured = Number(env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS);
	return Number.isInteger(configured) &&
		configured >= 1 &&
		env.HITCHQUILL_ARTIFACT_KEEP_VERSIONS !== undefined
		? configured
		: ARTIFACT_KEEP_VERSIONS_DEFAULT;
}
export const ARTIFACT_MAX_PATH_LENGTH = 512;

/**
 * Served content types are derived from the file extension, never from the
 * client's declaration, so a `.png` can never be served as HTML.
 */
const CONTENT_TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	htm: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	json: "application/json; charset=utf-8",
	map: "application/json; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	md: "text/markdown; charset=utf-8",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	pdf: "application/pdf",
	// Office and other documents people publish: served as downloads only.
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	ppt: "application/vnd.ms-powerpoint",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	doc: "application/msword",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	xls: "application/vnd.ms-excel",
	key: "application/vnd.apple.keynote",
	pages: "application/vnd.apple.pages",
	numbers: "application/vnd.apple.numbers",
	odp: "application/vnd.oasis.opendocument.presentation",
	odt: "application/vnd.oasis.opendocument.text",
	ods: "application/vnd.oasis.opendocument.spreadsheet",
	rtf: "application/rtf",
	csv: "text/csv; charset=utf-8",
	tsv: "text/tab-separated-values; charset=utf-8",
	xml: "application/xml",
	yaml: "application/yaml",
	yml: "application/yaml",
	zip: "application/zip",
	mp4: "video/mp4",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	eml: "message/rfc822",
	ics: "text/calendar; charset=utf-8",
	psd: "image/vnd.adobe.photoshop",
	fig: "application/octet-stream",
};

/**
 * Anything a person might publish is accepted and kept; what the browser may
 * RUN is a short list. Programs and installers are refused outright: a download
 * link on the company's own host must not distribute them.
 */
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

/** Types the browser may show inline (inside the sandbox); the rest download. */
const INLINE_EXTENSIONS = new Set([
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
]);

export function extensionOf(path: string): string {
	const name = path.split("/").pop() ?? "";
	return name.includes(".") ? (name.split(".").pop() ?? "").toLowerCase() : "";
}

/** False for anything that must be saved rather than shown (everything but the inline list). */
export function servesInline(path: string): boolean {
	return INLINE_EXTENSIONS.has(extensionOf(path));
}

export type ArtifactVisibility = "private" | "org";

export type ArtifactRecord = {
	id: string;
	tenantId: string;
	ownerId: string;
	ownerName?: string;
	title: string;
	description?: string;
	visibility: ArtifactVisibility;
	/** The live version: what everyone opens. The owner can move it back. */
	currentVersion: number;
	/** The highest version number issued; the next publish is this plus one. */
	latestVersion: number;
	/** The owner's own folder for it, such as "Campaigns/Q4". Never shown to others. */
	folder?: string;
	createdAt: string;
	updatedAt: string;
};

export type ArtifactFileInput = {
	path: string;
	contentType: string;
	content: Buffer;
	sha256: string;
};

export type ArtifactBundle = {
	entryPath: string;
	files: ArtifactFileInput[];
	sizeBytes: number;
	sha256: string;
};

export type ArtifactVersionRecord = {
	artifactId: string;
	version: number;
	entryPath: string;
	sha256: string;
	sizeBytes: number;
	fileCount: number;
	createdBy: string;
	createdAt: string;
};

export type ArtifactFileRecord = {
	path: string;
	contentType: string;
	sha256: string;
	sizeBytes: number;
	content: Buffer;
};

/** A file opened for serving; `body` holds bytes `start..end` inclusive. */
export type ArtifactFileStream = Omit<ArtifactFileRecord, "content"> & {
	start: number;
	end: number;
	body: Buffer | Readable;
};

/**
 * Parses one `Range: bytes=` spec against a file of `size` bytes. Returns
 * undefined when there is no usable range (serve the whole file), or "invalid"
 * when it lies outside the file (416). Multiple ranges are served whole.
 */
export function parseByteRange(
	header: string | undefined,
	size: number,
): { start: number; end: number } | "invalid" | undefined {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
	if (!match) return undefined;
	const [, first = "", last = ""] = match;
	if (first === "" && last === "") return undefined;
	let start: number;
	let end: number;
	if (first === "") {
		const suffix = Number(last);
		if (suffix === 0) return "invalid";
		start = Math.max(size - suffix, 0);
		end = size - 1;
	} else {
		start = Number(first);
		end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
	}
	if (start >= size || start > end) return "invalid";
	return { start, end };
}

export type ArtifactPage = {
	items: ArtifactRecord[];
	nextCursor?: string;
};

export interface ArtifactRepository {
	create(input: {
		tenantId: string;
		ownerId: string;
		ownerName?: string;
		title: string;
		description?: string;
		visibility: ArtifactVisibility;
		bundle: ArtifactBundle;
	}): Promise<{ artifact: ArtifactRecord; version: ArtifactVersionRecord }>;
	publish(input: {
		tenantId: string;
		id: string;
		actorId: string;
		title?: string;
		description?: string;
		visibility?: ArtifactVisibility;
		expectedVersion?: number;
		bundle: ArtifactBundle;
	}): Promise<{
		artifact: ArtifactRecord;
		version: ArtifactVersionRecord;
		/** True when the files matched the live version, so no version was made. */
		unchanged?: boolean;
	}>;
	/** Kept versions of an artifact, newest first. */
	listVersions(id: string): Promise<ArtifactVersionRecord[]>;
	/** Makes an older (or newer) kept version the live one. Owner only. */
	setLiveVersion(
		tenantId: string,
		id: string,
		ownerId: string,
		version: number,
	): Promise<
		{ artifact: ArtifactRecord; version: ArtifactVersionRecord } | undefined
	>;
	get(id: string): Promise<ArtifactRecord | undefined>;
	getVersion(
		id: string,
		version: number,
	): Promise<ArtifactVersionRecord | undefined>;
	getFile(
		id: string,
		version: number,
		path: string,
	): Promise<ArtifactFileRecord | undefined>;
	/** A file's metadata, without reading its body. */
	statFile(
		id: string,
		version: number,
		path: string,
	): Promise<Omit<ArtifactFileRecord, "content"> | undefined>;
	/** Opens a file for serving, optionally only bytes `range.start..end`. */
	openFile(
		id: string,
		version: number,
		path: string,
		range?: { start: number; end: number },
	): Promise<ArtifactFileStream | undefined>;
	listByOwner(
		tenantId: string,
		ownerId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage>;
	/**
	 * Bytes of the live version of each of the owner's artifacts (deleted ones
	 * do not count), optionally leaving one artifact out because a publish is
	 * about to replace its live version.
	 */
	storageUsedBy(
		tenantId: string,
		ownerId: string,
		excludeArtifactId?: string,
	): Promise<number>;
	/** Everything in the tenant that was published for the organization. */
	listPublic(
		tenantId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage>;
	listFolders(tenantId: string, ownerId: string): Promise<string[]>;
	/** Creates the folder and every folder above it. Idempotent. */
	createFolder(tenantId: string, ownerId: string, path: string): Promise<void>;
	deleteFolder(
		tenantId: string,
		ownerId: string,
		path: string,
	): Promise<"deleted" | "missing" | "not-empty">;
	/** Files an artifact in one of the owner's folders (null = no folder). */
	setFolder(
		tenantId: string,
		id: string,
		ownerId: string,
		folder: string | null,
	): Promise<ArtifactRecord | undefined>;
	/** Changes who can open an artifact, without a new version. Owner only. */
	setVisibility(
		tenantId: string,
		id: string,
		ownerId: string,
		visibility: ArtifactVisibility,
	): Promise<ArtifactRecord | undefined>;
	delete(id: string): Promise<boolean>;
}

const FOLDER_NAME_MAX = 60;
const FOLDER_DEPTH_MAX = 4;
export const FOLDERS_PER_OWNER_MAX = 200;

/** Trims and validates a folder path ("A/B"); throws a 400 for anything odd. */
export function normalizeFolderPath(input: string): string {
	const names = input
		.split("/")
		.map((name) => name.replace(/\s+/g, " ").trim());
	if (
		names.length === 0 ||
		names.length > FOLDER_DEPTH_MAX ||
		names.some(
			(name) =>
				name.length === 0 ||
				name.length > FOLDER_NAME_MAX ||
				name === "." ||
				name === ".." ||
				// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters
				/[\u0000-\u001f\\]/.test(name),
		)
	)
		throw new StoreError(
			400,
			`folder names are 1-${FOLDER_NAME_MAX} characters, at most ${FOLDER_DEPTH_MAX} levels deep`,
		);
	return names.join("/");
}

/** "A/B/C" -> ["A", "A/B", "A/B/C"]. */
function folderChain(path: string): string[] {
	const names = path.split("/");
	return names.map((_, index) => names.slice(0, index + 1).join("/"));
}

const inFolder = (folder: string | undefined, path: string) =>
	folder !== undefined && (folder === path || folder.startsWith(`${path}/`));

export function newArtifactId(): string {
	return randomBytes(9).toString("base64url");
}

export function contentTypeForPath(path: string): string | undefined {
	const extension = extensionOf(path);
	if (BLOCKED_EXTENSIONS.has(extension)) return undefined;
	return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

export function assertArtifactPath(path: string): void {
	if (
		path.length === 0 ||
		path.length > ARTIFACT_MAX_PATH_LENGTH ||
		!/^[A-Za-z0-9._~@+-]+(?:\/[A-Za-z0-9._~@+-]+)*$/.test(path) ||
		path.split("/").some((segment) => segment === "." || segment === "..")
	)
		throw new StoreError(400, `invalid artifact file path: ${path}`);
}

/**
 * Validates and normalises a publish payload. Limits: 256 MiB decoded per
 * version, 255 files including the entry document, allow-listed extensions.
 */
export function prepareArtifactBundle(input: {
	entryPath?: string;
	html: string;
	files?: Record<string, { contentType?: string; base64: string }>;
}): ArtifactBundle {
	const entryPath = input.entryPath ?? "index.html";
	assertArtifactPath(entryPath);
	if (!/\.html?$/i.test(entryPath))
		throw new StoreError(400, "artifact entry must be an .html file");
	const entries: Array<[string, Buffer, string | undefined]> = [
		[entryPath, Buffer.from(input.html, "utf8"), undefined],
	];
	for (const [path, file] of Object.entries(input.files ?? {})) {
		if (path === entryPath)
			throw new StoreError(400, "supporting files must not replace the entry");
		if (!/^[A-Za-z0-9+/]*={0,2}$/.test(file.base64))
			throw new StoreError(400, `invalid base64 content for ${path}`);
		entries.push([path, Buffer.from(file.base64, "base64"), file.contentType]);
	}
	if (entries.length > ARTIFACT_MAX_FILES)
		throw new StoreError(
			413,
			`artifact versions are limited to ${ARTIFACT_MAX_FILES} files`,
		);
	let sizeBytes = 0;
	const files: ArtifactFileInput[] = [];
	for (const [path, content, declared] of entries) {
		assertArtifactPath(path);
		const contentType = contentTypeForPath(path);
		if (!contentType)
			throw new StoreError(415, `unsupported artifact file type: ${path}`);
		if (
			declared &&
			declared.split(";")[0]?.trim().toLowerCase() !== contentType.split(";")[0]
		)
			throw new StoreError(
				415,
				`declared content type ${declared} does not match ${path}`,
			);
		sizeBytes += content.byteLength;
		if (sizeBytes > ARTIFACT_MAX_VERSION_BYTES)
			throw new StoreError(413, "artifact version exceeds 256 MiB");
		files.push({
			path,
			contentType,
			content,
			sha256: createHash("sha256").update(content).digest("hex"),
		});
	}
	files.sort((left, right) => left.path.localeCompare(right.path));
	const manifest = createHash("sha256");
	for (const file of files) manifest.update(`${file.path}\0${file.sha256}\n`);
	return { entryPath, files, sizeBytes, sha256: manifest.digest("hex") };
}

function encodeCursor(record: { updatedAt: string; id: string }): string {
	return Buffer.from(
		JSON.stringify({ u: record.updatedAt, i: record.id }),
	).toString("base64url");
}

function decodeCursor(cursor?: string): { u: string; i: string } | undefined {
	if (!cursor) return undefined;
	try {
		const value = JSON.parse(
			Buffer.from(cursor, "base64url").toString("utf8"),
		) as { u?: unknown; i?: unknown };
		if (typeof value.u === "string" && typeof value.i === "string")
			return { u: value.u, i: value.i };
	} catch {}
	throw new StoreError(400, "invalid artifact cursor");
}

type StoredArtifact = ArtifactRecord & { deletedAt?: string };

export class InMemoryArtifactRepository implements ArtifactRepository {
	private readonly artifacts = new Map<string, StoredArtifact>();
	private readonly versions = new Map<string, ArtifactVersionRecord>();
	private readonly files = new Map<string, ArtifactFileRecord>();

	constructor(private readonly now: () => Date = () => new Date()) {}

	async create(input: Parameters<ArtifactRepository["create"]>[0]) {
		const timestamp = this.now().toISOString();
		const artifact: StoredArtifact = {
			id: newArtifactId(),
			tenantId: input.tenantId,
			ownerId: input.ownerId,
			...(input.ownerName ? { ownerName: input.ownerName } : {}),
			title: input.title,
			...(input.description ? { description: input.description } : {}),
			visibility: input.visibility,
			currentVersion: 1,
			latestVersion: 1,
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		this.artifacts.set(artifact.id, artifact);
		const version = this.storeVersion(
			artifact.id,
			1,
			input.ownerId,
			input.bundle,
			timestamp,
		);
		return { artifact: { ...artifact }, version };
	}

	async publish(input: Parameters<ArtifactRepository["publish"]>[0]) {
		const artifact = this.artifacts.get(input.id);
		if (!artifact || artifact.deletedAt || artifact.tenantId !== input.tenantId)
			throw new StoreError(404, "artifact not found");
		if (
			input.expectedVersion !== undefined &&
			input.expectedVersion !== artifact.currentVersion
		)
			throw new StoreError(409, "artifact version conflict");
		const timestamp = this.now().toISOString();
		const live = this.versions.get(
			`${artifact.id}\0${artifact.currentVersion}`,
		);
		const unchanged =
			live !== undefined &&
			live.sha256 === input.bundle.sha256 &&
			live.entryPath === input.bundle.entryPath;
		const metadataChanged =
			input.title !== undefined ||
			input.description !== undefined ||
			input.visibility !== undefined;
		let version = live as ArtifactVersionRecord;
		if (!unchanged) {
			const next =
				Math.max(artifact.latestVersion, artifact.currentVersion) + 1;
			version = this.storeVersion(
				artifact.id,
				next,
				input.actorId,
				input.bundle,
				timestamp,
			);
			artifact.currentVersion = next;
			artifact.latestVersion = next;
		}
		if (!unchanged || metadataChanged) artifact.updatedAt = timestamp;
		if (input.title) artifact.title = input.title;
		if (input.description !== undefined)
			artifact.description = input.description || undefined;
		if (input.visibility) artifact.visibility = input.visibility;
		this.prune(artifact);
		const { deletedAt: _deleted, ...record } = artifact;
		return { artifact: record, version, ...(unchanged ? { unchanged } : {}) };
	}

	/** Drops all but the newest N versions; the live one is never dropped. */
	private prune(artifact: StoredArtifact) {
		const numbers = [...this.versions.keys()]
			.filter((key) => key.startsWith(`${artifact.id}\0`))
			.map((key) => Number(key.split("\0")[1]))
			.sort((left, right) => right - left);
		for (const number of numbers.slice(artifactKeepVersions())) {
			if (number === artifact.currentVersion) continue;
			this.versions.delete(`${artifact.id}\0${number}`);
			for (const key of this.files.keys())
				if (key.startsWith(`${artifact.id}\0${number}\0`))
					this.files.delete(key);
		}
	}

	async listVersions(id: string) {
		return [...this.versions.values()]
			.filter((version) => version.artifactId === id)
			.sort((left, right) => right.version - left.version);
	}

	async setLiveVersion(
		tenantId: string,
		id: string,
		ownerId: string,
		versionNumber: number,
	) {
		const artifact = this.artifacts.get(id);
		if (
			!artifact ||
			artifact.deletedAt ||
			artifact.tenantId !== tenantId ||
			artifact.ownerId !== ownerId
		)
			return undefined;
		const version = this.versions.get(`${id}\0${versionNumber}`);
		if (!version) throw new StoreError(404, "that version no longer exists");
		artifact.currentVersion = versionNumber;
		artifact.updatedAt = this.now().toISOString();
		const { deletedAt: _deleted, ...record } = artifact;
		return { artifact: record, version };
	}

	async get(id: string) {
		const artifact = this.artifacts.get(id);
		if (!artifact || artifact.deletedAt) return undefined;
		const { deletedAt: _deleted, ...record } = artifact;
		return record;
	}

	async getVersion(id: string, version: number) {
		return this.versions.get(`${id}\0${version}`);
	}

	async getFile(id: string, version: number, path: string) {
		if (!(await this.get(id))) return undefined;
		return this.files.get(`${id}\0${version}\0${path}`);
	}

	async statFile(id: string, version: number, path: string) {
		const file = await this.getFile(id, version, path);
		if (!file) return undefined;
		const { content: _content, ...meta } = file;
		return meta;
	}

	async openFile(
		id: string,
		version: number,
		path: string,
		range?: { start: number; end: number },
	) {
		const file = await this.getFile(id, version, path);
		if (!file) return undefined;
		const { content, ...meta } = file;
		const start = range?.start ?? 0;
		const end = range?.end ?? content.byteLength - 1;
		return { ...meta, start, end, body: content.subarray(start, end + 1) };
	}

	async storageUsedBy(
		tenantId: string,
		ownerId: string,
		excludeArtifactId?: string,
	): Promise<number> {
		let total = 0;
		for (const artifact of this.artifacts.values()) {
			if (
				artifact.deletedAt ||
				artifact.tenantId !== tenantId ||
				artifact.ownerId !== ownerId ||
				artifact.id === excludeArtifactId
			)
				continue;
			total +=
				this.versions.get(`${artifact.id}\0${artifact.currentVersion}`)
					?.sizeBytes ?? 0;
		}
		return total;
	}

	async listByOwner(
		tenantId: string,
		ownerId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage> {
		const after = decodeCursor(page.cursor);
		const sorted = [...this.artifacts.values()]
			.filter(
				(artifact) =>
					!artifact.deletedAt &&
					artifact.tenantId === tenantId &&
					artifact.ownerId === ownerId,
			)
			.sort(
				(left, right) =>
					right.updatedAt.localeCompare(left.updatedAt) ||
					right.id.localeCompare(left.id),
			)
			.filter(
				(artifact) =>
					!after ||
					artifact.updatedAt < after.u ||
					(artifact.updatedAt === after.u && artifact.id < after.i),
			);
		const items = sorted
			.slice(0, page.limit)
			.map(({ deletedAt: _deleted, ...record }) => record);
		const last = items.at(-1);
		return {
			items,
			...(sorted.length > page.limit && last
				? { nextCursor: encodeCursor(last) }
				: {}),
		};
	}

	async listPublic(
		tenantId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage> {
		const after = decodeCursor(page.cursor);
		const sorted = [...this.artifacts.values()]
			.filter(
				(artifact) =>
					!artifact.deletedAt &&
					artifact.tenantId === tenantId &&
					artifact.visibility === "org",
			)
			.sort(
				(left, right) =>
					right.updatedAt.localeCompare(left.updatedAt) ||
					right.id.localeCompare(left.id),
			)
			.filter(
				(artifact) =>
					!after ||
					artifact.updatedAt < after.u ||
					(artifact.updatedAt === after.u && artifact.id < after.i),
			);
		const items = sorted
			.slice(0, page.limit)
			.map(({ deletedAt: _deleted, ...record }) => record);
		const last = items.at(-1);
		return {
			items,
			...(sorted.length > page.limit && last
				? { nextCursor: encodeCursor(last) }
				: {}),
		};
	}

	private readonly folders = new Map<string, Set<string>>();

	private folderSet(tenantId: string, ownerId: string): Set<string> {
		const key = `${tenantId}\0${ownerId}`;
		const existing = this.folders.get(key);
		if (existing) return existing;
		const created = new Set<string>();
		this.folders.set(key, created);
		return created;
	}

	async listFolders(tenantId: string, ownerId: string) {
		return [...this.folderSet(tenantId, ownerId)].sort();
	}

	async createFolder(tenantId: string, ownerId: string, path: string) {
		const set = this.folderSet(tenantId, ownerId);
		const chain = folderChain(path);
		if (
			set.size + chain.filter((entry) => !set.has(entry)).length >
			FOLDERS_PER_OWNER_MAX
		)
			throw new StoreError(409, "too many folders");
		for (const entry of chain) set.add(entry);
	}

	async deleteFolder(tenantId: string, ownerId: string, path: string) {
		const set = this.folderSet(tenantId, ownerId);
		if (!set.has(path)) return "missing" as const;
		const busy =
			[...set].some(
				(other) => other !== path && other.startsWith(`${path}/`),
			) ||
			[...this.artifacts.values()].some(
				(artifact) =>
					!artifact.deletedAt &&
					artifact.tenantId === tenantId &&
					artifact.ownerId === ownerId &&
					inFolder(artifact.folder, path),
			);
		if (busy) return "not-empty" as const;
		set.delete(path);
		return "deleted" as const;
	}

	async setFolder(
		tenantId: string,
		id: string,
		ownerId: string,
		folder: string | null,
	) {
		const artifact = this.artifacts.get(id);
		if (
			!artifact ||
			artifact.deletedAt ||
			artifact.tenantId !== tenantId ||
			artifact.ownerId !== ownerId
		)
			return undefined;
		if (folder !== null && !this.folderSet(tenantId, ownerId).has(folder))
			throw new StoreError(400, "that folder does not exist");
		if (folder === null) delete artifact.folder;
		else artifact.folder = folder;
		const { deletedAt: _deleted, ...record } = artifact;
		return record;
	}

	async setVisibility(
		tenantId: string,
		id: string,
		ownerId: string,
		visibility: ArtifactVisibility,
	) {
		const artifact = this.artifacts.get(id);
		if (
			!artifact ||
			artifact.deletedAt ||
			artifact.tenantId !== tenantId ||
			artifact.ownerId !== ownerId
		)
			return undefined;
		artifact.visibility = visibility;
		const { deletedAt: _deleted, ...record } = artifact;
		return record;
	}

	async delete(id: string) {
		const artifact = this.artifacts.get(id);
		if (!artifact || artifact.deletedAt) return false;
		artifact.deletedAt = this.now().toISOString();
		for (const key of this.files.keys())
			if (key.startsWith(`${id}\0`)) this.files.delete(key);
		return true;
	}

	private storeVersion(
		artifactId: string,
		version: number,
		actorId: string,
		bundle: ArtifactBundle,
		createdAt: string,
	): ArtifactVersionRecord {
		const record: ArtifactVersionRecord = {
			artifactId,
			version,
			entryPath: bundle.entryPath,
			sha256: bundle.sha256,
			sizeBytes: bundle.sizeBytes,
			fileCount: bundle.files.length,
			createdBy: actorId,
			createdAt,
		};
		this.versions.set(`${artifactId}\0${version}`, record);
		for (const file of bundle.files)
			this.files.set(`${artifactId}\0${version}\0${file.path}`, {
				path: file.path,
				contentType: file.contentType,
				sha256: file.sha256,
				sizeBytes: file.content.byteLength,
				content: file.content,
			});
		return record;
	}
}

type ArtifactRow = {
	id: string;
	tenant_id: string;
	owner_id: string;
	owner_name: string | null;
	title: string;
	description: string | null;
	visibility: ArtifactVisibility;
	current_version: number;
	latest_version: number;
	folder: string | null;
	created_at: Date;
	updated_at: Date;
};

type VersionRow = {
	artifact_id: string;
	version: number;
	entry_path: string;
	sha256: string;
	size_bytes: number;
	file_count: number;
	created_by: string;
	created_at: Date;
};

const ARTIFACT_COLUMNS =
	"id,tenant_id,owner_id,owner_name,title,description,visibility,current_version,latest_version,folder,created_at,updated_at";

export class PostgresArtifactRepository implements ArtifactRepository {
	constructor(
		private readonly pool: pg.Pool,
		private readonly blobs?: ArtifactBlobStore,
	) {}

	async create(input: Parameters<ArtifactRepository["create"]>[0]) {
		return this.withBlobs(input.bundle, new Map(), (keys) =>
			this.createRow(input, keys),
		);
	}

	private async createRow(
		input: Parameters<ArtifactRepository["create"]>[0],
		keys: Map<string, string>,
	) {
		return this.transaction(async (client) => {
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[input.tenantId],
			);
			const id = newArtifactId();
			const artifact = (
				await client.query<ArtifactRow>(
					`INSERT INTO artifacts
					 (id,tenant_id,owner_id,owner_name,title,description,visibility,current_version,
					  latest_version,created_at,updated_at)
					 VALUES($1,$2,$3,$4,$5,$6,$7,1,1,
					  date_trunc('milliseconds',now()),date_trunc('milliseconds',now()))
					 RETURNING ${ARTIFACT_COLUMNS}`,
					[
						id,
						input.tenantId,
						input.ownerId,
						input.ownerName ?? null,
						input.title,
						input.description ?? null,
						input.visibility,
					],
				)
			).rows[0] as ArtifactRow;
			const version = await this.insertVersion(
				client,
				id,
				1,
				input.ownerId,
				input.bundle,
				keys,
			);
			return { artifact: artifactFromRow(artifact), version };
		});
	}

	async publish(input: Parameters<ArtifactRepository["publish"]>[0]) {
		const reusable = await this.reusableBlobs(input.id);
		const outcome = await this.withBlobs(
			input.bundle,
			reusable,
			(keys, fresh) => this.publishRow(input, keys, fresh),
			(result) => !result.unchanged,
		);
		// After the commit: a failed delete leaves an orphan, never a dangling row.
		if (this.blobs && outcome.orphans.length)
			await this.blobs.deleteMany(outcome.orphans).catch(() => undefined);
		const { orphans: _orphans, ...result } = outcome;
		return result;
	}

	/** Large bodies this artifact already has, by content hash, to be shared. */
	private async reusableBlobs(artifactId: string) {
		const reusable = new Map<string, string>();
		if (!this.blobs) return reusable;
		const rows = (
			await this.pool.query<{ sha256: string; blob_key: string }>(
				`SELECT DISTINCT sha256,blob_key FROM artifact_files
				  WHERE artifact_id=$1 AND blob_key IS NOT NULL`,
				[artifactId],
			)
		).rows;
		for (const row of rows) reusable.set(row.sha256, row.blob_key);
		return reusable;
	}

	/**
	 * Large file bodies go to object storage first, then the rows that point at
	 * them commit. A body the artifact already stores (same hash) is shared, not
	 * uploaded again. If the commit fails, only the new uploads are removed.
	 */
	private async withBlobs<T>(
		bundle: ArtifactBundle,
		reusable: Map<string, string>,
		work: (keys: Map<string, string>, fresh: Set<string>) => Promise<T>,
		keepsUploads: (result: T) => boolean = () => true,
	): Promise<T> {
		const keys = new Map<string, string>();
		const fresh = new Set<string>();
		if (this.blobs) {
			for (const file of bundle.files) {
				if (file.content.byteLength < ARTIFACT_BLOB_MIN_BYTES) continue;
				const shared = reusable.get(file.sha256);
				if (shared) keys.set(file.path, shared);
				else {
					const key = `artifacts/${randomBytes(16).toString("hex")}`;
					keys.set(file.path, key);
					fresh.add(key);
				}
			}
		}
		const store = this.blobs;
		const discard = async () => {
			if (store && fresh.size)
				await store.deleteMany([...fresh]).catch(() => undefined);
		};
		try {
			if (store)
				for (const file of bundle.files) {
					const key = keys.get(file.path);
					if (key && fresh.has(key))
						await store.put(key, file.content, file.contentType);
				}
			const result = await work(keys, fresh);
			if (!keepsUploads(result)) await discard();
			return result;
		} catch (error) {
			await discard();
			throw error;
		}
	}

	private async publishRow(
		input: Parameters<ArtifactRepository["publish"]>[0],
		keys: Map<string, string>,
		fresh: Set<string>,
	) {
		return this.transaction(async (client) => {
			const current = (
				await client.query<ArtifactRow>(
					`SELECT ${ARTIFACT_COLUMNS} FROM artifacts
					  WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`,
					[input.id, input.tenantId],
				)
			).rows[0];
			if (!current) throw new StoreError(404, "artifact not found");
			if (
				input.expectedVersion !== undefined &&
				input.expectedVersion !== current.current_version
			)
				throw new StoreError(409, "artifact version conflict");
			const metadata = [
				input.title ?? null,
				input.description !== undefined,
				input.description ?? null,
				input.visibility ?? null,
			];
			const live = (
				await client.query<VersionRow>(
					`SELECT artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by,created_at
					   FROM artifact_versions WHERE artifact_id=$1 AND version=$2`,
					[input.id, current.current_version],
				)
			).rows[0];
			// The same files as the live version: nothing new to keep.
			if (
				live &&
				live.sha256 === input.bundle.sha256 &&
				live.entry_path === input.bundle.entryPath
			) {
				const touched = metadata[0] !== null || metadata[1] || metadata[3];
				const artifact = touched
					? ((
							await client.query<ArtifactRow>(
								`UPDATE artifacts
								    SET updated_at=date_trunc('milliseconds',now()),
								        title=COALESCE($2,title),
								        description=CASE WHEN $3::boolean THEN NULLIF($4,'') ELSE description END,
								        visibility=COALESCE($5,visibility)
								  WHERE id=$1
								  RETURNING ${ARTIFACT_COLUMNS}`,
								[input.id, ...metadata],
							)
						).rows[0] as ArtifactRow)
					: current;
				return {
					artifact: artifactFromRow(artifact),
					version: versionFromRow(live),
					unchanged: true as const,
					orphans: [] as string[],
				};
			}
			// A shared body must still be there: a publish that ran just before
			// this one may have pruned the version it belonged to.
			const shared = [...keys.values()].filter((key) => !fresh.has(key));
			if (shared.length) {
				const present = await client.query(
					`SELECT DISTINCT blob_key FROM artifact_files
					  WHERE artifact_id=$1 AND blob_key = ANY($2::text[])`,
					[input.id, shared],
				);
				if (present.rowCount !== new Set(shared).size)
					throw new StoreError(
						409,
						"artifact changed while publishing; try again",
					);
			}
			const next =
				Math.max(current.latest_version, current.current_version) + 1;
			const version = await this.insertVersion(
				client,
				input.id,
				next,
				input.actorId,
				input.bundle,
				keys,
			);
			const artifact = (
				await client.query<ArtifactRow>(
					`UPDATE artifacts
					    SET current_version=$2, latest_version=$2,
					        updated_at=date_trunc('milliseconds',now()),
					        title=COALESCE($3,title),
					        description=CASE WHEN $4::boolean THEN NULLIF($5,'') ELSE description END,
					        visibility=COALESCE($6,visibility)
					  WHERE id=$1
					  RETURNING ${ARTIFACT_COLUMNS}`,
					[
						input.id,
						next,
						input.title ?? null,
						input.description !== undefined,
						input.description ?? null,
						input.visibility ?? null,
					],
				)
			).rows[0] as ArtifactRow;
			const orphans = await this.pruneVersions(client, input.id, next);
			return { artifact: artifactFromRow(artifact), version, orphans };
		});
	}

	/**
	 * Drops all but the newest N versions (the live one is always kept) and
	 * returns the object-storage keys nothing refers to any more.
	 */
	private async pruneVersions(
		client: pg.PoolClient,
		artifactId: string,
		live: number,
	): Promise<string[]> {
		const old = (
			await client.query<{ version: number }>(
				`SELECT version FROM artifact_versions
				  WHERE artifact_id=$1 ORDER BY version DESC OFFSET $2`,
				[artifactId, artifactKeepVersions()],
			)
		).rows
			.map((row) => row.version)
			.filter((version) => version !== live);
		if (old.length === 0) return [];
		const removed = await client.query<{ blob_key: string | null }>(
			`DELETE FROM artifact_files
			  WHERE artifact_id=$1 AND version = ANY($2::int[]) RETURNING blob_key`,
			[artifactId, old],
		);
		await client.query(
			"DELETE FROM artifact_versions WHERE artifact_id=$1 AND version = ANY($2::int[])",
			[artifactId, old],
		);
		const keys = [
			...new Set(
				removed.rows.flatMap((row) => (row.blob_key ? [row.blob_key] : [])),
			),
		];
		if (keys.length === 0) return [];
		const kept = new Set(
			(
				await client.query<{ blob_key: string }>(
					`SELECT DISTINCT blob_key FROM artifact_files
					  WHERE artifact_id=$1 AND blob_key = ANY($2::text[])`,
					[artifactId, keys],
				)
			).rows.map((row) => row.blob_key),
		);
		return keys.filter((key) => !kept.has(key));
	}

	async listVersions(id: string) {
		const rows = (
			await this.pool.query<VersionRow>(
				`SELECT artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by,created_at
				   FROM artifact_versions WHERE artifact_id=$1 ORDER BY version DESC`,
				[id],
			)
		).rows;
		return rows.map(versionFromRow);
	}

	async setLiveVersion(
		tenantId: string,
		id: string,
		ownerId: string,
		versionNumber: number,
	) {
		return this.transaction(async (client) => {
			const current = (
				await client.query<ArtifactRow>(
					`SELECT ${ARTIFACT_COLUMNS} FROM artifacts
					  WHERE id=$1 AND tenant_id=$2 AND owner_id=$3 AND deleted_at IS NULL FOR UPDATE`,
					[id, tenantId, ownerId],
				)
			).rows[0];
			if (!current) return undefined;
			const row = (
				await client.query<VersionRow>(
					`SELECT artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by,created_at
					   FROM artifact_versions WHERE artifact_id=$1 AND version=$2`,
					[id, versionNumber],
				)
			).rows[0];
			if (!row) throw new StoreError(404, "that version no longer exists");
			const artifact = (
				await client.query<ArtifactRow>(
					`UPDATE artifacts SET current_version=$2,
					        updated_at=date_trunc('milliseconds',now())
					  WHERE id=$1 RETURNING ${ARTIFACT_COLUMNS}`,
					[id, versionNumber],
				)
			).rows[0] as ArtifactRow;
			return {
				artifact: artifactFromRow(artifact),
				version: versionFromRow(row),
			};
		});
	}

	async get(id: string) {
		const row = (
			await this.pool.query<ArtifactRow>(
				`SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id=$1 AND deleted_at IS NULL`,
				[id],
			)
		).rows[0];
		return row ? artifactFromRow(row) : undefined;
	}

	async getVersion(id: string, version: number) {
		const row = (
			await this.pool.query<VersionRow>(
				`SELECT artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by,created_at
				   FROM artifact_versions WHERE artifact_id=$1 AND version=$2`,
				[id, version],
			)
		).rows[0];
		return row ? versionFromRow(row) : undefined;
	}

	async getFile(id: string, version: number, path: string) {
		const row = (
			await this.pool.query<{
				path: string;
				content_type: string;
				sha256: string;
				size_bytes: number;
				content: Buffer | null;
				blob_key: string | null;
			}>(
				`SELECT f.path,f.content_type,f.sha256,f.size_bytes,f.content,f.blob_key
				   FROM artifact_files f JOIN artifacts a ON a.id=f.artifact_id
				  WHERE f.artifact_id=$1 AND f.version=$2 AND f.path=$3 AND a.deleted_at IS NULL`,
				[id, version, path],
			)
		).rows[0];
		if (!row) return undefined;
		let content = row.content;
		if (!content && row.blob_key) {
			if (!this.blobs)
				throw new StoreError(
					503,
					"artifact content is in object storage, which is not configured",
				);
			content = (await this.blobs.get(row.blob_key)) ?? null;
		}
		if (!content) throw new StoreError(404, "artifact content not found");
		return {
			path: row.path,
			contentType: row.content_type,
			sha256: row.sha256,
			sizeBytes: row.size_bytes,
			content,
		};
	}

	async statFile(id: string, version: number, path: string) {
		const row = (
			await this.pool.query<{
				path: string;
				content_type: string;
				sha256: string;
				size_bytes: number;
			}>(
				`SELECT f.path,f.content_type,f.sha256,f.size_bytes
				   FROM artifact_files f JOIN artifacts a ON a.id=f.artifact_id
				  WHERE f.artifact_id=$1 AND f.version=$2 AND f.path=$3 AND a.deleted_at IS NULL`,
				[id, version, path],
			)
		).rows[0];
		return row
			? {
					path: row.path,
					contentType: row.content_type,
					sha256: row.sha256,
					sizeBytes: row.size_bytes,
				}
			: undefined;
	}

	async openFile(
		id: string,
		version: number,
		path: string,
		range?: { start: number; end: number },
	) {
		const row = (
			await this.pool.query<{
				path: string;
				content_type: string;
				sha256: string;
				size_bytes: number;
				blob_key: string | null;
			}>(
				`SELECT f.path,f.content_type,f.sha256,f.size_bytes,f.blob_key
				   FROM artifact_files f JOIN artifacts a ON a.id=f.artifact_id
				  WHERE f.artifact_id=$1 AND f.version=$2 AND f.path=$3 AND a.deleted_at IS NULL`,
				[id, version, path],
			)
		).rows[0];
		if (!row) return undefined;
		const start = range?.start ?? 0;
		const end = range?.end ?? row.size_bytes - 1;
		const meta = {
			path: row.path,
			contentType: row.content_type,
			sha256: row.sha256,
			sizeBytes: row.size_bytes,
			start,
			end,
		};
		if (!row.blob_key) {
			// Small files live in the row; only the requested bytes leave the DB.
			const body = (
				await this.pool.query<{ part: Buffer }>(
					`SELECT substring(content from $4::int for $5::int) AS part
					   FROM artifact_files WHERE artifact_id=$1 AND version=$2 AND path=$3`,
					[id, version, path, start + 1, end - start + 1],
				)
			).rows[0]?.part;
			if (!body) throw new StoreError(404, "artifact content not found");
			return { ...meta, body };
		}
		if (!this.blobs)
			throw new StoreError(
				503,
				"artifact content is in object storage, which is not configured",
			);
		const body = await this.blobs.getStream(
			row.blob_key,
			range ? { start, end } : undefined,
		);
		if (!body) throw new StoreError(404, "artifact content not found");
		return { ...meta, body };
	}

	async storageUsedBy(
		tenantId: string,
		ownerId: string,
		excludeArtifactId?: string,
	): Promise<number> {
		const result = await this.pool.query<{ total: string }>(
			`SELECT COALESCE(SUM(v.size_bytes), 0)::text AS total
			   FROM artifacts a
			   JOIN artifact_versions v
			     ON v.artifact_id = a.id AND v.version = a.current_version
			  WHERE a.tenant_id = $1 AND a.owner_id = $2 AND a.deleted_at IS NULL
			    AND ($3::text IS NULL OR a.id <> $3)`,
			[tenantId, ownerId, excludeArtifactId ?? null],
		);
		return Number(result.rows[0]?.total ?? 0);
	}

	async listByOwner(
		tenantId: string,
		ownerId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage> {
		const after = decodeCursor(page.cursor);
		const rows = (
			await this.pool.query<ArtifactRow>(
				`SELECT ${ARTIFACT_COLUMNS} FROM artifacts
				  WHERE tenant_id=$1 AND owner_id=$2 AND deleted_at IS NULL
				    AND ($3::timestamptz IS NULL OR (updated_at,id) < ($3::timestamptz,$4::text))
				  ORDER BY updated_at DESC, id DESC
				  LIMIT $5`,
				[tenantId, ownerId, after?.u ?? null, after?.i ?? "", page.limit + 1],
			)
		).rows;
		const items = rows.slice(0, page.limit).map(artifactFromRow);
		const last = items.at(-1);
		return {
			items,
			...(rows.length > page.limit && last
				? { nextCursor: encodeCursor(last) }
				: {}),
		};
	}

	async listPublic(
		tenantId: string,
		page: { cursor?: string; limit: number },
	): Promise<ArtifactPage> {
		const after = decodeCursor(page.cursor);
		const rows = (
			await this.pool.query<ArtifactRow>(
				`SELECT ${ARTIFACT_COLUMNS} FROM artifacts
				  WHERE tenant_id=$1 AND visibility='org' AND deleted_at IS NULL
				    AND ($2::timestamptz IS NULL OR (updated_at,id) < ($2::timestamptz,$3::text))
				  ORDER BY updated_at DESC, id DESC
				  LIMIT $4`,
				[tenantId, after?.u ?? null, after?.i ?? "", page.limit + 1],
			)
		).rows;
		const items = rows.slice(0, page.limit).map(artifactFromRow);
		const last = items.at(-1);
		return {
			items,
			...(rows.length > page.limit && last
				? { nextCursor: encodeCursor(last) }
				: {}),
		};
	}

	async listFolders(tenantId: string, ownerId: string) {
		const rows = (
			await this.pool.query<{ path: string }>(
				"SELECT path FROM artifact_folders WHERE tenant_id=$1 AND owner_id=$2 ORDER BY path",
				[tenantId, ownerId],
			)
		).rows;
		return rows.map((row) => row.path);
	}

	async createFolder(tenantId: string, ownerId: string, path: string) {
		await this.transaction(async (client) => {
			await client.query(
				"INSERT INTO tenants(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING",
				[tenantId],
			);
			const chain = folderChain(path);
			const existing = (
				await client.query<{ path: string }>(
					"SELECT path FROM artifact_folders WHERE tenant_id=$1 AND owner_id=$2 FOR UPDATE",
					[tenantId, ownerId],
				)
			).rows.map((row) => row.path);
			const missing = chain.filter((entry) => !existing.includes(entry));
			if (existing.length + missing.length > FOLDERS_PER_OWNER_MAX)
				throw new StoreError(409, "too many folders");
			for (const entry of missing)
				await client.query(
					"INSERT INTO artifact_folders(tenant_id,owner_id,path) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
					[tenantId, ownerId, entry],
				);
		});
	}

	async deleteFolder(tenantId: string, ownerId: string, path: string) {
		return this.transaction(async (client) => {
			const exists = (
				await client.query(
					"SELECT 1 FROM artifact_folders WHERE tenant_id=$1 AND owner_id=$2 AND path=$3",
					[tenantId, ownerId, path],
				)
			).rowCount;
			if (!exists) return "missing" as const;
			const like = `${path.replace(/[\\%_]/g, "\\$&")}/%`;
			const busy =
				(
					await client.query(
						`SELECT 1 FROM artifact_folders
						  WHERE tenant_id=$1 AND owner_id=$2 AND path LIKE $3 ESCAPE '\\'
						 UNION ALL
						 SELECT 1 FROM artifacts
						  WHERE tenant_id=$1 AND owner_id=$2 AND deleted_at IS NULL
						    AND (folder=$4 OR folder LIKE $3 ESCAPE '\\') LIMIT 1`,
						[tenantId, ownerId, like, path],
					)
				).rowCount ?? 0;
			if (busy > 0) return "not-empty" as const;
			await client.query(
				"DELETE FROM artifact_folders WHERE tenant_id=$1 AND owner_id=$2 AND path=$3",
				[tenantId, ownerId, path],
			);
			return "deleted" as const;
		});
	}

	async setFolder(
		tenantId: string,
		id: string,
		ownerId: string,
		folder: string | null,
	) {
		return this.transaction(async (client) => {
			if (folder !== null) {
				const exists = (
					await client.query(
						"SELECT 1 FROM artifact_folders WHERE tenant_id=$1 AND owner_id=$2 AND path=$3",
						[tenantId, ownerId, folder],
					)
				).rowCount;
				if (!exists) throw new StoreError(400, "that folder does not exist");
			}
			const row = (
				await client.query<ArtifactRow>(
					`UPDATE artifacts SET folder=$4
					  WHERE id=$1 AND tenant_id=$2 AND owner_id=$3 AND deleted_at IS NULL
					  RETURNING ${ARTIFACT_COLUMNS}`,
					[id, tenantId, ownerId, folder],
				)
			).rows[0];
			return row ? artifactFromRow(row) : undefined;
		});
	}

	async setVisibility(
		tenantId: string,
		id: string,
		ownerId: string,
		visibility: ArtifactVisibility,
	) {
		return this.transaction(async (client) => {
			const row = (
				await client.query<ArtifactRow>(
					`UPDATE artifacts SET visibility=$4
					  WHERE id=$1 AND tenant_id=$2 AND owner_id=$3 AND deleted_at IS NULL
					  RETURNING ${ARTIFACT_COLUMNS}`,
					[id, tenantId, ownerId, visibility],
				)
			).rows[0];
			return row ? artifactFromRow(row) : undefined;
		});
	}

	async delete(id: string) {
		let blobKeys: string[] = [];
		const deleted = await this.transaction(async (client) => {
			const result = await client.query(
				`UPDATE artifacts SET deleted_at=now()
				  WHERE id=$1 AND deleted_at IS NULL`,
				[id],
			);
			if (!result.rowCount) return false;
			const removed = await client.query<{ blob_key: string | null }>(
				"DELETE FROM artifact_files WHERE artifact_id=$1 RETURNING blob_key",
				[id],
			);
			blobKeys = [
				...new Set(
					removed.rows.flatMap((row) => (row.blob_key ? [row.blob_key] : [])),
				),
			];
			return true;
		});
		// After the commit: a failed delete leaves an orphan, never a dangling row.
		if (deleted && this.blobs && blobKeys.length)
			await this.blobs.deleteMany(blobKeys).catch(() => undefined);
		return deleted;
	}

	private async insertVersion(
		client: pg.PoolClient,
		artifactId: string,
		version: number,
		actorId: string,
		bundle: ArtifactBundle,
		keys: Map<string, string>,
	): Promise<ArtifactVersionRecord> {
		const row = (
			await client.query<VersionRow>(
				`INSERT INTO artifact_versions
				 (artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by)
				 VALUES($1,$2,$3,$4,$5,$6,$7)
				 RETURNING artifact_id,version,entry_path,sha256,size_bytes,file_count,created_by,created_at`,
				[
					artifactId,
					version,
					bundle.entryPath,
					bundle.sha256,
					bundle.sizeBytes,
					bundle.files.length,
					actorId,
				],
			)
		).rows[0] as VersionRow;
		for (const file of bundle.files)
			await client.query(
				`INSERT INTO artifact_files
				 (artifact_id,version,path,content_type,sha256,size_bytes,content,blob_key)
				 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
				[
					artifactId,
					version,
					file.path,
					file.contentType,
					file.sha256,
					file.content.byteLength,
					keys.has(file.path) ? null : file.content,
					keys.get(file.path) ?? null,
				],
			);
		return versionFromRow(row);
	}

	private async transaction<T>(
		work: (client: pg.PoolClient) => Promise<T>,
	): Promise<T> {
		const client = await this.pool.connect();
		// A connection that could not even roll back is broken: it must not go
		// back into the pool, and the original error is the one worth reporting.
		let broken = false;
		try {
			await client.query("BEGIN");
			const result = await work(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			try {
				await client.query("ROLLBACK");
			} catch {
				broken = true;
			}
			throw error;
		} finally {
			client.release(broken);
		}
	}
}

function artifactFromRow(row: ArtifactRow): ArtifactRecord {
	return {
		id: row.id,
		tenantId: row.tenant_id,
		ownerId: row.owner_id,
		...(row.owner_name ? { ownerName: row.owner_name } : {}),
		title: row.title,
		...(row.description ? { description: row.description } : {}),
		visibility: row.visibility,
		currentVersion: row.current_version,
		latestVersion: Math.max(row.latest_version, row.current_version),
		...(row.folder ? { folder: row.folder } : {}),
		createdAt: row.created_at.toISOString(),
		updatedAt: row.updated_at.toISOString(),
	};
}

function versionFromRow(row: VersionRow): ArtifactVersionRecord {
	return {
		artifactId: row.artifact_id,
		version: row.version,
		entryPath: row.entry_path,
		sha256: row.sha256,
		sizeBytes: row.size_bytes,
		fileCount: row.file_count,
		createdBy: row.created_by,
		createdAt: row.created_at.toISOString(),
	};
}
