import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isDaemonAlive, readDaemonRegistry } from "@hitchquill/client";
import {
	type CityLook,
	cityKey,
	cityLook,
	cityName,
	dependenciesFrom,
	detectPurpose,
	isWorktreePath,
	PERSONAL_CITY,
	type PurposeResult,
	providesFrom,
	type RepoFacts,
} from "./cityIdentity";
import { gitReadOnly } from "./gitReadOnly";

/**
 * The repositories HitchQuill has worked in, as cities. Read from this
 * machine only: the folders the caller found (recent folders, this window's,
 * the daemon registry's), grouped by repository; the registry also says which
 * daemons run now. Nothing is sent anywhere; the README and file list are read
 * locally to tell what each repository does.
 */

export type RepoCity = {
	key: string;
	name: string;
	/** Every folder of this repository (main checkout first, then worktrees). */
	roots: string[];
	/** The folder chats start in. */
	primary: string;
	look: CityLook;
	summary?: string;
	traits: PurposeResult["traits"];
	/** Folders whose daemon is running now (only these are asked for counts). */
	live: string[];
	/** Package names it publishes and depends on, for the roads between cities. */
	provides: string[];
	uses: string[];
};

type Identity = {
	key: string;
	facts?: PurposeResult;
	provides: string[];
	uses: string[];
	at: number;
};

const IDENTITY_TTL = 6 * 60 * 60_000;
const MAX_FILES = 4000;
const MAX_DEPTH = 3;
const SKIP =
	/^(\.git|\.hitchquill|node_modules|dist|build|out|target|vendor|\.venv|venv|__pycache__|\.next|\.cache|coverage)$/;

const identities = new Map<string, Identity>();

function stateHome(): string {
	return resolve(
		process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
	);
}

/** Folders a daemon has been started for, and whether it runs now. */
export async function registeredRoots(): Promise<Map<string, boolean>> {
	const roots = new Map<string, boolean>();
	const dir = stateHome();
	const names = await readdir(dir).catch(() => [] as string[]);
	await Promise.all(
		names
			.filter((name) => /^[0-9a-f]{20}\.json$/.test(name))
			.map(async (name) => {
				const registry = await readDaemonRegistry(join(dir, name)).catch(
					() => undefined,
				);
				const workspace = (registry as { workspace?: unknown } | undefined)
					?.workspace;
				if (
					typeof workspace !== "string" ||
					!workspace ||
					!existsSync(workspace)
				)
					return;
				const live = Boolean(
					registry?.ready && registry.pid && isDaemonAlive(registry.pid),
				);
				roots.set(
					resolve(workspace),
					(roots.get(resolve(workspace)) ?? false) || live,
				);
			}),
	);
	return roots;
}

async function listFiles(root: string): Promise<string[]> {
	const tracked = await gitReadOnly(["ls-files", "-z"], {
		cwd: root,
		timeout: 4000,
		maxBuffer: 16 * 1024 * 1024,
	}).then(
		(result) => result.stdout.split("\0").filter(Boolean).slice(0, MAX_FILES),
		() => undefined,
	);
	if (tracked?.length) return tracked;
	const files: string[] = [];
	const walk = async (dir: string, depth: number) => {
		if (files.length >= MAX_FILES || depth > MAX_DEPTH) return;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (files.length >= MAX_FILES) return;
			if (SKIP.test(entry.name)) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path, depth + 1);
			else if (entry.isFile())
				files.push(relative(root, path).split("\\").join("/"));
		}
	};
	await walk(root, 0);
	return files;
}

async function text(
	path: string,
	limit = 64 * 1024,
): Promise<string | undefined> {
	const info = await stat(path).catch(() => undefined);
	if (!info?.isFile() || info.size > 2 * 1024 * 1024) return undefined;
	return (await readFile(path, "utf8").catch(() => undefined))?.slice(0, limit);
}

const MANIFEST =
	/(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|[^/]+\.csproj|pom\.xml|build\.gradle(\.kts)?)$/;

