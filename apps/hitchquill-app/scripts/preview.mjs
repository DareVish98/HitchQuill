// Serves the app's page in a browser with made-up data (scripts/preview/
// stands in for the Electron bridge). Rebuilt on every page load.
//   node scripts/preview.mjs [--port 4400]
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPage } from "./build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const portIndexEarly = process.argv.indexOf("--port");
const out = resolve(
	root,
	`dist/preview-${portIndexEarly > 0 ? process.argv[portIndexEarly + 1] : 4400}`,
);
const portIndex = process.argv.indexOf("--port");
const port = Number(portIndex > 0 ? process.argv[portIndex + 1] : 4400);
const types = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".svg": "image/svg+xml",
	".png": "image/png",
	".json": "application/json",
};
const build = () => buildPage(out, [resolve(root, "scripts/preview/index.js")]);
let building = build();

createServer(async (request, response) => {
	const path = new URL(request.url ?? "/", "http://localhost").pathname;
	if (path === "/") {
		building = build().catch((error) => {
			console.error(error);
		});
	}
	await building;
	const file = resolve(out, `.${path === "/" ? "/index.html" : path}`);
	if (!file.startsWith(out + sep)) {
		response.writeHead(404).end();
		return;
	}
	try {
		let body = await readFile(file);
		if (file.endsWith("index.html"))
			body = Buffer.from(
				String(body).replace(
					'<script type="module" src="main.js"></script>',
					'<script type="module" src="index.js"></script>\n\t\t<script type="module" src="main.js"></script>',
				),
			);
		response
			.writeHead(200, {
				"content-type": types[extname(file)] ?? "application/octet-stream",
				"cache-control": "no-store",
			})
			.end(body);
	} catch {
		response.writeHead(404).end();
	}
}).listen(port, "127.0.0.1", () =>
	console.log(`HitchQuill app preview: http://127.0.0.1:${port}/`),
);
