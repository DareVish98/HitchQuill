import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAdminServer, resolveFile } from "../infra/admin-server.mjs";

async function withServer(run) {
	const root = await mkdtemp(join(tmpdir(), "admin-"));
	await mkdir(join(root, "assets"));
	await writeFile(join(root, "index.html"), "<h1>shell</h1>");
	await writeFile(join(root, "assets", "app.js"), "console.log(1)");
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
function get(port, path) {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: "127.0.0.1", port, path, method: "GET" },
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
