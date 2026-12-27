import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { InMemoryOperationalRepository } from "./operational-store.js";

/** The one store as the real app serves it: the person's own records and
 * blobs, a change feed, and writes that only land on what they expect. */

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

const servers: FastifyInstance[] = [];
const before = process.env.HITCHQUILL_SECRET_KEYS;
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
	if (before === undefined) delete process.env.HITCHQUILL_SECRET_KEYS;
	else process.env.HITCHQUILL_SECRET_KEYS = before;
});

async function server() {
	process.env.HITCHQUILL_SECRET_KEYS = `k1:${randomBytes(32).toString("base64")}`;
	const app = createApp({
		authOptions,
		operationalRepository: new InMemoryOperationalRepository(),
	});
	servers.push(app);
	await app.ready();
	return app;
}

describe("the one store", () => {
	it("keeps a person's records, feeds changes after a sequence, and is theirs only", async () => {
		const app = await server();
		const alice = signed("alice");
		const put = await app.inject({
			method: "PUT",
			url: "/v1/sync",
			headers: alice,
			payload: {
				by: "mac-1",
				records: [
					{ kind: "chat", id: "c1", body: { title: "Plan" } },
					{ kind: "folder", id: "f1", body: { name: "Scheduled tasks" } },
				],
			},
		});
		expect(put.statusCode).toBe(200);
		const [chat, folder] = put.json().results;
		expect(folder.seq).toBeGreaterThan(chat.seq);

		const all = (
			await app.inject({ method: "GET", url: "/v1/sync", headers: alice })
		).json();
		expect(all.records.map((record: any) => record.id)).toEqual(["c1", "f1"]);
		expect(all.records[0]).toMatchObject({
			kind: "chat",
			body: { title: "Plan" },
			by: "mac-1",
			deleted: false,
		});
		const after = (
			await app.inject({
				method: "GET",
				url: `/v1/sync?since=${chat.seq}`,
				headers: alice,
			})
		).json();
		expect(after.records.map((record: any) => record.id)).toEqual(["f1"]);
		expect(after.latest).toBe(folder.seq);

		// Someone else sees none of it.
		const bob = (
			await app.inject({
				method: "GET",
				url: "/v1/sync",
				headers: signed("bob"),
			})
		).json();
		expect(bob.records).toEqual([]);
	});

	it("writes a record only over the version the writer had", async () => {
		const app = await server();
		const alice = signed("alice");
		const write = async (ifSeq: number, title: string) =>
			(
				await app.inject({
					method: "PUT",
					url: "/v1/sync",
					headers: alice,
					payload: {
						by: "mac-1",
						records: [{ kind: "chat", id: "c1", body: { title }, ifSeq }],
					},
				})
			).json().results[0];
		const first = await write(0, "One");
		expect(first.seq).toBeGreaterThan(0);
		const late = await write(0, "Other");
		expect(late.stale).toMatchObject({ body: { title: "One" } });
		const next = await write(first.seq, "Two");
		expect(next.seq).toBeGreaterThan(first.seq);
	});

	it("keeps blobs by name and needs the computer named", async () => {
		const app = await server();
		const alice = signed("alice");
		const unnamed = await app.inject({
			method: "PUT",
			url: "/v1/sync/blob?name=chat/c1",
			headers: alice,
			payload: { content: "{}" },
		});
		expect(unnamed.statusCode).toBe(400);
		const put = await app.inject({
			method: "PUT",
			url: "/v1/sync/blob?name=chat/c1",
			headers: alice,
			payload: { by: "mac-1", content: '{"messages":[]}' },
		});
		expect(put.statusCode).toBe(200);
		const got = await app.inject({
			method: "GET",
			url: "/v1/sync/blob?name=chat/c1",
			headers: alice,
		});
		expect(got.json()).toMatchObject({
			content: '{"messages":[]}',
			by: "mac-1",
		});
		const gone = await app.inject({
			method: "GET",
			url: "/v1/sync/blob?name=chat/c1",
			headers: signed("bob"),
		});
		expect(gone.statusCode).toBe(404);
	});
});
