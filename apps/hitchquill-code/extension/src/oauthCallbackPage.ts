/**
 * The page a browser lands on after an OAuth redirect to HitchQuill's loopback
 * listener. Self-contained (no network requests) and themed like the app:
 * the dark HitchQuill surface by default, light when the system asks for it.
 */

const escapeHtml = (value: string): string =>
	value.replace(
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

const CHECK =
	'<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CROSS =
	'<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';

export function oauthCallbackPage(input: {
	ok: boolean;
	/** The service being connected, e.g. "Slack". */
	service: string;
	/** A short reason on failure. Never put codes, tokens or URLs here. */
	detail?: string;
}): string {
	const service = escapeHtml(input.service);
	const title = input.ok ? `${service} connected` : `${service} not connected`;
	const message = input.ok
		? "You can close this tab and go back to HitchQuill."
		: `${escapeHtml(input.detail ?? "Sign-in did not complete.")} Close this tab and try again from HitchQuill.`;
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title} · HitchQuill</title>
<style>
:root{--bg:#192229;--card:#1e272e;--fg:#dfe4e8;--muted:#9aa6af;--line:#2c3841;--ok:#86b9a2;--err:#d98b8b;--accent:#6dacc3}
@media (prefers-color-scheme:light){:root{--bg:#f4f6f8;--card:#fff;--fg:#1b2329;--muted:#5d6a74;--line:#dde3e8;--ok:#2f7d5b;--err:#b3413f;--accent:#2b6f8a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(100%,420px);padding:36px 32px;border:1px solid var(--line);border-radius:14px;background:var(--card);text-align:center}
.brand{margin:0 0 24px;font-size:13px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.badge{display:inline-grid;place-items:center;width:56px;height:56px;border-radius:50%;margin-bottom:16px;color:var(--${input.ok ? "ok" : "err"});background:color-mix(in srgb,currentColor 14%,transparent)}
h1{margin:0 0 8px;font-size:20px;font-weight:600}
p{margin:0;color:var(--muted)}
</style></head>
<body><main role="status">
<p class="brand">HitchQuill</p>
<div class="badge">${input.ok ? CHECK : CROSS}</div>
<h1>${title}</h1>
<p>${message}</p>
</main></body></html>`;
}
