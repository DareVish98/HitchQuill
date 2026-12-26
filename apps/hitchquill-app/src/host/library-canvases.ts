/**
 * Library → Canvases & artifacts: the canvases in the app's folders, the
 * files chats made (the record the Review pane keeps), and what the person
 * published on the team's server, with publish, update, who can open it,
 * which version is live, take down, and move to the Trash.
 *
 * The page names a canvas by its folder and path and a made file by its
 * path; each is looked up in what this host listed itself, so the page can
 * never point it at another file.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { type Dirent, existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import type { ArtifactSummary } from "@hitchquill/protocol";
import {
	type Deliverable,
	forgetRecordedDeliverables,
	isNotMadeForPerson,
	kindOfPath,
	listRecordedDeliverables,
	markRecordedShared,
	recordDeliverables,
	titleOfPath,
	useDeliverableStore,
} from "@shell/deliverables";
import { count, id, oneOf, RequestError, text } from "./check.js";
import {
	errorText,
	failed,
	homeClient,
	homeFolder,
	ok,
	type Reply,
	redraw,
	serverUrl,
} from "./library-common.js";
import { signedIn, startSignIn } from "./library-server.js";
import { type Handlers, type HostContext, handler } from "./types.js";

/** The files chats made, kept in the app's settings under the key HitchQuill
 * Code uses, so the Review pane and the Library read one record. */
function useStore(context: HostContext): void {
	useDeliverableStore({
		get: <T>(key: string, fallback: T) =>
			context.settings.get<T>(key) ?? fallback,
		update: (key, value) => context.settings.set(key, value),
	});
}

type CanvasNode =
	| { kind: "repo"; label: string; repoRoot: string; children: CanvasNode[] }
	| {
			kind: "folder";
			label: string;
			repoRoot: string;
			relativePath: string;
			children: CanvasNode[];
	  }
	| { kind: "canvas"; label: string; repoRoot: string; path: string };

const CANVAS = /\.canvas\.(tsx|html?)$/i;
/** A page kept right in a `canvases` folder is a canvas too, as the chat's
 * Made for you tab counts it, so both lists show the same things. */
const IN_CANVASES = /(?:^|[\\/])canvases[\\/][^\\/]+\.html?$/i;
export function isCanvasPath(path: string): boolean {
	return CANVAS.test(path) || IN_CANVASES.test(path);
}
const SKIP = new Set([
	"node_modules",
	".git",
	"dist",
	"out",
	"build",
	"coverage",
	"target",
	"vendor",
	"venv",
	"__pycache__",
]);
/** Folders of a home folder that hold no canvases and take minutes to walk
 * (the system's Library above all). */
const HOME_SKIP = new Set([
	"Library",
	"Applications",
	"Movies",
	"Music",
	"Pictures",
	"Public",
	"Downloads",
]);
/** Folders searched at once in one walk. */
const WALKERS = 16;

/** The canvas files git knows in a repository (tracked or new, not ignored),
 * relative to it; undefined when the folder is not a git checkout. */
function gitCanvases(root: string): Promise<string[] | undefined> {
	if (!existsSync(join(root, ".git"))) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		execFile(
			"git",
			[
				"-C",
				root,
				"ls-files",
				"-co",
				"--exclude-standard",
				"--",
				"*.canvas.tsx",
				"*.canvas.html",
				"*.canvas.htm",
				":(glob)canvases/*.html",
				":(glob)canvases/*.htm",
				":(glob)**/canvases/*.html",
				":(glob)**/canvases/*.htm",
			],
			{ timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
			(error, stdout) => {
				if (error) return resolve(undefined);
				resolve(
					stdout
						.split("\n")
						.filter((line) => line && isCanvasPath(line))
						.filter((line) => !line.split("/").includes("worktrees"))
						.map((line) => line.split("/").join(sep)),
				);
			},
		);
	});
}

