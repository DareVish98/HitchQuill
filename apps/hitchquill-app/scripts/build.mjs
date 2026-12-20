// Bundles the main process, the preload bridge and the daemon, and copies the
// page. The daemon is bundled the way hqai bundles it; node-pty stays
// external because it is a native module.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(root, "dist");
const requireBanner =
	"import { createRequire as __hqRequire } from 'node:module'; const require = __hqRequire(import.meta.url);";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await Promise.all([
	build({
		entryPoints: [resolve(root, "src/main.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		external: ["electron", "node-pty"],
		banner: { js: requireBanner },
		outfile: resolve(out, "main.mjs"),
	}),
	build({
		entryPoints: [resolve(root, "src/preload.ts")],
		bundle: true,
		platform: "node",
		format: "cjs",
		external: ["electron"],
		outfile: resolve(out, "preload.cjs"),
	}),
	build({
		entryPoints: [resolve(root, "../agent-daemon/src/index.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		external: ["node-pty"],
		banner: { js: requireBanner },
		outfile: resolve(out, "hitchquill-agent.js"),
	}),
]);
cpSync(resolve(root, "page"), resolve(out, "page"), { recursive: true });
mkdirSync(resolve(out, "page/fonts"), { recursive: true });
cpSync(
	resolve(root, "../hitchquill-code/extension/media/fonts/HankenGrotesk.woff2"),
	resolve(out, "page/fonts/HankenGrotesk.woff2"),
);
