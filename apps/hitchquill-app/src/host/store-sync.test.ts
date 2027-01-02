import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXPORT_PART_CHARS, HitchQuillClient } from "@hitchquill/client";
import {
	createChatFolder,
	moveChatSession,
	readChatFolders,
	writeChatFolders,
} from "@shell/chatFolders";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setChatCopiesDeps } from "./chat-copies.js";
import {
	BLOB_PART_CHARS,
	partsOf,
	startStoreSync,
	syncOnce,
} from "./store-sync.js";
import type { HostContext } from "./types.js";
import { forgetCities } from "./workspace.js";

type Stored = {
	kind: string;
	id: string;
	body: unknown;
	deleted: boolean;
	seq: number;
	by: string;
	updatedAt: string;
};

/** The team server's store, as far as the engine uses it. */
function fakeStore() {
	let seq = 0;
	const records = new Map<string, Stored>();
	const blobs = new Map<string, string>();
	const requests: string[] = [];
	const fetch = (async (url: string, init: RequestInit = {}) => {
		const { pathname, searchParams } = new URL(url);
		const method = init.method ?? "GET";
		requests.push(`${method} ${pathname}`);
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		const json = (value: unknown, status = 200) =>
			new Response(JSON.stringify(value), { status });
		if (pathname === "/v1/relay/device-ticket") return json({ ticket: "t" });
		if (pathname === "/v1/sync" && method === "GET") {
			const since = Number(searchParams.get("since") ?? 0);
			const list = [...records.values()]
				.filter((record) => record.seq > since)
				.sort((a, b) => a.seq - b.seq);
			return json({
				records: list,
				next: list.at(-1)?.seq ?? since,
				more: false,
			});
		}
		if (pathname === "/v1/sync" && method === "PUT")
			return json({
				results: body.records.map((record: any) => {
					seq += 1;
					records.set(`${record.kind}/${record.id}`, {
						kind: record.kind,
						id: record.id,
						body: record.body ?? null,
						deleted: record.deleted === true,
						seq,
						by: body.by,
						updatedAt: new Date().toISOString(),
					});
					return { kind: record.kind, id: record.id, seq };
				}),
			});
		if (pathname === "/v1/sync/record") {
			const found = records.get(
				`${searchParams.get("kind")}/${searchParams.get("id")}`,
			);
			return found ? json(found) : json({ error: "not found" }, 404);
		}
		if (pathname === "/v1/sync/blob" && method === "PUT") {
			blobs.set(searchParams.get("name") ?? "", body.content);
			return json({ ok: true });
		}
		if (pathname === "/v1/sync/blob") {
			const found = blobs.get(searchParams.get("name") ?? "");
			return found === undefined
				? json({ error: "not found" }, 404)
				: json({ content: found });
		}
		return json({ error: "not here" }, 404);
	}) as typeof globalThis.fetch;
	/** Another place's write. */
	const write = (record: Omit<Stored, "seq" | "updatedAt">) => {
		seq += 1;
		records.set(`${record.kind}/${record.id}`, {
			...record,
			seq,
			updatedAt: new Date().toISOString(),
		});
	};
	return { fetch, records, blobs, requests, write };
}

type Chat = {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	isRunning: boolean;
	parentSessionId?: string;
};

