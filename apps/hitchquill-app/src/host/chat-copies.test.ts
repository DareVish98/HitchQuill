import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyMoved,
	chatCopyHandlers,
	copiesEnabled,
	ENABLED,
	setChatCopiesDeps,
	startChatCopies,
	turnEnded,
	uploadCopy,
} from "./chat-copies.js";
import { pullNewer } from "./chat-sync.js";
import { dispatch } from "./dispatch.js";
import { setHandoffDeps } from "./handoff.js";
import { markMoved, movedTo } from "./moved-chats.js";
import type { HostContext } from "./types.js";

const HOME = "/home/me";
const REPO = "/home/me/code/app";

function sessionOf(id: string, title = "Plan the release") {
	return {
		id,
		title,
		createdAt: "2026-12-23T10:00:00.000Z",
		updatedAt: "2026-12-23T11:00:00.000Z",
		messages: [
			{ id: "m1", role: "user", content: "What ships on Friday?" },
			{
				id: "m2",
				role: "user",
				content: "(hidden)",
				metadata: { hidden: true },
			},
			{ id: "m3", role: "assistant", content: "The billing fix ships." },
		],
		runs: [{ id: "r1", status: "completed", startedAt: "x" }],
		historySegments: [{ sequence: 1 }],
		compactions: [],
	};
}

type Call = { method: string; path: string; body?: unknown };

/** The team server, as far as copies go. */
function fakeServer(options: { workspaces?: boolean; taken?: boolean } = {}) {
	const calls: Call[] = [];
	const copies = new Map<string, unknown>();
	let taken = options.taken ?? false;
	const fetch = (async (url: string, init: RequestInit = {}) => {
		const { pathname, searchParams } = new URL(url);
		const method = init.method ?? "GET";
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({ method, path: pathname, body });
		const json = (value: unknown, status = 200) =>
			new Response(JSON.stringify(value), { status });
		if (pathname === "/v1/web/workspace")
			return json({ enabled: options.workspaces ?? true, workspace: null });
		if (pathname === "/v1/relay/device-ticket") {
			if (taken) {
				taken = false;
				return json({ error: "taken" }, 409);
			}
			return json({ path: "/x", ticket: "t" });
		}
		const copy = pathname.match(/^\/v1\/chat-copies\/([^/]+)\/([^/]+)$/);
		if (copy && copy[2] === "moved")
			return json({
				moved: [
					{
						sessionId: "s-away",
						to: { environment: "cloud", name: "Cloud", sessionId: "c1" },
					},
				],
			});
		if (copy && method === "PUT") {
			copies.set(`${copy[1]}/${copy[2]}`, body);
			return json({ ok: true });
		}
		if (copy && method === "GET")
			return json({
				...(copies.get(`${copy[1]}/${copy[2]}`) as object),
			});
		if (copy && method === "DELETE") return json({ ok: true });
		if (/^\/v1\/chat-copies\/[^/]+$/.test(pathname) && method === "DELETE")
			return json({ deleted: 3 });
		if (pathname === "/v1/chat-copies" && searchParams.has("sessionId"))
			return json({
				copies: [...copies.entries()]
					.filter(
						([key]) =>
							key ===
							`${searchParams.get("computerId")}/${searchParams.get("sessionId")}`,
					)
					.map(([key, value]) => ({
						computerId: key.split("/")[0],
						sessionId: key.split("/")[1],
						...(value as object),
					})),
			});
		if (pathname === "/v1/chat-copies")
			return json({
				copies: [
					{ computerId: "own", sessionId: "a" },
					{ computerId: "other", sessionId: "b" },
				],
			});
		return json({ error: "not here" }, 404);
	}) as typeof globalThis.fetch;
	return { calls, copies, fetch };
}

