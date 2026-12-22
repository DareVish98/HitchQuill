/**
 * The in-app browser's rules, kept apart from Electron so they can be tested:
 * which addresses open inside the app, how what a person types becomes an
 * address, the settings every page runs with, which permissions a page may
 * have, and the checks for what the app's page asks the browser to do.
 * browser.ts applies them to real views.
 */
import { id, RequestError, text } from "./check.js";

/** The pages' own session: their cookies, storage and cache are kept apart
 * from the app's page, and last between launches like a browser's. */
export const BROWSER_PARTITION = "persist:hitchquill-browser";

/** At most this many tabs at once. */
export const MAX_TABS = 20;

/** What a page runs with: nothing of the app's. No Node, no preload (so no
 * `window.hq`), its own isolated world, Chromium's sandbox, its own session. */
export function browserWebPreferences() {
	return {
		partition: BROWSER_PARTITION,
		nodeIntegration: false,
		nodeIntegrationInWorker: false,
		nodeIntegrationInSubFrames: false,
		contextIsolation: true,
		sandbox: true,
		webSecurity: true,
		allowRunningInsecureContent: false,
		webviewTag: false,
		navigateOnDragDrop: false,
		safeDialogs: true,
		spellcheck: true,
	} as const;
}

/** Permissions a page gets without asking: none that reach the person or the
 * computer. Camera, microphone, location, notifications, MIDI, HID, USB,
 * serial, screen capture, pointer lock and the rest are refused. */
const HARMLESS_PERMISSIONS = new Set([
	"fullscreen",
	"clipboard-sanitized-write",
]);

export function permissionAllowed(permission: string): boolean {
	return HARMLESS_PERMISSIONS.has(permission);
}

/** Where an address goes: web pages open in the app; mail and phone links go
 * to the system (its mail or phone app); anything else (file:, javascript:,
 * data:, chrome:, an app's own scheme) goes nowhere. */
export type Destination = "app" | "system" | "blocked";

export function destinationOf(url: string): Destination {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "blocked";
	}
	if (parsed.protocol === "http:" || parsed.protocol === "https:") return "app";
	if (parsed.protocol === "mailto:" || parsed.protocol === "tel:")
		return "system";
	return "blocked";
}

const BARE_LOCAL = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i;

/** A web address from a full http(s) address or a bare host ("localhost:3000",
 * "example.com/docs": http:// for this computer's own names, https:// for any
 * other). Undefined for anything that is not a web page. */
