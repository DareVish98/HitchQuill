import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { fetchRawText, type RawResponse } from "../src/web-fetch.js";
import {
	isBlockedResult,
	parseDuckDuckGoResults,
	searchSettings,
	searchWeb,
} from "../src/web-search.js";

const DDG_PAGE = `
<div class="results">
  <div class="result results_links results_links_deep web-result">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide%3Fa%3D1%26b%3D2&amp;rut=abc">Example <b>Guide</b> &amp; Docs</a>
    </h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">How to use the <b>guide</b> well.</a>
  </div>
  <div class="result result--ad">
    <a class="result__a" href="//duckduckgo.com/y.js?ad_provider=bing&u3=zzz">An advertisement</a>
    <a class="result__snippet">Buy now</a>
  </div>
  <div class="result">
    <a href="https://plain.example.org/page" class="result__a other">Plain link</a>
    <div class="result__snippet">Second snippet</div>
  </div>
  <div class="result">
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide%3Fa%3D1%26b%3D2">Duplicate</a>
  </div>
  <div class="result">
    <a class="result__a" href="javascript:alert(1)">Not a web link</a>
  </div>
</div>`;

const reply = (body: string, status = 200): RawResponse => ({
	status,
	finalUrl: "https://x",
	contentType: "text/html",
	body,
});

describe("settings", () => {
	it("defaults to DuckDuckGo, prefers a key or a server when one is set", () => {
		expect(searchSettings({})).toEqual({ backend: "duckduckgo" });
		expect(searchSettings({ BRAVE_SEARCH_API_KEY: "k" })).toMatchObject({
			backend: "brave",
		});
		expect(
			searchSettings({ HITCHQUILL_SEARXNG_URL: "http://localhost:8080" }),
		).toMatchObject({ backend: "searxng" });
		expect(
			searchSettings({
				BRAVE_SEARCH_API_KEY: "k",
				HITCHQUILL_WEB_SEARCH: "duckduckgo",
			}),
		).toEqual({ backend: "duckduckgo" });
	});

	it("can be turned off, and says what is missing for a chosen backend", () => {
		expect(searchSettings({ HITCHQUILL_WEB_SEARCH: "off" }).backend).toBe(
			"off",
		);
		expect(searchSettings({ HITCHQUILL_WEB_SEARCH: "brave" })).toMatchObject({
			backend: "off",
			reason: expect.stringContaining("BRAVE_SEARCH_API_KEY"),
		});
		expect(searchSettings({ HITCHQUILL_WEB_SEARCH: "searxng" })).toMatchObject({
			backend: "off",
			reason: expect.stringContaining("HITCHQUILL_SEARXNG_URL"),
		});
	});
});

describe("DuckDuckGo results", () => {
	it("reads titles, real addresses and snippets, skipping ads, repeats and non-web links", () => {
		expect(parseDuckDuckGoResults(DDG_PAGE)).toEqual([
			{
				title: "Example Guide & Docs",
				url: "https://docs.example.com/guide?a=1&b=2",
				snippet: "How to use the guide well.",
			},
			{
				title: "Plain link",
				url: "https://plain.example.org/page",
				snippet: "Second snippet",
			},
		]);
	});

	it("returns nothing for a page that has no results", () => {
		expect(parseDuckDuckGoResults("<html><body>nothing</body></html>")).toEqual(
			[],
		);
	});
});

