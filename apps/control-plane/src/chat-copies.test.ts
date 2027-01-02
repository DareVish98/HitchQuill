import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { AuthContext } from "./auth.js";
import { clientScopeAllows } from "./auth.js";
import {
	ChatCopyService,
	InMemoryChatCopyStore,
	InMemoryLibraryItemStore,
} from "./chat-copies.js";
import { registerChatCopyRoutes } from "./chat-copy-routes.js";
import { isUserMutationRoute } from "./request-policy.js";
import { SecretBox } from "./secret-box.js";
import { InMemoryComputerRegistry } from "./web-relay.js";

const MAC = "0b9f6c2e-5d1a-4c3b-9e8f-7a6b5c4d3e2f";
const OTHER = "1c0a7d3f-6e2b-4d4c-8f9a-8b7c6d5e4f30";
const CLOUD = "cloud-alice";
const SESSION = "6c1f3a2e-9b8d-4e7f-a6b5-c4d3e2f1a0b9";

const box = () => new SecretBox([{ id: "k1", key: randomBytes(32) }]);

let clock = new Date("2026-12-23T09:00:00Z");
const now = () => clock;

function service(
	options: { maxCopies?: number; maxItems?: number } = {},
	copies = new InMemoryChatCopyStore(),
) {
	return new ChatCopyService({
		copies,
		items: new InMemoryLibraryItemStore(),
		box: box(),
		now,
		...options,
	});
}

const summary = (title: string) => ({
	title,
	folder: "/Users/alice/repo",
	folderName: "repo",
	updatedAt: "2026-12-23T09:00:00Z",
	messages: 4,
	lastText: "Done.",
	branch: "main",
	remote: "https://git.example.test/alice/repo",
});

const alice = { tenantId: "tenant-1", userId: "alice" };

