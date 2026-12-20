/**
 * Repository cities: which city a folder belongs to, and what that city looks
 * like. Pure: the caller reads git and the files (see repoCities.ts).
 *
 * One repository is one city. Clones, worktrees and branches of a repository
 * share it, because the city is keyed by the remote (host and path), not by
 * the folder. A repository with no remote is keyed by its git folder; a folder
 * that is not a repository by its path. Work outside any repository is the
 * Personal city.
 *
 * The look is worked out from what the repository does (its files,
 * dependencies, CI and README), and the colours from its key, so two backend
 * repositories share an industrial style but not a palette, and the same
 * repository looks the same on every machine. The person can override both.
 */

export const PERSONAL_CITY = "personal";

export type Purpose =
	| "backend"
	| "frontend"
	| "ai"
	| "data"
	| "infra"
	| "mobile"
	| "docs"
	| "general";

/** The architecture each purpose builds; the page draws one per style. */
export const STYLE: Record<Purpose | "personal", string> = {
	backend: "Industrial works",
	frontend: "Glass studios",
	ai: "Research labs",
	data: "Data harbour",
	infra: "Control towers",
	mobile: "Compact campus",
	docs: "Library quarter",
	general: "Office district",
	personal: "Garden office",
};

/** Where each purpose's colours sit on the colour wheel (degrees). */
const HUE: Record<Purpose | "personal", [number, number]> = {
	backend: [18, 42],
	frontend: [190, 230],
	ai: [265, 300],
	data: [200, 225],
	infra: [35, 55],
	mobile: [160, 185],
	docs: [40, 60],
	general: [5, 25],
	personal: [120, 150],
};

/**
 * The key of the remote: `host/path`, lowercase host, no scheme, user,
 * password, port or `.git`. `git@host:team/repo.git`,
 * `https://user:token@host/team/repo` and `ssh://git@host:22/team/repo`
 * all give `host/team/repo`. Undefined for anything that is not a remote.
 */
export function remoteKey(url: string | undefined): string | undefined {
	const raw = url?.trim();
	if (!raw) return undefined;
	let host: string;
	let path: string;
	const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
	if (scp && !/^[a-z]+:\/\//i.test(raw)) {
		host = scp[1];
		path = scp[2];
	} else {
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			return undefined;
		}
		if (parsed.protocol === "file:" || !parsed.hostname) return undefined;
		host = parsed.hostname;
		path = parsed.pathname;
	}
	path = path
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.replace(/\/{2,}/g, "/");
	if (!path || /(^|\/)\.\.(\/|$)/.test(path)) return undefined;
	return `${host.toLowerCase()}/${path}`;
}

/** A short stable hash (FNV-1a, 32-bit) for colours and local keys. */
export function stableHash(text: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash >>> 0;
}

/**
 * The city a folder belongs to. `remote` is the origin URL, `commonDir` the
 * shared git folder (`git rev-parse --git-common-dir`, absolute), `root` the
 * folder. The home folder (or no folder) is Personal.
 */
export function cityKey(input: {
	root?: string;
	home?: string;
	remote?: string;
	commonDir?: string;
}): string {
	const root = input.root?.replace(/[\\/]+$/, "");
	if (!root || (input.home && root === input.home.replace(/[\\/]+$/, "")))
		return PERSONAL_CITY;
	const remote = remoteKey(input.remote);
	if (remote) return `git:${remote}`;
	if (input.commonDir)
		return `local:${stableHash(input.commonDir.replace(/[\\/]+$/, "")).toString(36)}`;
	return `local:${stableHash(root).toString(36)}`;
}

/** The name a city is shown with: the repository's last path segment. */
export function cityName(key: string, root?: string): string {
	if (key === PERSONAL_CITY) return "Personal";
	const fromKey = key.startsWith("git:") ? key.split("/").pop() : undefined;
	const fromRoot = root?.split(/[\\/]/).filter(Boolean).pop();
	const name = (fromKey || fromRoot || "Repository").replace(/[-_.]+/g, " ");
	return name.charAt(0).toUpperCase() + name.slice(1);
}

/** What was read from a repository to tell what it does. */
export type RepoFacts = {
	/** Relative paths of files, a few levels deep (bounded by the reader). */
	files: string[];
	/** Dependency names from package.json, requirements, pyproject, go.mod... */
	dependencies: string[];
	/** The start of the README, if there is one. */
	readme?: string;
	/** Package names this repository publishes (see `providesFrom`). */
	provides?: string[];
};

