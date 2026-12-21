// Builds the app into dist/: the main process, the preload bridge, the
// daemon, and the page. The page shares the editor-free modules of
// HitchQuill Code (its pages' rendering helpers, the city art, the top bar's
// menus and art) rather than copying them, so the two apps look the same.
import {
	cpSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(root, "../..");
const out = resolve(root, "dist");
const media = resolve(repo, "apps/hitchquill-code/extension/media");
const titlebar = resolve(
	repo,
	"vendor/code-oss/src/vs/workbench/browser/parts/titlebar",
);
const codicons = dirname(
	createRequire(import.meta.url).resolve("@vscode/codicons/dist/codicon.css"),
);
const requireBanner =
	"import { createRequire as __hqRequire } from 'node:module'; const require = __hqRequire(import.meta.url);";

/** The top bar's wordmark, icons and screens, read from the editor's shell so
 * both apps draw the same ones. */
function shellArt() {
	const source = readFileSync(resolve(titlebar, "hitchquillShell.ts"), "utf8");
	const grab = (name) => {
		const match = source.match(
			new RegExp(
				`const ${name}[^=]*= (\\[[\\s\\S]*?\\n\\]|\\{[\\s\\S]*?\\n\\});`,
			),
		);
		if (!match) throw new Error(`hitchquillShell.ts has no ${name}`);
		return match[1];
	};
	return `const localize = (_key, text) => text;
export const WORDMARK = ${grab("WORDMARK")};
export const ICONS = ${grab("ICONS")};
export const TABS = ${grab("TABS")};`;
}

/** The editor theme's colours as the CSS variables the shared styles use. */
function themeCss(file, scheme) {
	const json = JSON.parse(readFileSync(resolve(media, file), "utf8"));
	const vars = Object.entries(json.colors)
		.map(([key, value]) => `\t--vscode-${key.replaceAll(".", "-")}: ${value};`)
		.join("\n");
	return `:root[data-theme="${scheme}"] {\n\tcolor-scheme: ${scheme};\n${vars}\n\t--vscode-font-family: "Hanken Grotesk", -apple-system, system-ui, sans-serif;\n\t--vscode-font-size: 13px;\n\t--vscode-font-weight: normal;\n\t--vscode-editor-font-family: "SF Mono", Menlo, monospace;\n\t--vscode-editor-font-size: 12px;\n}\n`;
}

const shared = {
	name: "hitchquill-shared",
	setup(context) {
		context.onResolve({ filter: /^hq:shell-art$/ }, () => ({
			path: "shell-art",
			namespace: "hq",
		}));
		context.onLoad({ filter: /.*/, namespace: "hq" }, () => ({
			contents: shellArt(),
			loader: "js",
		}));
		// "@media/x" is HitchQuill Code's page folder; "@menus" its menus.
		context.onResolve({ filter: /^@media\// }, (args) => ({
			path: resolve(media, args.path.slice("@media/".length)),
		}));
		context.onResolve({ filter: /^@shell\// }, (args) => ({
			path: resolve(
				repo,
				"apps/hitchquill-code/extension/src",
				`${args.path.slice("@shell/".length)}.ts`,
			),
		}));
		context.onResolve({ filter: /^@menus$/ }, () => ({
			path: resolve(titlebar, "hitchquillMenuView.ts"),
		}));
	},
};

export async function buildPage(target = resolve(out, "page"), extra = []) {
	mkdirSync(target, { recursive: true });
	await build({
		entryPoints: [resolve(root, "page/src/main.js"), ...extra],
		bundle: true,
		platform: "browser",
		format: "esm",
		target: "chrome130",
		plugins: [shared],
		outdir: target,
		entryNames: "[name]",
		loader: {
			".svg": "text",
			".woff2": "file",
			".ttf": "file",
			".png": "file",
		},
		logLevel: "warning",
	});
	cpSync(resolve(root, "page/index.html"), resolve(target, "index.html"));
	cpSync(resolve(media, "tokens.css"), resolve(target, "tokens.css"));
	cpSync(
		resolve(titlebar, "media/hitchquillShell.css"),
		resolve(target, "shell.css"),
	);
	cpSync(resolve(media, "fonts"), resolve(target, "fonts"), {
		recursive: true,
	});
	mkdirSync(resolve(target, "codicons"), { recursive: true });
	for (const name of ["codicon.css", "codicon.ttf"])
		cpSync(resolve(codicons, name), resolve(target, "codicons", name));
	writeFileSync(
		resolve(target, "theme.css"),
		themeCss("hitchquill-soft-dark.json", "dark") +
			themeCss("hitchquill-light.json", "light"),
	);
}

/** The build's settings beside the main bundle: HitchQuill Code's defaults
 * with an organisation's distribution merged over them, as its build does
 * (HITCHQUILL_DISTRIBUTION_DIR), and the keys updates are checked with. */
function writeBuildConfig() {
	const extension = resolve(repo, "apps/hitchquill-code/extension");
	const read = (path) => {
		try {
			return JSON.parse(readFileSync(path, "utf8"));
		} catch {
			return {};
		}
	};
	const distribution = process.env.HITCHQUILL_DISTRIBUTION_DIR
		? read(resolve(process.env.HITCHQUILL_DISTRIBUTION_DIR, "config.json"))
		: {};
	writeFileSync(
		resolve(out, "config.json"),
		`${JSON.stringify({ ...read(resolve(extension, "config.json")), ...distribution }, null, "\t")}\n`,
	);
	const keys = resolve(extension, "update-trusted-keys.json");
	try {
		cpSync(keys, resolve(out, "update-trusted-keys.json"));
	} catch {
		// No trusted keys in this checkout: update checks stay off.
	}
}

async function buildAll() {
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	writeBuildConfig();
	await Promise.all([
		build({
			entryPoints: [resolve(root, "src/main.ts")],
			bundle: true,
			platform: "node",
			format: "esm",
			external: ["electron", "node-pty"],
			banner: { js: requireBanner },
			outfile: resolve(out, "main.mjs"),
			logLevel: "warning",
		}),
		build({
			entryPoints: [resolve(root, "src/preload.ts")],
			bundle: true,
			platform: "node",
			format: "cjs",
			external: ["electron"],
			outfile: resolve(out, "preload.cjs"),
			logLevel: "warning",
		}),
		build({
			entryPoints: [resolve(repo, "apps/agent-daemon/src/index.ts")],
			bundle: true,
			platform: "node",
			format: "esm",
			external: ["node-pty"],
			banner: { js: requireBanner },
			outfile: resolve(out, "hitchquill-agent.js"),
			logLevel: "warning",
		}),
		buildPage(),
	]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildAll();
