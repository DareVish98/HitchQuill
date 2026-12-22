/**
 * The Admin pages' own address, hq-admin://app/admin/...: the admin
 * website's pages (dist/admin) choose their section from the path, which a
 * file:// page cannot change. Only those files are served, and the pages
 * reach the server through the app (admin.call), never directly.
 */
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { protocol } from "electron";

export const ADMIN_SCHEME = "hq-admin";

const TYPES: Record<string, string> = {
	".js": "text/javascript",
	".css": "text/css",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".svg": "image/svg+xml",
	".png": "image/png",
	".txt": "text/plain",
};

/** Before the app is ready: the scheme acts as a secure web origin. */
export function registerAdminScheme(): void {
	protocol.registerSchemesAsPrivileged([
		{
			scheme: ADMIN_SCHEME,
			privileges: { standard: true, secure: true, supportFetchAPI: true },
		},
	]);
}

/** Once ready: files from `root`, and the page itself for any other path. */
export function serveAdmin(root: string): void {
	protocol.handle(ADMIN_SCHEME, async (request) => {
		const url = new URL(request.url);
		const name = decodeURIComponent(url.pathname).replace(/^\/+/, "");
		const file = normalize(join(root, name));
		const inside = file.startsWith(`${root}${sep}`);
		const type = TYPES[extname(file)];
		const headers = {
			"content-security-policy":
				"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:",
		};
		if (inside && type) {
			try {
				return new Response(await readFile(file), {
					headers: { ...headers, "content-type": type },
				});
			} catch {
				return new Response("Not found", { status: 404 });
			}
		}
		return new Response(await readFile(join(root, "index.html")), {
			headers: { ...headers, "content-type": "text/html; charset=utf-8" },
		});
	});
}