/** Canvas files under a folder, relative to it (bounded, skipping build and
 * tool folders and the agents' own checkouts). A git checkout is asked
 * through git, which is quick in a large repository; its .hitchquill folder
 * (usually ignored) is walked as well. */
export async function findCanvases(
	root: string,
	options: { maxDepth?: number; limit?: number; skip?: string[] } = {},
): Promise<string[]> {
	const limit = options.limit ?? 400;
	const known = await gitCanvases(root);
	if (known) {
		const own = await walkCanvases(root, join(root, ".hitchquill"), 1, {
			...options,
			limit,
		});
		return [...new Set([...known, ...own])].slice(0, limit).sort();
	}
	return (await walkCanvases(root, root, 0, { ...options, limit })).sort();
}

async function walkCanvases(
	root: string,
	start: string,
	startDepth: number,
	options: { maxDepth?: number; limit: number; skip?: string[] },
): Promise<string[]> {
	const found: string[] = [];
	const skip = new Set(options.skip ?? []);
	const maxDepth = options.maxDepth ?? 6;
	const queue: Array<[string, number]> = [[start, startDepth]];
	const walkOne = async (directory: string, depth: number) => {
		let entries: Dirent[];
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const name = entry.name;
			if (SKIP.has(name)) continue;
			const path = join(directory, name);
			if (name === ".hitchquill") {
				// Canvases agents keep here count; their worktrees do not.
				if (depth === 0) queue.push([path, depth + 1]);
				continue;
			}
			if (name.startsWith(".") || name === "worktrees") continue;
			if (skip.has(path) || (depth === 0 && skip.has(name))) continue;
			if (entry.isDirectory()) {
				if (depth < maxDepth) queue.push([path, depth + 1]);
			} else if (entry.isFile() && isCanvasPath(relative(root, path)))
				found.push(relative(root, path));
		}
	};
	const worker = async () => {
		for (;;) {
			if (found.length >= options.limit) return;
			const next = queue.shift();
			if (!next) return;
			await walkOne(next[0], next[1]);
		}
	};
	// Workers stop when the queue is empty; start more while it grows.
	while (queue.length && found.length < options.limit)
		await Promise.all(
			Array.from({ length: Math.min(WALKERS, queue.length) }, worker),
		);
	return found.slice(0, options.limit);
}

/** Canvas paths as the folder tree the page draws. */
export function canvasTree(
	repoRoot: string,
	label: string,
	paths: string[],
): CanvasNode | undefined {
	if (!paths.length) return undefined;
	type Folder = {
		folders: Map<string, Folder>;
		files: CanvasNode[];
		relativePath: string;
		label: string;
	};
	const top: Folder = {
		folders: new Map(),
		files: [],
		relativePath: "",
		label: "",
	};
	for (const path of paths) {
		const parts = path.split(sep);
		let folder = top;
		for (const part of parts.slice(0, -1)) {
			let next = folder.folders.get(part);
			if (!next) {
				next = {
					folders: new Map(),
					files: [],
					relativePath: folder.relativePath
						? `${folder.relativePath}/${part}`
						: part,
					label: part,
				};
				folder.folders.set(part, next);
			}
			folder = next;
		}
		folder.files.push({
			kind: "canvas",
			label: (parts.at(-1) ?? path)
				.replace(CANVAS, "")
				.replace(/\.html?$/i, ""),
			repoRoot,
			path: parts.join("/"),
		});
	}
	const children = (folder: Folder): CanvasNode[] => [
		...[...folder.folders.values()]
			.sort((a, b) => a.label.localeCompare(b.label))
			.map(
				(child): CanvasNode => ({
					kind: "folder",
					label: child.label,
					repoRoot,
					relativePath: child.relativePath,
					children: children(child),
				}),
			),
		...folder.files.sort((a, b) => a.label.localeCompare(b.label)),
	];
	return { kind: "repo", label, repoRoot, children: children(top) };
}

/** The canvases of every folder the app works in. */
/** The last search, kept a minute: walking the home folder takes seconds,
 * and the page asks again on every visit. Refresh searches again. */
