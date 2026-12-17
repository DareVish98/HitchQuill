import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * A TSX canvas only opens inside HitchQuill, which compiles it in a sandboxed
 * worker. To publish one, it is turned into a single self-contained web page
 * that carries the same runtime, the worker and the canvas source, so the
 * artifact server can show it like any other page.
 */
export function buildCanvasHtml(input: {
	title: string;
	source: string;
	runtime: string;
	worker: string;
	css: string;
}): string {
	const data = (value: unknown) =>
		JSON.stringify(value)
			.replace(/</g, "\\u003c")
			.replace(/\u2028/g, "\\u2028")
			.replace(/\u2029/g, "\\u2029");
	const title = input.title
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${input.css}\nbody{margin:0}#root{padding:1rem;box-sizing:border-box}#status{padding:1rem;color:#b3261e}</style></head>
<body><div id="status" role="status" hidden></div><div id="root" aria-live="polite"></div>
<script>${input.runtime.replace(/<\/script/gi, "<\\/script")}</script>
<script>
(function () {
  var root = document.getElementById("root");
  var status = document.getElementById("status");
  root.addEventListener("hitchquill-canvas-error", function (event) {
    status.hidden = false;
    status.textContent = event instanceof CustomEvent ? String(event.detail) : "This canvas could not be shown.";
  });
  try {
    var workerSource = new TextDecoder().decode(Uint8Array.from(atob(${data(Buffer.from(input.worker, "utf8").toString("base64"))}), function (c) { return c.charCodeAt(0); }));
    globalThis.HitchQuillCanvasRuntime.mount(${data(input.source)}, root, {
      workerSource: workerSource,
      generation: 1,
      nonce: Math.random().toString(36).slice(2),
      timeoutMs: 5000
    });
  } catch (error) {
    status.hidden = false;
    status.textContent = error instanceof Error ? error.message : String(error);
  }
})();
</script></body></html>
`;
}

/** Writes the page for a canvas to a stable place, so publishing again updates
 * the same link, and returns where it is. */
export async function exportCanvasHtml(
	extensionPath: string,
	canvasPath: string,
	title: string,
): Promise<string> {
	const media = join(extensionPath, "media");
	const [source, runtime, worker, tokens, css] = await Promise.all([
		readFile(canvasPath, "utf8"),
		readFile(join(media, "canvas", "runtime.js"), "utf8"),
		readFile(join(media, "canvas", "worker.js"), "utf8"),
		readFile(join(media, "tokens.css"), "utf8"),
		readFile(join(media, "canvas", "canvas.css"), "utf8"),
	]);
	const folder = join(
		homedir(),
		".hitchquill",
		"canvas-exports",
		createHash("sha1").update(canvasPath).digest("hex").slice(0, 12),
	);
	await mkdir(folder, { recursive: true });
	const name = `${basename(canvasPath).replace(/\.canvas\.tsx?$|\.tsx?$/i, "") || "canvas"}.html`;
	const out = join(folder, name);
	await writeFile(
		out,
		buildCanvasHtml({
			title,
			source,
			runtime,
			worker,
			css: `${tokens}\n${css}`,
		}),
	);
	return out;
}
