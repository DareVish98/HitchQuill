import { fetchRawText, htmlToText, type RawResponse } from "./web-fetch.js";

/**
 * Web search for the agent. The provider tools are plain function calls (no
 * provider-side search), so the search itself runs here, with a backend
 * chosen by configuration:
 *
 *  - `brave`      Brave Search API (needs BRAVE_SEARCH_API_KEY): most reliable;
 *  - `searxng`    a SearXNG server you run (HITCHQUILL_SEARXNG_URL, JSON enabled);
 *  - `duckduckgo` no key: parses DuckDuckGo's HTML results page. Works out of
 *                 the box, but DuckDuckGo may ask for a human check when it
 *                 sees automated traffic, and the error says so.
 *
 * HITCHQUILL_WEB_SEARCH = off | duckduckgo | searxng | brave picks one; unset
 * means brave when a key is present, else searxng when a URL is set, else
 * duckduckgo. Results are untrusted text; the caller says so to the model.
 */

export type SearchResult = { title: string; url: string; snippet: string };
export type SearchBackend = "duckduckgo" | "searxng" | "brave";

export type SearchSettings =
	| { backend: SearchBackend; searxngUrl?: string; braveKey?: string }
	| { backend: "off"; reason: string };

export function searchSettings(
	env: NodeJS.ProcessEnv = process.env,
): SearchSettings {
	const choice = env.HITCHQUILL_WEB_SEARCH?.trim().toLowerCase() ?? "";
	const braveKey = env.BRAVE_SEARCH_API_KEY?.trim() || undefined;
	const searxngUrl = env.HITCHQUILL_SEARXNG_URL?.trim() || undefined;
	if (/^(off|none|false|0|disabled)$/.test(choice))
		return {
			backend: "off",
			reason: "web search is turned off (HITCHQUILL_WEB_SEARCH=off)",
		};
	if (choice === "brave") {
		if (!braveKey)
			return {
				backend: "off",
				reason: "Brave search needs BRAVE_SEARCH_API_KEY",
			};
		return { backend: "brave", braveKey };
	}
	if (choice === "searxng") {
		if (!searxngUrl)
			return {
				backend: "off",
				reason: "SearXNG search needs HITCHQUILL_SEARXNG_URL",
			};
		return { backend: "searxng", searxngUrl };
	}
	if (choice === "duckduckgo" || choice === "ddg")
		return { backend: "duckduckgo" };
	if (braveKey) return { backend: "brave", braveKey };
	if (searxngUrl) return { backend: "searxng", searxngUrl };
	return { backend: "duckduckgo" };
}

type Fetcher = (
	address: string,
	options?: {
		allowPrivate?: boolean;
		headers?: Record<string, string>;
		form?: string;
	},
) => Promise<RawResponse>;

const BROWSER_HEADERS = {
	"user-agent":
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
	"accept-language": "en-US,en;q=0.8",
};

function plain(fragment: string): string {
	return htmlToText(fragment).text.replace(/\s+/g, " ").trim();
}

function httpUrl(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.href
			: undefined;
	} catch {
		return undefined;
	}
}

/** DuckDuckGo wraps result links as //duckduckgo.com/l/?uddg=<real url>. */
function unwrapDuckDuckGo(href: string): string | undefined {
	const absolute = href.startsWith("//") ? `https:${href}` : href;
	try {
		const url = new URL(absolute, "https://duckduckgo.com");
		if (/(^|\.)duckduckgo\.com$/.test(url.hostname)) {
			if (url.pathname === "/y.js") return undefined; // an advertisement
			const target = url.searchParams.get("uddg");
			return target ? httpUrl(target) : undefined;
		}
		return httpUrl(url.href);
	} catch {
		return undefined;
	}
}

/** Results from DuckDuckGo's HTML page, read defensively: anything that does
 * not look like a result is skipped, never guessed at. */
