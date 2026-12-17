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
	[".svg", "image/svg+xml"],
]);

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
			try {
				if (!(await stat(file)).isFile()) file = join(root, "index.html");
			} catch {
				file = join(root, "index.html");
			}
			response.writeHead(200, {
				"content-type":
					contentTypes.get(extname(file)) ?? "application/octet-stream",
				"cache-control": file.endsWith("index.html")
					? "no-cache"
					: "public, max-age=31536000, immutable",
				"x-content-type-options": "nosniff",
				"content-security-policy":
					"default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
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
