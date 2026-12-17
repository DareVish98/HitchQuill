import { generateKeyPairSync, sign } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { authOptionsFromEnvironment, OidcAuth } from "./auth.js";

const issuer = "https://login.example.test/tenant/v2.0";
const audience = "api://hitchquill";
const tenantId = "tenant";

function jwt(
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
	kid: string,
	claims: Record<string, unknown>,
): string {
	const encode = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encode({ alg: "RS256", kid });
	const payload = encode(claims);
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		privateKey,
	).toString("base64url");
	return `${header}.${payload}.${signature}`;
}

function cookies(response: { headers: Record<string, unknown> }): string {
	const values = response.headers["set-cookie"];
	return (Array.isArray(values) ? values : [values])
		.filter(Boolean)
		.map((value) => String(value).split(";")[0])
		.join("; ");
}

describe("Entra OIDC browser session", () => {
	it("uses PKCE and state/nonce, then requires CSRF for mutations", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		let nonce = "";
		const fetcher: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("openid-configuration"))
				return new Response(
					JSON.stringify({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						jwks_uri: `${issuer}/keys`,
						end_session_endpoint: `${issuer}/logout`,
					}),
				);
			if (url.endsWith("/keys"))
				return new Response(
					JSON.stringify({ keys: [{ ...jwk, kid: "key-1", alg: "RS256" }] }),
				);
			if (url.endsWith("/token")) {
				const body = new URLSearchParams(String(init?.body));
				expect(body.get("code_verifier")).toBeTruthy();
				expect(body.get("grant_type")).toBe("authorization_code");
				return new Response(
					JSON.stringify({
						id_token: jwt(keys.privateKey, "key-1", {
							iss: issuer,
							aud: audience,
							tid: tenantId,
							oid: "user-1",
							nonce,
							roles: ["HitchQuill.Operator"],
							exp: Math.floor(Date.now() / 1000) + 600,
						}),
						expires_in: 600,
					}),
				);
			}
			throw new Error(`unexpected URL ${url}`);
		};
		const auth = new OidcAuth({
			issuer,
			audience,
			tenantId,
			clientId: "client",
			clientSecret: "not-a-real-secret",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			postLogoutRedirectUri: "https://hitchquill.example.test/",
			cookieKey: Buffer.alloc(32, 9).toString("base64"),
			fetch: fetcher,
		});
		const app = Fastify();
		auth.registerRoutes(app);
		app.addHook("onRequest", async (request, reply) => {
			if (request.url.startsWith("/auth/")) return;
			await auth.authenticate(request, reply);
		});
		app.post("/protected", async () => ({ ok: true }));

		const login = await app.inject({
			method: "GET",
			url: "/auth/login?returnTo=/usage",
		});
		expect(login.statusCode).toBe(302);
		const authorization = new URL(login.headers.location as string);
		expect(authorization.searchParams.get("code_challenge_method")).toBe(
			"S256",
		);
		expect(authorization.searchParams.get("code_challenge")).toBeTruthy();
		nonce = authorization.searchParams.get("nonce") as string;
		const callback = await app.inject({
			method: "GET",
			url: `/auth/callback?code=one-time-code&state=${authorization.searchParams.get("state")}`,
			headers: { cookie: cookies(login) },
		});
		expect(callback.statusCode).toBe(302);
		expect(callback.headers.location).toBe("/usage");
		const sessionCookies = cookies(callback);
		const rejected = await app.inject({
			method: "POST",
			url: "/protected",
			headers: { cookie: sessionCookies },
		});
		expect(rejected.statusCode).toBe(403);
		const me = await app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: sessionCookies },
		});
		const csrf = me.json().csrfToken as string;
		const accepted = await app.inject({
			method: "POST",
			url: "/protected",
			headers: { cookie: sessionCookies, "x-csrf-token": csrf },
		});
		expect(accepted.statusCode).toBe(200);
		await app.close();
	});

	it("rejects modified login state before token exchange", async () => {
		let tokenCalls = 0;
		const auth = new OidcAuth({
			issuer,
			audience,
			tenantId,
			clientId: "client",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 5).toString("base64"),
			fetch: (async (input) => {
				if (String(input).endsWith("openid-configuration"))
					return new Response(
						JSON.stringify({
							issuer,
							authorization_endpoint: `${issuer}/authorize`,
							token_endpoint: `${issuer}/token`,
							jwks_uri: `${issuer}/keys`,
						}),
					);
				tokenCalls++;
				return new Response("{}");
			}) as typeof fetch,
		});
		const app = Fastify();
		auth.registerRoutes(app);
		const login = await app.inject({ method: "GET", url: "/auth/login" });
		const callback = await app.inject({
			method: "GET",
			url: "/auth/callback?code=code&state=modified",
			headers: { cookie: cookies(login) },
		});
		expect(callback.statusCode).toBe(400);
		expect(tokenCalls).toBe(0);
		await app.close();
	});

	it("rejects a valid signature from a JWKS key not eligible for verification", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const auth = new OidcAuth({
			issuer,
			audience,
			tenantId,
			clientId: "client",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 8).toString("base64"),
			fetch: (async (input) =>
				String(input).endsWith("openid-configuration")
					? new Response(
							JSON.stringify({
								issuer,
								authorization_endpoint: `${issuer}/authorize`,
								token_endpoint: `${issuer}/token`,
								jwks_uri: `${issuer}/keys`,
							}),
						)
					: new Response(
							JSON.stringify({
								keys: [
									{
										...jwk,
										kid: "encryption-only",
										alg: "RS256",
										use: "enc",
									},
								],
							}),
						)) as typeof fetch,
		});
		const app = Fastify();
		app.get("/protected", async (request, reply) => {
			const context = await auth.authenticate(request, reply);
			if (context) return { userId: context.userId };
		});
		const token = jwt(keys.privateKey, "encryption-only", {
			iss: issuer,
			aud: audience,
			tid: tenantId,
			sub: "attacker",
			exp: Math.floor(Date.now() / 1000) + 300,
		});
		const response = await app.inject({
			method: "GET",
			url: "/protected",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(response.statusCode).toBe(401);
		expect(response.json().error).toContain("signature invalid");
		await app.close();
	});

	it("accepts the gateway's forwarded access token for a native-app sign-in", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const auth = new OidcAuth({
			issuer,
			audience: "client-id-as-audience",
			tenantId,
			clientId: "client",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 7).toString("base64"),
			fetch: (async (input) =>
				String(input).endsWith("openid-configuration")
					? new Response(
							JSON.stringify({
								issuer,
								authorization_endpoint: `${issuer}/authorize`,
								token_endpoint: `${issuer}/token`,
								jwks_uri: `${issuer}/keys`,
							}),
						)
					: new Response(
							JSON.stringify({
								keys: [{ ...jwk, kid: "key-1", alg: "RS256" }],
							}),
						)) as typeof fetch,
		});
		const app = Fastify();
		auth.registerRoutes(app);
		// What Envoy forwards: an access token for the app's Application ID URI.
		const bearer = (oid: string, aud = "api://client", iss = issuer) =>
			`Bearer ${jwt(keys.privateKey, "key-1", {
				iss,
				aud,
				tid: tenantId,
				oid,
				exp: Math.floor(Date.now() / 1000) + 300,
			})}`;
		const challenge = "a".repeat(43);
		const url = `/auth/cli/authorize?redirect_uri=${encodeURIComponent("http://127.0.0.1:5000/callback")}&state=s&code_challenge=${challenge}&code_challenge_method=S256`;
		const authorize = await app.inject({
			method: "GET",
			url,
			headers: { authorization: bearer("user-1") },
		});
		expect(authorize.statusCode).toBe(302);
		const approveUrl = authorize.headers.location as string;
		const approved = await app.inject({
			method: "GET",
			url: approveUrl,
			headers: { authorization: bearer("user-1") },
		});
		expect(approved.statusCode).toBe(302);
		const target = new URL(approved.headers.location as string);
		expect(target.origin).toBe("http://127.0.0.1:5000");
		expect(target.searchParams.get("code")).toBeTruthy();
		// A different person cannot approve someone else's request.
		const other = await app.inject({
			method: "GET",
			url: approveUrl,
			headers: { authorization: bearer("user-2") },
		});
		expect(other.statusCode).toBe(403);
		// Nor can an unauthenticated caller, or a token for another audience.
		const anonymous = await app.inject({ method: "GET", url: approveUrl });
		expect(anonymous.statusCode).toBe(401);
		const wrongAudience = await app.inject({
			method: "GET",
			url: approveUrl,
			headers: { authorization: bearer("user-1", "api://someone-else") },
		});
		expect(wrongAudience.statusCode).toBe(401);
		// Entra's v1 access tokens use the sts.windows.net issuer.
		const v1 = await app.inject({
			method: "GET",
			url: approveUrl,
			headers: {
				authorization: bearer(
					"user-1",
					"client-id-as-audience",
					`https://sts.windows.net/${tenantId}/`,
				),
			},
		});
		expect(v1.statusCode).toBe(302);
		await app.close();
	});
});

