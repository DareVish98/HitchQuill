import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isMetadataAddress, isMetadataHostname } from "./web-trust.js";

/** The eight 16-bit groups of an IPv6 address, whatever way it is written:
 * `::` compression and a dotted IPv4 tail (`::ffff:127.0.0.1`) included.
 * (`new URL` rewrites that tail as hex, `::ffff:7f00:1`, so both forms occur.) */
function ipv6Groups(address: string): number[] | undefined {
	let text = address.toLowerCase().split("%")[0] ?? "";
	const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
	if (tail) {
		const octets = tail.split(".").map(Number);
		if (octets.length !== 4 || octets.some((o) => !(o >= 0 && o <= 255)))
			return undefined;
		const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
		const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
		text = `${text.slice(0, -tail.length)}${hi.toString(16)}:${lo.toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return undefined;
	const head = halves[0] ? halves[0].split(":") : [];
	const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
	if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
	const groups = [...head, ...Array(fill).fill("0"), ...rest].map((part) =>
		Number.parseInt(part || "0", 16),
	);
	return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff)
		? groups
		: undefined;
}

function isPrivateIPv4(a: number, b: number, c: number): boolean {
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	);
}

/** True for an address that is not on the public internet: loopback, private
 * and link-local ranges, carrier-grade NAT, multicast, and reserved space. An
 * IPv6 address that carries an IPv4 one (mapped, compatible, NAT64, 6to4) is
 * judged by the IPv4 address inside it. */
export function isPrivateAddress(address: string): boolean {
	const ip = address.replace(/^\[|\]$/g, "");
	if (isIP(ip) === 4) {
		const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
		return isPrivateIPv4(a, b, c);
	}
	if (isIP(ip) === 6) {
		const g = ipv6Groups(ip);
		if (!g) return true;
		const embedded = (hi: number, lo: number) =>
			isPrivateIPv4(hi >> 8, hi & 0xff, lo >> 8);
		const zeros = (from: number, to: number) =>
			g.slice(from, to).every((part) => part === 0);
		if (zeros(0, 8) || (zeros(0, 7) && g[7] === 1)) return true; // :: and ::1
		// ::ffff:0:0/96 mapped, ::/96 compatible
		if ((zeros(0, 5) && g[5] === 0xffff) || zeros(0, 6))
			return embedded(g[6] ?? 0, g[7] ?? 0);
		// 64:ff9b::/96 NAT64: the IPv4 address is in the last 32 bits
		if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6))
			return embedded(g[6] ?? 0, g[7] ?? 0);
		// 64:ff9b:1::/48 local-use NAT64
		if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
		// 2002::/16 6to4: the IPv4 address follows the prefix
		if (g[0] === 0x2002) return embedded(g[1] ?? 0, g[2] ?? 0);
		// 2001::/32 Teredo, 2001:db8::/32 documentation, 100::/64 discard
		if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true;
		if (g[0] === 0x100 && zeros(1, 4)) return true;
		const first = g[0] ?? 0;
		return (
			(first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
			(first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
			(first & 0xffc0) === 0xfec0 || // fec0::/10 site-local
			(first & 0xff00) === 0xff00 // multicast
		);
	}
	return true; // not an address at all: refuse
}

/** Checks the parts of a URL that can be judged without a network lookup.
 * Where the address is (public, private, this machine) is not judged: people
 * and the agent can reach any address a browser can. */
export function assertFetchableUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error("that is not a valid web address");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error("only http and https addresses can be fetched");
	if (url.username || url.password)
		throw new Error("addresses with a user name or password are not fetched");
	if (isMetadataHostname(url.hostname))
		throw new Error("that is a cloud metadata address, which is never fetched");
	return url;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	mdash: "—",
	ndash: "–",
	hellip: "…",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
		if (name[0] === "#") {
			const code =
				name[1]?.toLowerCase() === "x"
					? Number.parseInt(name.slice(2), 16)
					: Number.parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code < 0x110000
				? String.fromCodePoint(code)
				: whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
}

/** The readable text of an HTML page, with its title, in reading order. */
export function htmlToText(html: string): { title?: string; text: string } {
	const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
	const text = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(
			/<(script|style|noscript|svg|template|head|title)\b[\s\S]*?<\/\1>/gi,
			" ",
		)
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(
			/<\/(p|div|section|article|tr|h[1-6]|ul|ol|table|blockquote|pre)>/gi,
			"\n",
		)
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	const clean = decodeEntities(text)
		.replace(/[ \t\f\v ]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return {
		...(title
			? { title: decodeEntities(title).replace(/\s+/g, " ").trim() }
			: {}),
		text: clean,
	};
}

export type WebPage = {
	url: string;
	finalUrl: string;
	status: number;
	contentType: string;
	title?: string;
	truncated: boolean;
	content: string;
};

type FetchOptions = {
	maxChars: number;
	timeoutMs?: number;
	maxBytes?: number;
	maxRedirects?: number;
	/** Tests only: reach loopback addresses. Never set by the tool. */
	allowPrivate?: boolean;
	/** Called with each redirect's address before it is followed, so the caller
	 * can ask about a site the first address did not name. */
	onHop?: (next: URL) => Promise<void>;
	/** The most time the whole fetch may take, redirects included. `timeoutMs`
	 * only limits how long the site may stay silent, so a server that drips a
	 * byte at a time would otherwise hold the call for as long as it likes. */
	deadlineMs?: number;
	/** Cancels the fetch (the run was stopped). */
	signal?: AbortSignal;
};

/** Headers that carry a credential. They go to the address they were meant for
 * and are dropped when a redirect leaves that address. */
const CREDENTIAL_HEADER =
	/^(authorization|proxy-authorization|cookie|x-subscription-token|x-api-key|x-auth-token|api-key)$/i;

function withoutCredentials(
	headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!headers) return headers;
	return Object.fromEntries(
		Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADER.test(name)),
	);
}

const TEXT_TYPE =
	/^(text\/|application\/(json|xml|xhtml\+xml|javascript|x-javascript|ld\+json|rss\+xml|atom\+xml|yaml|x-yaml)|[^/]+\/[^;]*\+(json|xml))/i;

function get(
	url: URL,
	options: Required<Pick<FetchOptions, "timeoutMs" | "maxBytes">> &
		Pick<FetchOptions, "allowPrivate" | "signal"> & {
			headers?: Record<string, string>;
			/** A urlencoded form to POST instead of a plain GET. */
			form?: string;
			/** Time left for the whole fetch, in milliseconds. */
			remainingMs?: number;
		},
): Promise<{
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: Buffer;
	clipped: boolean;
}> {
	return new Promise((resolveResult, rejectResult) => {
		// Why the request was stopped from here (time or cancellation), so the
		// partial body of a stopped response is never returned as if it were whole.
		let failure: Error | undefined;
		let deadline: NodeJS.Timeout | undefined;
		const finish = () => {
			if (deadline) clearTimeout(deadline);
			options.signal?.removeEventListener("abort", onAbort);
		};
		const resolve = (value: Parameters<typeof resolveResult>[0]) => {
			finish();
			if (failure) rejectResult(failure);
			else resolveResult(value);
		};
		const reject = (error: Error) => {
			finish();
			rejectResult(failure ?? error);
		};
		const onAbort = () => {
			failure = new Error("the fetch was cancelled");
			request.destroy(failure);
		};
		if (isMetadataHostname(url.hostname))
			return rejectResult(
				new Error("that is a cloud metadata address, which is never fetched"),
			);
		const send = url.protocol === "https:" ? httpsRequest : httpRequest;
		const request = send(
			url,
			{
				method: options.form === undefined ? "GET" : "POST",
				timeout: options.timeoutMs,
				headers: {
					"user-agent": "HitchQuill-agent/1 (+web_fetch)",
					...(options.form === undefined
						? {}
						: {
								"content-type": "application/x-www-form-urlencoded",
								"content-length": String(Buffer.byteLength(options.form)),
							}),
					accept:
						"text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1",
					"accept-encoding": "identity",
					...options.headers,
				},
				// Checked when the connection is made, so a name that resolves to a
				// private address (or changes its answer) can never be reached.
				lookup: (hostname, lookupOptions, callback) => {
					// Node asks for every address (an array) when `all` is set, as it does
					// for happy-eyeballs connects, and for one address otherwise; answer in
					// whichever form was asked for.
					const wantsAll = lookupOptions.all === true;
					const reply = callback as unknown as (
						error: Error | null,
						address?: string | Array<{ address: string; family: number }>,
						family?: number,
					) => void;
					dnsLookup(
						hostname,
						{ ...lookupOptions, all: true },
						(error, found) => {
							if (error) return reply(error);
							const addresses = (Array.isArray(found) ? found : []) as Array<{
								address: string;
								family: number;
							}>;
							if (addresses.some((entry) => isMetadataAddress(entry.address)))
								return reply(
									new Error(
										"that name resolves to a cloud metadata address, which is never fetched",
									),
								);
							const first = addresses[0];
							if (!first) return reply(new Error("no address found"));
							if (wantsAll) return reply(null, addresses);
							return reply(null, first.address, first.family);
						},
					);
				},
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				let clipped = false;
				response.on("data", (chunk: Buffer) => {
					if (clipped) return;
					size += chunk.length;
					if (size > options.maxBytes) {
						clipped = true;
						chunks.push(
							chunk.subarray(0, chunk.length - (size - options.maxBytes)),
						);
						response.destroy();
						return;
					}
					chunks.push(chunk);
				});
				const done = () =>
					resolve({
						status: response.statusCode ?? 0,
						headers: response.headers,
						body: Buffer.concat(chunks),
						clipped,
					});
				response.on("end", done);
				response.on("close", done);
				response.on("error", reject);
			},
		);
		request.on("timeout", () =>
			request.destroy(new Error("the site took too long to answer")),
		);
		request.on("error", reject);
		if (options.remainingMs !== undefined)
			deadline = setTimeout(
				() => {
					failure = new Error("the site took too long to finish answering");
					request.destroy(failure);
				},
				Math.max(1, options.remainingMs),
			);
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		request.end(options.form);
	});
}

const DEFAULT_DEADLINE_MS = 60_000;

/** Fetches a public web page and returns its readable text. Redirects are
 * followed by hand (at most five), and every hop is checked again. */
export async function fetchWebPage(
	address: string,
	options: FetchOptions,
): Promise<WebPage> {
	const timeoutMs = options.timeoutMs ?? 20_000;
	const maxBytes = options.maxBytes ?? 2_000_000;
	const maxRedirects = options.maxRedirects ?? 5;
	const deadlineAt = Date.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);
	let url = options.allowPrivate
		? new URL(address)
		: assertFetchableUrl(address);
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const response = await get(url, {
			timeoutMs,
			maxBytes,
			allowPrivate: options.allowPrivate,
			signal: options.signal,
			remainingMs: deadlineAt - Date.now(),
		});
		const location = response.headers.location;
		if (response.status >= 300 && response.status < 400 && location) {
			const next = new URL(String(location), url);
			const from = url;
			url = options.allowPrivate ? next : assertFetchableUrl(next.href);
			if (options.onHop && next.hostname !== from.hostname)
				await options.onHop(next);
			continue;
		}
		const contentType = String(response.headers["content-type"] ?? "");
		if (response.status >= 400)
			throw new Error(`the site answered ${response.status}`);
		if (contentType && !TEXT_TYPE.test(contentType))
			throw new Error(
				`that is ${contentType.split(";")[0]}, not a page of text, so it cannot be read here`,
			);
		const raw = response.body.toString("utf8");
		const html = /html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(raw);
		const page = html ? htmlToText(raw) : { text: raw.trim() };
		const truncated = response.clipped || page.text.length > options.maxChars;
		return {
			url: address,
			finalUrl: url.href,
			status: response.status,
			contentType: contentType.split(";")[0] ?? "",
			...("title" in page && page.title ? { title: page.title } : {}),
			truncated,
			content: page.text.slice(0, options.maxChars),
		};
	}
	throw new Error(`too many redirects (more than ${maxRedirects})`);
}

export type RawResponse = {
	status: number;
	finalUrl: string;
	contentType: string;
	body: string;
};

/** Fetches a public address and returns the body as text, unparsed (a search
 * results page, a JSON API). The same checks as fetchWebPage apply to every
 * hop; `allowPrivate` is for an address the person configured themselves
 * (their own search server) and for tests. Error statuses are returned, not
 * thrown, so the caller can say what the site answered. */
export async function fetchRawText(
	address: string,
	options: {
		timeoutMs?: number;
		maxBytes?: number;
		maxRedirects?: number;
		allowPrivate?: boolean;
		headers?: Record<string, string>;
		/** A urlencoded form to POST on the first request (redirects are GETs). */
		form?: string;
		/** The most time the whole fetch may take, redirects included. */
		deadlineMs?: number;
		/** Cancels the fetch (the run was stopped). */
		signal?: AbortSignal;
	} = {},
): Promise<RawResponse> {
	const timeoutMs = options.timeoutMs ?? 15_000;
	const maxBytes = options.maxBytes ?? 1_000_000;
	const maxRedirects = options.maxRedirects ?? 3;
	const deadlineAt = Date.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);
	let headers = options.headers;
	let url = options.allowPrivate
		? new URL(address)
		: assertFetchableUrl(address);
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const response = await get(url, {
			timeoutMs,
			maxBytes,
			allowPrivate: options.allowPrivate,
			headers,
			form: hop === 0 ? options.form : undefined,
			signal: options.signal,
			remainingMs: deadlineAt - Date.now(),
		});
		const location = response.headers.location;
		if (response.status >= 300 && response.status < 400 && location) {
			const next = new URL(String(location), url);
			// A key or token was meant for this site, not wherever it redirects.
			if (next.origin !== url.origin) headers = withoutCredentials(headers);
			url = options.allowPrivate ? next : assertFetchableUrl(next.href);
			continue;
		}
		return {
			status: response.status,
			finalUrl: url.href,
			contentType: String(response.headers["content-type"] ?? "")
				.split(";")[0]
				?.trim() as string,
			body: response.body.toString("utf8"),
		};
	}
	throw new Error(`too many redirects (more than ${maxRedirects})`);
}
