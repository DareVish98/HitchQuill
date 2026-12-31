// Builds the app into dist/: the main process, the preload bridge, the
// daemon, and the page. The page shares the editor-free modules of
// HitchQuill Code (its pages' rendering helpers, the city art, the top bar's
// menus and art) rather than copying them, so the two apps look the same.
import {
	chmodSync,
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

export async function buildPage(
	target = resolve(out, "page"),
	extra = [],
	{ web = false } = {},
) {
	mkdirSync(target, { recursive: true });
	await build({
		entryPoints: [
			// In a browser (docs/web-app.md) the page starts with the line to a
			// computer (page/src/web/), then runs main.js over it.
			resolve(root, web ? "page/src/web/index.js" : "page/src/main.js"),
			// Where a connector's sign-in comes back to in a cloud workspace
			// (docs/design/cloud-workspace.md): /app/oauth-callback.html.
			...(web ? [resolve(root, "page/src/web/oauth-callback.js")] : []),
			...extra,
		],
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
	cpSync(
		resolve(root, web ? "page/web.html" : "page/index.html"),
		resolve(target, "index.html"),
	);
	if (web)
		cpSync(
			resolve(root, "page/oauth-callback.html"),
			resolve(target, "oauth-callback.html"),
		);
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

/** The Admin screen: the admin website's pages (apps/admin-web), drawn in
 * the app and served as hq-admin:// (src/admin-protocol.ts). Their server
 * calls go to the app's host, which makes them with the person's sign-in. */
async function buildAdmin() {
	const target = resolve(out, "admin");
	mkdirSync(target, { recursive: true });
	await build({
		entryPoints: [resolve(repo, "apps/admin-web/src/app/main.tsx")],
		bundle: true,
		platform: "browser",
		format: "iife",
		target: "es2022",
		jsx: "automatic",
		minify: true,
		define: { "process.env.NODE_ENV": '"production"' },
		loader: {
			".woff2": "file",
			".woff": "file",
			".svg": "file",
			".png": "file",
		},
		outfile: resolve(target, "admin.js"),
		legalComments: "linked",
		logLevel: "warning",
	});
	// The pages talk to "the editor" (acquireVsCodeApi): here, the app's page
	// around them, which answers with the host's admin.call.
	writeFileSync(
		resolve(target, "host.js"),
		"window.acquireVsCodeApi = () => ({ postMessage: (message) => window.parent.postMessage(message, '*') });\n",
	);
	writeFileSync(
		resolve(target, "index.html"),
		// The admin page is drawn for HitchQuill Code's webviews, which pad the
		// body; in the app it gets the same edges as Headquarters (40px).
		'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/admin.css"><style>body{padding:28px 40px 48px}</style><title>Admin</title></head><body><div id="root"></div><script src="/host.js"></script><script src="/admin.js"></script></body></html>\n',
	);
}

/** The `hqai` CLI (apps/hitchquill-cli), beside the daemon it starts
 * (dist/hitchquill-agent.js), with a launcher that runs it on the app's own
 * Electron as Node. The app links ~/.local/bin/hqai to it (src/host/cli-command.ts),
 * so updating the app updates the CLI. */
async function buildCli() {
	const config = JSON.parse(readFileSync(resolve(out, "config.json"), "utf8"));
	const serverUrl =
		typeof config["hitchquill.artifacts.serverUrl"] === "string"
			? config["hitchquill.artifacts.serverUrl"]
			: "";
	await build({
		entryPoints: [resolve(repo, "apps/hitchquill-cli/src/index.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		external: ["node-pty"],
		define: {
			"process.env.HITCHQUILL_BUILD_SERVER_URL": JSON.stringify(serverUrl),
			HITCHQUILL_CLI_VERSION: JSON.stringify(
				JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version,
			),
		},
		banner: { js: requireBanner },
		outfile: resolve(out, "cli.js"),
		logLevel: "warning",
	});
	mkdirSync(resolve(out, "canvas"), { recursive: true });
	for (const name of ["runtime.js", "worker.js", "canvas.css"])
		cpSync(resolve(media, "canvas", name), resolve(out, "canvas", name));
	cpSync(resolve(media, "tokens.css"), resolve(out, "canvas", "tokens.css"));
	// <app>/Contents/Resources/app/dist/hqai: the app's binary is three levels
	// up, in Contents/MacOS. Links are followed, so ~/.local/bin/hqai works.
	const launcher = resolve(out, "hqai");
	writeFileSync(
		launcher,
		`#!/bin/sh
SELF="$0"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname "$SELF")/$LINK" ;; esac
done
DIR="$(cd "$(dirname "$SELF")" && pwd)"
CONTENTS="$(cd "$DIR/../../.." && pwd)"
APP="$(ls "$CONTENTS/MacOS" 2>/dev/null | grep -v '^\\.' | head -1)"
if [ -n "$APP" ] && [ -x "$CONTENTS/MacOS/$APP" ]; then
  export ELECTRON_RUN_AS_NODE=1
  # The keychain's certificates too, as the app trusts (src/system-ca.ts).
  export NODE_USE_SYSTEM_CA="\${NODE_USE_SYSTEM_CA:-1}"
  exec "$CONTENTS/MacOS/$APP" "$DIR/cli.js" "$@"
fi
exec node "$DIR/cli.js" "$@"
`,
	);
	chmodSync(launcher, 0o755);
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
			// "vscode" is only required by the shared MCP sign-in when no browser
			// opener is passed, which the app always passes.
			external: ["electron", "node-pty", "vscode"],
			banner: { js: requireBanner },
			outfile: resolve(out, "main.mjs"),
			logLevel: "warning",
		}),
		// The host without a window (docs/web-app.md): `node dist/headless.mjs`.
		build({
			entryPoints: [resolve(root, "src/headless.ts")],
			bundle: true,
			platform: "node",
			format: "esm",
			external: ["node-pty", "vscode"],
			// No Electron here: what would need it says so (electron-stub.mjs).
			alias: { electron: resolve(root, "scripts/electron-stub.mjs") },
			define: {
				HITCHQUILL_VERSION: JSON.stringify(
					JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
						.version,
				),
			},
			banner: { js: requireBanner },
			outfile: resolve(out, "headless.mjs"),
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
		buildCli(),
		buildPage(),
		// The same page for a browser (docs/web-app.md), beside the app's.
		buildPage(resolve(out, "web"), [], { web: true }),
		buildAdmin(),
	]);
}

/** HitchQuill in the browser: the page alone, for the website to serve at
 * /app (`node scripts/build.mjs --web <folder>`, default dist/web). */
export async function buildWeb(target = resolve(out, "web")) {
	rmSync(target, { recursive: true, force: true });
	await buildPage(target, [], { web: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const at = process.argv.indexOf("--web");
	if (at >= 0)
		await buildWeb(
			process.argv[at + 1] ? resolve(process.argv[at + 1]) : undefined,
		);
	else await buildAll();
}