export function parseDuckDuckGoResults(html: string): SearchResult[] {
	const anchors: Array<{
		start: number;
		end: number;
		href: string;
		title: string;
	}> = [];
	const tag = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
	for (let match = tag.exec(html); match; match = tag.exec(html)) {
		const attributes = match[1] ?? "";
		if (!/class\s*=\s*["'][^"']*\bresult__a\b/i.test(attributes)) continue;
		const href = /href\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1];
		if (!href) continue;
		anchors.push({
			start: match.index,
			end: match.index + match[0].length,
			href: href.replace(/&amp;/g, "&"),
			title: plain(match[2] ?? ""),
		});
	}
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	anchors.forEach((anchor, index) => {
		const url = unwrapDuckDuckGo(anchor.href);
		if (!url || !anchor.title || seen.has(url)) return;
		const segment = html.slice(
			anchor.end,
			anchors[index + 1]?.start ?? html.length,
		);
		const snippet =
			/class\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|td|span)>/i.exec(
				segment,
			)?.[1];
		seen.add(url);
		results.push({
			title: anchor.title,
			url,
			snippet: snippet ? plain(snippet) : "",
		});
	});
	return results;
}

/** A result with no usable address is dropped; no address is dropped for where
 * it is (company pages and local servers are fine results). */
export function isBlockedResult(address: string): boolean {
	try {
		new URL(address);
		return false;
	} catch {
		return true;
	}
}

/** Results from DuckDuckGo's lite page (lite.duckduckgo.com):
 * each result is an `a.result-link`, followed by a `td.result-snippet`. */
