import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AdminUsersInput,
	InMemoryAdminUsers,
	normalizeEmails,
} from "./admin-users.js";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import { isAdminOnly } from "./request-policy.js";

describe("what an admin may save", () => {
	it("accepts emails, trimmed and lower-cased", () => {
		expect(
			AdminUsersInput.parse({ emails: ["  Pat@Example.com "] }).emails,
		).toEqual(["pat@example.com"]);
	});

	it("rejects something that is not an email, instead of keeping it", () => {
		for (const bad of ["pat", "pat@", "a b@c.com", "a@b.com,c@d.com", ""])
			expect(() => AdminUsersInput.parse({ emails: [bad] })).toThrow();
	});

	it("keeps each address once, in order", () => {
		expect(normalizeEmails(["b@x.com", "a@x.com", "B@x.com"])).toEqual([
			"a@x.com",
			"b@x.com",
		]);
	});

	it("is reachable by admins only", () => {
		expect(isAdminOnly("/v1/admin/admins", "/v1/admin/admins")).toBe(true);
	});
});

describe("admins added on the admin site", () => {
	let app: FastifyInstance;
	let store: InMemoryAdminUsers;
	beforeEach(async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-admins-"));
		store = new InMemoryAdminUsers();
		app = createApp({
			eventStorePath: join(root, "events.json"),
			authOptions: { allowDevelopmentBypass: true },
			adminUsers: store,
		});
	});
	afterEach(async () => app.close());

	const send = (method: "GET" | "PUT", payload?: unknown) =>
		app.inject({
			method,
			url: "/v1/admin/admins",
			...(payload === undefined ? {} : { payload }),
		});

	it("starts empty", async () => {
		const response = await send("GET");
		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			emails: [],
			version: 0,
			configured: [],
		});
	});

	it("saves emails, counts versions and writes an audit line", async () => {
		const first = await send("PUT", { emails: ["b@x.com", "A@x.com"] });
		expect(first.statusCode).toBe(200);
		expect(first.json()).toMatchObject({
			emails: ["a@x.com", "b@x.com"],
			version: 1,
		});
		const second = await send("PUT", { emails: ["a@x.com"] });
		expect(second.json()).toMatchObject({ version: 2 });
		expect(store.audit[0]?.change).toMatchObject({
			added: "a@x.com,b@x.com",
		});
		expect(store.audit[1]?.change).toMatchObject({ removed: "b@x.com" });
	});

	it("refuses a save made from an out-of-date screen", async () => {
		await send("PUT", { emails: ["a@x.com"] });
		const stale = await send("PUT", {
			emails: ["b@x.com"],
			expectedVersion: 0,
		});
		expect(stale.statusCode).toBe(409);
		expect((await send("GET")).json()).toMatchObject({
			emails: ["a@x.com"],
		});
	});

	it("rejects a bad address with a 400", async () => {
		expect((await send("PUT", { emails: ["nope"] })).statusCode).toBe(400);
	});

	it("will not let an admin remove their own entry", async () => {
		await store.put("local", "someone", { emails: ["local-user"] });
		const response = await send("PUT", { emails: [] });
		expect(response.statusCode).toBe(400);
		expect(response.json().error).toMatch(/your own email/);
		expect((await store.get("local")).emails).toEqual(["local-user"]);
	});
});

describe("the admin role from the list", () => {
	const issuer = "https://login.example.test/tenant/v2.0";
	const audience = "api://hitchquill";
	const tenantId = "tenant";

	it("is given to a listed email on their next request, and taken away when removed", async () => {
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const encode = (value: unknown) =>
			Buffer.from(JSON.stringify(value)).toString("base64url");
		const token = (claims: Record<string, unknown>) => {
			const header = encode({ alg: "RS256", kid: "key-1" });
			const payload = encode({
				iss: issuer,
				aud: audience,
				tid: tenantId,
				exp: Math.floor(Date.now() / 1000) + 600,
				...claims,
			});
			const signature = sign(
				"RSA-SHA256",
				Buffer.from(`${header}.${payload}`),
				keys.privateKey,
			).toString("base64url");
			return `${header}.${payload}.${signature}`;
		};
		const fetcher: typeof fetch = async (input) => {
			const url = String(input);
			if (url.endsWith("openid-configuration"))
				return new Response(
					JSON.stringify({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						jwks_uri: `${issuer}/keys`,
					}),
				);
			if (url.endsWith("/keys"))
				return new Response(
					JSON.stringify({ keys: [{ ...jwk, kid: "key-1", alg: "RS256" }] }),
				);
			throw new Error(`unexpected URL ${url}`);
		};
		const auth = new OidcAuth({
			issuer,
			audience,
			tenantId,
			clientId: "client",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 9).toString("base64"),
			adminUsers: ["boss@example.com"],
			fetch: fetcher,
		});
		let listed: ReadonlySet<string> = new Set();
		auth.setExtraAdmins(() => listed);
		const app = Fastify();
		auth.registerRoutes(app);
		const rolesOf = async (claims: Record<string, unknown>) => {
			const response = await app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { authorization: `Bearer ${token(claims)}` },
			});
			return (response.json() as { roles: string[] }).roles;
		};
		const pat = { oid: "pat-id", preferred_username: "Pat@Example.com" };
		expect(await rolesOf(pat)).not.toContain("admin");
		listed = new Set(["pat@example.com"]);
		expect(await rolesOf(pat)).toContain("admin");
		// By any of the names the token carries.
		expect(
			await rolesOf({ oid: "other-id", email: "pat@example.com" }),
		).toContain("admin");
		expect(
			await rolesOf({ oid: "lee-id", email: "lee@example.com" }),
		).not.toContain("admin");
		listed = new Set();
		expect(await rolesOf(pat)).not.toContain("admin");
		// What the server's own settings name never depends on the list.
		expect(
			await rolesOf({ oid: "boss-id", preferred_username: "boss@example.com" }),
		).toContain("admin");
		expect(auth.configuredAdmins()).toEqual(["boss@example.com"]);
	});
});
