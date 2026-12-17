import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * A git-hosted plugin marketplace. The shape mirrors the Codex
 * `[marketplaces.<name>]` config so the same catalog can serve both tools.
 */
export type MarketplaceSource = {
	name: string;
	source: string;
	ref: string;
};

/** None ship with HitchQuill; set HITCHQUILL_MARKETPLACES to a JSON list of
 * `{ name, source, ref }` to add your organization's. */
export const DEFAULT_MARKETPLACES: MarketplaceSource[] = [];

/** The marketplaces named by HITCHQUILL_MARKETPLACES: a JSON list of
 * `{ name, source, ref }`. Entries missing a field are skipped. */
export function marketplacesFromEnv(
	value: string | undefined,
): MarketplaceSource[] {
	if (!value?.trim()) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((item) =>
		item &&
		typeof item.name === "string" &&
		typeof item.source === "string" &&
		typeof item.ref === "string"
			? [{ name: item.name, source: item.source, ref: item.ref }]
			: [],
	);
}

export type MarketplacePlugin = {
	marketplace: string;
	name: string;
	version?: string;
	category?: string;
	sha: string;
	/** Absolute checkout directory, set once the plugin has been fetched. */
	directory?: string;
	/** Absolute `skills/` directory when the plugin ships skills. */
	skillsDirectory?: string;
};

export type MarketplaceStatus = {
	name: string;
	source: string;
	ref: string;
	syncedAt?: number;
	error?: string;
	plugins: MarketplacePlugin[];
};

const CATALOG_PATH = join(".agents", "plugins", "marketplace.json");
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 120_000;

/** git must never prompt (an ssh passphrase, a host key) inside the daemon. */
const GIT_ENV = {
	...process.env,
	GIT_TERMINAL_PROMPT: "0",
	GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=20",
};

async function git(args: string[], cwd?: string): Promise<string> {
	const { stdout } = await run("git", args, {
		cwd,
		env: GIT_ENV,
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 8 * 1024 * 1024,
	});
	return stdout;
}

type CatalogPlugin = MarketplacePlugin & { url: string };

export function parseCatalog(
	marketplace: string,
	text: string,
): CatalogPlugin[] {
	const parsed = JSON.parse(text) as { plugins?: unknown };
	if (!Array.isArray(parsed.plugins)) return [];
	const plugins: CatalogPlugin[] = [];
	for (const entry of parsed.plugins as Array<Record<string, unknown>>) {
		const source = entry.source as Record<string, unknown> | undefined;
		const name = entry.name;
		// Only pinned git sources are fetched: a plugin that is not tied to a
		// commit could change underneath a user between two starts.
		if (
			typeof name !== "string" ||
			!SAFE_NAME.test(name) ||
			source?.source !== "url" ||
			typeof source.url !== "string" ||
			typeof source.sha !== "string" ||
			!SHA.test(source.sha)
		)
			continue;
		const policy = entry.policy as Record<string, unknown> | undefined;
		if (policy?.installation === "NOT_AVAILABLE") continue;
		plugins.push({
			marketplace,
			name,
			sha: source.sha,
			version: typeof entry.version === "string" ? entry.version : undefined,
			category: typeof entry.category === "string" ? entry.category : undefined,
			url: source.url,
		});
	}
	return plugins;
}

/**
 * Keeps local checkouts of the configured marketplaces and of the plugins they
 * list, refreshing them on every daemon start so plugins stay current without
 * the user doing anything. Only skills are loaded from a plugin; its hooks and
 * MCP servers are not executed.
 */
export class MarketplaceSync {
	private readonly status = new Map<string, MarketplaceStatus>();
	private syncing?: Promise<void>;

	constructor(
		private readonly sources: MarketplaceSource[] = DEFAULT_MARKETPLACES,
		private readonly root: string = join(
			homedir(),
			".hitchquill",
			"marketplaces",
		),
	) {
		for (const source of sources)
			this.status.set(source.name, { ...source, plugins: [] });
	}

	list(): MarketplaceStatus[] {
		return [...this.status.values()].map((item) => structuredClone(item));
	}

	/** Skills directories of every plugin fetched so far. */
	skillRoots(): string[] {
		return [...this.status.values()].flatMap((item) =>
			item.plugins.flatMap((plugin) =>
				plugin.skillsDirectory ? [plugin.skillsDirectory] : [],
			),
		);
	}

	/** Loads what a previous run already fetched, so an offline start works. */
	async loadCached(): Promise<void> {
		for (const source of this.sources) {
			const catalog = join(this.marketplaceDirectory(source), CATALOG_PATH);
			try {
				const plugins = parseCatalog(
					source.name,
					await readFile(catalog, "utf8"),
				);
				this.record(source, plugins, undefined);
			} catch {
				// Not fetched yet.
			}
		}
	}

	/** One sync at a time; failures are recorded per marketplace, never thrown. */
	sync(): Promise<void> {
		this.syncing ??= this.syncAll().finally(() => {
			this.syncing = undefined;
		});
		return this.syncing;
	}

