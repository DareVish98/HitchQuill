import { describe, expect, it } from "vitest";
import { SIGN_IN_PAGE_HEADERS, signInPage } from "../src/sign-in-page.js";

describe("the page the browser lands on after signing in", () => {
	it("says the person is signed in to HitchQuill, and what to do next", () => {
		const page = signInPage({ ok: true });
		expect(page).toContain("You're signed in to HitchQuill");
		expect(page).toContain("You can close this tab");
		// It is HitchQuill's sign-in, not a sign-in to "Artifacts".
		expect(page).not.toContain("Artifacts");
		expect(page).toContain('role="status"');
	});

	it("says why a sign-in failed and how to try again, without trusting the reason as markup", () => {
		const page = signInPage({
			ok: false,
			detail: '<img src=x onerror="alert(1)"> & more',
		});
		expect(page).toContain("Sign-in didn't finish");
		expect(page).toContain("choose <strong>Sign in</strong> again");
		expect(page).not.toContain("<img");
		expect(page).toContain(
			"&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; more",
		);
		expect(page).toContain('role="alert"');
	});

	it("follows the system's light or dark setting and loads nothing from outside", () => {
		const page = signInPage({ ok: true });
		expect(page).toContain("prefers-color-scheme:dark");
		expect(page).not.toMatch(/<script|<link|src="http|url\(http/i);
		expect(SIGN_IN_PAGE_HEADERS["content-security-policy"]).toContain(
			"default-src 'none'",
		);
		expect(SIGN_IN_PAGE_HEADERS["cache-control"]).toBe("no-store");
	});
});