function contextFor(
	home: string,
	chats: Chat[],
	/** Stands in for the client's own (a real client, say). */
	overrides: Record<string, unknown> = {},
) {
	const values = new Map<string, unknown>();
	const synced: string[] = [];
	const deleted: string[] = [];
	let failSync = false;
	const unreadable = new Set<string>();
	const exported: string[] = [];
	const client = {
		async listSessionSummaries({ offset = 0 }: { offset?: number }) {
			// A chat brought in is listed like the rest, as a daemon does.
			return offset
				? []
				: [
						...chats,
						...synced
							.filter((id) => !chats.some((item) => item.id === id))
							.map((id) => ({
								...chat(id, "Brought in"),
								updatedAt: "2026-12-22T10:00:00.000Z",
							})),
					];
		},
		async exportSession({ sessionId }: { sessionId: string }) {
			exported.push(sessionId);
			if (unreadable.has(sessionId))
				throw new Error("SESSION_STORE_KEY_MISSING");
			const found = chats.find((item) => item.id === sessionId);
			return {
				content: JSON.stringify({
					id: sessionId,
					messages: [],
					runs: [],
					...(found
						? { updatedAt: found.updatedAt }
						: synced.includes(sessionId)
							? { updatedAt: "2026-12-22T10:00:00.000Z" }
							: {}),
				}),
			};
		},
		async listSubagents() {
			return [];
		},
		async syncSession({ sessionId }: { sessionId: string }) {
			if (failSync) throw new Error("not now");
			synced.push(sessionId);
			return {};
		},
		async getSession(sessionId: string) {
			return synced.includes(sessionId) ||
				chats.some((item) => item.id === sessionId)
				? { id: sessionId }
				: undefined;
		},
		async deleteSession({ sessionId }: { sessionId: string }) {
			deleted.push(sessionId);
			return {};
		},
		...overrides,
	};
	const context = {
		client: async () => client as never,
		folders: async () => [{ path: home, name: "Personal", home: true }],
		send: () => undefined,
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key: string, value: unknown) => {
				values.set(key, value);
			},
		},
		openExternal: async () => undefined,
		appVersion: "9.9.9",
		environment: { kind: "computer", name: "Studio Mac" },
	} as unknown as HostContext;
	return {
		context,
		values,
		synced,
		deleted,
		unreadable,
		exported,
		failSyncs: (fail: boolean) => {
			failSync = fail;
		},
	};
}

const chat = (id: string, title: string): Chat => ({
	id,
	title,
	createdAt: "2026-12-20T10:00:00.000Z",
	updatedAt: "2026-12-21T10:00:00.000Z",
	isRunning: false,
});