	private async syncAll(): Promise<void> {
		for (const source of this.sources) {
			try {
				await this.syncOne(source);
			} catch (error) {
				const current = this.status.get(source.name);
				if (current)
					this.status.set(source.name, {
						...current,
						error: error instanceof Error ? error.message : String(error),
					});
			}
		}
	}

	private marketplaceDirectory(source: MarketplaceSource): string {
		if (!SAFE_NAME.test(source.name))
			throw new Error(`invalid marketplace name: ${source.name}`);
		return join(this.root, source.name, "catalog");
	}

	private async syncOne(source: MarketplaceSource): Promise<void> {
		const directory = this.marketplaceDirectory(source);
		if (existsSync(join(directory, ".git"))) {
			await git(["fetch", "--depth", "1", "origin", source.ref], directory);
			await git(["reset", "--hard", "FETCH_HEAD"], directory);
		} else {
			await rm(directory, { recursive: true, force: true });
			await mkdir(join(directory, ".."), { recursive: true });
			await git([
				"clone",
				"--depth",
				"1",
				"--branch",
				source.ref,
				source.source,
				directory,
			]);
		}
		const plugins = parseCatalog(
			source.name,
			await readFile(join(directory, CATALOG_PATH), "utf8"),
		);
		const fetched: MarketplacePlugin[] = [];
		const failures: string[] = [];
		for (const plugin of plugins) {
			try {
				fetched.push(await this.fetchPlugin(source, plugin));
			} catch (error) {
				failures.push(
					`${plugin.name}: ${error instanceof Error ? error.message : String(error)}`,
				);
				// Keep serving an older checkout of this plugin if there is one.
				const previous = await this.existingCheckout(source, plugin);
				if (previous) fetched.push(previous);
			}
		}
		await this.prune(source, fetched);
		this.record(
			source,
			fetched,
			failures.length ? failures.join("; ") : undefined,
			Date.now(),
		);
	}

	private pluginsDirectory(source: MarketplaceSource): string {
		return join(this.root, source.name, "plugins");
	}

	private async fetchPlugin(
		source: MarketplaceSource,
		plugin: CatalogPlugin,
	): Promise<MarketplacePlugin> {
		const directory = join(
			this.pluginsDirectory(source),
			plugin.name,
			plugin.sha,
		);
		if (!existsSync(join(directory, ".git"))) {
			await rm(directory, { recursive: true, force: true });
			await mkdir(directory, { recursive: true });
			await git(["init", "--quiet"], directory);
			await git(["fetch", "--depth", "1", plugin.url, plugin.sha], directory);
			await git(["checkout", "--quiet", "FETCH_HEAD"], directory);
		}
		return withDirectory(plugin, directory);
	}

	private async existingCheckout(
		source: MarketplaceSource,
		plugin: MarketplacePlugin,
	): Promise<MarketplacePlugin | undefined> {
		const parent = join(this.pluginsDirectory(source), plugin.name);
		try {
			for (const entry of await readdir(parent)) {
				if (SHA.test(entry) && existsSync(join(parent, entry, ".git")))
					return withDirectory(plugin, join(parent, entry));
			}
		} catch {
			// No earlier checkout.
		}
		return undefined;
	}

	/** Drops checkouts the catalog no longer points at. */
	private async prune(
		source: MarketplaceSource,
		kept: MarketplacePlugin[],
	): Promise<void> {
		const keep = new Set(kept.map((plugin) => plugin.directory));
		const base = this.pluginsDirectory(source);
		try {
			for (const name of await readdir(base)) {
				for (const sha of await readdir(join(base, name)).catch(() => [])) {
					const path = join(base, name, sha);
					if (!keep.has(path)) await rm(path, { recursive: true, force: true });
				}
			}
		} catch {
			// Nothing to prune.
		}
	}

	private record(
		source: MarketplaceSource,
		plugins: MarketplacePlugin[],
		error: string | undefined,
		syncedAt?: number,
	): void {
		const existing = this.status.get(source.name);
		this.status.set(source.name, {
			...source,
			syncedAt: syncedAt ?? existing?.syncedAt,
			error,
			plugins: plugins.map((plugin) =>
				plugin.directory ? plugin : this.cachedDirectory(source, plugin),
			),
		});
	}

	private cachedDirectory(
		source: MarketplaceSource,
		plugin: MarketplacePlugin,
	): MarketplacePlugin {
		const directory = join(
			this.pluginsDirectory(source),
			plugin.name,
			plugin.sha,
		);
		return existsSync(join(directory, ".git"))
			? withDirectory(plugin, directory)
			: plugin;
	}
}

function withDirectory(
	plugin: MarketplacePlugin,
	directory: string,
): MarketplacePlugin {
	const { url: _url, ...rest } = plugin as MarketplacePlugin & { url?: string };
	const skills = join(directory, "skills");
	return {
		...rest,
		directory,
		skillsDirectory: existsSync(skills) ? skills : undefined,
	};
}