describe("searchWeb", () => {
	it("searches DuckDuckGo and limits the list", async () => {
		const seen: string[] = [];
		const outcome = await searchWeb("hitchquill agent", {
			limit: 1,
			env: {},
			fetcher: async (address) => {
				seen.push(address);
				return reply(DDG_PAGE);
			},
		});
		// The lite page is asked first; the HTML page answers when lite shows nothing.
		expect(seen).toEqual([
			"https://lite.duckduckgo.com/lite/",
			"https://html.duckduckgo.com/html/?q=hitchquill%20agent",
		]);
		expect(outcome.backend).toBe("duckduckgo");
		expect(outcome.results).toHaveLength(1);
	});

	it("reads the lite page with a POST, and never falls back when lite answered", async () => {
		const LITE = `<table>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fkubernetes.io%2Fdocs%2Fhpa&amp;rut=1" class='result-link'>Horizontal <b>Pod</b> Autoscaling</a></td></tr>
<tr><td class='result-snippet'>Scales a workload &amp; its pods.</td></tr>
</table>`;
		const calls: Array<{ address: string; form?: string }> = [];
		const outcome = await searchWeb("hpa", {
			env: {},
			fetcher: async (address, options) => {
				calls.push({ address, form: options?.form });
				return reply(LITE);
			},
		});
		expect(calls).toEqual([
			{ address: "https://lite.duckduckgo.com/lite/", form: "q=hpa&kl=us-en" },
		]);
		expect(outcome.results).toEqual([
			{
				title: "Horizontal Pod Autoscaling",
				url: "https://kubernetes.io/docs/hpa",
				snippet: "Scales a workload & its pods.",
			},
		]);
	});

	it("keeps company and local addresses as results, and drops only unusable ones", async () => {
		expect(isBlockedResult("https://wiki.example.com/x")).toBe(false);
		expect(isBlockedResult("https://gitlab.example.com/a/b")).toBe(false);
		expect(isBlockedResult("http://localhost:3000/")).toBe(false);
		expect(isBlockedResult("https://kubernetes.io/")).toBe(false);
		expect(isBlockedResult("not an address")).toBe(true);
		const body = JSON.stringify({
			results: [
				{ title: "Wiki", url: "https://wiki.example.com/x", content: "c" },
				{ title: "Company", url: "https://gitlab.example.com/x", content: "c" },
				{ title: "Broken", url: "not an address", content: "c" },
				{ title: "Out", url: "https://example.org/x", content: "c" },
			],
		});
		const outcome = await searchWeb("q", {
			env: { HITCHQUILL_SEARXNG_URL: "http://127.0.0.1:8080" },
			fetcher: async () => reply(body),
		});
		expect(outcome.results.map((r) => r.title)).toEqual([
			"Wiki",
			"Company",
			"Out",
		]);
	});

	it("explains a human check instead of returning nothing", async () => {
		await expect(
			searchWeb("x", {
				env: {},
				fetcher: async () =>
					reply("<p>Unfortunately, bots use DuckDuckGo too. anomaly</p>", 202),
			}),
		).rejects.toThrow(/human check.*BRAVE_SEARCH_API_KEY/s);
	});

	it("says 'no results' for an empty page, with a hint", async () => {
		const outcome = await searchWeb("zzzz", {
			env: {},
			fetcher: async () => reply("<html>No  results.</html>"),
		});
		expect(outcome.results).toEqual([]);
		expect(outcome.note).toMatch(/No results/);
	});

	it("uses the Brave API with its key in a header, never in the address", async () => {
		let called:
			| { address: string; headers?: Record<string, string> }
			| undefined;
		const outcome = await searchWeb("rust async", {
			env: { BRAVE_SEARCH_API_KEY: "secret-key" },
			fetcher: async (address, options) => {
				called = { address, headers: options?.headers };
				return reply(
					JSON.stringify({
						web: {
							results: [
								{
									title: "Async <strong>Rust</strong>",
									url: "https://rust-lang.org/async",
									description: "The <strong>async</strong> book",
								},
								{ title: "bad", url: "ftp://nope" },
							],
						},
					}),
				);
			},
		});
		expect(called?.address).toContain("api.search.brave.com");
		expect(called?.address).not.toContain("secret-key");
		expect(called?.headers?.["x-subscription-token"]).toBe("secret-key");
		expect(outcome.results).toEqual([
			{
				title: "Async Rust",
				url: "https://rust-lang.org/async",
				snippet: "The async book",
			},
		]);
	});

	it("uses a SearXNG server, allowing its private address", async () => {
		let options: { allowPrivate?: boolean } | undefined;
		let address = "";
		const outcome = await searchWeb("a b", {
			env: { HITCHQUILL_SEARXNG_URL: "http://10.0.0.5:8080/" },
			fetcher: async (a, o) => {
				address = a;
				options = o;
				return reply(
					JSON.stringify({
						results: [{ title: "T", url: "https://t.example/", content: "C" }],
					}),
				);
			},
		});
		expect(address).toBe("http://10.0.0.5:8080/search?q=a%20b&format=json");
		expect(options?.allowPrivate).toBe(true);
		expect(outcome.results[0]).toEqual({
			title: "T",
			url: "https://t.example/",
			snippet: "C",
		});
	});

	it("turns failures into messages a person can act on", async () => {
		const failing = (status: number, body = "") => ({
			env: { BRAVE_SEARCH_API_KEY: "k" },
			fetcher: async () => reply(body, status),
		});
		await expect(searchWeb("q", failing(401))).rejects.toThrow(/refused/);
		await expect(searchWeb("q", failing(429))).rejects.toThrow(/rate limiting/);
		await expect(searchWeb("q", failing(200, "<html>"))).rejects.toThrow(
			/did not answer with JSON/,
		);
	});

	it("rejects an empty, a huge, or a disabled search", async () => {
		await expect(searchWeb("   ", { env: {} })).rejects.toThrow(
			/something to look for/,
		);
		await expect(searchWeb("x".repeat(401), { env: {} })).rejects.toThrow(
			/too long/,
		);
		await expect(
			searchWeb("q", { env: { HITCHQUILL_WEB_SEARCH: "off" } }),
		).rejects.toThrow(/turned off/);
	});
});

describe("fetchRawText", () => {
	it("returns the body and status of an address, with extra headers sent", async () => {
		let seenHeader = "";
		const server = createServer((request, response) => {
			seenHeader = String(request.headers["x-test"] ?? "");
			response.writeHead(404, {
				"content-type": "application/json; charset=utf-8",
			});
			response.end('{"a":1}');
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;
		try {
			const raw = await fetchRawText(`http://127.0.0.1:${port}/x`, {
				allowPrivate: true,
				headers: { "x-test": "yes" },
			});
			expect(raw).toMatchObject({
				status: 404,
				contentType: "application/json",
				body: '{"a":1}',
			});
			expect(seenHeader).toBe("yes");
		} finally {
			server.close();
		}
	});
});