/** A test gives true/false or a strength (1 is a full match). */
type Signal = {
	purpose: Purpose;
	weight: number;
	test: (facts: Prepared) => boolean | number;
};
type Prepared = {
	files: string[];
	deps: Set<string>;
	readme: string;
	exts: Map<string, number>;
};

const has = (facts: Prepared, pattern: RegExp) =>
	facts.files.some((file) => pattern.test(file));
const dep = (facts: Prepared, ...names: string[]) =>
	names.some((name) =>
		[...facts.deps].some(
			(item) =>
				item === name ||
				item.startsWith(`${name}/`) ||
				item.startsWith(`@${name}/`),
		),
	);
/**
 * How strongly the README says it: distinct terms it uses, those in its
 * opening (the title and first paragraph, where a README says what the
 * project is) counting double. Capped, so a long README is not louder.
 */
const words = (facts: Prepared, pattern: RegExp) => {
	const global = new RegExp(
		pattern.source,
		`${pattern.flags.replace("g", "")}g`,
	);
	const terms = (text: string) =>
		new Set([...text.matchAll(global)].map((match) => match[0].toLowerCase()));
	const opening = terms(facts.readme.slice(0, 800));
	const rest = [...terms(facts.readme)].filter((term) => !opening.has(term));
	return Math.min(opening.size * 2 + rest.length, 6) / 2;
};
const share = (facts: Prepared, ...exts: string[]) => {
	const total =
		[...facts.exts.values()].reduce((sum, count) => sum + count, 0) || 1;
	return exts.reduce((sum, ext) => sum + (facts.exts.get(ext) ?? 0), 0) / total;
};

