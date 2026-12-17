// Inline mockups: the agent's show_mockup tool draws an HTML or SVG design in
// a sandboxed frame inside the chat. This module only builds the frame's
// document (policy, theme and a height report); chat.js owns the card.

/** The frame can run its own script and style, and nothing else: no requests
 * of any kind, no nested frames, no forms. It also gets an opaque origin from
 * the iframe's sandbox attribute (never allow-same-origin), so it cannot reach
 * the chat's DOM, storage or the extension host. */
export const MOCKUP_CSP =
	"default-src 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:;";

export const MOCKUP_MIN_HEIGHT = 64;
export const MOCKUP_MAX_HEIGHT = 720;

/** CSS variables the agent is told it can use (see the tool description). */
const THEME_KEYS = ["bg", "fg", "muted", "border", "accent", "font"];

function cssValue(value) {
	// A theme value goes into a style rule: keep it to one plain declaration.
	return String(value ?? "").replace(/[{}<>;\\]/g, "");
}

function themeStyle(theme = {}) {
	const lines = [];
	for (const key of THEME_KEYS) {
		const value = cssValue(theme[key]).trim();
		if (value) lines.push(`--${key}:${value};`);
	}
	const scheme = theme.scheme === "light" ? "light" : "dark";
	return (
		`:root{${lines.join("")}color-scheme:${scheme}}` +
		"html,body{margin:0}" +
		"body{padding:12px;background:var(--bg,transparent);color:var(--fg,inherit);font:13px/1.5 var(--font,system-ui,sans-serif)}" +
		"svg{max-width:100%;height:auto}"
	);
}

function heightReporter(token) {
	// Sent to the chat (the only thing the frame can reach) whenever the page
	// changes size; the chat checks the sender before it trusts the number.
	return (
		`(function(){var t=${JSON.stringify(String(token))};` +
		"function s(){var h=Math.ceil(document.documentElement.offsetHeight);" +
		"parent.postMessage({hitchquillMockup:t,height:h},'*')}" +
		"if(window.ResizeObserver)new ResizeObserver(s).observe(document.documentElement);" +
		"addEventListener('load',s);s()})();"
	);
}

/** The whole document the frame loads: the agent's HTML (or SVG) with the
 * policy, the app theme and the height report in front of it. */
export function mockupDocument(source, { theme, token, draft = false } = {}) {
	// A live preview of a design still being written never runs its script: a
	// half-written one would do something different on every redraw.
	const text = draft
		? String(source ?? "").replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, "")
		: String(source ?? "");
	const head =
		`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MOCKUP_CSP}">` +
		`<style>${themeStyle(theme)}</style><script>${heightReporter(token)}</script>`;
	if (/<head(?:\s[^>]*)?>/i.test(text))
		return withDoctype(
			text.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${head}`),
		);
	if (/<html(?:\s[^>]*)?>/i.test(text))
		return withDoctype(
			text.replace(
				/<html(\s[^>]*)?>/i,
				(match) => `${match}<head>${head}</head>`,
			),
		);
	return `<!doctype html><html><head>${head}</head><body>${text}</body></html>`;
}

// Without a doctype the frame renders in quirks mode, where the page's height
// is the frame's own and it would never shrink.
function withDoctype(text) {
	return /^\s*<!doctype/i.test(text) ? text : `<!doctype html>${text}`;
}

/** The frame height for a number the frame reported, or undefined for junk. */
export function clampMockupHeight(value) {
	const height = Number(value);
	if (!Number.isFinite(height) || height <= 0) return undefined;
	return Math.min(
		MOCKUP_MAX_HEIGHT,
		Math.max(MOCKUP_MIN_HEIGHT, Math.ceil(height)),
	);
}

/** A file name and extension for saving a mockup as a canvas. */
export function mockupFileName(title, source) {
	const slug =
		String(title ?? "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "mockup";
	const extension = /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(
		String(source ?? ""),
	)
		? "svg"
		: "html";
	return `${slug}.${extension}`;
}