function contextFor(overrides: Partial<HostContext> = {}) {
	const values = new Map<string, unknown>();
	const exported: unknown[] = [];
	const synced: Array<{ sessionId: string; session: string }> = [];
	const client = {
		async syncSession(params: { sessionId: string; session: string }) {
			synced.push(params);
			return {};
		},
		async getSession(id: string) {
			return id === "missing" ? undefined : sessionOf(id);
		},
		async exportSession(params: { sessionId: string; shareSafe: boolean }) {
			exported.push(params);
			return { content: JSON.stringify(sessionOf(params.sessionId)) };
		},
		async listSessionSummaries() {
			return [
				{ id: "s1", title: "a", updatedAt: "2026-12-23T09:00:00Z" },
				{
					id: "side",
					title: "b",
					updatedAt: "2026-12-23T10:00:00Z",
					sideChat: true,
				},
			];
		},
	};
	const context: HostContext = {
		client: async () => client as never,
		folders: async () => [{ path: HOME, name: "Personal", home: true }],
		send: () => undefined,
		settings: {
			get: <T>(key: string) => values.get(key) as T | undefined,
			set: async (key, value) => {
				values.set(key, value);
			},
		},
		openExternal: async () => undefined,
		appVersion: "9.9.9",
		environment: { kind: "computer", name: "Studio Mac" },
		...overrides,
	};
	return { context, values, exported, synced };
}

