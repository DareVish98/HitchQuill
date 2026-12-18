import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { OidcAuth } from "./auth.js";
import {
	DeveloperOverridesInput,
	InMemoryDeveloperOverrides,
} from "./developer-overrides.js";

describe("developer list input", () => {
	it("trims and lower-cases, and rejects a non-email", () => {
		expect(
			DeveloperOverridesInput.parse({ emails: [" Pat@Example.com "] }).emails,
		).toEqual(["pat@example.com"]);
		expect(() => DeveloperOverridesInput.parse({ emails: ["nope"] })).toThrow();
	});
});

describe("developer list endpoints", () => {
	let app: FastifyInstance;
	let store: InMemoryDeveloperOverrides;
	beforeEach(async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-devs-"));
		store = new InMemoryDeveloperOverrides();
		app = createApp({
			eventStorePath: join(root, "events.json"),
			authOptions: { allowDevelopmentBypass: true },
			developerOverrides: store,
		});
	});
	afterEach(async () => app.close());

	it("starts empty, saves, counts versions and audits", async () => {
		const empty = await app.inject({
			method: "GET",
			url: "/v1/admin/developers",
		});
		expect(empty.json()).toMatchObject({ emails: [], version: 0 });
		const saved = await app.inject({
			method: "PUT",
			url: "/v1/admin/developers",
			payload: { emails: ["b@x.com", "A@x.com"] },
		});
		expect(saved.json()).toMatchObject({
			emails: ["a@x.com", "b@x.com"],
			version: 1,
		});
		expect(store.audit[0]?.change).toMatchObject({ added: "a@x.com,b@x.com" });
	});

	it("refuses an out-of-date save", async () => {
		await store.put("local", "x", { emails: ["a@x.com"] });
		const stale = await app.inject({
			method: "PUT",
			url: "/v1/admin/developers",
			payload: { emails: [], expectedVersion: 0 },
		});
		expect(stale.statusCode).toBe(409);
	});
});

describe("the edition from the list", () => {
	it("makes a listed business user a developer, and takes it away when removed", async () => {
		const issuer = "https://login.example.test/tenant/v2.0";
		const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = keys.publicKey.export({ format: "jwk" });
		const encode = (value: unknown) =>
			Buffer.from(JSON.stringify(value)).toString("base64url");
		const token = (claims: Record<string, unknown>) => {
			const header = encode({ alg: "RS256", kid: "key-1" });
			const payload = encode({
				iss: issuer,
				aud: "api://hitchquill",
				tid: "tenant",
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
			audience: "api://hitchquill",
			tenantId: "tenant",
			clientId: "client",
			redirectUri: "https://hitchquill.example.test/auth/callback",
			cookieKey: Buffer.alloc(32, 9).toString("base64"),
			defaultEdition: "business",
			groupEditions: {
				"prod-developer": "developer",
				"business-only": "business",
			},
			fetch: fetcher,
		});
		let listed: ReadonlySet<string> = new Set();
		auth.setDeveloperOverrides(() => listed);
		const app = Fastify();
		auth.registerRoutes(app);
		const editionOf = async (claims: Record<string, unknown>) =>
			(
				(
					await app.inject({
						method: "GET",
						url: "/auth/me",
						headers: { authorization: `Bearer ${token(claims)}` },
					})
				).json() as { edition: string }
			).edition;
		const pat = { oid: "pat-id", preferred_username: "Pat@Example.com" };
		expect(await editionOf(pat)).toBe("business");
		listed = new Set(["pat@example.com"]);
		expect(await editionOf(pat)).toBe("developer");
		// Wins over a group that says business.
		expect(await editionOf({ ...pat, groups: ["business-only"] })).toBe(
			"developer",
		);
		// Someone else stays as their groups say.
		expect(await editionOf({ oid: "lee", email: "lee@example.com" })).toBe(
			"business",
		);
		listed = new Set();
		expect(await editionOf(pat)).toBe("business");
	});
});