let lastSearch: { at: number; repos: CanvasNode[] } | undefined;

async function canvasRepos(
	context: HostContext,
	refresh = false,
): Promise<CanvasNode[]> {
	if (!refresh && lastSearch && Date.now() - lastSearch.at < 60_000)
		return lastSearch.repos;
	const folders = await context.folders();
	const repos = await Promise.all(
		folders.map(async (folder) =>
			canvasTree(
				folder.path,
				folder.home ? "Personal" : folder.name,
				await findCanvases(
					folder.path,
					folder.home
						? {
								maxDepth: 3,
								// The other folders are searched on their own.
								skip: [
									...HOME_SKIP,
									...folders
										.filter((other) => !other.home)
										.map((other) => other.path),
								],
							}
						: {},
				),
			),
		),
	);
	const found = repos.filter((repo): repo is CanvasNode => Boolean(repo));
	lastSearch = { at: Date.now(), repos: found };
	return found;
}

/** A canvas the page named, if it is one this host lists. */
async function canvasFile(
	context: HostContext,
	repoRoot: string,
	path: string,
): Promise<string> {
	const folders = await context.folders();
	if (!folders.some((folder) => folder.path === repoRoot))
		throw new RequestError("That folder is not one HitchQuill works in");
	const full = join(repoRoot, path);
	if (
		isAbsolute(path) ||
		relative(repoRoot, full).startsWith("..") ||
		!isCanvasPath(path) ||
		!existsSync(full)
	)
		throw new RequestError("That canvas is gone");
	return full;
}

function fingerprint(path: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return undefined;
	}
}

/** What is published from this computer (undefined: no server, or not signed in). */
const published: {
	artifacts?: ArtifactSummary[];
	error?: string;
	auth?: { signedIn: boolean; expiresAt?: string };
} = {};

async function loadArtifacts(context: HostContext): Promise<void> {
	const client = await homeClient(context);
	try {
		const status = await client.artifactAuthStatus();
		published.auth = {
			signedIn: status.signedIn,
			...(status.expiresAt ? { expiresAt: status.expiresAt } : {}),
		};
	} catch {
		published.auth = undefined;
	}
	if (!(await serverUrl(context))) {
		published.artifacts = undefined;
		published.error = undefined;
		return;
	}
	if (published.auth && !published.auth.signedIn) {
		published.artifacts = [];
		published.error = undefined;
		return;
	}
	try {
		published.artifacts = await withSources(
			context,
			(await client.listArtifacts({ limit: 100 })).items,
		);
		published.error = undefined;
	} catch (error) {
		published.error = `${errorText(error)} Check the server address, then refresh.`;
	}
}

/** The made file's full path for a published artifact's workspace path. */
/** Which folder published an artifact, when that is not the home folder. */
const sourceFolders = new Map<string, string>();

type SourceRecord = {
	artifactId?: string;
	sourceSha256?: string;
	sourceSizeBytes?: number;
	sourceModifiedAt?: string;
	firstPublishedAt?: string;
};

/** The home daemon only knows the files the home folder published. An
 * artifact published from a project folder gets its source from that
 * folder's own record, as an absolute path, so it can be updated, shown in
 * Finder and checked for edits like any other. */
