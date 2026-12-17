import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_MARKETPLACES,
	MarketplaceSync,
	marketplacesFromEnv,
	parseCatalog,
} from "../src/marketplace.js";

const sha = "a".repeat(40);

describe("marketplace", () => {
	it("ships no marketplace by default", () => {
		expect(DEFAULT_MARKETPLACES).toEqual([]);
	});

	it("reads marketplaces from HITCHQUILL_MARKETPLACES and skips bad entries", () => {
		expect(
			marketplacesFromEnv(
				JSON.stringify([
					{ name: "acme", source: "git@h:x.git", ref: "main" },
					{ name: "no-ref", source: "git@h:y.git" },
				]),
			),
		).toEqual([{ name: "acme", source: "git@h:x.git", ref: "main" }]);
		expect(marketplacesFromEnv(undefined)).toEqual([]);
		expect(marketplacesFromEnv("off")).toEqual([]);
		expect(marketplacesFromEnv('{"name":"x"}')).toEqual([]);
	});

	it("keeps only pinned git plugins with safe names", () => {
		const plugins = parseCatalog(
			"acme",
			JSON.stringify({
				plugins: [
					{
						name: "ok",
						version: "1.0.0",
						source: { source: "url", url: "git@h:x.git", sha },
					},
					{ name: "../evil", source: { source: "url", url: "u", sha } },
					{ name: "unpinned", source: { source: "url", url: "u" } },
					{
						name: "hidden",
						policy: { installation: "NOT_AVAILABLE" },
						source: { source: "url", url: "u", sha },
					},
				],
			}),
		);
		expect(plugins.map((plugin) => plugin.name)).toEqual(["ok"]);
	});

	it("syncs a marketplace and exposes plugin skills", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mkt-"));
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				},
			}).trim();
		const plugin = join(root, "plugin-src");
		await mkdir(join(plugin, "skills", "demo"), { recursive: true });
		await writeFile(join(plugin, "skills", "demo", "SKILL.md"), "# demo\n");
		git(plugin, "init", "-q", "-b", "main");
		git(plugin, "add", ".");
		git(plugin, "commit", "-q", "-m", "init");
		const pluginSha = git(plugin, "rev-parse", "HEAD");
		const catalog = join(root, "catalog-src");
		await mkdir(join(catalog, ".agents", "plugins"), { recursive: true });
		await writeFile(
			join(catalog, ".agents", "plugins", "marketplace.json"),
			JSON.stringify({
				name: "test",
				plugins: [
					{
						name: "demo",
						version: "1.0.0",
						source: { source: "url", url: plugin, sha: pluginSha },
					},
				],
			}),
		);
		git(catalog, "init", "-q", "-b", "main");
		git(catalog, "add", ".");
		git(catalog, "commit", "-q", "-m", "init");

		const sync = new MarketplaceSync(
			[{ name: "test", source: catalog, ref: "main" }],
			join(root, "store"),
		);
		await sync.sync();
		expect(sync.list()[0]?.error).toBeUndefined();
		expect(sync.skillRoots()).toHaveLength(1);
		// A second sync (an update) works against the existing checkouts.
		await sync.sync();
		expect(sync.skillRoots()).toHaveLength(1);
		// A fresh instance serves the cache before any network sync.
		const offline = new MarketplaceSync(
			[{ name: "test", source: catalog, ref: "main" }],
			join(root, "store"),
		);
		await offline.loadCached();
		expect(offline.skillRoots()).toHaveLength(1);
	});

	it("records a sync failure instead of throwing", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mkt-"));
		const sync = new MarketplaceSync(
			[{ name: "bad", source: join(root, "missing"), ref: "main" }],
			join(root, "store"),
		);
		await sync.sync();
		expect(sync.list()[0]?.error).toBeTruthy();
	});
});