/** What the reader finds in one folder: its files, dependencies and README. */
export async function readFacts(root: string): Promise<RepoFacts> {
	const files = await listFiles(root);
	const manifests = files
		.filter((file) => MANIFEST.test(file) && file.split("/").length <= 2)
		.slice(0, 20);
	const bodies = await Promise.all(
		manifests.map(async (name) => ({
			name,
			body: (await text(join(root, name))) ?? "",
		})),
	);
	const readmeName = files.find((file) =>
		/^readme(\.(md|mdx|rst|txt|adoc))?$/i.test(file),
	);
	return {
		files,
		dependencies: dependenciesFrom(bodies),
		provides: providesFrom(bodies),
		readme: readmeName ? await text(join(root, readmeName), 6000) : undefined,
	};
}

async function identify(root: string, home: string): Promise<Identity> {
	const cached = identities.get(root);
	if (cached && Date.now() - cached.at < IDENTITY_TTL) return cached;
	const git = async (args: string[]) =>
		(
			await gitReadOnly(args, { cwd: root, timeout: 3000 }).catch(
				() => undefined,
			)
		)?.stdout.trim() || undefined;
	const remote = await git(["config", "--get", "remote.origin.url"]);
	const common = await git([
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	]);
	const key = cityKey({ root, home, remote, commonDir: common });
	const read = key === PERSONAL_CITY ? undefined : await readFacts(root);
	const identity: Identity = {
		key,
		...(read ? { facts: detectPurpose(read) } : {}),
		provides: read?.provides ?? [],
		uses: read?.dependencies.map((name) => name.toLowerCase()) ?? [],
		at: Date.now(),
	};
	identities.set(root, identity);
	return identity;
}

/**
 * Every city: the repositories daemons ran in, the window's folders and the
 * extra folders given, grouped by repository. Personal is always there.
 */
export async function listCities(
	options: {
		/** Candidate folders: recent folders, the window's, the daemon registry's. */
		roots?: string[];
		looks?: Record<string, unknown>;
		clean?: (value: unknown, fallback: CityLook) => CityLook;
	} = {},
): Promise<RepoCity[]> {
	const home = resolve(homedir());
	const live = await registeredRoots();
	const registered = new Map<string, boolean>();
	for (const root of options.roots ?? [])
		if (root && existsSync(root))
			registered.set(resolve(root), live.get(resolve(root)) ?? false);
	if (!registered.has(home)) registered.set(home, live.get(home) ?? false);
	const cities = new Map<string, RepoCity>();
	for (const [root, live] of registered) {
		const identity = await identify(root, home).catch(() => undefined);
		if (!identity) continue;
		let city = cities.get(identity.key);
		if (!city) {
			const fallback = cityLook(identity.key, identity.facts);
			const saved = options.looks?.[identity.key];
			city = {
				key: identity.key,
				name: cityName(identity.key, root),
				roots: [],
				primary: root,
				look:
					saved && options.clean ? options.clean(saved, fallback) : fallback,
				summary: identity.facts?.summary,
				traits: identity.facts?.traits ?? [],
				live: [],
				provides: [],
				uses: [],
			};
			cities.set(identity.key, city);
		}
		city.roots.push(root);
		if (live) city.live.push(root);
		for (const name of identity.provides)
			if (!city.provides.includes(name)) city.provides.push(name);
		for (const name of identity.uses)
			if (!city.uses.includes(name)) city.uses.push(name);
		// The main checkout is where new chats start; a worktree only if there is nothing else.
		if (isWorktreePath(city.primary) && !isWorktreePath(root)) {
			city.primary = root;
			if (!city.summary && identity.facts?.summary)
				city.summary = identity.facts.summary;
		}
	}
	for (const city of cities.values())
		city.roots.sort(
			(a, b) =>
				Number(isWorktreePath(a)) - Number(isWorktreePath(b)) ||
				a.localeCompare(b),
		);
	return [...cities.values()].sort(
		(a, b) =>
			Number(b.key === PERSONAL_CITY) - Number(a.key === PERSONAL_CITY) ||
			a.name.localeCompare(b.name),
	);
}

/** Forgets what was worked out, so the next list reads every repository again. */
export function forgetIdentities(): void {
	identities.clear();
}