describe("the server's copy of a computer's chats", () => {
	let server: ReturnType<typeof fakeServer>;
	beforeEach(() => {
		server = fakeServer();
		setChatCopiesDeps({
			fetch: server.fetch,
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
			debounceMs: 0,
		});
		setHandoffDeps({
			snapshot: async () => {
				throw new Error("a copy never pushes a snapshot");
			},
		});
	});
	afterEach(() => {
		setHandoffDeps({});
	});

	it("is always on with a team server, whatever the old switch says", async () => {
		const { context, values } = contextFor();
		expect(await copiesEnabled(context)).toBe(true);
		values.set(ENABLED, false);
		expect(await copiesEnabled(context)).toBe(true);
		setChatCopiesDeps({ server: async () => undefined });
		expect(await copiesEnabled(contextFor().context)).toBe(false);
	});

	it("never sends a cloud workspace's own chat: it is on the server already", async () => {
		const cloud = contextFor({
			cloud: {
				serverUrl: "https://hq.example.test",
				token: async () => "ws",
				gitHosts: [],
				reposDir: "/workspace/repos",
			},
		}).context;
		expect(await uploadCopy(cloud, HOME, "s1")).toBe(false);
	});

	it("registers the computer, then sends the chat after its turn ends", async () => {
		const { context, values, exported } = contextFor();
		turnEnded(context, HOME, "s1");
		turnEnded(context, HOME, "s1"); // one upload per burst
		await new Promise((done) => setTimeout(done, 30));
		const id = values.get("computerId") as string;
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		const ticket = server.calls.find(
			(call) => call.path === "/v1/relay/device-ticket",
		);
		expect(ticket?.body).toMatchObject({ computerId: id, name: "Studio Mac" });
		const puts = server.calls.filter((call) => call.method === "PUT");
		expect(puts).toHaveLength(1);
		expect(puts[0]?.path).toBe(`/v1/chat-copies/${id}/s1`);
		expect(puts[0]?.body).toMatchObject({
			summary: {
				title: "Plan the release",
				folder: HOME,
				folderName: "Personal",
				messages: 2,
				lastText: "The billing fix ships.",
				updatedAt: "2026-12-23T11:00:00.000Z",
				revision: 1,
				by: id,
			},
			bundle: {
				version: 1,
				title: "Plan the release",
				from: { environment: "computer", name: "Studio Mac", sessionId: "s1" },
			},
		});
		// Every step as it shows: the copy is the person's own, sealed.
		expect(exported[0]).toMatchObject({ shareSafe: false });
	});

	it("brings in a newer turn written in the cloud, once, before the next turn", async () => {
		const { context, values, synced } = contextFor();
		expect(await uploadCopy(context, HOME, "s1")).toBe(true);
		const id = values.get("computerId") as string;
		// Nothing newer than what this computer wrote.
		expect(await pullNewer(context, HOME, "s1")).toBe(false);
		// The browser takes a turn: the cloud writes revision 2.
		const later = { ...sessionOf("s1"), title: "Plan the release" };
		later.messages.push({
			id: "m4",
			role: "assistant",
			content: "From the browser",
		});
		server.copies.set(`${id}/s1`, {
			summary: { title: "Plan the release", revision: 2, by: "cloud" },
			bundle: {
				version: 1,
				title: "Plan the release",
				session: JSON.stringify(later),
				from: {
					environment: "cloud",
					name: "Cloud",
					folder: "/workspace/Personal",
					sessionId: "c1",
				},
			},
		});
		expect(await pullNewer(context, HOME, "s1")).toBe(true);
		expect(synced).toHaveLength(1);
		expect(synced[0]?.sessionId).toBe("s1");
		expect(synced[0]?.session).toContain("From the browser");
		expect(await pullNewer(context, HOME, "s1")).toBe(false);
		// This computer's next copy follows on: revision 3.
		expect(await uploadCopy(context, HOME, "s1")).toBe(true);
		const put = server.calls.filter((call) => call.method === "PUT").at(-1);
		expect(put?.body).toMatchObject({ summary: { revision: 3, by: id } });
	});

	it("sends this computer's newest chats once, and again later if the server refused", async () => {
		vi.useFakeTimers();
		let now = 0;
		let refuse = true;
		const fetch = (async (url: string, init: RequestInit = {}) => {
			if ((init.method ?? "GET") === "PUT" && refuse)
				return new Response('{"error":"bad summary"}', { status: 400 });
			return server.fetch(url, init);
		}) as typeof globalThis.fetch;
		setChatCopiesDeps({ fetch, now: () => now });
		const { context, values } = contextFor();
		const logged: string[] = [];
		const stop = startChatCopies(context, {
			everyMs: 1_000,
			log: (line) => logged.push(line),
		});
		const settle = async (ms: number) => {
			await vi.advanceTimersByTimeAsync(ms);
			for (let i = 0; i < 20; i += 1) await Promise.resolve();
		};
		try {
			await settle(5_000);
			await vi.waitFor(() =>
				expect(logged.join("\n")).toContain("not sent yet"),
			);
			expect(values.get("chatSync.sent")).toBeUndefined();
			refuse = false;
			// Not asked again at once...
			await settle(1_000);
			expect(values.get("chatSync.sent")).toBeUndefined();
			// ...but ten minutes on, and then it is done.
			now = 10 * 60_000;
			await settle(1_000);
			await vi.waitFor(() => expect(values.get("chatSync.sent")).toBe(true));
			expect(
				server.calls.some(
					(call) => call.method === "PUT" && call.path.endsWith("/s1"),
				),
			).toBe(true);
		} finally {
			stop();
			vi.useRealTimers();
			setChatCopiesDeps({ now: Date.now });
		}
	});

	it("counts a chat whose history can't be opened here as done, not failed", async () => {
		vi.useFakeTimers();
		const { context, values } = contextFor({
			client: async () =>
				({
					async listSessionSummaries() {
						return [
							{ id: "locked", title: "a", updatedAt: "2026-12-23T09:00:00Z" },
						];
					},
					async getSession() {
						throw new Error(
							"SESSION_STORE_KEY_MISSING: The encrypted history key is unavailable",
						);
					},
				}) as never,
		});
		const stop = startChatCopies(context, { everyMs: 1_000 });
		try {
			await vi.advanceTimersByTimeAsync(5_000);
			await vi.waitFor(() => expect(values.get("chatSync.sent")).toBe(true));
		} finally {
			stop();
			vi.useRealTimers();
		}
	});

	it("takes a new id when another computer holds this one", async () => {
		server = fakeServer({ taken: true });
		setChatCopiesDeps({ fetch: server.fetch });
		const { context, values } = contextFor();
		values.set("computerId", "11111111-1111-1111-1111-111111111111");
		expect(await uploadCopy(context, HOME, "s1")).toBe(true);
		expect(values.get("computerId")).not.toBe(
			"11111111-1111-1111-1111-111111111111",
		);
	});

	it("never sends a chat that continues somewhere else", async () => {
		const { context } = contextFor();
		await markMoved(context, "s1", {
			environment: "cloud",
			name: "Cloud",
			sessionId: "c1",
		});
		expect(await uploadCopy(context, HOME, "s1")).toBe(false);
	});

	it("names only pushed work for a chat in a repository", async () => {
		const git: string[][] = [];
		setHandoffDeps({
			run: async (_command: string, args: string[]) => {
				git.push(args);
				const line = args.join(" ");
				if (line === "remote get-url origin")
					return "git@gitlab.example.test:team/app.git\n";
				if (line.includes("@{u}") && line.startsWith("rev-parse"))
					return "origin/feat/billing\n";
				if (line === "merge-base HEAD @{u}") return `${"a".repeat(40)}\n`;
				return "";
			},
			snapshot: async () => {
				throw new Error("a copy never pushes a snapshot");
			},
		});
		const { context } = contextFor({
			folders: async () => [
				{ path: HOME, name: "Personal", home: true },
				{ path: REPO, name: "app", home: false },
			],
		});
		expect(await uploadCopy(context, REPO, "s1")).toBe(true);
		const put = server.calls.find((call) => call.method === "PUT");
		expect(put?.body).toMatchObject({
			summary: { folderName: "app", branch: "feat/billing" },
			bundle: {
				repo: {
					remote: "https://gitlab.example.test/team/app.git",
					branch: "feat/billing",
					commit: "a".repeat(40),
					snapshot: false,
				},
			},
		});
		expect(git.some((args) => args[0] === "push")).toBe(false);
	});

	it("turning the switch off deletes this computer's copies", async () => {
		const { context, values } = contextFor();
		values.set("computerId", "own");
		const answer = await dispatch(
			chatCopyHandlers,
			{ kind: "chatCopies.set", enabled: false },
			context,
		);
		expect(answer).toEqual({ enabled: false, deleted: 3 });
		expect(values.get(ENABLED)).toBe(false);
		expect(
			server.calls.some(
				(call) =>
					call.method === "DELETE" && call.path === "/v1/chat-copies/own",
			),
		).toBe(true);
	});

	it("lists the other computers' copies and opens one read-only", async () => {
		const { context, values } = contextFor();
		values.set("computerId", "own");
		const list = await dispatch(
			chatCopyHandlers,
			{ kind: "chatCopies.list" },
			context,
		);
		expect(list).toEqual({
			copies: [{ computerId: "other", sessionId: "b" }],
		});
		// Another computer sent this one.
		const sender = contextFor();
		await uploadCopy(sender.context, HOME, "s9");
		const senderId = sender.values.get("computerId") as string;
		const view = await dispatch(
			chatCopyHandlers,
			{ kind: "chatCopies.view", computerId: senderId, sessionId: "s9" },
			context,
		);
		expect(view).toMatchObject({
			id: "s9",
			title: "Plan the release",
			readOnly: true,
			offline: { computerId: senderId, name: "Studio Mac" },
			hasOlder: false,
			streaming: false,
			activeRunId: undefined,
		});
		expect((view as { messages: unknown[] }).messages).toHaveLength(2); // the hidden one is not shown
	});

	it("marks chats continued elsewhere while this computer was off", async () => {
		const { context, values } = contextFor();
		values.set("computerId", "own");
		expect(await applyMoved(context)).toBe(1);
		expect(movedTo(context, "s-away")).toMatchObject({
			name: "Cloud",
			sessionId: "c1",
		});
		expect(await applyMoved(context)).toBe(0);
	});

	it("refuses an odd computer id", async () => {
		const { context } = contextFor();
		await expect(
			dispatch(
				chatCopyHandlers,
				{ kind: "chatCopies.get", computerId: "../admin", sessionId: "s1" },
				context,
			),
		).rejects.toThrow(/not a computer/);
	});
});