describe("chat copies (service)", () => {
	it("re-wraps copies and Library items under a new key, so the old one can go", async () => {
		const oldKey = { id: "old", key: randomBytes(32) };
		const newKey = { id: "new", key: randomBytes(32) };
		const copies = new InMemoryChatCopyStore();
		const items = new InMemoryLibraryItemStore();
		const using = (keys: Array<{ id: string; key: Buffer }>) =>
			new ChatCopyService({ copies, items, box: new SecretBox(keys), now });
		const key = { ...alice, computerId: MAC, sessionId: SESSION };
		const before = using([oldKey]);
		await before.put(key, summary("Plan"), JSON.stringify({ secret: "hi" }));
		await before.setMoved(key, {
			environment: "cloud",
			name: "Cloud",
			sessionId: "new-1",
		});
		await before.applyItems(alice, MAC, [
			{
				kind: "memory",
				name: "MEMORY.md",
				content: "- keep notes",
				updatedAt: new Date("2026-12-23T08:00:00Z"),
			},
		]);

		// The new key first, the old still listed: start with REWRAP once.
		const rotating = using([newKey, oldKey]);
		expect(await rotating.rewrapAll()).toEqual({
			copies: 1,
			items: 1,
			failed: 0,
		});
		expect(await rotating.rewrapAll()).toEqual({
			copies: 0,
			items: 0,
			failed: 0,
		});

		// Then the old key is dropped, and everything still opens.
		const after = using([newKey]);
		expect(await after.get(key)).toMatchObject({
			summary: { title: "Plan" },
			bundle: { secret: "hi" },
			movedTo: { sessionId: "new-1" },
		});
		expect((await after.items(alice)).items).toMatchObject([
			{ name: "MEMORY.md", content: "- keep notes" },
		]);
	});

	it("seals what the person wrote and opens it only for them", async () => {
		const store = new InMemoryChatCopyStore();
		const copies = service({}, store);
		const key = { ...alice, computerId: MAC, sessionId: SESSION };
		await copies.put(
			key,
			summary("Plan for today"),
			JSON.stringify({ secret: "my secret note" }),
		);
		const raw = await store.get(key);
		expect(raw?.summarySealed).not.toContain("Plan for today");
		expect(raw?.bundleSealed).not.toContain("my secret note");
		expect(await copies.get(key)).toMatchObject({
			summary: { title: "Plan for today" },
			bundle: { secret: "my secret note" },
		});
		// Another person's row of the same ids does not open.
		const bob = { ...key, userId: "bob" };
		await store.put({ ...(raw as NonNullable<typeof raw>), ...bob }, 10);
		await expect(copies.get(bob)).rejects.toThrow();
		expect(await copies.list({ ...alice, userId: "bob" })).toEqual([]);
	});

	it("keeps a moved mark across new copies and lists moves per computer", async () => {
		const copies = service();
		const key = { ...alice, computerId: MAC, sessionId: SESSION };
		await copies.put(key, summary("Plan"), "{}");
		expect(
			await copies.setMoved(key, {
				environment: "cloud",
				name: "Cloud",
				sessionId: "new-1",
			}),
		).toBe(true);
		await copies.put(key, summary("Plan again"), "{}");
		expect((await copies.get(key))?.movedTo).toMatchObject({
			name: "Cloud",
			sessionId: "new-1",
			at: clock.toISOString(),
		});
		expect(await copies.movedOn(alice, MAC)).toEqual([
			{ sessionId: SESSION, to: expect.objectContaining({ name: "Cloud" }) },
		]);
		expect(await copies.movedOn(alice, OTHER)).toEqual([]);
		expect(
			await copies.setMoved(
				{ ...key, sessionId: "nope" },
				{ environment: "cloud", name: "Cloud", sessionId: "x" },
			),
		).toBe(false);
	});

	it("opens only the chat asked for, not every copy the person keeps", async () => {
		const sealer = box();
		let opened = 0;
		const copies = new ChatCopyService({
			copies: new InMemoryChatCopyStore(),
			items: new InMemoryLibraryItemStore(),
			box: {
				seal: sealer.seal.bind(sealer),
				open: (...args: Parameters<SecretBox["open"]>) => {
					opened += 1;
					return sealer.open(...args);
				},
			} as unknown as SecretBox,
			now,
		});
		for (const sessionId of ["a", "b", "c"])
			for (const computerId of [MAC, OTHER])
				await copies.put(
					{ ...alice, computerId, sessionId },
					summary(sessionId),
					"{}",
				);
		expect(
			await copies.list(alice, { computerId: MAC, sessionId: "b" }),
		).toMatchObject([{ computerId: MAC, sessionId: "b" }]);
		expect(opened).toBe(1);
		expect(await copies.list(alice, { sessionId: "b" })).toHaveLength(2);
		expect(await copies.list(alice, { computerId: MAC })).toHaveLength(3);
		expect(await copies.list(alice)).toHaveLength(6);
	});

	it("drops the least recently updated copies past the cap", async () => {
		const copies = service({ maxCopies: 2 });
		for (const [index, id] of ["a", "b", "c"].entries()) {
			clock = new Date(Date.UTC(2026, 11, 23, 9, index));
			await copies.put(
				{ ...alice, computerId: MAC, sessionId: id },
				summary(id),
				"{}",
			);
		}
		expect((await copies.list(alice)).map((copy) => copy.sessionId)).toEqual([
			"c",
			"b",
		]);
		expect(await copies.deleteComputer(alice, MAC)).toBe(2);
		expect(await copies.list(alice)).toEqual([]);
	});

	it("keeps Library items in step, the last change winning", async () => {
		const copies = service({ maxItems: 2 });
		clock = new Date("2026-12-23T10:00:00Z");
		const first = await copies.applyItems(alice, MAC, [
			{
				kind: "memory",
				name: "MEMORY.md",
				content: "likes tea",
				updatedAt: new Date("2026-12-23T09:59:00Z"),
			},
		]);
		expect(first).toEqual({
			applied: [{ kind: "memory", name: "MEMORY.md" }],
			stale: [],
		});
		// An older change from another place loses and is told what won.
		const older = await copies.applyItems(alice, OTHER, [
			{
				kind: "memory",
				name: "MEMORY.md",
				content: "likes coffee",
				updatedAt: new Date("2026-12-23T09:58:00Z"),
			},
		]);
		expect(older).toMatchObject({
			applied: [],
			stale: [{ content: "likes tea", updatedBy: MAC }],
		});
		const pulled = clock;
		clock = new Date("2026-12-23T10:05:00Z");
		await copies.applyItems(alice, OTHER, [
			{
				kind: "memory",
				name: "MEMORY.md",
				content: null,
				updatedAt: new Date("2026-12-23T10:04:00Z"),
			},
		]);
		const since = await copies.items(alice, new Date("2026-12-23T10:01:00Z"));
		expect(since.items).toEqual([
			expect.objectContaining({ deleted: true, content: null }),
		]);
		expect(since.now).toBe(clock.toISOString());
		expect((await copies.items(alice, pulled)).items).toHaveLength(1);
		// New items past the cap are refused as a whole.
		expect(
			await copies.applyItems(alice, MAC, [
				{ kind: "skill", name: "a", content: "{}", updatedAt: clock },
				{ kind: "skill", name: "b", content: "{}", updatedAt: clock },
			]),
		).toEqual({ full: true });
	});
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
	await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function routes(
	options: { copies?: ChatCopyService | undefined; allow?: boolean } = {},
) {
	const registry = new InMemoryComputerRegistry();
	await registry.connected(
		{ ...alice, computerId: MAC, name: "Studio Mac" },
		clock,
	);
	const app = Fastify();
	app.setErrorHandler((error, _request, reply) =>
		error instanceof z.ZodError
			? reply.code(400).send({ error: "bad request" })
			: reply.code(500).send({ error: String(error) }),
	);
	const copies = "copies" in options ? options.copies : service();
	registerChatCopyRoutes({
		app,
		auth: (request) => {
			const who = String(request.headers["x-who"] ?? "alice");
			return {
				tenantId: "tenant-1",
				userId: who === "task" || who === "workspace" ? "alice" : who,
				roles: [],
				...(who === "task" ? { runId: "run-1" } : {}),
				...(who === "workspace"
					? { workspace: { id: "w", generation: 1 } }
					: {}),
			} as unknown as AuthContext;
		},
		...(copies ? { copies } : {}),
		registry,
		cloudId: () => CLOUD,
		now,
		allow: () => options.allow ?? true,
	});
	apps.push(app);
	await app.ready();
	return { app, registry };
}

const put = (
	app: FastifyInstance,
	computerId: string,
	who = "alice",
	body: unknown = { summary: summary("Plan"), bundle: { version: 1 } },
) =>
	app.inject({
		method: "PUT",
		url: `/v1/chat-copies/${computerId}/${SESSION}`,
		headers: { "x-who": who },
		payload: body as Record<string, unknown>,
	});

describe("chat copy routes", () => {
	it("take a copy from the person's own computer and show it with the computer", async () => {
		const { app } = await routes();
		expect((await put(app, MAC)).json()).toEqual({ ok: true });
		const list = await app.inject({ method: "GET", url: "/v1/chat-copies" });
		expect(list.json().copies).toEqual([
			expect.objectContaining({
				computerId: MAC,
				computerName: "Studio Mac",
				online: true,
				sessionId: SESSION,
				summary: expect.objectContaining({ title: "Plan" }),
			}),
		]);
		expect(list.json().copies[0].bundle).toBeUndefined();
		const one = await app.inject({
			method: "GET",
			url: `/v1/chat-copies/${MAC}/${SESSION}`,
		});
		expect(one.json()).toMatchObject({ bundle: { version: 1 } });
		// Someone else sees nothing, and cannot read it by its ids.
		const bob = await app.inject({
			method: "GET",
			url: `/v1/chat-copies/${MAC}/${SESSION}`,
			headers: { "x-who": "bob" },
		});
		expect(bob.statusCode).toBe(404);
	});

	it("refuse copies for computers that are not the person's, the cloud and tasks", async () => {
		const { app } = await routes();
		expect((await put(app, OTHER)).statusCode).toBe(404);
		expect((await put(app, CLOUD)).statusCode).toBe(404);
		expect((await put(app, MAC, "bob")).statusCode).toBe(404);
		expect((await put(app, MAC, "task")).statusCode).toBe(403);
		// The person's workspace writes a computer's copy back after a turn
		// taken in the browser.
		expect((await put(app, MAC, "workspace")).statusCode).toBe(200);
		expect((await put(app, CLOUD, "workspace")).statusCode).toBe(404);
		const one = await app.inject({
			method: "GET",
			url: `/v1/chat-copies?computerId=${MAC}&sessionId=${SESSION}`,
		});
		expect(one.json().copies).toHaveLength(1);
		const none = await app.inject({
			method: "GET",
			url: `/v1/chat-copies?computerId=${MAC}&sessionId=nope`,
		});
		expect(none.json().copies).toHaveLength(0);
		const read = await app.inject({
			method: "GET",
			url: "/v1/chat-copies",
			headers: { "x-who": "task" },
		});
		expect(read.statusCode).toBe(403);
		// The person's workspace may read them (to carry a chat on).
		const cloud = await app.inject({
			method: "GET",
			url: "/v1/chat-copies",
			headers: { "x-who": "workspace" },
		});
		expect(cloud.statusCode).toBe(200);
	});

	it("check the summary and refuse an over-long chat", async () => {
		const { app } = await routes();
		const bad = await put(app, MAC, "alice", {
			summary: { ...summary("x"), title: "x".repeat(201) },
			bundle: {},
		});
		expect(bad.statusCode).toBe(400);
		const long = await put(app, MAC, "alice", {
			summary: summary("x"),
			bundle: { session: "x".repeat(12 * 1024 * 1024) },
		});
		expect(long.statusCode).toBe(413);
	});

	it("mark a chat moved, list the moves, and delete copies", async () => {
		const { app } = await routes();
		await put(app, MAC);
		const moved = await app.inject({
			method: "POST",
			url: `/v1/chat-copies/${MAC}/${SESSION}/moved`,
			payload: {
				to: { environment: "cloud", name: "Cloud", sessionId: "s-2" },
			},
		});
		expect(moved.json()).toEqual({ ok: true });
		const moves = await app.inject({
			method: "GET",
			url: `/v1/chat-copies/${MAC}/moved`,
		});
		expect(moves.json().moved).toEqual([
			{
				sessionId: SESSION,
				to: expect.objectContaining({ sessionId: "s-2" }),
			},
		]);
		const one = await app.inject({
			method: "DELETE",
			url: `/v1/chat-copies/${MAC}/${SESSION}`,
		});
		expect(one.json()).toEqual({ ok: true });
		await put(app, MAC);
		const all = await app.inject({
			method: "DELETE",
			url: `/v1/chat-copies/${MAC}`,
		});
		expect(all.json()).toEqual({ deleted: 1 });
		const missing = await app.inject({
			method: "POST",
			url: `/v1/chat-copies/${MAC}/${SESSION}/moved`,
			payload: {
				to: { environment: "cloud", name: "Cloud", sessionId: "s-2" },
			},
		});
		expect(missing.statusCode).toBe(404);
	});

	it("keep Library items in step and refuse odd names", async () => {
		const { app } = await routes();
		const saved = await app.inject({
			method: "PUT",
			url: "/v1/library-items",
			payload: {
				from: MAC,
				items: [
					{
						kind: "skill",
						name: "review",
						content: '{"files":{}}',
						updatedAt: "2026-12-23T09:00:00Z",
					},
				],
			},
		});
		expect(saved.json()).toEqual({
			applied: [{ kind: "skill", name: "review" }],
			stale: [],
		});
		const list = await app.inject({
			method: "GET",
			url: "/v1/library-items?since=2026-12-23T08:00:00Z",
		});
		expect(list.json().items).toEqual([
			expect.objectContaining({
				kind: "skill",
				name: "review",
				updatedBy: MAC,
			}),
		]);
		for (const name of ["../etc", "/abs", "a\nb"]) {
			const odd = await app.inject({
				method: "PUT",
				url: "/v1/library-items",
				payload: {
					from: MAC,
					items: [
						{
							kind: "agent",
							name,
							content: "",
							updatedAt: clock.toISOString(),
						},
					],
				},
			});
			expect(odd.statusCode, name).toBe(400);
		}
	});

	it("answer 503 without a secret key and 429 past the rate limit", async () => {
		const off = await routes({ copies: undefined });
		expect((await put(off.app, MAC)).statusCode).toBe(503);
		const busy = await routes({ allow: false });
		expect((await put(busy.app, MAC)).statusCode).toBe(429);
	});
});

describe("chat copy routes in the token policy", () => {
	it("let the app's token reach them, and the person change them", () => {
		const scopes = ["artifacts", "catalog", "usage", "tasks"];
		for (const [method, url] of [
			["GET", "/v1/chat-copies"],
			["PUT", `/v1/chat-copies/${MAC}/${SESSION}`],
			["GET", `/v1/chat-copies/${MAC}/${SESSION}`],
			["DELETE", `/v1/chat-copies/${MAC}/${SESSION}`],
			["DELETE", `/v1/chat-copies/${MAC}`],
			["GET", `/v1/chat-copies/${MAC}/moved`],
			["POST", `/v1/chat-copies/${MAC}/${SESSION}/moved`],
			["GET", "/v1/library-items?since=2026-12-23T08:00:00Z"],
			["PUT", "/v1/library-items"],
		] as const)
			expect(clientScopeAllows(scopes, method, url), `${method} ${url}`).toBe(
				true,
			);
		expect(clientScopeAllows(["usage"], "GET", "/v1/chat-copies")).toBe(false);
		expect(clientScopeAllows(scopes, "DELETE", "/v1/library-items")).toBe(
			false,
		);
		for (const route of [
			"/v1/chat-copies/:computerId",
			"/v1/chat-copies/:computerId/:sessionId",
			"/v1/chat-copies/:computerId/:sessionId/moved",
			"/v1/library-items",
		])
			expect(isUserMutationRoute(route), route).toBe(true);
	});
});