export function parseDuckDuckGoLiteResults(html: string): SearchResult[] {
	const links: Array<{ index: number; href: string; title: string }> = [];
	const tag = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
	for (let match = tag.exec(html); match; match = tag.exec(html)) {
		const attributes = match[1] ?? "";
		if (!/class\s*=\s*["'][^"']*\bresult-link\b/i.test(attributes)) continue;
		const href = /href\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1];
		if (!href) continue;
		links.push({
			index: match.index + match[0].length,
			href: href.replace(/&amp;/g, "&"),
			title: plain(match[2] ?? ""),
		});
	}
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	links.forEach((link, position) => {
		const url = unwrapDuckDuckGo(link.href);
		if (!url || !link.title || seen.has(url)) return;
		const segment = html.slice(
			link.index,
			links[position + 1]?.index ?? html.length,
		);
		const snippet =
			/<td\b[^>]*class\s*=\s*["'][^"']*\bresult-snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(
				segment,
			)?.[1];
		seen.add(url);
		results.push({
			title: link.title,
			url,
			snippet: snippet ? plain(snippet) : "",
		});
	});
	return results;
}

function jsonBody(response: RawResponse, who: string): unknown {
	if (response.status === 401 || response.status === 403)
		throw new Error(
			`${who} refused the request (${response.status}); check its key or settings`,
		);
	if (response.status === 429)
		throw new Error(`${who} is rate limiting searches; try again in a minute`);
	if (response.status >= 400)
		throw new Error(`${who} answered ${response.status}`);
	try {
		return JSON.parse(response.body);
	} catch {
		throw new Error(`${who} did not answer with JSON`);
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function mapResults(
	list: unknown,
	fields: { title: string; url: string; snippet: string },
): SearchResult[] {
	if (!Array.isArray(list)) return [];
	const out: SearchResult[] = [];
	const seen = new Set<string>();
	for (const entry of list) {
		const item = asRecord(entry);
		const url = httpUrl(String(item[fields.url] ?? ""));
		const title = plain(String(item[fields.title] ?? ""));
		if (!url || !title || seen.has(url)) continue;
		seen.add(url);
		out.push({
			title,
			url,
			snippet: plain(String(item[fields.snippet] ?? "")),
		});
	}
	return out;
}

function looksLikeHumanCheck(response: RawResponse): boolean {
	return (
		response.status === 202 ||
		/anomaly|unusual traffic|are you a (?:human|robot)|captcha|challenge/i.test(
			response.body,
		)
	);
}

export type SearchOutcome = {
	backend: SearchBackend;
	query: string;
	results: SearchResult[];
	note?: string;
};

export async function searchWeb(
	rawQuery: string,
	options: {
		limit?: number;
		env?: NodeJS.ProcessEnv;
		fetcher?: Fetcher;
	} = {},
): Promise<SearchOutcome> {
	const query = rawQuery.replace(/\s+/g, " ").trim();
	if (!query) throw new Error("give web_search something to look for");
	if (query.length > 400)
		throw new Error("that search is too long; use a few key words");
	const limit = Math.max(1, Math.min(options.limit ?? 8, 20));
	const settings = searchSettings(options.env);
	if (settings.backend === "off") throw new Error(settings.reason);
	const fetcher: Fetcher =
		options.fetcher ??
		((address, fetchOptions) => fetchRawText(address, fetchOptions));
	const encoded = encodeURIComponent(query);

	if (settings.backend === "brave") {
		const response = await fetcher(
			`https://api.search.brave.com/res/v1/web/search?q=${encoded}&count=${limit}`,
			{
				headers: {
					accept: "application/json",
					"x-subscription-token": settings.braveKey ?? "",
				},
			},
		);
		const body = asRecord(jsonBody(response, "Brave search"));
		const results = mapResults(asRecord(body.web).results, {
			title: "title",
			url: "url",
			snippet: "description",
		})
			.filter((result) => !isBlockedResult(result.url))
			.slice(0, limit);
		return { backend: "brave", query, results };
	}

	if (settings.backend === "searxng") {
		const base = httpUrl(settings.searxngUrl ?? "");
		if (!base) throw new Error("HITCHQUILL_SEARXNG_URL is not a web address");
		const response = await fetcher(
			`${base.replace(/\/+$/, "")}/search?q=${encoded}&format=json`,
			// The person's own server, which may well be on a private network.
			{ allowPrivate: true, headers: { accept: "application/json" } },
		);
		const body = asRecord(jsonBody(response, "SearXNG"));
		const results = mapResults(body.results, {
			title: "title",
			url: "url",
			snippet: "content",
		})
			.filter((result) => !isBlockedResult(result.url))
			.slice(0, limit);
		return { backend: "searxng", query, results };
	}

	// The lite page first (a POST, which it answers most reliably); the HTML page
	// when lite shows nothing.
	let response = await fetcher("https://lite.duckduckgo.com/lite/", {
		headers: BROWSER_HEADERS,
		form: `q=${encoded}&kl=us-en`,
	});
	if (response.status >= 400 && response.status !== 202)
		throw new Error(`DuckDuckGo answered ${response.status}`);
	let results = parseDuckDuckGoLiteResults(response.body).filter(
		(result) => !isBlockedResult(result.url),
	);
	if (results.length === 0 && !looksLikeHumanCheck(response)) {
		response = await fetcher(`https://html.duckduckgo.com/html/?q=${encoded}`, {
			headers: BROWSER_HEADERS,
		});
		if (response.status >= 400 && response.status !== 202)
			throw new Error(`DuckDuckGo answered ${response.status}`);
		results = parseDuckDuckGoResults(response.body).filter(
			(result) => !isBlockedResult(result.url),
		);
	}
	results = results.slice(0, limit);
	if (results.length === 0) {
		if (looksLikeHumanCheck(response))
			throw new Error(
				"DuckDuckGo asked for a human check, so it cannot be searched from here right now. Configure another backend: BRAVE_SEARCH_API_KEY, or HITCHQUILL_SEARXNG_URL for a SearXNG server",
			);
		return {
			backend: "duckduckgo",
			query,
			results: [],
			note: "No results. Try different or fewer key words.",
		};
	}
	return { backend: "duckduckgo", query, results };
}