export async function withSources(
	context: HostContext,
	items: ArtifactSummary[],
): Promise<ArtifactSummary[]> {
	sourceFolders.clear();
	const missing = new Set(
		items.filter((item) => !item.path).map((item) => item.id),
	);
	if (missing.size === 0) return items;
	const found = new Map<
		string,
		{ folder: string; path: string } & SourceRecord
	>();
	for (const folder of await context.folders()) {
		if (folder.home) continue;
		let record: { artifacts?: Record<string, SourceRecord> } | undefined;
		try {
			record = JSON.parse(
				readFileSync(
					join(folder.path, ".hitchquill", "artifacts.json"),
					"utf8",
				),
			);
		} catch {
			continue;
		}
		for (const [path, entry] of Object.entries(record?.artifacts ?? {})) {
			const artifactId = entry?.artifactId;
			if (!artifactId || !missing.has(artifactId) || found.has(artifactId))
				continue;
			found.set(artifactId, {
				...entry,
				folder: folder.path,
				path: isAbsolute(path) ? path : join(folder.path, path),
			});
		}
	}
	return items.map((item) => {
		const source = found.get(item.id);
		if (!source) return item;
		sourceFolders.set(item.id, source.folder);
		return {
			...item,
			path: source.path,
			...(item.sourceSha256 || !source.sourceSha256
				? {}
				: { sourceSha256: source.sourceSha256 }),
			...(item.sourceSizeBytes !== undefined ||
			source.sourceSizeBytes === undefined
				? {}
				: { sourceSizeBytes: source.sourceSizeBytes }),
		};
	});
}

function artifactPath(home: string, artifact: ArtifactSummary) {
	const known = artifact.path;
	if (!known) return undefined;
	return isAbsolute(known) ? known : join(home, known);
}

function withLocalState(home: string, artifact: ArtifactSummary) {
	const path = artifactPath(home, artifact);
	if (!path) return artifact;
	try {
		const info = statSync(path);
		const edited = artifact.sourceSha256
			? fingerprint(path) !== artifact.sourceSha256
			: artifact.sourceSizeBytes !== undefined &&
				info.size !== artifact.sourceSizeBytes;
		return {
			...artifact,
			editedAt: info.mtime.toISOString(),
			editedSincePublishing: edited,
		};
	} catch {
		return artifact;
	}
}

/** Files chats made that are still here and not published yet. */
function madeInChats(): Deliverable[] {
	const isPublished = (path: string) =>
		(published.artifacts ?? []).some((artifact) => {
			const known = artifact.path;
			if (!known) return false;
			if (known !== path && (isAbsolute(known) || !path.endsWith(`/${known}`)))
				return false;
			if (artifact.sourceSha256)
				return fingerprint(path) === artifact.sourceSha256;
			if (artifact.sourceSizeBytes === undefined) return true;
			try {
				return statSync(path).size === artifact.sourceSizeBytes;
			} catch {
				return false;
			}
		});
	return listRecordedDeliverables()
		.filter(
			(item) =>
				item.path &&
				item.kind !== "canvas" &&
				!isNotMadeForPerson(item.path, item.action) &&
				existsSync(item.path) &&
				!isPublished(item.path),
		)
		.slice(0, 100);
}

export async function canvasesData(context: HostContext, refresh: boolean) {
	useStore(context);
	if (refresh || !published.auth) await loadArtifacts(context);
	const home = await homeFolder(context);
	const server = await serverUrl(context);
	return {
		repos: await canvasRepos(context, refresh),
		madeInChats: madeInChats(),
		artifacts: (published.artifacts ?? []).map((artifact) =>
			withLocalState(home, artifact),
		),
		artifactsSupported: Boolean(server),
		publishSupported: Boolean(server),
		...(published.error ? { artifactsError: published.error } : {}),
		...(server ? { serverUrl: server } : {}),
		...(published.auth ? { auth: published.auth } : {}),
	};
}

function recorded(path: string): Deliverable {
	const item = listRecordedDeliverables().find((entry) => entry.path === path);
	if (!item?.path || !existsSync(item.path))
		throw new RequestError("That file is gone");
	return item;
}

function artifact(artifactId: string): ArtifactSummary {
	const found = published.artifacts?.find((item) => item.id === artifactId);
	if (!found) throw new RequestError("That page is no longer listed");
	return found;
}

/** Moves a file to the Trash, where it can be put back. */
export async function moveToTrash(path: string): Promise<void> {
	if (process.platform !== "darwin")
		throw new Error("Moving files to the Trash works on macOS for now");
	const trash = join(homedir(), ".Trash");
	await mkdir(trash, { recursive: true });
	const name = basename(path);
	let target = join(trash, name);
	for (let n = 2; existsSync(target); n++) {
		const ext = extname(name);
		target = join(
			trash,
			`${name.slice(0, name.length - ext.length)} ${n}${ext}`,
		);
	}
	await rename(path, target);
}

