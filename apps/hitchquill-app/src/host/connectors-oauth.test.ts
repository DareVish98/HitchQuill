import { mkdtempSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// vitest does not read tsconfig paths: point the shared modules at their files.
vi.mock(
	"@hitchquill/core/support",
	() => import("../../../../packages/core/src/support.js"),
);
vi.mock(
	"@hitchquill/core/update",
	() => import("../../../../packages/core/src/update.js"),
);
vi.mock(
	"@hitchquill/core/pricing",
	() => import("../../../../packages/core/src/pricing.js"),
);
vi.mock(
	"@hitchquill/core/usage-audit",
	() => import("../../../../packages/core/src/usage-audit.js"),
);
vi.mock(
	"@hitchquill/core/learned-memory",
	() => import("../../../../packages/core/src/learned-memory.js"),
);

import { MemoryStore } from "./account-secrets.js";
import {
	bearerKey,
	checkHealthyServers,
	completePastedSignIn,
	type McpSummary,
	openableSignInUrl,
	setConnectorDeps,
	signInWithBrowser,
	syncMcpTokens,
} from "./connector-auth.js";
import { redirectsToLoopback } from "./library-connectors.js";
import type { HostContext } from "./types.js";

// The cross-process refresh lock and the app's MCP file live under here.
const home = mkdtempSync(join(tmpdir(), "connectors-oauth-"));
process.env.HOME = home;
process.env.HITCHQUILL_STATE_HOME = home;

const resource = "https://mcp.example.com/mcp";
const oauthKey = (id: string) => `hitchquill.mcp.oauth.${id}`;

function mcpFile(servers: Record<string, unknown>): string {
	const path = join(mkdtempSync(join(home, "cfg-")), "mcp.json");
	writeFileSync(path, JSON.stringify({ mcpServers: servers }));
	return path;
}

function fakeClient(servers: McpSummary[]) {
	const calls: Array<[string, unknown]> = [];
	const client = {
		listMcp: async () => servers,
		setMcpToken: async (params: unknown) => {
			calls.push(["token", params]);
			return { configured: true };
		},
		setMcpState: async (params: unknown) => {
			calls.push(["state", params]);
			return {};
		},
		discoverMcp: async (params: unknown) => {
			calls.push(["discover", params]);
			return { tools: [] };
		},
	};
	return { client: client as unknown as HitchQuillClient, calls };
}

function withStore(
	values: Record<string, string> = {},
	openBrowser: (url: string) => Promise<boolean> = async () => false,
) {
	const secrets = new MemoryStore();
	for (const [key, value] of Object.entries(values))
		secrets.values.set(key, value);
	setConnectorDeps(async () => ({ secrets, openBrowser }));
	return { context: {} as HostContext, secrets };
}

const server = (
	id: string,
	path: string,
	state: string,
	extra: Partial<McpSummary> = {},
): McpSummary => ({
	id,
	enabled: true,
	health: { state },
	provenance: { scope: "user", trust: "trusted", path },
	...extra,
});

afterEach(() => vi.unstubAllGlobals());

describe("connector sign-in links", () => {
	it("opens web pages and the local start link only", () => {
		expect(openableSignInUrl("https://auth.example.com/authorize")).toBe(true);
		expect(openableSignInUrl("http://127.0.0.1:53682/start?t=x")).toBe(true);
		expect(openableSignInUrl("http://evil.example.com/")).toBe(false);
		expect(openableSignInUrl("http://127.0.0.1/start")).toBe(false);
		expect(openableSignInUrl("file:///etc/passwd")).toBe(false);
		expect(openableSignInUrl("https://user:pw@auth.example.com/")).toBe(false);
	});
});

describe("saved sign-ins reach the daemon", () => {
	it("marks a server whose sign-in expired for good as needing one", async () => {
		const path = mcpFile({ "catalog-wiki": { url: resource } });
		const { context } = withStore({
			[oauthKey("catalog-wiki")]: JSON.stringify({
				issuer: "https://auth.example.com",
				tokenEndpoint: "https://auth.example.com/token",
				clientId: "c",
				accessToken: "old",
				expiresAt: Date.now() - 1_000,
				resource,
			}),
		});
		const { client, calls } = fakeClient([
			server("catalog-wiki", path, "healthy"),
		]);
		const vouched = await syncMcpTokens(context, client);
		expect(vouched.has("catalog-wiki")).toBe(false);
		expect(calls).toEqual([
			["state", { id: "catalog-wiki", action: "auth-required" }],
		]);
	});

	it("hands a valid sign-in over and reconnects a server that wanted it", async () => {
		const path = mcpFile({ "catalog-wiki": { url: resource } });
		const { context } = withStore({
			[oauthKey("catalog-wiki")]: JSON.stringify({
				issuer: "https://auth.example.com",
				tokenEndpoint: "https://auth.example.com/token",
				clientId: "c",
				accessToken: "fresh",
				expiresAt: Date.now() + 3_600_000,
				resource,
			}),
		});
		const { client, calls } = fakeClient([
			server("catalog-wiki", path, "auth-required"),
		]);
		const vouched = await syncMcpTokens(context, client);
		expect(vouched.has("catalog-wiki")).toBe(true);
		expect(calls).toEqual([
			["token", { id: "catalog-wiki", token: "fresh" }],
			["state", { id: "catalog-wiki", action: "reconnect" }],
		]);
		// Given once: the next sync leaves a healthy server alone.
		const again = fakeClient([server("catalog-wiki", path, "healthy")]);
		await syncMcpTokens(context, again.client);
		expect(again.calls).toEqual([
			["token", { id: "catalog-wiki", token: "fresh" }],
		]);
	});

	it("gives a pasted token again after a restart, and skips servers with none", async () => {
		const path = mcpFile({
			jira: { url: "https://jira.example.com/mcp" },
			other: { url: "https://other.example.com/mcp" },
			local: { command: "run-me" },
		});
		const { context } = withStore({ [bearerKey("jira")]: "pasted" });
		const { client, calls } = fakeClient([
			server("jira", path, "auth-required"),
			server("other", path, "healthy"),
			server("local", path, "healthy"),
		]);
		await syncMcpTokens(context, client);
		expect(calls).toEqual([
			["token", { id: "jira", token: "pasted" }],
			["state", { id: "jira", action: "reconnect" }],
		]);
	});
});

describe("a healthy server nobody vouches for", () => {
	it("is checked with the server, at most every two minutes", async () => {
		const path = mcpFile({
			a: { url: "https://a.example.com/mcp" },
			b: { url: "https://b.example.com/mcp" },
			c: { command: "local" },
		});
		const list = [
			server("a", path, "healthy"),
			server("b", path, "healthy"),
			server("c", path, "healthy"),
		];
		const { client, calls } = fakeClient(list);
		const now = Date.now();
		expect(await checkHealthyServers(client, list, new Set(["b"]), now)).toBe(
			true,
		);
		expect(calls).toEqual([["discover", { id: "a" }]]);
		expect(
			await checkHealthyServers(client, list, new Set(["b"]), now + 1_000),
		).toBe(false);
		expect(calls).toHaveLength(1);
	});
});

/** Follows the sign-in as a browser would: the local start link, the
 * provider's page (which approves at once), back to the local callback. */
function approvingBrowser(seen: string[]) {
	const hop = (url: string) =>
		new Promise<string | undefined>((done, fail) =>
			get(url, (response) => {
				response.resume();
				done(response.headers.location);
			}).on("error", fail),
		);
	return async (url: string) => {
		seen.push(url);
		const provider = await hop(url);
		if (!provider) return false;
		seen.push(provider);
		const page = new URL(provider);
		const back = new URL(page.searchParams.get("redirect_uri") ?? "");
		back.searchParams.set("code", "the-code");
		back.searchParams.set("state", page.searchParams.get("state") ?? "");
		void hop(back.toString());
		return true;
	};
}

describe("Sign in with browser", () => {
	it("signs a catalog server in with the admin's app and reconnects it", async () => {
		const path = mcpFile({
			"catalog-atlassian": {
				url: resource,
				oauthScopes: ["read:jira"],
				oauthClientId: "admin-app",
				oauthAuthorizationUrl: "https://mcp.example.com/authorize",
				oauthTokenUrl: "https://mcp.example.com/token",
			},
		});
		const seen: string[] = [];
		const { context, secrets } = withStore({}, approvingBrowser(seen));
		const exchanged: string[] = [];
		vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
			exchanged.push(`${url} ${String(init?.body)}`);
			return new Response(
				JSON.stringify({
					access_token: "new-access",
					refresh_token: "new-refresh",
					expires_in: 3600,
				}),
				{ headers: { "content-type": "application/json" } },
			);
		});
		const { client, calls } = fakeClient([]);
		const outcome = await signInWithBrowser(
			context,
			client,
			server("catalog-atlassian", path, "auth-required"),
		);
		expect(outcome).toEqual({ connected: true });
		// The browser was sent through the one-time local link to the admin's app.
		expect(seen[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/start\?t=/);
		const provider = new URL(seen[1] ?? "");
		expect(provider.origin + provider.pathname).toBe(
			"https://mcp.example.com/authorize",
		);
		expect(provider.searchParams.get("client_id")).toBe("admin-app");
		expect(exchanged[0]).toMatch(/^https:\/\/mcp\.example\.com\/token /);
		expect(exchanged[0]).toContain("code=the-code");
		expect(calls).toEqual([
			["token", { id: "catalog-atlassian", token: "new-access" }],
			["state", { id: "catalog-atlassian", action: "reconnect" }],
		]);
		const saved = JSON.parse(
			(await secrets.get(oauthKey("catalog-atlassian"))) ?? "{}",
		);
		expect(saved.refreshToken).toBe("new-refresh");
		expect(saved.resource).toBe(resource);
	});

	it("refuses a server with no web address or one from an untrusted folder", async () => {
		const path = mcpFile({ local: { command: "run-me" } });
		const { context } = withStore();
		const { client } = fakeClient([]);
		await expect(
			signInWithBrowser(context, client, server("local", path, "error")),
		).rejects.toThrow(/web address/);
		await expect(
			signInWithBrowser(
				context,
				client,
				server("local", path, "error", {
					provenance: { trust: "untrusted", path },
				}),
			),
		).rejects.toThrow(/Trust this folder/);
	});
});

