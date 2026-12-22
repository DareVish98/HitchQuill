import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createAdminServer,
	isAppPath,
	resolveFile,
} from "../infra/admin-server.mjs";

async function withServer(run) {
	const root = await mkdtemp(join(tmpdir(), "admin-"));
	await mkdir(join(root, "assets"));
	await writeFile(join(root, "index.html"), "<h1>shell</h1>");
	await writeFile(join(root, "assets", "app.js"), "console.log(1)");
	await mkdir(join(root, "app", "fonts"), { recursive: true });
	await writeFile(join(root, "app", "index.html"), "<h1>app</h1>");
	await writeFile(join(root, "app", "index.js"), "boot()");
	await writeFile(join(root, "app", "fonts", "a.woff2"), "font");
	const server = createAdminServer(root);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	try {
		await run({ root, port });
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

/** A raw request, so the path reaches the server exactly as written. */
function get(port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: "127.0.0.1", port, path, method: "GET", headers },
			(res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode, headers: res.headers, body }),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

test("a URL with a broken percent-escape is a 400, and the server keeps serving", async () => {
	await withServer(async ({ port }) => {
		const bad = await get(port, "/%E0%A4%A");
		assert.equal(bad.status, 400);
		// Before the fix the process died on that request.
		const next = await get(port, "/");
		assert.equal(next.status, 200);
		assert.equal(next.body, "<h1>shell</h1>");
		const health = await get(port, "/health");
		assert.equal(health.status, 200);
	});
});

test("serves assets, falls back to the app shell, and stays inside the folder", async () => {
	await withServer(async ({ root, port }) => {
		const asset = await get(port, "/assets/app.js");
		assert.equal(asset.status, 200);
		assert.equal(asset.body, "console.log(1)");
		assert.match(asset.headers["cache-control"], /immutable/);
		const route = await get(port, "/some/client/route");
		assert.equal(route.body, "<h1>shell</h1>");
		for (const path of [
			"/../../etc/passwd",
			"/%2e%2e/%2e%2e/etc/passwd",
			"/assets/..%2f..%2fetc/passwd",
		]) {
			const escaped = await get(port, path);
			assert.equal(escaped.body, "<h1>shell</h1>", path);
		}
		assert.equal(resolveFile(root, "/../../etc/passwd").startsWith(root), true);
	});
});

test("serves the browser app under /app/ with its own shell, policy and caching", async () => {
	await withServer(async ({ port }) => {
		const bare = await get(port, "/app");
		assert.equal(bare.status, 308);
		assert.equal(bare.headers.location, "/app/");
		for (const path of ["/app/", "/app/some/route", "/app/missing.js"]) {
			const shell = await get(port, path);
			assert.equal(shell.status, 200, path);
			assert.equal(shell.body, "<h1>app</h1>", path);
			assert.match(
				shell.headers["content-security-policy"],
				/frame-src 'self' blob:/,
			);
		}
		const script = await get(port, "/app/index.js");
		assert.equal(script.body, "boot()");
		assert.equal(script.headers["cache-control"], "no-cache");
		assert.ok(script.headers.etag);
		const again = await get(port, "/app/index.js", {
			"if-none-match": script.headers.etag,
		});
		assert.equal(again.status, 304);
		const font = await get(port, "/app/fonts/a.woff2");
		assert.equal(font.headers["content-type"], "font/woff2");
		// The website keeps its own shell and policy.
		const site = await get(port, "/apps");
		assert.equal(site.body, "<h1>shell</h1>");
		assert.doesNotMatch(site.headers["content-security-policy"], /frame-src/);
		const escaped = await get(port, "/app/../../etc/passwd");
		assert.notEqual(escaped.body.includes("root:"), true);
	});
	assert.equal(isAppPath("/app"), true);
	assert.equal(isAppPath("/app/x?y=1"), true);
	assert.equal(isAppPath("/apps"), false);
	assert.equal(isAppPath("/"), false);
});
