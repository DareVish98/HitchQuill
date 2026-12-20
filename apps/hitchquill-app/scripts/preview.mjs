// Serves the app's page in a browser with made-up chats (preview-bridge.js
// stands in for the Electron bridge). node scripts/preview.mjs [--port 4400]
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const page = resolve(root, "page");
const portIndex = process.argv.indexOf("--port");
const port = Number(portIndex > 0 ? process.argv[portIndex + 1] : 4400);
const types = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".woff2": "font/woff2",
};
const files = {
	"/preview-bridge.js": resolve(root, "scripts/preview-bridge.js"),
	"/fonts/HankenGrotesk.woff2": resolve(
		root,
		"../hitchquill-code/extension/media/fonts/HankenGrotesk.woff2",
	),
};

createServer(async (request, response) => {
	const path = new URL(request.url ?? "/", "http://localhost").pathname;
	const file =
		files[path] ?? resolve(page, `.${path === "/" ? "/index.html" : path}`);
	if (!files[path] && !file.startsWith(page + sep)) {
		response.writeHead(404).end();
		return;
	}
	try {
		let body = await readFile(file);
		if (file.endsWith("index.html"))
			body = Buffer.from(
				String(body).replace(
					'<script type="module" src="app.js"></script>',
					'<script src="preview-bridge.js"></script>\n\t\t<script type="module" src="app.js"></script>',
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
