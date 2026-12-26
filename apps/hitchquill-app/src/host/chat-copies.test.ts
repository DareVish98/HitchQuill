import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyMoved,
	chatCopyHandlers,
	copiesEnabled,
	ENABLED,
	setChatCopiesDeps,
	turnEnded,
	uploadCopy,
} from "./chat-copies.js";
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
		const { pathname } = new URL(url);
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
	const client = {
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
	return { context, values, exported };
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

	it("is off: chats that should be everywhere run in the cloud", async () => {
		const { context } = contextFor();
		await context.settings.set(ENABLED, true);
		expect(await copiesEnabled(context)).toBe(false);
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
