import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { InMemoryOperationalRepository } from "./operational-store.js";
import { InMemoryComputerRegistry } from "./web-relay.js";

/** The chat-copy routes as the real app serves them: the person's own
 * sign-in, the role check, and forgetting a computer. */

const ISSUER = "https://identity.example.test";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = keys.publicKey.export({ format: "jwk" });
const authOptions = {
	issuer: ISSUER,
	audience: "hitchquill-control-plane",
	tenantId: "tenant-1",
	clientId: "client-1",
	redirectUri: "https://hitchquill.example.test/auth/callback",
	cookieKey: Buffer.alloc(32, 9).toString("base64"),
	fetch: (async (input: string | URL | Request) =>
		String(input).endsWith("openid-configuration")
			? new Response(
					JSON.stringify({
						issuer: ISSUER,
						authorization_endpoint: `${ISSUER}/authorize`,
						token_endpoint: `${ISSUER}/token`,
						jwks_uri: `${ISSUER}/keys`,
					}),
				)
			: new Response(
					JSON.stringify({
						keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
					}),
				)) as typeof fetch,
};

function signed(sub: string) {
	const encoded = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const header = encoded({ alg: "RS256", kid: "test-key" });
	const payload = encoded({
		iss: ISSUER,
		aud: "hitchquill-control-plane",
		exp: Math.floor(Date.now() / 1_000) + 300,
		sub,
		tid: "tenant-1",
		preferred_username: `${sub}@example.test`,
	});
	const signature = sign(
		"RSA-SHA256",
		Buffer.from(`${header}.${payload}`),
		keys.privateKey,
	).toString("base64url");
	return { authorization: `Bearer ${header}.${payload}.${signature}` };
}

const MAC = "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f";
const SESSION = "6c1f3a2e-9b8d-4e7f-a6b5-c4d3e2f1a0b9";
const servers: FastifyInstance[] = [];
const before = process.env.HITCHQUILL_SECRET_KEYS;
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
	if (before === undefined) delete process.env.HITCHQUILL_SECRET_KEYS;
	else process.env.HITCHQUILL_SECRET_KEYS = before;
});

async function server() {
	process.env.HITCHQUILL_SECRET_KEYS = `k1:${randomBytes(32).toString("base64")}`;
	const registry = new InMemoryComputerRegistry();
	await registry.connected(
		{ tenantId: "tenant-1", userId: "alice", computerId: MAC, name: "Mac" },
		new Date(),
	);
	await registry.disconnected(
		{ tenantId: "tenant-1", userId: "alice", computerId: MAC },
		undefined,
	);
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
		computerRegistry: registry,
	});
	servers.push(app);
	await app.ready();
	return app;
}

describe("chat copies in the app", () => {
	it("are the person's own, and go when the computer is forgotten", async () => {
		const app = await server();
		const saved = await app.inject({
			method: "PUT",
			url: `/v1/chat-copies/${MAC}/${SESSION}`,
			headers: signed("alice"),
			payload: {
				summary: {
					title: "Plan",
					folder: "/repo",
					folderName: "repo",
					updatedAt: "2026-12-23T09:00:00Z",
					messages: 2,
				},
				bundle: { version: 1 },
			},
		});
		expect(saved.statusCode).toBe(200);
		const mine = await app.inject({
			method: "GET",
			url: "/v1/chat-copies",
			headers: signed("alice"),
		});
		expect(mine.json().copies).toEqual([
			expect.objectContaining({ computerName: "Mac", online: false }),
		]);
		const bob = await app.inject({
			method: "GET",
			url: "/v1/chat-copies",
			headers: signed("bob"),
		});
		expect(bob.json().copies).toEqual([]);
		const items = await app.inject({
			method: "PUT",
			url: "/v1/library-items",
			headers: signed("alice"),
			payload: {
				from: MAC,
				items: [
					{
						kind: "memory",
						name: "MEMORY.md",
						content: "hi",
						updatedAt: "2026-12-23T09:00:00Z",
					},
				],
			},
		});
		expect(items.statusCode).toBe(200);
		const forgot = await app.inject({
			method: "DELETE",
			url: `/v1/web/computers/${MAC}`,
			headers: signed("alice"),
		});
		expect(forgot.statusCode).toBe(200);
		const after = await app.inject({
			method: "GET",
			url: "/v1/chat-copies",
			headers: signed("alice"),
		});
		expect(after.json().copies).toEqual([]);
	});

	it("keeps which team connectors are on (@team) and a big skill whole", async () => {
		const app = await server();
		const big = "x".repeat(3 * 1024 * 1024);
		const put = await app.inject({
			method: "PUT",
			url: "/v1/library-items",
			headers: signed("alice"),
			payload: {
				from: MAC,
				items: [
					{
						kind: "connector",
						name: "@team",
						content: '["atlassian"]',
						updatedAt: "2026-12-31T09:00:00Z",
					},
					{
						kind: "skill",
						name: "taste",
						content: big,
						updatedAt: "2026-12-31T09:00:00Z",
					},
				],
			},
		});
		expect(put.statusCode, put.body).toBe(200);
		const got = await app.inject({
			method: "GET",
			url: "/v1/library-items",
			headers: signed("alice"),
		});
		const items = got.json().items as Array<{ name: string; content: string }>;
		expect(items.find((item) => item.name === "@team")?.content).toBe(
			'["atlassian"]',
		);
		expect(items.find((item) => item.name === "taste")?.content.length).toBe(
			big.length,
		);
	});
});
