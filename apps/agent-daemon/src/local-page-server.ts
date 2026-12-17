import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, sep } from "node:path";

/**
 * Shows a page the agent built (an .html file in the workspace) to the agent's
 * own browser, which never opens loopback or private addresses. A small server
 * on 127.0.0.1 serves one folder, for one run, and nothing else:
 *
 *  - an unguessable path prefix, and the request's Host must be this server's own
 *    (a web page, or a DNS-rebinding page, cannot find or reach it);
 *  - GET and HEAD of regular files only: no listing, no dotfiles or dot
 *    folders, nothing that resolves (symlinks included) outside the folder,
 *    only web file types, nothing over 25 MB;
 *  - a Content-Security-Policy that lets the page load only from itself.
 *
 * The browser tool allows exactly this origin and still blocks every other
 * private address (see BrowserToolOptions.localOrigin).
 */

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
};

export const LOCAL_PAGE_MAX_BYTES = 25 * 1024 * 1024;

export class LocalPageServer {
	private server: Server | undefined;
	private root = "";
	private readonly token = randomBytes(18).toString("base64url");
	private starting: Promise<void> | undefined;

	/** Where pages are served from, once serve() has run: http://127.0.0.1:port */
	get origin(): string | undefined {
		const address = this.server?.address();
		return address && typeof address === "object"
			? `http://127.0.0.1:${address.port}`
			: undefined;
	}

	/** Points the server at a folder (starting it the first time). */
	async serve(directory: string): Promise<void> {
		this.root = await realpath(directory);
		if (this.server) return;
		this.starting ??= new Promise<void>((resolve, reject) => {
			const server = createServer((req, res) => {
				void this.handle(req, res).catch(() => this.refuse(res, 500));
			});
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				this.server = server;
				resolve();
			});
		});
		await this.starting;
	}

	/** The address of a file in the folder being served (a name or a relative path). */
	urlFor(relativePath: string): string {
		const origin = this.origin;
		if (!origin) throw new Error("the page server is not running");
		const parts = relativePath.split(/[\\/]/).filter(Boolean);
		return `${origin}/${this.token}/${parts.map(encodeURIComponent).join("/")}`;
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.starting = undefined;
		if (server)
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			});
	}

	private refuse(res: ServerResponse, status: number): void {
		if (res.headersSent) return void res.end();
		res.writeHead(status, {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
		});
		res.end(status === 404 ? "Not found" : "Refused");
	}

	private async handle(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const address = this.server?.address() as AddressInfo | null | undefined;
		if (!address || req.headers.host !== `127.0.0.1:${address.port}`)
			return this.refuse(res, 403);
		if (req.method !== "GET" && req.method !== "HEAD")
			return this.refuse(res, 405);
		const prefix = `/${this.token}/`;
		const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
		if (!pathname.startsWith(prefix)) return this.refuse(res, 404);
		let relative: string;
		try {
			relative = decodeURIComponent(pathname.slice(prefix.length));
		} catch {
			return this.refuse(res, 400);
		}
		const segments = relative.split("/");
		if (
			!relative ||
			relative.includes("\0") ||
			relative.includes("\\") ||
			segments.some((segment) => segment.startsWith("."))
		)
			return this.refuse(res, 404);
		const type = TYPES[extname(relative).toLowerCase()];
		if (!type) return this.refuse(res, 404);
		let real: string;
		try {
			real = await realpath(join(this.root, relative));
		} catch {
			return this.refuse(res, 404);
		}
		if (real !== this.root && !real.startsWith(`${this.root}${sep}`))
			return this.refuse(res, 404);
		const info = await stat(real);
		if (!info.isFile()) return this.refuse(res, 404);
		if (info.size > LOCAL_PAGE_MAX_BYTES) return this.refuse(res, 413);
		res.writeHead(200, {
			"content-type": type,
			"content-length": info.size,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-security-policy":
				"default-src 'self' data: blob: 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
		});
		if (req.method === "HEAD") return void res.end();
		createReadStream(real)
			.on("error", () => res.destroy())
			.pipe(res);
	}
}
