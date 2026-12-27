import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChatFolders } from "@shell/chatFolders";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setChatCopiesDeps } from "./chat-copies.js";
import { fileInSidebar, sidebarPath, syncAll } from "./chat-sync.js";
import type { HostContext } from "./types.js";

const SESSION = JSON.stringify({
	id: "s1",
	title: "Weekly review",
	createdAt: "2026-12-20T10:00:00.000Z",
	updatedAt: "2026-12-21T10:00:00.000Z",
	messages: [{ id: "m1", role: "user", content: "Review it" }],
	runs: [],
	compactions: [],
});

/** The team server with one copy of a computer's chat in a project folder. */
function serverWith(folderName: string) {
	const summary = {
		title: "Weekly review",
		folder: `/Users/me/${folderName}`,
		folderName,
		updatedAt: "2026-12-21T10:00:00.000Z",
		messages: 1,
		revision: 1,
		by: "mac",
	};
	const bundle = {
		version: 1,
		title: "Weekly review",
		session: SESSION,
		from: {
			environment: "computer",
			name: "Mac",
			folder: `/Users/me/${folderName}`,
			sessionId: "s1",
			chatFolders: ["Scheduled tasks", "Weekly"],
		},
	};
	return (async (url: string) => {
		const { pathname } = new URL(url);
		const json = (value: unknown) =>
			new Response(JSON.stringify(value), { status: 200 });
		if (pathname === "/v1/web/workspace")
			return json({ enabled: true, workspace: null });
		if (pathname === "/v1/chat-copies")
			return json({
				copies: [{ computerId: "mac", sessionId: "s1", summary }],
			});
		if (pathname === "/v1/chat-copies/mac/s1") return json({ summary, bundle });
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
}

function cloudContext(home: string) {
	const values = new Map<string, unknown>();
	const used: Array<string | undefined> = [];
	const deleted: string[] = [];
	let next = 0;
	const client = (folder: string | undefined) => ({
		async importSession() {
			used.push(folder);
			next += 1;
			return { id: `c${next}` };
		},
		async syncSession() {
			return {};
		},
		async deleteSession({ sessionId }: { sessionId: string }) {
			deleted.push(sessionId);
			return {};
		},
	});
	const context = {
		client: async (folder?: string) => client(folder) as never,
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
		environment: { kind: "cloud", name: "Cloud" },
		cloud: { serverUrl: "https://hq.example.test", gitHosts: [], reposDir: "" },
	} as unknown as HostContext;
	return { context, values, used, deleted };
}

describe("chats in sync, in the cloud workspace", () => {
	let home: string;
	beforeEach(async () => {
		home = await mkdtemp(join(tmpdir(), "hq-sync-"));
	});
	afterEach(async () => {
		setChatCopiesDeps({});
		await rm(home, { recursive: true, force: true });
	});

	it("puts a computer folder's chat in a folder of its own, filed as there", async () => {
		setChatCopiesDeps({
			fetch: serverWith("shop.app"),
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context, values, used } = cloudContext(home);
		expect(await syncAll(context)).toBe(1);
		const dir = join(home, "Computer folders", "shop.app");
		expect(values.get("folders")).toEqual([dir]);
		expect(used).toEqual([dir]);
		const links = values.get("chatSync.links") as Record<string, any>;
		expect(links.c1).toMatchObject({
			here: dir,
			v: 3,
			sidebar: ["Scheduled tasks", "Weekly"],
		});
		expect(sidebarPath(dir, "c1")).toEqual(["Scheduled tasks", "Weekly"]);
	});

	it("moves a chat linked into Personal before into its folder, once", async () => {
		setChatCopiesDeps({
			fetch: serverWith("shop.app"),
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context, values, deleted } = cloudContext(home);
		await context.settings.set("chatSync.links", {
			old: { computerId: "mac", sessionId: "s1", here: home, v: 2 },
		});
		await syncAll(context);
		expect(deleted).toEqual(["old"]);
		const links = values.get("chatSync.links") as Record<string, any>;
		expect(Object.keys(links)).toEqual(["c1"]);
		// The next pass leaves it be.
		expect(await syncAll(context)).toBe(0);
	});

	it("keeps a Personal chat in Personal, in its sidebar folder", async () => {
		setChatCopiesDeps({
			fetch: serverWith("Personal"),
			server: async () => ({ url: "https://hq.example.test", token: "tok" }),
		});
		const { context, values, used } = cloudContext(home);
		await syncAll(context);
		expect(values.get("folders")).toBeUndefined();
		expect(used).toEqual([undefined]);
	});
});

describe("sidebar folders", () => {
	it("files a chat in the same path twice without making it twice", async () => {
		const root = await mkdtemp(join(tmpdir(), "hq-side-"));
		try {
			fileInSidebar(root, "a", ["Scheduled tasks", "Weekly"]);
			fileInSidebar(root, "b", ["scheduled tasks", "Weekly"]);
			expect(readChatFolders(root).folders).toHaveLength(2);
			expect(sidebarPath(root, "b")).toEqual(["Scheduled tasks", "Weekly"]);
			expect(sidebarPath(root, "unfiled")).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