export function normalizeBrowserUrl(input: string): string | undefined {
	const value = input.trim();
	if (!value) return undefined;
	const hasScheme =
		/^[a-z][a-z0-9+.-]*:/i.test(value) && !BARE_LOCAL.test(value);
	const looksLikeHostPort = /^[a-z0-9.-]+:\d{1,5}(?:[/?#]|$)/i.test(value);
	const candidate =
		hasScheme && !looksLikeHostPort
			? value
			: BARE_LOCAL.test(value)
				? `http://${value}`
				: `https://${value}`;
	try {
		const url = new URL(candidate);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		if (!url.hostname) return undefined;
		// 0.0.0.0 is where a server listens, not an address a browser can visit.
		if (url.hostname === "0.0.0.0") url.hostname = "localhost";
		return url.toString();
	} catch {
		return undefined;
	}
}

/** What the address bar does with what was typed: open it when it is an
 * address, search for it otherwise. Undefined only for an empty bar or an
 * address of another kind (file:, javascript:). */
export function addressBarUrl(input: string): string | undefined {
	const value = input.trim();
	if (!value) return undefined;
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
	if (
		scheme &&
		scheme !== "http" &&
		scheme !== "https" &&
		!BARE_LOCAL.test(value) &&
		!/^[a-z0-9.-]+:\d{1,5}(?:[/?#]|$)/i.test(value)
	)
		return undefined;
	const addressLike =
		!/\s/.test(value) &&
		(Boolean(scheme) ||
			BARE_LOCAL.test(value) ||
			/^[^/?#]+\.[^/?#]+/.test(value));
	if (addressLike) {
		const url = normalizeBrowserUrl(value);
		if (url) return url;
	}
	return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

/** The pages see an ordinary Chrome: sites that sniff for Electron or the
 * app's name otherwise serve a lesser page. */
export function browserUserAgent(appUserAgent: string): string {
	return appUserAgent
		.replace(/\s(?:Electron|@?hitchquill[\w/-]*|HitchQuill)\/\S+/gi, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

export interface Bounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Where the page asked the view to be, in its own pixels; undefined hides it. */
export function boundsOf(value: unknown): Bounds | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value))
		throw new RequestError("bounds is not a rectangle");
	const source = value as Record<string, unknown>;
	const read = (name: string) => {
		const number = source[name];
		if (typeof number !== "number" || !Number.isFinite(number))
			throw new RequestError(`bounds.${name} is not a number`);
		return Math.max(0, Math.min(100_000, number));
	};
	const bounds = {
		x: read("x"),
		y: read("y"),
		width: read("width"),
		height: read("height"),
	};
	return bounds.width < 1 || bounds.height < 1 ? undefined : bounds;
}

/** The view's rectangle in window pixels: the page's CSS pixels times its
 * zoom, rounded to whole pixels. */
export function scaleBounds(bounds: Bounds, zoom: number): Bounds {
	const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
	return {
		x: Math.round(bounds.x * factor),
		y: Math.round(bounds.y * factor),
		width: Math.round(bounds.width * factor),
		height: Math.round(bounds.height * factor),
	};
}

/** What the app's page may ask of the browser, checked field by field. */
export type BrowserRequest =
	| { kind: "browser.state" }
	| { kind: "browser.open"; url: string }
	| { kind: "browser.go"; tabId?: string; url: string }
	| { kind: TabKind; tabId: string }
	| { kind: "browser.place"; bounds?: Bounds };

type TabKind =
	| "browser.back"
	| "browser.forward"
	| "browser.reload"
	| "browser.stop"
	| "browser.select"
	| "browser.close"
	| "browser.external";

const TAB_KINDS = new Set<string>([
	"browser.back",
	"browser.forward",
	"browser.reload",
	"browser.stop",
	"browser.select",
	"browser.close",
	"browser.external",
]);

export function isBrowserRequest(input: unknown): boolean {
	return (
		Boolean(input) &&
		typeof input === "object" &&
		typeof (input as { kind?: unknown }).kind === "string" &&
		(input as { kind: string }).kind.startsWith("browser.")
	);
}

export function parseBrowserRequest(input: unknown): BrowserRequest {
	if (!isBrowserRequest(input)) throw new RequestError("Not a browser request");
	const fields = input as Record<string, unknown>;
	const kind = fields.kind as string;
	if (kind === "browser.state") return { kind };
	if (kind === "browser.place")
		return { kind, bounds: boundsOf(fields.bounds) };
	if (kind === "browser.open") {
		const url = text(fields.url, "url", { max: 8192 });
		if (destinationOf(url) !== "app" || !normalizeBrowserUrl(url))
			throw new RequestError("Only web pages (http or https) open here");
		return { kind, url: normalizeBrowserUrl(url) as string };
	}
	if (kind === "browser.go") {
		const typed = text(fields.url, "url", { max: 8192 });
		const url = addressBarUrl(typed);
		if (!url)
			throw new RequestError("Only web pages (http or https) open here");
		return fields.tabId === undefined || fields.tabId === null
			? { kind, url }
			: { kind, url, tabId: id(fields.tabId, "tabId") };
	}
	if (TAB_KINDS.has(kind))
		return { kind: kind as TabKind, tabId: id(fields.tabId, "tabId") };
	throw new RequestError("That request is not allowed");
}

/** One tab as the app's page draws it. */
export interface TabState {
	id: string;
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	/** Why the page didn't load, until the next one does. */
	error?: string;
}

export interface BrowserState {
	tabs: TabState[];
	active?: string;
}