describe("generic OIDC provider", () => {
	const genericIssuer = "https://idp.example.test/realms/acme";

	it("reads a non-Entra issuer from the environment as one tenant", () => {
		const names = [
			"HITCHQUILL_ENTRA_TENANT_ID",
			"HITCHQUILL_ENTRA_CLIENT_ID",
			"HITCHQUILL_OIDC_ISSUER",
			"HITCHQUILL_OIDC_CLIENT_ID",
			"HITCHQUILL_OIDC_AUDIENCE",
			"OIDC_ISSUER",
			"OIDC_AUDIENCE",
			"HITCHQUILL_TENANT_ID",
		];
		const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
		try {
			for (const name of names) delete process.env[name];
			process.env.HITCHQUILL_OIDC_ISSUER = genericIssuer;
			process.env.HITCHQUILL_OIDC_CLIENT_ID = "hitchquill-app";
			const generic = authOptionsFromEnvironment();
			expect(generic.genericOidc).toBe(true);
			expect(generic.tenantId).toBe("default");
			expect(generic.audience).toBe("hitchquill-app");
			expect(generic.clientId).toBe("hitchquill-app");

			process.env.HITCHQUILL_TENANT_ID = "acme";
			expect(authOptionsFromEnvironment().tenantId).toBe("acme");

			delete process.env.HITCHQUILL_OIDC_ISSUER;
			delete process.env.HITCHQUILL_OIDC_CLIENT_ID;
			process.env.HITCHQUILL_ENTRA_TENANT_ID = "entra-tenant";
			process.env.HITCHQUILL_ENTRA_CLIENT_ID = "entra-client";
			const entra = authOptionsFromEnvironment();
			expect(entra.genericOidc).toBe(false);
			expect(entra.tenantId).toBe("entra-tenant");
			expect(entra.audience).toBe("api://entra-client");
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	it("accepts tokens without a tid claim and refuses Entra's v1 issuer", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const auth = new OidcAuth({
			issuer: genericIssuer,
			audience: "hitchquill-app",
			tenantId: "default",
			genericOidc: true,
			clientId: "hitchquill-app",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 5).toString("base64"),
			fetch: (async (input) =>
				String(input).endsWith("openid-configuration")
					? new Response(
							JSON.stringify({
								issuer: genericIssuer,
								authorization_endpoint: `${genericIssuer}/authorize`,
								token_endpoint: `${genericIssuer}/token`,
								jwks_uri: `${genericIssuer}/keys`,
							}),
						)
					: new Response(
							JSON.stringify({
								keys: [{ ...jwk, kid: "key-1", alg: "RS256" }],
							}),
						)) as typeof fetch,
		});
		const app = Fastify();
		auth.registerRoutes(app);
		const bearer = (iss = genericIssuer, aud = "hitchquill-app") =>
			`Bearer ${jwt(keys.privateKey, "key-1", {
				iss,
				aud,
				sub: "user-1",
				email: "jane.doe@example.com",
				exp: Math.floor(Date.now() / 1000) + 300,
			})}`;
		const challenge = "a".repeat(43);
		const url = `/auth/cli/authorize?redirect_uri=${encodeURIComponent("http://127.0.0.1:5000/callback")}&state=s&code_challenge=${challenge}&code_challenge_method=S256`;
		const accepted = await app.inject({
			method: "GET",
			url,
			headers: { authorization: bearer() },
		});
		expect(accepted.statusCode).toBe(302);
		const v1 = await app.inject({
			method: "GET",
			url,
			headers: {
				authorization: bearer("https://sts.windows.net/default"),
			},
		});
		expect(v1.statusCode).toBe(401);
		const wrongAudience = await app.inject({
			method: "GET",
			url,
			headers: { authorization: bearer(genericIssuer, "someone-else") },
		});
		expect(wrongAudience.statusCode).toBe(401);
	});
});
