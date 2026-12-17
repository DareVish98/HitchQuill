import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	BrowserToolSession,
	findBrowserExecutable,
} from "../src/browser-tool.js";
import { LocalPageServer } from "../src/local-page-server.js";

type Reply = { status: number; headers: Record<string, unknown>; body: string };

/** One raw request, so the Host header and method can be chosen. */
function ask(
	origin: string,
	path: string,
	options: { host?: string; method?: string } = {},
): Promise<Reply> {
	const url = new URL(origin);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				host: url.hostname,
				port: url.port,
				path,
				method: options.method ?? "GET",
				headers: options.host ? { host: options.host } : {},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

describe("LocalPageServer", () => {
	let work = "";
	let site = "";
	let page: LocalPageServer;
	let base = "";

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "hitchquill-local-page-"));
		site = join(work, "site");
		mkdirSync(join(site, "assets"), { recursive: true });
		mkdirSync(join(site, ".parts"));
		writeFileSync(join(site, "index.html"), "<title>Home</title><h1>hi</h1>");
		writeFileSync(join(site, "assets", "app.css"), "h1{color:green}");
		writeFileSync(join(site, ".parts", "body.html"), "<p>part</p>");
		writeFileSync(join(site, ".env"), "SECRET=1");
		writeFileSync(join(site, "notes.ts"), "export {}");
		writeFileSync(join(work, "outside.html"), "<p>outside the folder</p>");
		symlinkSync(join(work, "outside.html"), join(site, "link.html"));
		page = new LocalPageServer();
		await page.serve(site);
		base = page.urlFor("");
	});
	afterAll(async () => {
		await page.close();
		rmSync(work, { recursive: true, force: true });
	});

	const path = (relative: string) =>
		new URL(page.urlFor(relative)).pathname.replace(/\/$/, "");

	it("serves a page and what it loads, with headers that keep it contained", async () => {
		const origin = page.origin as string;
		expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		const index = await ask(origin, path("index.html"));
		expect(index.status).toBe(200);
		expect(index.body).toContain("<h1>hi</h1>");
		expect(index.headers["content-type"]).toMatch(/^text\/html/);
		expect(index.headers["cache-control"]).toBe("no-store");
		expect(index.headers["x-content-type-options"]).toBe("nosniff");
		expect(String(index.headers["content-security-policy"])).toContain(
			"connect-src 'self'",
		);
		const css = await ask(origin, path("assets/app.css"));
		expect(css.status).toBe(200);
		expect(css.headers["content-type"]).toMatch(/^text\/css/);
		expect(
			(await ask(origin, path("index.html"), { method: "HEAD" })).status,
		).toBe(200);
	});

	it("does not answer without the unguessable prefix, or for another Host", async () => {
		const origin = page.origin as string;
		expect((await ask(origin, "/index.html")).status).toBe(404);
		expect((await ask(origin, "/wrongtoken/index.html")).status).toBe(404);
		expect((await ask(origin, "/")).status).toBe(404);
		// A page reaching it by another name (DNS rebinding) is refused.
		expect(
			(await ask(origin, path("index.html"), { host: "evil.example" })).status,
		).toBe(403);
	});

	it("serves only regular web files inside the folder", async () => {
		const origin = page.origin as string;
		const missing = [
			"../outside.html",
			"..%2foutside.html",
			"%2e%2e/outside.html",
			"assets/../../outside.html",
			"link.html", // a symlink out of the folder
			".env",
			".parts/body.html", // a dot folder
			"notes.ts", // not a web file type
			"assets", // a folder
			"nothing.html",
		];
		for (const relative of missing) {
			const reply = await ask(origin, `${path("")}/${relative}`);
			expect(reply.status, relative).toBe(404);
			expect(reply.body, relative).not.toContain("outside the folder");
			expect(reply.body, relative).not.toContain("SECRET");
		}
		expect(
			(await ask(origin, path("index.html"), { method: "POST" })).status,
		).toBe(405);
	});

	it("stops listening when closed", async () => {
		const other = new LocalPageServer();
		await other.serve(site);
		const origin = other.origin as string;
		await other.close();
		await expect(ask(origin, "/")).rejects.toThrow();
		expect(other.origin).toBeUndefined();
	});

	it("points at a new folder without a new port", async () => {
		const other = new LocalPageServer();
		await other.serve(site);
		const first = other.origin;
		mkdirSync(join(work, "second"), { recursive: true });
		writeFileSync(join(work, "second", "two.html"), "<p>two</p>");
		await other.serve(join(work, "second"));
		expect(other.origin).toBe(first);
		expect(
			(await ask(first as string, new URL(other.urlFor("two.html")).pathname))
				.body,
		).toContain("two");
		await other.close();
	});
});

const chrome = findBrowserExecutable();