describe("the one store, from a computer", () => {
	let home: string;
	beforeEach(async () => {
		home = await mkdtemp(join(tmpdir(), "hq-store-"));
		forgetCities();
	});
	afterEach(async () => {
		setChatCopiesDeps({});
		forgetCities();
		await rm(home, { recursive: true, force: true });
	});

	it("a pass that never ends is let go, and syncing carries on", async () => {
		const store = fakeStore();
		let calls = 0;
		const lines: string[] = [];
		setChatCopiesDeps({
			// The first read of changes never answers, as a stuck call would.
			fetch: ((url: string, init?: RequestInit) => {
				if (url.includes("/v1/sync?")) calls += 1;
				return calls === 1 && url.includes("/v1/sync?")
					? new Promise<Response>(() => undefined)
					: store.fetch(url, init);
			}) as typeof globalThis.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context } = contextFor(home, [chat("a", "Plan")]);
		const stop = startStoreSync(context, {
			everyMs: 20,
			firstMs: 0,
			// Room for a real pass on a slow machine; only the stuck one runs over.
			limitMs: 1_000,
			log: (line) => lines.push(line),
		});
		try {
			await expect
				.poll(() => store.records.has("chat/a"), { timeout: 10_000 })
				.toBe(true);
		} finally {
			stop();
			// A pass under way ends here: on a busy computer it would still be
			// going in the next tests, and send this chat to their server.
			context.settings.get = () => {
				throw new Error("this test is over");
			};
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
		expect(lines.some((line) => line.includes("ran over"))).toBe(true);
	}, 15_000);

	it("does nothing at all without a team server", async () => {
		const store = fakeStore();
		setChatCopiesDeps({ fetch: store.fetch, server: async () => undefined });
		const { context } = contextFor(home, [chat("a", "Plan")]);
		expect(await syncOnce(context)).toEqual({ sent: 0, brought: 0 });
		expect(store.requests).toEqual([]);
	});

	it("sends every chat once, filing a task's unfiled runs under the task", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context } = contextFor(home, [
			chat("r1", "Scheduled: Review sweep · Dec 3, 9:00 AM"),
			chat("r2", "Scheduled: Review sweep (3 runs)"),
			chat("p1", "Plan the release"),
		]);
		await syncOnce(context);
		const layout = readChatFolders(home);
		const folder = (id: string) =>
			layout.folders.find((item) => item.id === layout.membership[id]);
		expect(folder("r1")?.name).toBe("Review sweep");
		expect(folder("r2")?.id).toBe(folder("r1")?.id);
		expect(
			layout.folders.find((item) => item.id === folder("r1")?.parentId)?.name,
		).toBe("Scheduled tasks");
		expect(layout.membership.p1).toBeUndefined();
		const record = store.records.get("chat/r1");
		expect(record?.body).toMatchObject({
			project: "personal",
			folderId: folder("r1")?.id,
			blob: "chat/r1",
		});
		expect(store.blobs.has("chat/p1")).toBe(true);
		// Nothing changed: the next pass sends nothing.
		expect((await syncOnce(context)).sent).toBe(0);
	});

	it("sends what changed here even when the list of changes can't be read", async () => {
		const store = fakeStore();
		let listing = 0;
		const logs: string[] = [];
		setChatCopiesDeps({
			fetch: (async (url: string, init?: RequestInit) => {
				if (/\/v1\/sync\?since=/.test(url)) {
					listing += 1;
					// Every size fails, like a reply cut on its way.
					throw new TypeError("fetch failed", {
						cause: Object.assign(new Error("other side closed"), {
							code: "UND_ERR_SOCKET",
						}),
					});
				}
				return store.fetch(url, init);
			}) as typeof fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context } = contextFor(home, [chat("p1", "Plan the release")]);
		await syncOnce(context, (line) => logs.push(line));
		expect(store.records.get("chat/p1")).toBeDefined();
		// Asked for again smaller before giving up, and the reason is logged.
		expect(listing).toBe(3);
		expect(logs.join("\n")).toContain("UND_ERR_SOCKET");
	});

	it("tries a chat whose history can't be read once, and again only once it changes", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const old = chat("old", "Lost key");
		const lines: string[] = [];
		const { context, unreadable, exported } = contextFor(home, [
			old,
			chat("ok", "Fine"),
		]);
		unreadable.add("old");
		await syncOnce(context, (line) => lines.push(line));
		expect(store.records.has("chat/ok")).toBe(true);
		expect(store.records.has("chat/old")).toBe(false);
		expect(lines.filter((line) => line.includes("not sent"))).toHaveLength(1);
		exported.length = 0;
		await syncOnce(context, (line) => lines.push(line));
		expect(exported).toEqual([]);
		// Used again (its key is back): tried, and sent.
		unreadable.delete("old");
		old.updatedAt = "2026-12-23T10:00:00.000Z";
		await syncOnce(context);
		expect(exported).toEqual(["old"]);
		expect(store.records.has("chat/old")).toBe(true);
	});

	it("tries a chat that could not be read again after a restart, its key back", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const old = chat("old", "Lost key");
		const before = contextFor(home, [old]);
		before.unreadable.add("old");
		await syncOnce(before.context);
		expect(store.records.has("chat/old")).toBe(false);
		// The app starts again with the key back; the chat itself is unchanged.
		const after = contextFor(home, [old]);
		for (const [key, value] of before.values) after.values.set(key, value);
		await syncOnce(after.context);
		expect(after.exported).toEqual(["old"]);
		expect(store.records.has("chat/old")).toBe(true);
	});

	it("a project deleted elsewhere is not passed to and fro", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const mac = contextFor(home, []);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		// A third place's project, which neither of these has a folder of.
		store.write({
			kind: "project",
			id: "folder:Atlas",
			body: { name: "Atlas" },
			deleted: false,
			by: "studio",
		});
		const seqNow = () => store.records.get("project/folder:Atlas")?.seq;
		for (let round = 0; round < 2; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		// Not theirs to delete.
		expect(store.records.get("project/folder:Atlas")?.deleted).toBe(false);
		store.write({
			kind: "project",
			id: "folder:Atlas",
			body: null,
			deleted: true,
			by: "studio",
		});
		const deletedAt = seqNow();
		for (let round = 0; round < 3; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(seqNow()).toBe(deletedAt);
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("a sidebar folder deleted in one place goes in the other, and stays gone", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const mac = contextFor(home, []);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		const folder = createChatFolder(home, "Old runs");
		await syncOnce(mac.context);
		await syncOnce(cloud.context);
		expect(
			readChatFolders(cloudHome).folders.some((item) => item.id === folder.id),
		).toBe(true);
		const layout = readChatFolders(home);
		layout.folders = layout.folders.filter((item) => item.id !== folder.id);
		writeChatFolders(home, layout);
		for (let round = 0; round < 3; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(
			readChatFolders(cloudHome).folders.some((item) => item.id === folder.id),
		).toBe(false);
		expect(
			readChatFolders(home).folders.some((item) => item.id === folder.id),
		).toBe(false);
		expect(store.records.get(`folder/${folder.id}`)?.deleted).toBe(true);
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("one folder made in two places is one folder, its chats filed and archived the same in both", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		// As a brought-in chat is listed on the other side (the fake's way).
		const mac = contextFor(home, [
			{
				...chat("s1", "Brought in"),
				updatedAt: "2026-12-22T10:00:00.000Z",
			},
		]);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		// Each place made its own "From Slack".
		const here = createChatFolder(home, "From Slack");
		const there = createChatFolder(cloudHome, "From Slack");
		moveChatSession(home, "s1", here.id);
		const at = "2026-12-21T11:00:00.000Z";
		mac.values.set("workspace.archived", { s1: at });
		const round = async () => {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		};
		for (let n = 0; n < 4; n++) await round();
		const kept = [here.id, there.id].sort()[0];
		for (const root of [home, cloudHome]) {
			const layout = readChatFolders(root);
			expect(
				layout.folders.filter((item) => item.name === "From Slack"),
			).toEqual([expect.objectContaining({ id: kept })]);
		}
		expect(readChatFolders(cloudHome).membership.s1).toBe(kept);
		expect(readChatFolders(home).membership.s1).toBe(kept);
		expect(
			(cloud.values.get("workspace.archived") as Record<string, string>).s1,
		).toBe(at);
		// Settled: nothing goes to and fro.
		const seqs = new Map(
			[...store.records].map(([key, value]) => [key, value.seq]),
		);
		for (let n = 0; n < 3; n++) await round();
		const moved = [...store.records]
			.filter(([key, value]) => seqs.get(key) !== value.seq)
			.map(([key]) => key);
		expect(moved).toEqual([]);
		// Unarchived in the browser: unarchived on the computer too.
		cloud.values.set("workspace.archived", {});
		for (let n = 0; n < 2; n++) await round();
		expect(
			(mac.values.get("workspace.archived") as Record<string, string>).s1,
		).toBeUndefined();
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("brings in a chat kept in parts, whole", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const here = contextFor(home, []);
		const whole = JSON.stringify({
			session: JSON.stringify({
				id: "big",
				messages: [{ role: "user", content: "x".repeat(BLOB_PART_CHARS) }],
			}),
		});
		const parts = Math.ceil(whole.length / BLOB_PART_CHARS);
		for (let index = 0; index < parts; index++)
			store.blobs.set(
				`chat/big.part${index}`,
				whole.slice(index * BLOB_PART_CHARS, (index + 1) * BLOB_PART_CHARS),
			);
		const list = JSON.stringify({
			parts,
			sha: createHash("sha256").update(whole).digest("hex"),
		});
		expect(partsOf(list)).toEqual({ parts, sha: expect.any(String) });
		expect(partsOf(whole)).toBeUndefined();
		store.blobs.set("chat/big", list);
		store.write({
			kind: "chat",
			id: "big",
			body: {
				title: "A long one",
				project: "personal",
				projectName: "Personal",
				createdAt: "2026-12-22T10:00:00.000Z",
				updatedAt: "2026-12-22T10:00:00.000Z",
				blob: "chat/big",
				hash: "h-big",
			},
			deleted: false,
			by: "cloud",
		});
		await syncOnce(here.context);
		expect(here.synced).toEqual(["big"]);
	});

	it("sends a 30 MB chat whole, read from its daemon in parts", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const big = chat("big", "A long one");
		const messages: Array<{ role: string; content: string }> = [];
		for (let size = 0; size < 30 * 1024 * 1024; size += 1_100)
			messages.push({
				role: "assistant",
				content: `"step" ${messages.length} ${"x".repeat(1_080)}`,
			});
		const content = JSON.stringify({
			id: "big",
			updatedAt: big.updatedAt,
			messages,
			runs: [],
		});
		messages.length = 0;
		// A daemon that answers an export in parts, as one does now: one
		// reply with all of it is more than a daemon sends at once.
		const replies: number[] = [];
		const listeners = new Set<(message: unknown) => void>();
		const client = new HitchQuillClient({
			send(message) {
				const { id, params } = message as {
					id: number;
					params: { limit?: number; offset?: number };
				};
				const limit = params.limit ?? content.length;
				const offset = params.offset ?? 0;
				const end = Math.min(offset + limit, content.length);
				const reply = JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: {
						sessionId: "big",
						format: "json",
						shareSafe: false,
						content: content.slice(offset, end),
						exportId: "e1",
						total: content.length,
						...(end < content.length ? { next: end } : {}),
					},
				});
				replies.push(reply.length);
				queueMicrotask(() => {
					for (const listener of listeners) listener(JSON.parse(reply));
				});
			},
			onMessage(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		});
		const { context } = contextFor(home, [big], {
			exportSession: (params: never) => client.exportSession(params),
		});
		await syncOnce(context);
		expect(replies.length).toBeGreaterThan(5);
		expect(Math.max(...replies)).toBeLessThan(2 * EXPORT_PART_CHARS);
		const list = partsOf(store.blobs.get("chat/big") ?? "");
		expect(list?.parts).toBeGreaterThan(5);
		const pieces: string[] = [];
		for (let index = 0; index < (list?.parts ?? 0); index++)
			pieces.push(store.blobs.get(`chat/big.part${index}`) ?? "");
		const whole = pieces.join("");
		expect(createHash("sha256").update(whole).digest("hex")).toBe(list?.sha);
		expect((JSON.parse(whole) as { session: string }).session).toBe(content);
		expect(store.records.get("chat/big")?.body).toMatchObject({
			blob: "chat/big",
		});
	}, 60_000);

	it("a chat whose time moved but not its history is not sent again", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const plan = chat("a", "Plan");
		const { context } = contextFor(home, [plan]);
		await syncOnce(context);
		const seq = store.records.get("chat/a")?.seq;
		const uploads = () =>
			store.requests.filter((line) => line === "PUT /v1/sync/blob").length;
		const before = uploads();
		// Stamped again with nothing new in it (as bringing it in can).
		plan.updatedAt = "2026-12-24T10:00:00.000Z";
		await syncOnce(context);
		plan.updatedAt = "2026-12-25T10:00:00.000Z";
		await syncOnce(context);
		expect(store.records.get("chat/a")?.seq).toBe(seq);
		expect(uploads()).toBe(before);
	});

	it("a chat brought in under one project, listed here under another, never sends the old one", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const run = chat("run-3", "Scheduled: Review sweep");
		const { context, values } = contextFor(home, [run]);
		await syncOnce(context);
		expect(
			(
				store.records.get("chat/run-3")?.body as
					| { project?: string }
					| undefined
			)?.project,
		).toBe("personal");
		// Brought in under Atlas, while the copy here was left under Personal
		// (an older version did not move it).
		const state = values.get("store.state") as {
			known: Record<string, Record<string, unknown>>;
			retry: string[];
		};
		state.known["chat/run-3"] = {
			...state.known["chat/run-3"],
			from: { project: "folder:Atlas", name: "Atlas" },
		};
		await syncOnce(context);
		const body = store.records.get("chat/run-3")?.body as {
			project: string;
			projectName: string;
		};
		expect(body.project).toBe("folder:Atlas");
		expect(body.projectName).toBe("Atlas");
		// Looked at again, so it moves where it belongs here too.
		expect((values.get("store.state") as { retry: string[] }).retry).toContain(
			"chat/run-3",
		);
		// Used again here: still sent under the project it belongs to.
		run.updatedAt = "2026-12-26T10:00:00.000Z";
		await syncOnce(context);
		await syncOnce(context);
		expect(
			(
				store.records.get("chat/run-3")?.body as
					| { project?: string }
					| undefined
			)?.project,
		).toBe("folder:Atlas");
	});

	it("keeps a note saved while a pass ran (a chat brought in as it opened)", async () => {
		const store = fakeStore();
		let injected = false;
		const { context, values } = contextFor(home, [chat("a", "Plan")]);
		setChatCopiesDeps({
			fetch: (async (url: string, init?: RequestInit) => {
				if (!injected && init?.method === "PUT" && url.endsWith("/v1/sync")) {
					injected = true;
					const saved = (values.get("store.state") ?? {}) as {
						known?: Record<string, unknown>;
					};
					values.set("store.state", {
						...saved,
						known: {
							...(saved.known ?? {}),
							"chat/opened": { seq: 999, hash: "h:x", at: "t" },
						},
					});
				}
				return store.fetch(url, init);
			}) as typeof globalThis.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		await syncOnce(context);
		const state = values.get("store.state") as {
			known: Record<string, { seq: number }>;
		};
		expect(state.known["chat/opened"]?.seq).toBe(999);
		expect(state.known["chat/a"]).toBeDefined();
	});

	it("two places that see a setting differently settle, not rewrite it forever", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const mac = contextFor(home, []);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		mac.values.set("automation", { level: "ask" });
		cloud.values.set("automation", { level: "auto" });
		const seqNow = () => store.records.get("setting/automation")?.seq;
		for (let round = 0; round < 2; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		const settled = seqNow();
		for (let round = 0; round < 3; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(seqNow()).toBe(settled);
		// A change of its own still goes.
		mac.values.set("automation", { level: "never" });
		await syncOnce(mac.context);
		expect(store.records.get("setting/automation")?.body).toEqual({
			value: { level: "never" },
		});
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("a setting changed in one place is there in the other; the computer's own wins the first time", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const mac = contextFor(home, []);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		const islands = "hitchquill.headquarters.islands";
		cloud.values.set(islands, { personal: { x: 0, y: 0 } });
		await syncOnce(cloud.context);
		mac.values.set(islands, { personal: { x: 2, y: 3 } });
		for (let round = 0; round < 2; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(mac.values.get(islands)).toEqual({ personal: { x: 2, y: 3 } });
		expect(cloud.values.get(islands)).toEqual({ personal: { x: 2, y: 3 } });
		// Then the latest change wins, either way.
		cloud.values.set(islands, { personal: { x: 5, y: 5 } });
		await syncOnce(cloud.context);
		await syncOnce(mac.context);
		expect(mac.values.get(islands)).toEqual({ personal: { x: 5, y: 5 } });
		const settled = store.records.get(`setting/${islands}`)?.seq;
		for (let round = 0; round < 3; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(store.records.get(`setting/${islands}`)?.seq).toBe(settled);
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("work across cities from two places is merged, and settles", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const mac = contextFor(home, []);
		const cloudHome = await mkdtemp(join(tmpdir(), "hq-store-cloud-"));
		const cloud = contextFor(cloudHome, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		const log = "hitchquill.headquarters.collaborations";
		mac.values.set(log, {
			"a>b": { count: 3, lastAt: 30, chats: [{ threadId: "t1", at: 30 }] },
		});
		cloud.values.set(log, {
			"a>b": { count: 1, lastAt: 40, chats: [{ threadId: "t2", at: 40 }] },
			"b>c": { count: 2, lastAt: 10, chats: [] },
		});
		for (let round = 0; round < 3; round++) {
			await syncOnce(cloud.context);
			await syncOnce(mac.context);
		}
		const want = {
			"a>b": {
				count: 3,
				lastAt: 40,
				chats: [
					{ threadId: "t2", at: 40 },
					{ threadId: "t1", at: 30 },
				],
			},
			"b>c": { count: 2, lastAt: 10, chats: [] },
		};
		expect(mac.values.get(log)).toEqual(want);
		expect(cloud.values.get(log)).toEqual(want);
		const settled = store.records.get(`setting/${log}`)?.seq;
		for (let round = 0; round < 3; round++) {
			await syncOnce(mac.context);
			await syncOnce(cloud.context);
		}
		expect(store.records.get(`setting/${log}`)?.seq).toBe(settled);
		await rm(cloudHome, { recursive: true, force: true });
	});

	it("in the cloud, drops the empty folders the old copies left, once", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context, values } = contextFor(home, []);
		(context as { cloud?: boolean }).cloud = true;
		const left = join(home, "Computer folders", "atlas");
		const kept = join(home, "Computer folders", "Argus");
		await mkdir(left, { recursive: true });
		await mkdir(kept, { recursive: true });
		createChatFolder(kept, "MR Reviews");
		values.set("folders", [left, kept]);
		await syncOnce(context);
		expect(values.get("folders")).toEqual([kept]);
		expect(values.get("store.leftoversTidied")).toBe(true);
	});

	it("a chat moved to another project elsewhere moves here too, and leaves its old place", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const cloud = contextFor(home, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		store.blobs.set(
			"chat/run-1",
			JSON.stringify({ session: JSON.stringify({ id: "x", messages: [] }) }),
		);
		const body = {
			title: "Scheduled: Review sweep · Dec 21",
			project: "personal",
			projectName: "Personal",
			createdAt: "2026-12-21T10:00:00.000Z",
			updatedAt: "2026-12-21T10:00:00.000Z",
			blob: "chat/run-1",
			hash: "h1",
		};
		store.write({ kind: "chat", id: "run-1", body, deleted: false, by: "mac" });
		await syncOnce(cloud.context);
		expect(cloud.synced).toEqual(["run-1"]);
		// Filed under its task's project on the computer; its history unchanged.
		store.write({
			kind: "project",
			id: "folder:Atlas",
			body: { name: "Atlas" },
			deleted: false,
			by: "mac",
		});
		store.write({
			kind: "chat",
			id: "run-1",
			body: { ...body, project: "folder:Atlas", projectName: "Atlas" },
			deleted: false,
			by: "mac",
		});
		await syncOnce(cloud.context);
		expect(cloud.synced).toEqual(["run-1", "run-1"]);
		expect(cloud.deleted).toContain("run-1");
	});

	it("a chat an older version left in its old project is put where it belongs, once", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const cloud = contextFor(home, []);
		(cloud.context as { cloud?: boolean }).cloud = true;
		store.blobs.set(
			"chat/run-2",
			JSON.stringify({ session: JSON.stringify({ id: "x", messages: [] }) }),
		);
		store.write({
			kind: "chat",
			id: "run-2",
			body: {
				title: "Scheduled: Review sweep · Dec 22",
				project: "personal",
				projectName: "Personal",
				createdAt: "2026-12-22T10:00:00.000Z",
				updatedAt: "2026-12-22T10:00:00.000Z",
				blob: "chat/run-2",
				hash: "h2",
			},
			deleted: false,
			by: "mac",
		});
		await syncOnce(cloud.context);
		expect(cloud.synced).toEqual(["run-2"]);
		// Its copy is not where it is noted to be (an older version kept it
		// in its old project), and the check has not run yet.
		cloud.synced.splice(0);
		const state = cloud.values.get("store.state") as {
			placesChecked?: number;
		};
		delete state.placesChecked;
		await syncOnce(cloud.context);
		expect(cloud.synced).toEqual(["run-2"]);
		expect(cloud.deleted).toEqual([]);
		// Checked once: not asked for again.
		const asked = store.requests.length;
		await syncOnce(cloud.context);
		expect(cloud.synced).toEqual(["run-2"]);
		expect(
			store.requests
				.slice(asked)
				.filter((url) => url.includes("/v1/sync/record")),
		).toEqual([]);
	});

	it("a folder whose HitchQuill never answers holds up nothing it does not hold", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const here = contextFor(home, []);
		// Another folder: no chats in its index, and its HitchQuill never
		// answers (a history key it waits on, say).
		const stuck = await mkdtemp(join(tmpdir(), "hq-stuck-"));
		await mkdir(join(stuck, ".hitchquill", "sessions"), { recursive: true });
		await writeFile(
			join(stuck, ".hitchquill", "sessions", "index.json"),
			JSON.stringify({ version: 1, entries: {} }),
		);
		const homeClient = await here.context.client(home);
		const asked: string[] = [];
		Object.assign(here.context, {
			folders: async () => [
				{ path: home, name: "Personal", home: true },
				{ path: stuck, name: "Stuck", home: false },
			],
			client: async (root: string) => {
				asked.push(root);
				return root === stuck ? new Promise(() => undefined) : homeClient;
			},
		});
		store.blobs.set(
			"chat/gone-1",
			JSON.stringify({ session: JSON.stringify({ id: "x", messages: [] }) }),
		);
		const body = {
			title: "From the browser",
			project: "personal",
			projectName: "Personal",
			createdAt: "2026-12-22T10:00:00.000Z",
			updatedAt: "2026-12-22T10:00:00.000Z",
			blob: "chat/gone-1",
			hash: "h1",
		};
		store.write({
			kind: "chat",
			id: "gone-1",
			body,
			deleted: false,
			by: "cloud",
		});
		await syncOnce(here.context);
		expect(here.synced).toEqual(["gone-1"]);
		// Deleted in the browser: it goes here, without waiting on that folder.
		store.write({
			kind: "chat",
			id: "gone-1",
			body: null,
			deleted: true,
			by: "cloud",
		});
		await syncOnce(here.context);
		expect(here.deleted).toContain("gone-1");
		expect(asked).not.toContain(stuck);
		await rm(stuck, { recursive: true, force: true });
	}, 10_000);

	it("a chat brought in is not sent back for what this place does not keep of it", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const here = contextFor(home, []);
		// The other place keeps a summary this one does not (its copy, as
		// exported here, has none).
		store.blobs.set(
			"chat/kept-1",
			JSON.stringify({
				session: JSON.stringify({
					id: "kept-1",
					messages: [],
					runs: [],
					chatSummary: { text: "Goal: test" },
				}),
			}),
		);
		store.write({
			kind: "chat",
			id: "kept-1",
			body: {
				title: "Brought in",
				project: "personal",
				projectName: "Personal",
				createdAt: "2026-12-20T10:00:00.000Z",
				// Stamped anew where it is brought in (its copy here says 22 Dec).
				updatedAt: "2026-12-23T10:00:00.000Z",
				blob: "chat/kept-1",
				hash: "h1",
			},
			deleted: false,
			by: "cloud",
		});
		await syncOnce(here.context);
		expect(here.synced).toEqual(["kept-1"]);
		const seq = store.records.get("chat/kept-1")?.seq;
		await syncOnce(here.context);
		await syncOnce(here.context);
		expect(store.records.get("chat/kept-1")?.seq).toBe(seq);
		expect(store.records.get("chat/kept-1")?.by).toBe("cloud");
	});

	it("a title with a space at its end is sent as the other place keeps it", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context } = contextFor(home, [chat("t-1", "Why is this failing ")]);
		await syncOnce(context);
		expect(
			(store.records.get("chat/t-1")?.body as { title?: string } | undefined)
				?.title,
		).toBe("Why is this failing");
	});

	it("brings in another place's chat under its id, and retries one that failed", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const here = contextFor(home, []);
		store.blobs.set(
			"chat/cloud-1",
			JSON.stringify({ session: JSON.stringify({ id: "x", messages: [] }) }),
		);
		store.write({
			kind: "chat",
			id: "cloud-1",
			body: {
				title: "From the browser",
				project: "personal",
				projectName: "Personal",
				createdAt: "2026-12-22T10:00:00.000Z",
				updatedAt: "2026-12-22T10:00:00.000Z",
				blob: "chat/cloud-1",
				hash: "h1",
			},
			deleted: false,
			by: "cloud",
		});
		here.failSyncs(true);
		await syncOnce(here.context);
		expect(here.synced).toEqual([]);
		// Not here yet: never taken for deleted.
		expect(store.records.get("chat/cloud-1")?.deleted).toBe(false);
		here.failSyncs(false);
		// Not asked for again straight away: a minute later.
		await syncOnce(here.context);
		expect(here.synced).toEqual([]);
		const later = Date.now() + 61_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(later);
		try {
			await syncOnce(here.context);
		} finally {
			clock.mockRestore();
		}
		expect(here.synced).toEqual(["cloud-1"]);
		expect(store.records.get("chat/cloud-1")?.deleted).toBe(false);
	});

	it("asks for failed records a few at a time, less often each time", async () => {
		const store = fakeStore();
		setChatCopiesDeps({
			fetch: store.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const here = contextFor(home, []);
		for (let index = 0; index < 30; index++) {
			store.blobs.set(
				`chat/cloud-${index}`,
				JSON.stringify({ session: JSON.stringify({ id: "x", messages: [] }) }),
			);
			store.write({
				kind: "chat",
				id: `cloud-${index}`,
				body: {
					title: `From the browser ${index}`,
					project: "personal",
					projectName: "Personal",
					createdAt: "2026-12-22T10:00:00.000Z",
					updatedAt: "2026-12-22T10:00:00.000Z",
					blob: `chat/cloud-${index}`,
					hash: `h${index}`,
				},
				deleted: false,
				by: "cloud",
			});
		}
		here.failSyncs(true);
		await syncOnce(here.context);
		const reads = (from: number) =>
			store.requests
				.slice(from)
				.filter((url) => url.includes("/v1/sync/record")).length;
		// Straight away: none asked for again.
		let from = store.requests.length;
		await syncOnce(here.context);
		expect(reads(from)).toBe(0);
		// A minute on: 20 of the 30 this pass, the other 10 the next.
		const start = Date.now();
		let clock = vi.spyOn(Date, "now").mockReturnValue(start + 61_000);
		from = store.requests.length;
		await syncOnce(here.context);
		expect(reads(from)).toBe(20);
		from = store.requests.length;
		await syncOnce(here.context);
		expect(reads(from)).toBe(10);
		clock.mockRestore();
		// They failed again: now two minutes, not one.
		clock = vi.spyOn(Date, "now").mockReturnValue(start + 125_000);
		from = store.requests.length;
		await syncOnce(here.context);
		expect(reads(from)).toBe(0);
		clock.mockRestore();
	});
});