/** A browser on another computer: it opens the page it is given and, once
 * the provider approves, lands on the redirect, which it cannot load. The
 * address it lands on is what the person pastes. */
function browserElsewhere(seen: string[], landed: (address: string) => void) {
	return async (url: string) => {
		seen.push(url);
		const page = new URL(url);
		const back = new URL(page.searchParams.get("redirect_uri") ?? "");
		back.searchParams.set("code", "the-code");
		back.searchParams.set("state", page.searchParams.get("state") ?? "");
		landed(back.toString());
		return true;
	};
}

const realFetch = globalThis.fetch;
const jsonReply = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});

describe("Sign in from a cloud workspace's tab", () => {
	const relay = "https://hq.example.test/app/oauth-callback.html";

	it("opens the admin's sign-in page itself and finishes with the pasted address", async () => {
		const path = mcpFile({
			"catalog-chat": {
				url: resource,
				oauthClientId: "admin-app",
				oauthAuthorizationUrl: "https://mcp.example.com/authorize",
				oauthTokenUrl: "https://mcp.example.com/token",
				oauthRedirectUri: "http://127.0.0.1:53987/callback",
			},
		});
		const seen: string[] = [];
		let landed = "";
		const secrets = new MemoryStore();
		setConnectorDeps(async () => ({
			secrets,
			openBrowser: async () => false,
			relayRedirect: relay,
		}));
		vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) =>
			String(url).startsWith("http://127.0.0.1")
				? realFetch(url, init)
				: jsonReply({ access_token: "chat-access", expires_in: 3600 }),
		);
		const { client, calls } = fakeClient([]);
		const signingIn = signInWithBrowser(
			{} as HostContext,
			client,
			server("catalog-chat", path, "auth-required"),
			browserElsewhere(seen, (address) => {
				landed = address;
			}),
		);
		await vi.waitFor(() => expect(landed).not.toBe(""));
		// The provider's page, not a local hop the other computer can't reach.
		expect(seen[0]).toMatch(/^https:\/\/mcp\.example\.com\/authorize\?/);
		expect(redirectsToLoopback(seen[0] ?? "")).toBe(true);
		expect(await completePastedSignIn(landed)).toBe(true);
		expect(await signingIn).toEqual({ connected: true });
		expect(calls[0]).toEqual([
			"token",
			{ id: "catalog-chat", token: "chat-access" },
		]);
	});

	it("falls back to a loopback redirect when the server refuses the relayed one", async () => {
		const path = mcpFile({ "catalog-search": { url: resource } });
		const seen: string[] = [];
		let landed = "";
		const secrets = new MemoryStore();
		setConnectorDeps(async () => ({
			secrets,
			openBrowser: async () => false,
			relayRedirect: relay,
		}));
		const registered: string[] = [];
		vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
			const address = String(url);
			if (address.startsWith("http://127.0.0.1")) return realFetch(url, init);
			if (address === resource)
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`,
					},
				});
			if (address.includes("oauth-protected-resource"))
				return jsonReply({
					resource,
					authorization_servers: ["https://mcp.example.com/auth"],
				});
			if (address.includes("oauth-authorization-server"))
				return jsonReply({
					issuer: "https://mcp.example.com/auth",
					authorization_endpoint: "https://mcp.example.com/auth/authorize",
					token_endpoint: "https://mcp.example.com/auth/token",
					registration_endpoint: "https://mcp.example.com/auth/register",
				});
			if (address.endsWith("/register")) {
				const [redirect] = JSON.parse(String(init?.body)).redirect_uris;
				registered.push(redirect);
				return redirect.startsWith("http://127.0.0.1")
					? jsonReply({ client_id: "loopback-client" }, 201)
					: jsonReply({ error: "invalid_redirect_uri" }, 400);
			}
			return jsonReply({ access_token: "search-access", expires_in: 3600 });
		});
		const { client } = fakeClient([]);
		const signingIn = signInWithBrowser(
			{} as HostContext,
			client,
			server("catalog-search", path, "auth-required"),
			browserElsewhere(seen, (address) => {
				landed = address;
			}),
		);
		await vi.waitFor(() => expect(landed).not.toBe(""));
		expect(registered[0]).toBe(relay);
		expect(registered[1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
		expect(new URL(seen[0] ?? "").searchParams.get("client_id")).toBe(
			"loopback-client",
		);
		expect(await completePastedSignIn(landed)).toBe(true);
		expect(await signingIn).toEqual({ connected: true });
	});
});
