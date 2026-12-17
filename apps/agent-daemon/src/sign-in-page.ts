/**
 * The page the browser lands on when a sign-in finishes. It is served by the
 * app itself on a loopback port, so it carries everything it needs: no
 * request leaves for fonts, images or scripts, and it follows the system's
 * light or dark setting.
 */

const LOGO = `<svg viewBox="0 0 1024 1024" role="img" aria-label="HitchQuill"><defs><linearGradient id="i" x1="180" y1="190" x2="680" y2="850" gradientUnits="userSpaceOnUse"><stop stop-color="#151C76"/><stop offset="1" stop-color="#1D237F"/></linearGradient><linearGradient id="c" x1="500" y1="260" x2="820" y2="560" gradientUnits="userSpaceOnUse"><stop stop-color="#08A5DE"/><stop offset="1" stop-color="#12AEE8"/></linearGradient></defs><circle cx="346" cy="190" r="62" fill="url(#i)"/><circle cx="678" cy="190" r="62" fill="url(#c)"/><path fill="url(#i)" d="M181 290h342c21 0 38 17 38 38v52c0 21-17 38-38 38H420v421c0 21-17 38-38 38h-54c-21 0-38-17-38-38V418H181c-18 0-33-15-33-33v-62c0-18 15-33 33-33Zm239 222h113c21 0 38 17 38 38v60c0 21-17 38-38 38H420V512Z"/><path fill="url(#c)" d="M588 290h254c18 0 33 15 33 33v62c0 18-15 33-33 33H733v94H468c-21 0-38-17-38-38v-18c0-21 17-38 38-38h84c23 0 41-18 41-41v-49c0-14-2-26-5-38Z"/><path fill="url(#i)" d="M604 512h129v327c0 21-17 38-38 38h-53c-21 0-38-17-38-38V575c0-18-15-33-33-33h-20c13-19 30-30 53-30Z"/></svg>`;

const CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CROSS = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f6fa;--card:#fff;--fg:#14172b;--muted:#5d6277;--line:#e3e5ee;--ok:#1f9d63;--bad:#c8473f;--ok-soft:#e5f6ee;--bad-soft:#fbe9e7}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--card:#222226;--fg:#eeeef2;--muted:#a3a5b3;--line:#33343c;--ok:#4cc38a;--bad:#ef7f78;--ok-soft:#1d3a2d;--bad-soft:#40241f}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
main{width:min(440px,100%);padding:40px 36px 34px;text-align:center;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 12px 40px rgba(20,23,43,.08)}
.logo{width:56px;height:56px;margin:0 auto 22px;padding:9px;border-radius:14px;background:#fff;box-shadow:inset 0 0 0 1px var(--line)}
.logo svg{display:block;width:100%;height:100%}
.badge{display:grid;place-items:center;width:44px;height:44px;margin:0 auto 16px;border-radius:50%}
.badge svg{width:24px;height:24px}
.ok .badge{background:var(--ok-soft);color:var(--ok)}
.bad .badge{background:var(--bad-soft);color:var(--bad)}
h1{margin:0 0 8px;font-size:22px;line-height:1.25;font-weight:650;letter-spacing:-.01em}
p{margin:0;color:var(--muted)}
.next{margin-top:22px;padding-top:18px;border-top:1px solid var(--line);font-size:14px}
code{padding:2px 6px;border-radius:5px;background:var(--bg);font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--fg)}
`;

const escapeHtml = (text: string): string =>
	text.replace(
		/[<>&"']/g,
		(char) =>
			({
				"<": "&lt;",
				">": "&gt;",
				"&": "&amp;",
				'"': "&quot;",
				"'": "&#39;",
			})[char] as string,
	);

/** The page for a sign-in that finished (`ok`) or did not (`detail` says why). */
export function signInPage(
	result: { ok: true } | { ok: false; detail: string },
) {
	const body = result.ok
		? `<main class="ok" role="status"><div class="logo">${LOGO}</div><div class="badge">${CHECK}</div><h1>You're signed in to HitchQuill</h1><p>Go back to the HitchQuill app. It picks this up by itself in a few seconds.</p><p class="next">You can close this tab.</p></main>`
		: `<main class="bad" role="alert"><div class="logo">${LOGO}</div><div class="badge">${CROSS}</div><h1>Sign-in didn't finish</h1><p>HitchQuill did not get the sign-in (<code>${escapeHtml(result.detail)}</code>).</p><p class="next">Close this tab, go back to HitchQuill and choose <strong>Sign in</strong> again.</p></main>`;
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${result.ok ? "Signed in to HitchQuill" : "HitchQuill sign-in"}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/** Headers for it: nothing may load from anywhere, and nothing is kept. */
export const SIGN_IN_PAGE_HEADERS = {
	"content-type": "text/html; charset=utf-8",
	"cache-control": "no-store",
	"content-security-policy":
		"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
} as const;
