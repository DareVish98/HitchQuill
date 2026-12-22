// HitchQuill in the browser, for development (docs/web-app.md): serves the
// browser build (dist/web, `node scripts/build.mjs --web`) at /app/ and
// passes /api/* to a control plane without the prefix, sockets included, as
// the team server's gateway does.
//
//   node scripts/web-dev.mjs [--port 4330] [--api http://127.0.0.1:4310]
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/web");
const arg = (name, fallback) => {
	const at = process.argv.indexOf(name);
	return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};
const port = Number(arg("--port", "4330"));
const api = new URL(arg("--api", "http://127.0.0.1:4310"));

const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".png": "image/png",
};

const server = createServer(async (request, response) => {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (url.pathname.startsWith("/api/")) {
		const upstream = httpRequest(
			{
				host: api.hostname,
				port: api.port,
				method: request.method,
				path: `${url.pathname.slice(4)}${url.search}`,
				headers: { ...request.headers, host: api.host },
			},
			(answer) => {
				response.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(response);
			},
		);
		upstream.on("error", () => {
			response.writeHead(502, { "content-type": "application/json" });
			response.end('{"error":"the control plane is not answering"}');
		});
		request.pipe(upstream);
		return;
	}
	if (url.pathname === "/" || url.pathname === "/app") {
		response.writeHead(302, { location: "/app/" });
		response.end();
		return;
	}
	if (!url.pathname.startsWith("/app/")) {
		response.writeHead(404);
		response.end();
		return;
	}
	const relative = normalize(decodeURIComponent(url.pathname.slice(5)));
	let file = join(root, relative || "index.html");
	if (!(file === root || file.startsWith(root + sep)))
		file = join(root, "index.html");
	try {
		if (!(await stat(file)).isFile()) file = join(root, "index.html");
	} catch {
		file = join(root, "index.html");
	}
	const stream = createReadStream(file);
	stream.on("error", () => {
		if (!response.headersSent) response.writeHead(404);
		response.end("Build the page first: node scripts/build.mjs --web");
	});
	stream.on("open", () => {
		response.writeHead(200, {
			"content-type": TYPES[extname(file)] ?? "application/octet-stream",
			"cache-control": "no-cache",
		});
		stream.pipe(response);
	});
});

// The line to a computer: the upgrade goes through as it is, less /api.
server.on("upgrade", (request, socket, head) => {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (!url.pathname.startsWith("/api/")) {
		socket.destroy();
		return;
	}
	const upstream = connect(Number(api.port), api.hostname, () => {
		const lines = [
			`${request.method} ${url.pathname.slice(4)}${url.search} HTTP/1.1`,
		];
		for (let i = 0; i < request.rawHeaders.length; i += 2)
			lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
		upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (head.length) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on("error", () => socket.destroy());
	socket.on("error", () => upstream.destroy());
});

server.listen(port, "127.0.0.1", () =>
	console.log(`HitchQuill in the browser: http://127.0.0.1:${port}/app/`),
);