describe.skipIf(!chrome)("a local page in the browser (real Chrome)", () => {
	let work = "";
	let page: LocalPageServer;
	let session: BrowserToolSession;
	const neighbour = createServer((_req, res) => {
		hits += 1;
		res.setHeader("access-control-allow-origin", "*");
		res.end("neighbour");
	});
	let hits = 0;
	let neighbourUrl = "";

	beforeAll(async () => {
		work = mkdtempSync(join(tmpdir(), "hitchquill-local-browser-"));
		await new Promise<void>((r) => neighbour.listen(0, "127.0.0.1", r));
		neighbourUrl = `http://127.0.0.1:${(neighbour.address() as AddressInfo).port}/secret`;
		// A page that tries to reach another service on this computer.
		writeFileSync(
			join(work, "dash.html"),
			`<title>Dashboard</title><body style="margin:0"><h1 id=h>Local page</h1>
<script>
fetch(${JSON.stringify(neighbourUrl)}).then(
  () => { document.title = "reached the neighbour"; },
  () => { document.title = "neighbour blocked"; });
</script></body>`,
		);
		page = new LocalPageServer();
		await page.serve(work);
		session = new BrowserToolSession({
			isHostApproved: () => false,
			localOrigin: () => page.origin,
		});
	}, 30_000);
	afterAll(async () => {
		await session?.close();
		await page.close();
		neighbour.close();
		rmSync(work, { recursive: true, force: true });
	});

	it("opens, shows and screenshots the page it is given, with nobody asked", async () => {
		const opened = await session.open(page.urlFor("dash.html"));
		expect(opened.text).toContain("Opened the local page.");
		expect(session.isLocalPage()).toBe(true);
		const shot = await session.screenshot();
		expect(shot.image?.dataBase64.length).toBeGreaterThan(500);
		expect(JSON.parse((await session.read()).text).text).toContain(
			"Local page",
		);
	}, 60_000);

	it("still reaches no other address on this computer, from the page or by asking", async () => {
		const before = hits;
		await session.open(page.urlFor("dash.html"));
		// The page's own request to a neighbouring service never leaves the browser.
		const read = JSON.parse((await session.read()).text) as { title: string };
		expect(read.title).toBe("neighbour blocked");
		expect(hits).toBe(before);
		// Nor can the browser be told to open it.
		await expect(session.open(neighbourUrl)).rejects.toThrow(/private/);
		expect(hits).toBe(before);
		// An address on the local server's own port but another prefix is not served.
		await expect(
			session.open(`${page.origin}/not-the-token/dash.html`),
		).resolves.toBeDefined();
		expect((await session.read()).text).toContain("Not found");
	}, 60_000);

	// A plain server, with no Content-Security-Policy, that serves the same page:
	// what the browser's own address guard does is then all that stands between
	// the page and the neighbouring service.
	async function plainPage(): Promise<{ origin: string; close: () => void }> {
		const plain = createServer((_req, res) => {
			res.setHeader("content-type", "text/html");
			res.end(readFileSync(join(work, "dash.html")));
		});
		await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
		return {
			origin: `http://127.0.0.1:${(plain.address() as AddressInfo).port}`,
			close: () => plain.close(),
		};
	}

	it("the browser's own guard stops the page reaching the neighbour (no Content-Security-Policy to help)", async () => {
		const plain = await plainPage();
		const guarded = new BrowserToolSession({
			isHostApproved: () => false,
			localOrigin: () => plain.origin,
		});
		const before = hits;
		await guarded.open(`${plain.origin}/`);
		await new Promise((r) => setTimeout(r, 800));
		expect(
			(JSON.parse((await guarded.read()).text) as { title: string }).title,
		).toBe("neighbour blocked");
		expect(hits).toBe(before);
		await guarded.close();
		plain.close();
	}, 60_000);

	it("control: with the guard off the same page does reach the neighbour", async () => {
		// Shows the test above can tell: with private hosts allowed (the tests-only
		// switch) the page's request goes through and the neighbour sees it.
		const plain = await plainPage();
		const open = new BrowserToolSession({
			isHostApproved: () => true,
			allowPrivateHosts: true,
		});
		const before = hits;
		await open.open(`${plain.origin}/`);
		await new Promise((r) => setTimeout(r, 800));
		expect(
			(JSON.parse((await open.read()).text) as { title: string }).title,
		).toBe("reached the neighbour");
		expect(hits).toBeGreaterThan(before);
		await open.close();
		plain.close();
	}, 60_000);

	it("does not open a local page when no server is running", async () => {
		const bare = new BrowserToolSession({ isHostApproved: () => true });
		await expect(bare.open("http://127.0.0.1:9/x")).rejects.toThrow(
			/did not load/,
		);
		await bare.close();
	}, 30_000);
});
