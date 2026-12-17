import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	assertFetchableUrl,
	fetchWebPage,
	htmlToText,
	isPrivateAddress,
} from "../src/web-fetch.js";

// One public-looking name that secretly resolves to a private address; every
// other name resolves normally.
vi.mock("node:dns", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:dns")>();
	return {
		...real,
		lookup: ((host: string, options: unknown, callback: unknown) =>
			host === "sneaky.example.com" || host === "gitlab.example.com"
				? (callback as (e: null, a: unknown) => void)(null, [
						{ address: "10.0.0.5", family: 4 },
					])
				: host === "internal.example.com"
					? (callback as (e: null, a: unknown) => void)(null, [
							{ address: "169.254.169.254", family: 4 },
						])
					: (real.lookup as (...a: unknown[]) => void)(
							host,
							options,
							callback,
						)) as typeof real.lookup,
	};
});

describe("private addresses", () => {
	it("recognises loopback, private, link-local and reserved ranges", () => {
		for (const ip of [
			"127.0.0.1",
			"10.1.2.3",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"169.254.169.254",
			"100.64.0.1",
			"0.0.0.0",
			"224.0.0.1",
			"::1",
			"::",
			"fd12:3456::1",
			"fe80::1",
			"::ffff:10.0.0.1",
		])
			expect(isPrivateAddress(ip), ip).toBe(true);
	});

	it("lets public addresses through", () => {
		for (const ip of [
			"8.8.8.8",
			"93.184.216.34",
			"172.32.0.1",
			"2606:4700::1111",
		])
			expect(isPrivateAddress(ip), ip).toBe(false);
	});
});

describe("which addresses are fetchable", () => {
	it("accepts a public http or https address", () => {
		expect(assertFetchableUrl("https://example.com/a?b=1").hostname).toBe(
			"example.com",
		);
		expect(() => assertFetchableUrl("http://93.184.216.34/")).not.toThrow();
	});

	it("refuses other schemes and credentials, but not private or internal addresses", () => {
		for (const bad of [
			"file:///etc/passwd",
			"ftp://example.com/x",
			"javascript:alert(1)",
			"https://user:pw@example.com/",
			"not a url",
		])
			expect(() => assertFetchableUrl(bad), bad).toThrow();
		for (const fine of [
			"http://127.0.0.1:8080/",
			"http://[::1]/",
			"http://localhost/",
			"http://printer.local/",
			"http://gitlab/",
			"http://wiki.internal/",
			"https://gitlab.example.com/x",
		])
			expect(() => assertFetchableUrl(fine), fine).not.toThrow();
	});
});

describe("page text", () => {
	it("keeps the title and the readable text, drops scripts and styles", () => {
		const page = htmlToText(
			"<html><head><title>My &amp; page</title><style>p{color:red}</style></head><body><script>alert(1)</script><h1>Heading</h1><p>One &lt;two&gt;</p><ul><li>a</li><li>b</li></ul></body></html>",
		);
		expect(page.title).toBe("My & page");
		expect(page.text).toContain("Heading");
		expect(page.text).toContain("One <two>");
		expect(page.text).toContain("- a");
		expect(page.text).not.toContain("alert");
		expect(page.text).not.toContain("color:red");
	});
});

describe("fetching", () => {
	let server: Server;
	let base = "";
	beforeAll(async () => {
		server = createServer((request, response) => {
			const path = request.url ?? "/";
			if (path === "/page") {
				response.setHeader("content-type", "text/html; charset=utf-8");
				response.end("<title>Hi</title><body><p>Hello world</p></body>");
			} else if (path === "/json") {
				response.setHeader("content-type", "application/json");
				response.end('{"a":1}');
			} else if (path === "/redirect") {
				response.statusCode = 302;
				response.setHeader("location", "/page");
				response.end();
			} else if (path === "/loop") {
				response.statusCode = 302;
				response.setHeader("location", "/loop");
				response.end();
			} else if (path === "/image") {
				response.setHeader("content-type", "image/png");
				response.end(Buffer.from([1, 2, 3]));
			} else if (path === "/big") {
				response.setHeader("content-type", "text/plain");
				response.end("x".repeat(500_000));
			} else if (path === "/missing") {
				response.statusCode = 404;
				response.end("no");
			} else if (path === "/slow") {
				setTimeout(() => response.end("late"), 2_000);
			} else response.end("ok");
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(() => {
		server.closeAllConnections();
		server.close();
	});
	const fetchIt = (path: string, extra = {}) =>
		fetchWebPage(`${base}${path}`, {
			maxChars: 1_000,
			allowPrivate: true,
			...extra,
		});

	it("returns a page's text and title", async () => {
		const page = await fetchIt("/page");
		expect(page).toMatchObject({ status: 200, title: "Hi", truncated: false });
		expect(page.content).toBe("Hello world");
	});

	it("returns plain and JSON text as it is", async () => {
		expect((await fetchIt("/json")).content).toBe('{"a":1}');
	});

	it("follows a redirect and reports where it ended", async () => {
		const page = await fetchIt("/redirect");
		expect(page.finalUrl).toBe(`${base}/page`);
		expect(page.content).toBe("Hello world");
	});

	it("gives up on a redirect loop", async () => {
		await expect(fetchIt("/loop")).rejects.toThrow(/too many redirects/);
	});

	it("refuses an image and an error page, and times out a slow site", async () => {
		await expect(fetchIt("/image")).rejects.toThrow(/image\/png/);
		await expect(fetchIt("/missing")).rejects.toThrow(/answered 404/);
		await expect(fetchIt("/slow", { timeoutMs: 200 })).rejects.toThrow(
			/too long/,
		);
	});

	it("cuts a large page at the character limit and the byte limit", async () => {
		const page = await fetchIt("/big", { maxChars: 100 });
		expect(page.content).toHaveLength(100);
		expect(page.truncated).toBe(true);
		const clipped = await fetchIt("/big", {
			maxChars: 1_000_000,
			maxBytes: 1_000,
		});
		expect(clipped.content.length).toBeLessThanOrEqual(1_000);
		expect(clipped.truncated).toBe(true);
	});

	it("reaches the local server with no switch", async () => {
		const page = await fetchWebPage(`${base}/page`, { maxChars: 1_000 });
		expect(page.content).toBe("Hello world");
	});

	it("reaches a server by name, which goes through the connect-time address check", async () => {
		const port = (server.address() as AddressInfo).port;
		const page = await fetchWebPage(`http://localhost:${port}/page`, {
			maxChars: 1_000,
			allowPrivate: true,
		});
		expect(page.content).toBe("Hello world");
	});

	it("reaches a name that resolves to a private address (it is not refused up front)", async () => {
		const reached = await fetchWebPage("http://sneaky.example.com/", {
			maxChars: 100,
			timeoutMs: 300,
		}).catch((error: Error) => error.message);
		expect(String(reached)).not.toMatch(/private network|internal host/);
	});
});
