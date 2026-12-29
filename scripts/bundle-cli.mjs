#!/usr/bin/env node
// Bundles the `hqai` CLI and its daemon into an app, so installing the app
// can put a `hqai` command on the PATH. Output: <extension>/cli/ for
// HitchQuill Code, or the folder HITCHQUILL_CLI_OUT_DIR names (the HitchQuill
// app's dist/cli), with index.js, hitchquill-agent.js, canvas assets and a
// `hqai` launcher that runs them under the app's own Node (no separate Node
// install needed). `bundleCli(out)` does the same from another build script.
import {
	chmod,
	copyFile,
	mkdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extension = process.env.HITCHQUILL_CODE_EXTENSION_DIR
	? path.resolve(root, process.env.HITCHQUILL_CODE_EXTENSION_DIR)
	: path.join(root, "apps", "hitchquill-code", "extension");

const pkg = (name, file) => path.join(root, "packages", name, "src", file);
const alias = {
	"@hitchquill/core/hook-runtime": pkg("core", "hook-runtime.ts"),
	"@hitchquill/core/learned-memory": pkg("core", "learned-memory.ts"),
	"@hitchquill/core/legacy": pkg("core", "legacy.ts"),
	"@hitchquill/core/pricing": pkg("core", "pricing.ts"),
	"@hitchquill/core/schedule": pkg("core", "schedule.ts"),
	"@hitchquill/core/shell-command": pkg("core", "shell-command.ts"),
	"@hitchquill/core/support": pkg("core", "support.ts"),
	"@hitchquill/core/usage-audit": pkg("core", "usage-audit.ts"),
	"@hitchquill/core": pkg("core", "index.ts"),
	"@hitchquill/client": pkg("client", "index.ts"),
	"@hitchquill/harness-sdk": pkg("harness-sdk", "index.ts"),
	"@hitchquill/harness-opencode": pkg("harness-opencode", "index.ts"),
	"@hitchquill/protocol": pkg("protocol", "index.ts"),
	"@hitchquill/sdk": pkg("sdk-typescript", "index.ts"),
};
/** Writes the CLI, its daemon, the canvas assets and the launcher to `out`. */
export async function bundleCli(out = path.join(extension, "cli")) {
	await rm(out, { recursive: true, force: true });
	await mkdir(path.join(out, "canvas"), { recursive: true });
	// The server the CLI and its daemon use when nothing else names one: the
	// extension's config.json default, which an organisation's build sets through
	// HITCHQUILL_DISTRIBUTION_DIR (merged into the staged copy before this runs).
	// A CLI built on its own reads the distribution's config.json directly.
	const distributionDefaults = process.env.HITCHQUILL_DISTRIBUTION_DIR
		? JSON.parse(
				await readFile(
					path.join(process.env.HITCHQUILL_DISTRIBUTION_DIR, "config.json"),
					"utf8",
				).catch(() => "{}"),
			)
		: {};
	const extensionDefaults = {
		...JSON.parse(await readFile(path.join(extension, "config.json"), "utf8")),
		...distributionDefaults,
	};
	const buildServerUrl =
		typeof extensionDefaults["hitchquill.artifacts.serverUrl"] === "string"
			? extensionDefaults["hitchquill.artifacts.serverUrl"]
			: "";
	const common = {
		bundle: true,
		define: {
			"process.env.HITCHQUILL_BUILD_SERVER_URL": JSON.stringify(buildServerUrl),
		},
		platform: "node",
		format: "esm",
		target: "node22",
		external: ["node-pty"],
		alias,
		sourcemap: false,
		legalComments: "none",
		banner: {
			js: 'import { createRequire as __hitchquillCreateRequire } from "node:module"; const require = __hitchquillCreateRequire(import.meta.url);',
		},
	};
	await build({
		...common,
		entryPoints: [path.join(root, "apps", "hitchquill-cli", "src", "index.ts")],
		outfile: path.join(out, "index.js"),
	});
	await build({
		...common,
		entryPoints: [path.join(root, "apps", "agent-daemon", "src", "index.ts")],
		outfile: path.join(out, "hitchquill-agent.js"),
	});
	await writeFile(path.join(out, "package.json"), '{"type":"module"}\n');
	const media = path.join(extension, "media");
	for (const name of ["runtime.js", "worker.js", "canvas.css"])
		await copyFile(
			path.join(media, "canvas", name),
			path.join(out, "canvas", name),
		);
	await copyFile(
		path.join(media, "tokens.css"),
		path.join(out, "canvas", "tokens.css"),
	);

	// Runs the CLI under the app's own Node. The launcher is somewhere inside
	// <app>/Contents (HitchQuill Code: Resources/app/extensions/hitchquill/cli;
	// the HitchQuill app: Resources/app/dist/cli), so it walks up to Contents
	// and runs the binary in Contents/MacOS. Symlinks are followed so a link in
	// ~/.local/bin works.
	const launcher = `#!/bin/sh
SELF="$0"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname "$SELF")/$LINK" ;; esac
done
DIR="$(cd "$(dirname "$SELF")" && pwd)"
CONTENTS="$DIR"
while [ "$CONTENTS" != "/" ] && [ "$(basename "$CONTENTS")" != "Contents" ]; do
  CONTENTS="$(dirname "$CONTENTS")"
done
APP="$(ls "$CONTENTS/MacOS" 2>/dev/null | grep -v '^\\.' | head -1)"
if [ "$CONTENTS" != "/" ] && [ -n "$APP" ] && [ -x "$CONTENTS/MacOS/$APP" ]; then
  export ELECTRON_RUN_AS_NODE=1
  # node-pty (the terminal backend) ships in HitchQuill Code's node_modules.asar
  # and in the HitchQuill app's node_modules, which the app's own Node does not
  # search unless it is told to, as the daemon is.
  export NODE_PATH="$CONTENTS/Resources/app/node_modules.asar:$CONTENTS/Resources/app/node_modules\${NODE_PATH:+:$NODE_PATH}"
  exec "$CONTENTS/MacOS/$APP" "$DIR/index.js" "$@"
fi
exec node "$DIR/index.js" "$@"
`;
	await writeFile(path.join(out, "hqai"), launcher);
	await chmod(path.join(out, "hqai"), 0o755);
	console.log(`Bundled the hqai CLI into ${path.relative(root, out)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	await bundleCli(
		process.env.HITCHQUILL_CLI_OUT_DIR
			? path.resolve(root, process.env.HITCHQUILL_CLI_OUT_DIR)
			: undefined,
	);
