import { describe, expect, it } from "vitest";
import { signInToDatabricks } from "../src/index.js";

/** Plays the browser: follows the authorize URL's redirect back to the
 * loopback server, as Databricks would after the person signs in. */
function browser(answer: (authorize: URL) => Record<string, string>) {
	const opened: URL[] = [];
	return {
		opened,
		open: async (url: string) => {
			const authorize = new URL(url);
			opened.push(authorize);
			const back = new URL(String(authorize.searchParams.get("redirect_uri")));
			for (const [key, value] of Object.entries(answer(authorize)))
				back.searchParams.set(key, value);
			setTimeout(() => void fetch(back).catch(() => undefined), 10);
			return true;
		},
	};
}

describe("signInToDatabricks", () => {
	it("signs in with PKCE and returns a sign-in of its own", async () => {
		const exchanges: URLSearchParams[] = [];
		const fake = browser((authorize) => ({
			state: String(authorize.searchParams.get("state")),
			code: "the-code",
		}));
		const credential = await signInToDatabricks({
			workspaceUrl: "https://dbc.example.test/",
			openBrowser: fake.open,
			fetch: (async (url: string, init?: RequestInit) => {
				expect(url).toBe("https://dbc.example.test/oidc/v1/token");
				exchanges.push(new URLSearchParams(String(init?.body)));
				return new Response(
					JSON.stringify({ access_token: "a", refresh_token: "r-new" }),
				);
			}) as typeof fetch,
		});
		expect(credential).toEqual({
			provider: "databricks",
			workspaceUrl: "https://dbc.example.test",
			refreshToken: "r-new",
			clientId: "databricks-cli",
			accessToken: "a",
		});
		const authorize = fake.opened[0] as URL;
		expect(authorize.origin + authorize.pathname).toBe(
			"https://dbc.example.test/oidc/v1/authorize",
		);
		expect(authorize.searchParams.get("client_id")).toBe("databricks-cli");
		expect(authorize.searchParams.get("scope")).toBe("all-apis offline_access");
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		const exchange = exchanges[0] as URLSearchParams;
		expect(exchange.get("grant_type")).toBe("authorization_code");
		expect(exchange.get("code")).toBe("the-code");
		// The verifier sent is the one the challenge was made from.
		const { createHash } = await import("node:crypto");
		expect(
			createHash("sha256")
				.update(String(exchange.get("code_verifier")))
				.digest("base64url"),
		).toBe(authorize.searchParams.get("code_challenge"));
	});

	it("ignores a redirect with the wrong state, and reports a refusal", async () => {
		await expect(
			signInToDatabricks({
				workspaceUrl: "https://dbc.example.test",
				openBrowser: browser((authorize) => ({
					state: String(authorize.searchParams.get("state")),
					error: "access_denied",
					error_description: "denied by the user",
				})).open,
			}),
		).rejects.toThrow(/denied by the user/);
		await expect(
			signInToDatabricks({
				workspaceUrl: "https://dbc.example.test",
				timeoutMs: 300,
				openBrowser: browser(() => ({ state: "someone-else", code: "x" })).open,
			}),
		).rejects.toThrow(/timed out/);
	});

	it("needs https, and a refresh token back", async () => {
		await expect(
			signInToDatabricks({
				workspaceUrl: "http://dbc.example.test",
				openBrowser: () => true,
			}),
		).rejects.toThrow(/https/);
		await expect(
			signInToDatabricks({
				workspaceUrl: "https://dbc.example.test",
				openBrowser: browser((authorize) => ({
					state: String(authorize.searchParams.get("state")),
					code: "c",
				})).open,
				fetch: (async () =>
					new Response(JSON.stringify({ access_token: "a" }))) as typeof fetch,
			}),
		).rejects.toThrow(/did not return a refresh token/);
	});
});