const SIGNALS: Signal[] = [
	// AI and machine learning
	{
		purpose: "ai",
		weight: 4,
		test: (f) =>
			dep(
				f,
				"torch",
				"tensorflow",
				"transformers",
				"jax",
				"keras",
				"scikit-learn",
				"sklearn",
				"openai",
				"anthropic",
				"langchain",
				"llama-index",
				"vllm",
				"@anthropic-ai/sdk",
				"ai",
			),
	},
	{
		purpose: "ai",
		weight: 2,
		test: (f) =>
			has(f, /\.ipynb$/i) || has(f, /(^|\/)(models?|training|notebooks)\//i),
	},
	{
		purpose: "ai",
		weight: 3,
		test: (f) =>
			words(
				f,
				/\b(machine learning|deep learning|neural|llm|language model|inference|fine-?tun|embeddings?|agents?\b|ai\b)/i,
			),
	},
	// Data engineering
	{
		purpose: "data",
		weight: 4,
		test: (f) =>
			dep(
				f,
				"pyspark",
				"dbt-core",
				"apache-airflow",
				"airflow",
				"dagster",
				"prefect",
				"pandas",
				"polars",
				"duckdb",
				"kafka-python",
				"databricks-sdk",
				"snowflake-connector-python",
			),
	},
	{
		purpose: "data",
		weight: 2,
		test: (f) =>
			has(
				f,
				/(^|\/)(dbt_project\.yml|dags\/|pipelines?\/|etl\/|warehouse\/)/i,
			) || has(f, /\.sql$/i),
	},
	{
		purpose: "data",
		weight: 3,
		test: (f) =>
			words(
				f,
				/\b(data (pipeline|warehouse|lake|platform)|etl|elt|ingest|schema|analytics|spark|databricks)\b/i,
			),
	},
	// Infrastructure and DevOps
	// Most services ship a chart or a Dockerfile to deploy themselves: that
	// only makes a repository infrastructure when deployment is most of it.
	{
		purpose: "infra",
		weight: 4,
		test: (f) =>
			(has(f, /\.tf$/i) ||
				has(
					f,
					/(^|\/)(Chart\.yaml|helm\/|charts\/|k8s\/|kubernetes\/|ansible\/|terraform\/)/i,
				)) &&
			(share(f, ".tf", ".hcl", ".yaml", ".yml", ".sh", ".tpl") > 0.35
				? 1
				: 0.25),
	},
	{
		purpose: "infra",
		weight: 2,
		test: (f) =>
			has(f, /(^|\/)(Dockerfile|docker-compose\.ya?ml)$/i) &&
			share(f, ".yaml", ".yml", ".tf", ".sh") > 0.3,
	},
	{
		purpose: "infra",
		weight: 3,
		test: (f) =>
			words(
				f,
				/\b(kubernetes|terraform|helm|infrastructure|devops|deployment|cluster|ci\/cd|observability)\b/i,
			),
	},
	// Mobile
	{
		purpose: "mobile",
		weight: 5,
		test: (f) =>
			has(
				f,
				/(^|\/)(AndroidManifest\.xml|Podfile|pubspec\.yaml|[^/]+\.xcodeproj\/)/i,
			) || dep(f, "react-native", "expo", "@capacitor/core"),
	},
	{
		purpose: "mobile",
		weight: 2,
		test: (f) => share(f, ".swift", ".kt", ".dart") > 0.3,
	},
	{
		purpose: "mobile",
		weight: 2,
		test: (f) => words(f, /\b(ios|android|mobile app|iphone)\b/i),
	},
	// Frontend and design
	{
		purpose: "frontend",
		weight: 4,
		test: (f) =>
			dep(
				f,
				"react",
				"vue",
				"svelte",
				"@angular/core",
				"next",
				"nuxt",
				"vite",
				"tailwindcss",
				"astro",
				"solid-js",
			),
	},
	{
		purpose: "frontend",
		weight: 2,
		test: (f) =>
			share(f, ".tsx", ".jsx", ".vue", ".svelte", ".css", ".scss", ".html") >
			0.25,
	},
	{
		purpose: "frontend",
		weight: 2,
		test: (f) =>
			words(
				f,
				/\b(ui|user interface|design system|frontend|front-end|website|web app|components?|figma)\b/i,
			),
	},
	// Backend services and APIs
	{
		purpose: "backend",
		weight: 3,
		test: (f) =>
			dep(
				f,
				"express",
				"fastify",
				"koa",
				"@nestjs/core",
				"fastapi",
				"flask",
				"django",
				"spring-boot",
				"gin",
				"echo",
				"actix-web",
				"axum",
				"grpc",
				"@grpc/grpc-js",
				"pg",
				"prisma",
				"sqlalchemy",
			),
	},
	{
		purpose: "backend",
		weight: 2,
		test: (f) =>
			share(f, ".go", ".java", ".cs", ".rs", ".rb", ".scala") > 0.3 ||
			has(f, /(^|\/)(api|server|services?)\//i),
	},
	{
		purpose: "backend",
		weight: 2,
		test: (f) =>
			words(
				f,
				/\b(api|service|server|backend|back-end|microservice|endpoint|daemon)\b/i,
			),
	},
	// Documentation
	{
		purpose: "docs",
		weight: 3,
		test: (f) => share(f, ".md", ".mdx", ".rst", ".adoc") > 0.5,
	},
	{
		purpose: "docs",
		weight: 3,
		test: (f) =>
			has(
				f,
				/(^|\/)(mkdocs\.yml|docusaurus\.config\.[jt]s|conf\.py|_config\.yml|book\.toml)$/i,
			),
	},
	{
		purpose: "docs",
		weight: 2,
		test: (f) =>
			words(f, /\b(documentation|handbook|guide|wiki|knowledge base|notes)\b/i),
	},
];

export type PurposeResult = {
	purpose: Purpose;
	/** Every purpose that scored, strongest first: a city can grow districts for each. */
	traits: Purpose[];
	/** One line from the README (its first heading or sentence), if any. */
	summary?: string;
};

/** What the repository does, from its files, dependencies and README. */
export function detectPurpose(facts: RepoFacts): PurposeResult {
	const files = facts.files.slice(0, 4000);
	const exts = new Map<string, number>();
	for (const file of files) {
		const match = /(\.[a-z0-9]+)$/i.exec(file);
		if (match)
			exts.set(
				match[1].toLowerCase(),
				(exts.get(match[1].toLowerCase()) ?? 0) + 1,
			);
	}
	const prepared: Prepared = {
		files,
		deps: new Set(
			facts.dependencies
				.map((name) => name.trim().toLowerCase())
				.filter(Boolean),
		),
		readme: (facts.readme ?? "").slice(0, 6000),
		exts,
	};
	const scores = new Map<Purpose, number>();
	for (const signal of SIGNALS) {
		const result = signal.test(prepared);
		const strength =
			result === true ? 1 : typeof result === "number" ? result : 0;
		if (strength > 0)
			scores.set(
				signal.purpose,
				(scores.get(signal.purpose) ?? 0) + signal.weight * strength,
			);
	}
	const traits = [...scores.entries()]
		.filter(([, score]) => score >= 3)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([purpose]) => purpose);
	return {
		purpose: traits[0] ?? "general",
		traits,
		summary: readmeSummary(facts.readme),
	};
}

/** The README's first real line: a heading's text or the first sentence. */
export function readmeSummary(readme: string | undefined): string | undefined {
	if (!readme) return undefined;
	const lines = readme
		.replace(/<!--[\s\S]*?-->/g, "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !/^(!\[|\[!\[|<|```|---|===|\|)/.test(line));
	// Prefer the first prose line after the title; fall back to the title.
	const prose = lines.find((line) => !line.startsWith("#"));
	const title = lines.find((line) => line.startsWith("#"));
	const pick = (prose ?? title ?? "")
		.replace(/^#+\s*/, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/[*_`]/g, "")
		.replace(/\p{Cc}/gu, "")
		.trim();
	if (!pick) return undefined;
	const sentence = /^(.{20,}?[.!?])(\s|$)/.exec(pick)?.[1] ?? pick;
	return sentence.length > 120
		? `${sentence.slice(0, 117).trimEnd()}…`
		: sentence;
}

export type Palette = {
	/** Lights, flags and the city's label. */
	accent: string;
	/** Window glow. */
	glow: string;
	/** Facade tint. */
	wall: string;
	/** Island ground. */
	ground: string;
};

function hsl(h: number, s: number, l: number): string {
	const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
	const channel = (n: number) => {
		const k = (n + h / 30) % 12;
		const value = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(value * 255)
			.toString(16)
			.padStart(2, "0");
	};
	return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** The city's colours: its purpose picks the range, its key the spot in it. */
export function paletteFor(
	key: string,
	purpose: Purpose | "personal",
): Palette {
	const [low, high] = HUE[purpose];
	const hash = stableHash(key);
	const hue = low + ((hash % 1000) / 1000) * (high - low);
	const tone = (hash >>> 10) % 3;
	return {
		accent: hsl(hue, 78 - tone * 6, 62),
		glow: hsl(hue, 85, 72 + tone * 3),
		wall: hsl(hue, 10 + tone * 3, 30 + tone * 2),
		ground: hsl(hue, 18, 17 + tone),
	};
}

export type CityLook = {
	style: string;
	purpose: Purpose | "personal";
	palette: Palette;
};

/** The look the city gets unless the person chose another. */
export function cityLook(
	key: string,
	purpose: PurposeResult | undefined,
): CityLook {
	const chosen =
		key === PERSONAL_CITY ? "personal" : (purpose?.purpose ?? "general");
	return {
		style: STYLE[chosen],
		purpose: chosen,
		palette: paletteFor(key, chosen),
	};
}

/** A person's override of a look, kept only when it is one the page can draw. */
export function cleanCityLook(value: unknown, fallback: CityLook): CityLook {
	const item = (value && typeof value === "object" ? value : {}) as Record<
		string,
		unknown
	>;
	const purpose =
		typeof item.purpose === "string" && item.purpose in STYLE
			? (item.purpose as Purpose | "personal")
			: fallback.purpose;
	const colour = (text: unknown, other: string) =>
		typeof text === "string" && /^#[0-9a-f]{6}$/i.test(text)
			? text.toLowerCase()
			: other;
	const base =
		purpose === fallback.purpose
			? fallback.palette
			: paletteFor(`${purpose}:${fallback.palette.accent}`, purpose);
	const palette = (
		item.palette && typeof item.palette === "object" ? item.palette : {}
	) as Record<string, unknown>;
	return {
		style: STYLE[purpose],
		purpose,
		palette: {
			accent: colour(palette.accent, base.accent),
			glow: colour(palette.glow, base.glow),
			wall: colour(palette.wall, base.wall),
			ground: colour(palette.ground, base.ground),
		},
	};
}

export type IslandPlot = { x: number; y: number };

/**
 * Stable island positions on the world grid. The anchor city sits in the
 * middle, others take free rings around it, Personal stays south-west.
 * A city keeps its plot once it has one; moved plots are the person's.
 */
export function placeIslands(
	keys: string[],
	saved: Record<string, IslandPlot>,
	anchor?: string,
): Record<string, IslandPlot> {
	const plots: Record<string, IslandPlot> = {};
	const taken = new Set<string>();
	const at = (plot: IslandPlot) => `${plot.x},${plot.y}`;
	for (const key of keys) {
		const plot = saved[key];
		if (
			plot &&
			Number.isInteger(plot.x) &&
			Number.isInteger(plot.y) &&
			!taken.has(at(plot))
		) {
			plots[key] = { x: plot.x, y: plot.y };
			taken.add(at(plot));
		}
	}
	const rings: IslandPlot[] = [{ x: 0, y: 0 }];
	for (let radius = 1; radius <= 6; radius++)
		for (let x = -radius; x <= radius; x++)
			for (let y = -radius; y <= radius; y++)
				if (Math.max(Math.abs(x), Math.abs(y)) === radius) rings.push({ x, y });
	const ordered = [
		...(anchor && keys.includes(anchor) ? [anchor] : []),
		...keys.filter((key) => key !== anchor && key !== PERSONAL_CITY).sort(),
		...(keys.includes(PERSONAL_CITY) && anchor !== PERSONAL_CITY
			? [PERSONAL_CITY]
			: []),
	];
	for (const key of ordered) {
		if (plots[key]) continue;
		const prefer =
			key === PERSONAL_CITY
				? [
						{ x: -1, y: 1 },
						{ x: -2, y: 1 },
						{ x: -2, y: 2 },
					]
				: [];
		const free = [
			...prefer,
			...rings.filter(
				(plot) => !(anchor && key !== anchor && plot.x === 0 && plot.y === 0),
			),
		].find((plot) => !taken.has(at(plot)));
		if (!free) continue;
		plots[key] = free;
		taken.add(at(free));
	}
	return plots;
}

/** True for a worktree checkout, which never becomes the city's primary. */
export function isWorktreePath(root: string): boolean {
	return /[\\/](?:\.hitchquill|\.claude|\.codex)[\\/]worktrees[\\/]/.test(root);
}

/** Dependency names from the manifests at the top of the repository and one level down. */
export function dependenciesFrom(
	manifests: { name: string; body: string }[],
): string[] {
	const names = new Set<string>();
	for (const { name, body } of manifests) {
		const file = name.split("/").pop() ?? name;
		if (file === "package.json") {
			try {
				const json = JSON.parse(body) as Record<
					string,
					Record<string, unknown> | undefined
				>;
				for (const field of [
					"dependencies",
					"devDependencies",
					"peerDependencies",
				])
					for (const dep of Object.keys(json[field] ?? {})) names.add(dep);
			} catch {}
		} else if (/^requirements.*\.txt$/.test(file)) {
			for (const line of body.split(/\r?\n/)) {
				const dep = /^\s*([A-Za-z0-9_.-]+)/.exec(line)?.[1];
				if (dep) names.add(dep.toLowerCase());
			}
		} else if (file === "pyproject.toml" || file === "Pipfile") {
			for (const match of body.matchAll(
				/["']?([A-Za-z0-9_.-]+)\s*(?:[<>=~!^]|["']\s*=|\s*=\s*["'{])/g,
			))
				names.add(match[1].toLowerCase());
		} else if (file === "go.mod") {
			for (const match of body.matchAll(
				/^\s*(?:require\s+)?([\w.-]+\/[\w./-]+)\s+v/gm,
			)) {
				const path = match[1].split("/");
				names.add(path.slice(-1)[0].toLowerCase());
				names.add(match[1].toLowerCase());
			}
		} else if (file === "Cargo.toml") {
			const deps = /\[(?:dev-)?dependencies\]([\s\S]*?)(?:\n\[|$)/g;
			for (const block of body.matchAll(deps))
				for (const match of block[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm))
					names.add(match[1].toLowerCase());
		} else if (file.endsWith(".csproj")) {
			for (const match of body.matchAll(
				/PackageReference\s+Include="([^"]+)"/g,
			))
				names.add(match[1].toLowerCase());
		} else if (
			file === "pom.xml" ||
			file === "build.gradle" ||
			file === "build.gradle.kts"
		) {
			for (const match of body.matchAll(
				/(?:<artifactId>|['"][\w.-]+:)([\w.-]+)/g,
			))
				names.add(match[1].toLowerCase());
		}
	}
	return [...names];
}

/**
 * The names a repository publishes for others to depend on: its package's
 * own name in each manifest. Only names that are hard to share by chance
 * (scoped, dotted, hyphenated or a module path) count, so two repositories
 * that both call their app "web" are not joined.
 */
export function providesFrom(
	manifests: { name: string; body: string }[],
): string[] {
	const names = new Set<string>();
	const add = (value: string | undefined) => {
		const name = value?.trim().toLowerCase();
		if (name && name.length >= 3 && /[@/.-]/.test(name)) names.add(name);
	};
	for (const { name, body } of manifests) {
		const file = name.split("/").pop() ?? name;
		if (file === "package.json") {
			try {
				const json = JSON.parse(body) as { name?: unknown; private?: unknown };
				if (typeof json.name === "string") add(json.name);
			} catch {}
		} else if (file === "go.mod") add(/^\s*module\s+(\S+)/m.exec(body)?.[1]);
		else if (file === "pyproject.toml")
			add(
				/^\[(?:project|tool\.poetry)\][^[]*?^\s*name\s*=\s*["']([^"']+)["']/ms.exec(
					body,
				)?.[1],
			);
		else if (file === "Cargo.toml")
			add(
				/^\[package\][^[]*?^\s*name\s*=\s*["']([^"']+)["']/ms.exec(body)?.[1],
			);
		else if (file.endsWith(".csproj"))
			add(
				/<PackageId>([^<]+)<\/PackageId>/.exec(body)?.[1] ??
					file.replace(/\.csproj$/, ""),
			);
	}
	return [...names];
}

/** A road on the map: `from` depends on a package `to` publishes. */
export type CityRoute = { from: string; to: string; via: string[] };

/**
 * The roads between cities, read from their manifests only: a city that
 * lists another's published package among its dependencies. Nothing is
 * guessed from names or chats.
 */
export function routesBetween(
	cities: { key: string; provides: string[]; uses: string[] }[],
): CityRoute[] {
	const routes: CityRoute[] = [];
	for (const from of cities) {
		const uses = new Set(from.uses.map((name) => name.toLowerCase()));
		for (const to of cities) {
			if (to.key === from.key) continue;
			const via = to.provides.filter((name) => uses.has(name)).sort();
			if (via.length) routes.push({ from: from.key, to: to.key, via });
		}
	}
	return routes.sort(
		(a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
	);
}

/**
 * The city a scheduled task, cloud task or chat folder belongs to: the one
 * whose folders hold the path, or whose remote the URL names. Anything else
 * (no folder, a folder no city knows) lives in Personal.
 */
export function ownerOf(
	place: string | undefined,
	cities: { key: string; roots: string[] }[],
): string {
	if (!place) return PERSONAL_CITY;
	if (/^(https?:|ssh:|git@|git:)/.test(place)) {
		const key = remoteKey(place);
		const found = key && cities.find((city) => city.key === `git:${key}`);
		return found ? found.key : PERSONAL_CITY;
	}
	const path = place.replace(/[\\/]+$/, "");
	let best: { key: string; length: number } | undefined;
	for (const city of cities) {
		if (city.key === PERSONAL_CITY) continue;
		for (const root of city.roots) {
			const base = root.replace(/[\\/]+$/, "");
			if (
				(path === base ||
					path.startsWith(`${base}/`) ||
					path.startsWith(`${base}\\`)) &&
				base.length > (best?.length ?? -1)
			)
				best = { key: city.key, length: base.length };
		}
	}
	return best?.key ?? PERSONAL_CITY;
}

/**
 * What Personal has learned from its own chats: the kinds of work the
 * titles talk about, by the same signals a README is read with. Personal
 * keeps its garden; the traits show what grows there.
 */
export function learnFromChats(titles: string[]): {
	traits: Purpose[];
	summary?: string;
} {
	const text = titles
		.map((title) => title.trim())
		.filter(Boolean)
		.slice(0, 300)
		.join(". ");
	if (titles.length < 3 || !text) return { traits: [] };
	const found = detectPurpose({ files: [], dependencies: [], readme: text });
	const traits = found.traits
		.filter((trait) => trait !== "general")
		.slice(0, 3);
	return traits.length
		? {
				traits,
				summary: `Mostly ${traits.map((trait) => TRAIT_WORDS[trait]).join(", ")} work, from your chats here`,
			}
		: { traits: [] };
}

const TRAIT_WORDS: Record<Purpose, string> = {
	backend: "service",
	frontend: "interface",
	ai: "AI and agent",
	data: "data",
	infra: "infrastructure",
	mobile: "mobile",
	docs: "writing",
	general: "general",
};