/** The daemon of the folder a file is in (its record of what it published
 * lives there), or the home folder's for a file in none. */
async function clientFor(context: HostContext, path: string) {
	const owner = (await context.folders())
		.filter(
			(folder) =>
				!folder.home &&
				!relative(folder.path, path).startsWith("..") &&
				!isAbsolute(relative(folder.path, path)),
		)
		.sort((a, b) => b.path.length - a.path.length)[0];
	return owner ? context.client(owner.path) : homeClient(context);
}

async function publish(
	context: HostContext,
	path: string,
	title: string,
	visibility: "private" | "org",
): Promise<Reply> {
	if (!(await serverUrl(context)))
		return failed("Publishing needs your team's HitchQuill server.");
	if (!(await signedIn(context))) {
		await startSignIn(context);
		return ok("Sign in in your browser, then publish again.");
	}
	if (/\.tsx?$/i.test(path))
		return failed(
			"A TSX canvas can't be published yet; ask the chat to build it as an HTML page, which publishes here.",
		);
	const client = await clientFor(context, path);
	const result = await client.publishArtifact({ path, title, visibility });
	useStore(context);
	const kind = kindOfPath(path);
	if (kind)
		recordDeliverables([
			{
				id: `file:${path}`,
				kind,
				title,
				path,
				action: "created",
				at: Date.now(),
				shared: result.url,
			},
		]);
	markRecordedShared(path, result.url);
	await loadArtifacts(context);
	return ok(`Published “${result.title}”. Copy its link from the list below.`, [
		"canvases",
	]);
}

const where = (input: Record<string, unknown>) => ({
	path: text(input.path, "path", { max: 1024 }),
	repoRoot: text(input.repoRoot, "repoRoot", { max: 4096 }),
});
const madePath = (input: Record<string, unknown>) => ({
	path: text(input.path, "path", { max: 4096 }),
});
const visibilityOf = (input: Record<string, unknown>) =>
	oneOf(input.visibility, "visibility", ["private", "org"] as const);

