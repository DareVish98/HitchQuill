import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";

const contentTypes = new Map([
	[".css", "text/css; charset=utf-8"],
	[".html", "text/html; charset=utf-8"],
	[".js", "text/javascript; charset=utf-8"],
	[".json", "application/json; charset=utf-8"],
	[".png", "image/png"],
	[".svg", "image/svg+xml"],
	[".ttf", "font/ttf"],
	[".woff2", "font/woff2"],
]);

const WEBSITE_POLICY =
	"default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'";
// The HitchQuill app in a browser (docs/web-app.md), at /app/: its chats show
// pages in frames and pictures from blobs, and it talks to the server only.
const APP_POLICY =
	"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

/** Whether a request path is the browser app's, under /app/. */
export function isAppPath(rawPath) {
	const path = new URL(rawPath ?? "/", "http://localhost").pathname;
	return path === "/app" || path.startsWith("/app/");
}

/** The file to serve for a request path: inside `root`, else the app shell. */
export function resolveFile(root, rawPath) {
	// A malformed %-escape throws URIError; the caller answers 400.
	const decoded = decodeURIComponent(
		new URL(rawPath ?? "/", "http://localhost").pathname,
	);
	const requested = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, "");
	const file = join(root, requested === "/" ? "index.html" : requested);
	return file === root || file.startsWith(root + sep)
		? file
		: join(root, "index.html");
}

export function createAdminServer(root = "/app/public") {
	const server = createServer(async (request, response) => {
		try {
			if (request.url === "/health") {
				response.writeHead(200, { "content-type": "application/json" });
				response.end('{"status":"ok"}');
				return;
			}

			const app = isAppPath(request.url);
			if (new URL(request.url ?? "/", "http://localhost").pathname === "/app") {
				response.writeHead(308, { location: "/app/" });
				response.end();
				return;
			}
			// Unknown paths fall back to the shell they belong to.
			const shell = join(root, app ? "app/index.html" : "index.html");
			let file;
			try {
				file = resolveFile(root, request.url);
			} catch (error) {
				if (error instanceof URIError) {
					response.writeHead(400, { "content-type": "application/json" });
					response.end('{"error":"bad request"}');
					return;
				}
				throw error;
			}
			if (file === join(root, "index.html") && app) file = shell;
			let info;
			try {
				info = await stat(file);
				if (!info.isFile()) throw new Error("not a file");
			} catch {
				file = shell;
				info = await stat(file);
			}
			// The app's files keep their names from release to release, so a
			// browser asks each time and gets 304 while they are unchanged.
			const etag = `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
			if (app && request.headers["if-none-match"] === etag) {
				response.writeHead(304, { etag, "cache-control": "no-cache" });
				response.end();
				return;
			}
			response.writeHead(200, {
				"content-type":
					contentTypes.get(extname(file)) ?? "application/octet-stream",
				"cache-control":
					app || file.endsWith("index.html")
						? "no-cache"
						: "public, max-age=31536000, immutable",
				...(app ? { etag } : {}),
				"x-content-type-options": "nosniff",
				"content-security-policy": app ? APP_POLICY : WEBSITE_POLICY,
			});
			const stream = createReadStream(file);
			// A file that vanishes or a client that leaves must not crash the pod.
			stream.on("error", () => response.destroy());
			response.on("close", () => stream.destroy());
			stream.pipe(response);
		} catch {
			// Never let one request take the server down.
			if (!response.headersSent) {
				response.writeHead(500, { "content-type": "application/json" });
				response.end('{"error":"internal error"}');
			} else response.destroy();
		}
	});
	server.on("clientError", (_error, socket) => {
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
	});
	server.on("error", (error) => {
		process.stderr.write(`admin server error: ${error?.stack ?? error}\n`);
	});
	return server;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const port = Number.parseInt(process.env.PORT ?? "4320", 10);
	createAdminServer().listen(port, "0.0.0.0");
}