export const canvasHandlers: Handlers = {
	// The app has no canvas editor or file viewer yet: a canvas or file is
	// shown in Finder, to open with the app the person uses.
	"library.openCanvas": handler(where, async ({ path, repoRoot }, context) => {
		await context.openExternal(await canvasFile(context, repoRoot, path));
		return {};
	}),
	"library.openCanvasSource": handler(
		where,
		async ({ path, repoRoot }, context) => {
			await context.openExternal(await canvasFile(context, repoRoot, path));
			return {};
		},
	),
	"library.publishCanvas": handler(
		(input) => ({ ...where(input), visibility: visibilityOf(input) }),
		async ({ path, repoRoot, visibility }, context) => {
			const file = await canvasFile(context, repoRoot, path);
			return publish(
				context,
				file,
				basename(path)
					.replace(CANVAS, "")
					.replace(/\.html?$/i, ""),
				visibility,
			);
		},
	),
	"library.trashCanvas": handler(where, async ({ path, repoRoot }, context) => {
		await moveToTrash(await canvasFile(context, repoRoot, path));
		return ok("Moved to the Trash.", ["canvases"]);
	}),
	"library.openMade": handler(madePath, async ({ path }, context) => {
		useStore(context);
		await context.openExternal(recorded(path).path as string);
		return {};
	}),
	"library.revealMade": handler(madePath, async ({ path }, context) => {
		useStore(context);
		await context.openExternal(recorded(path).path as string);
		return {};
	}),
	"library.publishMade": handler(
		(input) => ({ ...madePath(input), visibility: visibilityOf(input) }),
		async ({ path, visibility }, context) => {
			useStore(context);
			const item = recorded(path);
			return publish(
				context,
				item.path as string,
				item.title || titleOfPath(path),
				visibility,
			);
		},
	),
	"library.trashMade": handler(madePath, async ({ path }, context) => {
		useStore(context);
		const item = recorded(path);
		await moveToTrash(item.path as string);
		forgetRecordedDeliverables([item.path as string]);
		return ok("Moved to the Trash.", ["canvases"]);
	}),
	"library.publishPicked": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			const path = await context.pickFile?.({ title: "Publish a file" });
			if (!path) return redraw();
			return publish(context, path, titleOfPath(path), "private");
		},
	),
	"library.updateArtifact": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: artifactId }, context) => {
			const found = artifact(artifactId);
			const path = artifactPath(await homeFolder(context), found);
			if (!path || !existsSync(path))
				return failed("The file this page was published from is gone.");
			const folder = sourceFolders.get(found.id);
			await (
				await (folder ? context.client(folder) : homeClient(context))
			).publishArtifact({
				path,
				title: found.title,
				visibility: found.visibility,
				artifactId: found.id,
			});
			await loadArtifacts(context);
			return ok(`Updated “${found.title}”.`, ["canvases"]);
		},
	),
	"library.setArtifactVisibility": handler(
		(input) => ({ id: id(input.id, "id"), visibility: visibilityOf(input) }),
		async ({ id: artifactId, visibility }, context) => {
			const found = artifact(artifactId);
			await (await homeClient(context)).setArtifactVisibility(
				artifactId,
				visibility,
			);
			await loadArtifacts(context);
			return ok(
				visibility === "org"
					? `Anyone in your workspace can open “${found.title}” now.`
					: `“${found.title}” is private again.`,
				["canvases"],
			);
		},
	),
	"library.artifactVersions": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: artifactId }, context) => {
			const result = await (await homeClient(context)).listArtifactVersions(
				artifactId,
			);
			return result.versions.map((version) => ({
				version: version.version,
				live: version.live,
				label: `Version ${version.version}`,
				description: `${new Date(version.createdAt).toLocaleString()} · ${version.fileCount} file${version.fileCount === 1 ? "" : "s"}`,
			}));
		},
	),
	"library.chooseArtifactVersion": handler(
		(input) => ({
			id: id(input.id, "id"),
			version: count(input.version, "version", 1),
		}),
		async ({ id: artifactId, version }, context) => {
			await (await homeClient(context)).setArtifactLiveVersion(
				artifactId,
				version,
			);
			await loadArtifacts(context);
			return ok(`Version ${version} is live now.`, ["canvases"]);
		},
	),
	"library.deleteArtifact": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: artifactId }, context) => {
			const found = artifact(artifactId);
			await (await homeClient(context)).deleteArtifact(artifactId);
			await loadArtifacts(context);
			return ok(`Took down “${found.title}”.`, ["canvases"]);
		},
	),
	"library.trashArtifactFile": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: artifactId }, context) => {
			const path = artifactPath(
				await homeFolder(context),
				artifact(artifactId),
			);
			if (!path || !existsSync(path)) return failed("That file is gone.");
			await moveToTrash(path);
			return ok("Moved the file to the Trash. Its page stays up.", [
				"canvases",
			]);
		},
	),
	"library.revealArtifact": handler(
		(input) => ({ id: id(input.id, "id") }),
		async ({ id: artifactId }, context) => {
			const path = artifactPath(
				await homeFolder(context),
				artifact(artifactId),
			);
			if (path && existsSync(path)) await context.openExternal(path);
			return {};
		},
	),
	"library.signInArtifacts": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			if (!(await serverUrl(context)))
				return failed("This app isn't connected to a team server.");
			await startSignIn(context);
			return ok("Finish signing in in your browser, then refresh.");
		},
	),
	"library.openWebsite": handler(
		() => ({}),
		async (_params, context): Promise<Reply> => {
			const base = await serverUrl(context);
			if (!base) return failed("This app isn't connected to a team server.");
			await context.openExternal(base);
			return {};
		},
	),
};
