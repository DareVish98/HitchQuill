import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The shell's editor-free modules, by path (vitest does not read the
// @shell alias); the city list is made up.
vi.mock(
	"@shell/chatFolders",
	async () =>
		await import("../../../hitchquill-code/extension/src/chatFolders"),
);
vi.mock(
	"@shell/cityIdentity",
	async () =>
		await import("../../../hitchquill-code/extension/src/cityIdentity"),
);
const repoCities = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@shell/repoCities", () => ({
	listCities: async () => repoCities.list,
}));

import { dispatch } from "./dispatch.js";
import type { HostContext } from "./types.js";
import {
	allSummaries,
	approvalAsk,
	chatStatus,
	folderNameClash,
	forgetCities,
	latestRuns,
	orchestrationIds,
	placeCities,
	previewOf,
	readSavedChats,
	workspaceHandlers,
} from "./workspace.js";

const look = (accent: string) => ({
	style: "Office district",
	purpose: "general" as const,
	palette: { accent, glow: accent, wall: accent, ground: accent },
});

function repoCity(key: string, name: string, roots: string[], live = roots) {
	return {
		key,
		name,
		roots,
		primary: roots[0],
		look: look("#3366cc"),
		traits: [],
		live,
		provides: [],
		uses: [],
	};
}

describe("placeCities", () => {
	it("makes the home folder Personal and groups worktrees by repository", () => {
		const places = placeCities(
			[
				{ path: "/home", name: "Personal", home: true },
				{ path: "/src/shop", name: "Shop", home: false },
				{ path: "/src/shop-wt", name: "Shop", home: false },
				{ path: "/src/new", name: "new", home: false },
			],
			[
				repoCity("personal", "Personal", ["/elsewhere"]),
				repoCity(
					"git:x/shop",
					"Shop",
					["/src/shop", "/src/shop-wt", "/no"],
					["/src/shop-wt"],
				),
			] as never,
		);
		expect(
			places.map((place) => [place.key, place.primary, place.roots]),
		).toEqual([
			["personal", "/home", ["/home"]],
			["git:x/shop", "/src/shop", ["/src/shop", "/src/shop-wt"]],
			["folder:/src/new", "/src/new", ["/src/new"]],
		]);
		expect(places[0].personal).toBe(true);
		expect(places[1].live).toEqual(["/src/shop-wt"]);
		expect(places[1].accent).toBe("#3366cc");
		expect(places[2].accent).toMatch(/^#[0-9a-f]{6}$/);
	});

	it("folds the system home into Personal when the app's home is elsewhere", () => {
		const places = placeCities(
			[
				{ path: "/app-home", name: "Personal", home: true },
				{ path: "/users/me", name: "Personal", home: false },
			],
			[repoCity("personal", "Personal", ["/users/me"])] as never,
		);
		expect(places.map((place) => place.key)).toEqual(["personal"]);
	});
});

describe("chat status", () => {
	const summary = { id: "c1" };
	const run = (status: string, updatedAt = "2026-12-20T10:00:00.000Z") => ({
		identity: { threadId: "c1", kind: "primary" },
		status,
		updatedAt,
		error: "boom",
	});

	it("puts an approval first, with the command it asks for", () => {
		expect(
			chatStatus(
				summary,
				[
					{
						sessionId: "c1",
						reason: "Needs you",
						command: "pnpm",
						args: ["test"],
					},
				],
				run("running"),
				undefined,
			),
		).toEqual({ status: "waiting_approval", ask: "Approve: pnpm test" });
		expect(approvalAsk({ sessionId: "c1", reason: "Wants to edit" })).toBe(
			"Wants to edit",
		);
	});

	it("reads questions, runs, failures and done from the newest run", () => {
		expect(chatStatus(summary, [], run("waiting"), undefined).status).toBe(
			"needs_input",
		);
		expect(chatStatus(summary, [], run("queued"), undefined).status).toBe(
			"running",
		);
		expect(
			chatStatus({ id: "c1", isRunning: true }, [], undefined, undefined)
				.status,
		).toBe("running");
		expect(chatStatus(summary, [], run("completed"), undefined).status).toBe(
			"completed",
		);
		expect(chatStatus(summary, [], undefined, undefined).status).toBe("idle");
		expect(chatStatus(summary, [], run("failed"), undefined)).toEqual({
			status: "failed",
			error: "boom",
			needsAction: true,
		});
	});

	it("does not call a chat running when its daemon runs nothing there", () => {
		const at = Date.parse("2026-12-20T10:00:00.000Z");
		const stopped = { id: "c1", isRunning: false };
		// A run that never wrote its end, long ago: not running.
		expect(
			chatStatus(stopped, [], run("running"), undefined, at + 92 * 86_400_000)
				.status,
		).toBe("idle");
		// One that only just started may not have reached the daemon's list yet.
		expect(
			chatStatus(stopped, [], run("queued"), undefined, at + 60_000).status,
		).toBe("running");
		// A daemon that says nothing either way is not taken as "stopped".
		expect(
			chatStatus(summary, [], run("running"), undefined, at + 92 * 86_400_000)
				.status,
		).toBe("running");
	});

	it("does not call a copied chat running when its daemon is not running it", () => {
		const at = Date.parse("2026-12-20T10:00:00.000Z");
		// Saved as running (copied mid-turn from another place), run nowhere here.
		const copied = { id: "c1", isRunning: true, runningHere: false };
		expect(
			chatStatus(copied, [], run("running"), undefined, at + 3_600_000).status,
		).toBe("idle");
		expect(
			chatStatus(copied, [], run("completed"), undefined, at + 3_600_000)
				.status,
		).toBe("completed");
		// Still moving: the other place may be in the middle of it.
		expect(
			chatStatus(copied, [], run("running"), undefined, at + 60_000).status,
		).toBe("running");
		// Running here: running, however long the run has been quiet.
		expect(
			chatStatus(
				{ id: "c1", isRunning: true, runningHere: true },
				[],
				run("running"),
				undefined,
				at + 3_600_000,
			).status,
		).toBe("running");
	});

	it("keeps a dismissed failure quiet until the chat fails again", () => {
		expect(
			chatStatus(summary, [], run("failed"), "2026-12-20T11:00:00.000Z"),
		).toEqual({ status: "failed", error: "boom" });
		expect(
			chatStatus(
				summary,
				[],
				run("failed", "2026-12-20T12:00:00.000Z"),
				"2026-12-20T11:00:00.000Z",
			).needsAction,
		).toBe(true);
	});

	it("keeps each chat's newest primary run", () => {
		const runs = latestRuns([
			{ ...run("failed", "2026-12-20T09:00:00.000Z") },
			{ ...run("completed", "2026-12-20T10:00:00.000Z") },
			{
				identity: { threadId: "c1", kind: "child" },
				status: "running",
				updatedAt: "2026-12-20T11:00:00.000Z",
			},
			{
				identity: { threadId: "t", legacySessionId: "c2", kind: "primary" },
				status: "running",
				updatedAt: "2026-12-20T11:00:00.000Z",
			},
		]);
		expect(runs.get("c1")?.status).toBe("completed");
		expect(runs.get("c2")?.status).toBe("running");
	});
});

describe("orchestrationIds", () => {
	it("takes an orchestration's parent and steps out of the chat list, not side chats", () => {
		const owned = orchestrationIds(
			[
				{ id: "f1", name: "Plain" },
				{ id: "o1", name: "Run", kind: "orchestration", parentSessionId: "p" },
			],
			{ p: "o1", plain: "f1" },
			[
				{ id: "p" },
				{ id: "step", parentSessionId: "p" },
				{ id: "deep", parentSessionId: "step" },
				{ id: "side", parentSessionId: "p", sideChat: true },
				{ id: "plain" },
			],
		);
		expect([...owned].sort()).toEqual(["deep", "p", "step"]);
	});
});

describe("folder names", () => {
	const folders = [
		{ id: "a", name: "Reports" },
		{ id: "b", name: "Drafts", parentId: "a" },
	];
	it("refuses empty, long and clashing names among siblings", () => {
		expect(folderNameClash(folders, "  ")).toBe("A folder name is required.");
		expect(folderNameClash(folders, "x".repeat(121))).toMatch(/120/);
		expect(folderNameClash(folders, "reports")).toBe(
			"A folder named “reports” is already here.",
		);
		expect(folderNameClash(folders, "Drafts")).toBeUndefined();
		expect(folderNameClash(folders, "Drafts", "a")).toMatch(/already here/);
		expect(folderNameClash(folders, "Drafts", "a", "b")).toBeUndefined();
	});
	it("makes one line of a message", () => {
		expect(previewOf("# Done\n\n**All** `tests` pass")).toBe(
			"Done All tests pass",
		);
		expect(previewOf(42)).toBeUndefined();
	});
});

describe("saved chats", () => {
	it("reads a folder's session file, and says when it is encrypted", async () => {
		const root = mkdtempSync(join(tmpdir(), "hq-ws-"));
		expect(await readSavedChats(root)).toBeUndefined();
		mkdirSync(join(root, ".hitchquill"));
		writeFileSync(
			join(root, ".hitchquill", "sessions.json"),
			JSON.stringify({
				a: { id: "a", title: "Plan", updatedAt: "2026-12-20T10:00:00Z" },
				b: { id: "b", parentSessionId: "a", sideChat: true },
				bad: { title: "no id" },
			}),
		);
		expect(await readSavedChats(root)).toEqual([
			{ id: "a", title: "Plan", updatedAt: "2026-12-20T10:00:00Z" },
			{ id: "b", parentSessionId: "a", sideChat: true },
		]);
		writeFileSync(
			join(root, ".hitchquill", "sessions.json"),
			JSON.stringify({
				version: 2,
				sessions: { c: { id: "c", title: "Newer index" } },
			}),
		);
		expect(await readSavedChats(root)).toEqual([
			{ id: "c", title: "Newer index" },
		]);
		writeFileSync(
			join(root, ".hitchquill", "sessions.json"),
			JSON.stringify({ format: "hitchquill-encrypted-session-store" }),
		);
		expect(await readSavedChats(root)).toBe("encrypted");
	});

	it("reads the chat index over an older version's session file", async () => {
		const root = mkdtempSync(join(tmpdir(), "hq-ws-"));
		mkdirSync(join(root, ".hitchquill", "sessions"), { recursive: true });
		// What an older version left: two chats, long ago.
		writeFileSync(
			join(root, ".hitchquill", "sessions.json"),
			JSON.stringify({
				version: 2,
				sessions: { old: { id: "old", title: "From October" } },
			}),
		);
		writeFileSync(
			join(root, ".hitchquill", "sessions", "index.json"),
			JSON.stringify({
				version: 1,
				entries: {
					old: { id: "old", title: "From October", rootSessionId: "old" },
					now: {
						id: "now",
						title: "Today",
						updatedAt: "2026-12-28T10:00:00Z",
						rootSessionId: "now",
						sideChat: false,
					},
					"subagent:x": { id: "subagent:x", title: "A worker" },
				},
			}),
		);
		expect(await readSavedChats(root)).toEqual([
			{ id: "old", title: "From October" },
			{ id: "now", title: "Today", updatedAt: "2026-12-28T10:00:00Z" },
		]);
	});
});

/** A made-up host: a home folder and one project, each with a fake daemon. */
function fakeHost() {
	const home = mkdtempSync(join(tmpdir(), "hq-home-"));
	const shop = mkdtempSync(join(tmpdir(), "hq-shop-"));
	const settings = new Map<string, unknown>();
	const calls: Array<[string, string, unknown]> = [];
	const daemon = (root: string, chats: Array<Record<string, unknown>>) => ({
		listSessionSummaries: async () => chats,
		listApprovals: async () => ({
			items:
				root === home
					? [{ sessionId: "h2", reason: "Run", command: "make" }]
					: [],
		}),
		listRuns: async () => [],
		listSessions: async () =>
			chats.map((chat) => ({
				id: chat.id,
				messages: [{ content: `Last of ${chat.id}` }],
			})),
		renameSession: async (params: { sessionId: string; title: string }) => {
			calls.push([root, "rename", params]);
			return { title: params.title };
		},
		deleteSession: async (params: unknown) => {
			calls.push([root, "delete", params]);
			return { deleted: 1 };
		},
		forkSession: async (params: unknown) => {
			calls.push([root, "fork", params]);
			return { id: "forked", title: "Fork" };
		},
		exportSession: async () => ({ content: "# Chat" }),
		getSession: async () => ({
			title: "Plan",
			chatSummary: { text: "About plans", updatedAt: "2026-12-20T10:00:00Z" },
		}),
		restart: async () => {
			calls.push([root, "restart", undefined]);
		},
	});
	const daemons = new Map([
		[
			home,
			daemon(home, [
				{
					id: "h1",
					title: "Plan the offsite",
					updatedAt: "2026-12-20T10:00:00Z",
				},
				{ id: "h2", title: "", updatedAt: "2026-12-20T09:00:00Z" },
				{ id: "h3", title: "Fork of plan", parentSessionId: "h1" },
			]),
		],
		[
			shop,
			daemon(shop, [{ id: "s1", title: "Fix the cart", isRunning: true }]),
		],
	]);
	const context: HostContext = {
		async client(folder) {
			const found = daemons.get(folder ?? home);
			if (!found) throw new Error("HitchQuill does not work in that folder");
			return found as never;
		},
		async folders() {
			return [
				{ path: home, name: "Personal", home: true },
				{ path: shop, name: "Shop", home: false },
			];
		},
		send() {},
		settings: {
			get: <T>(key: string) => settings.get(key) as T | undefined,
			async set(key, value) {
				settings.set(key, value);
			},
		},
		async openExternal(target) {
			calls.push([target, "open", undefined]);
		},
		appVersion: "0.0.0",
	};
	repoCities.list = [repoCity("git:x/shop", "Shop", [shop])];
	return { home, shop, context, calls, settings };
}

const run = (context: HostContext, kind: string, fields = {}) =>
	dispatch(workspaceHandlers, { kind, ...fields }, context) as Promise<
		Record<string, never>
	>;

describe("workspace requests", () => {
	beforeEach(() => forgetCities());

	it("lists every city's chats with their state, folder and preview", async () => {
		const { context, home, shop } = fakeHost();
		const listed = (await run(context, "workspace.list")) as unknown as {
			cities: Array<{ key: string; folder: string; personal: boolean }>;
			chats: Array<Record<string, unknown>>;
			connection: string;
		};
		expect(listed.connection).toBe("connected");
		expect(listed.cities.map((city) => [city.key, city.folder])).toEqual([
			["personal", home],
			["git:x/shop", shop],
		]);
		const byId = Object.fromEntries(
			listed.chats.map((chat) => [chat.id, chat]),
		);
		expect(byId.h1).toMatchObject({
			city: "personal",
			folder: home,
			status: "idle",
			preview: "Last of h1",
		});
		expect(byId.h2).toMatchObject({
			title: "New chat",
			status: "waiting_approval",
			ask: "Approve: make",
			pendingApprovals: 1,
		});
		expect(byId.h3.parentSessionId).toBe("h1");
		expect(byId.s1).toMatchObject({ city: "git:x/shop", status: "running" });
	});

	it("starts a stopped city whose chats are encrypted, so it is never left locked", async () => {
		const { context, shop } = fakeHost();
		repoCities.list = [repoCity("git:x/shop", "Shop", [shop], [])];
		mkdirSync(join(shop, ".hitchquill"), { recursive: true });
		writeFileSync(
			join(shop, ".hitchquill", "sessions.json"),
			JSON.stringify({ format: "hitchquill-encrypted-session-store" }),
		);
		const listed = (await run(context, "workspace.list")) as unknown as {
			cities: Array<{ key: string; locked?: boolean }>;
			chats: Array<{ id: string; city: string }>;
		};
		expect(
			listed.cities.find((city) => city.key === "git:x/shop")?.locked,
		).toBeUndefined();
		expect(listed.chats.find((chat) => chat.id === "s1")?.city).toBe(
			"git:x/shop",
		);
	});

	it("files chats into a city's folders, and only that city's chats", async () => {
		const { context, home } = fakeHost();
		const created = (await run(context, "workspace.createFolder", {
			city: "personal",
			name: " Reports ",
		})) as unknown as { folder: { id: string; name: string } };
		expect(created.folder.name).toBe("Reports");
		expect(
			await run(context, "workspace.createFolder", {
				city: "personal",
				name: "reports",
			}),
		).toEqual({ error: "A folder named “reports” is already here." });
		const sub = (await run(context, "workspace.createFolder", {
			city: "personal",
			name: "Q3",
			parentId: created.folder.id,
		})) as unknown as { folder: { id: string } };
		expect(
			await run(context, "workspace.moveChats", {
				city: "personal",
				sessionIds: ["h1", "s1"],
				folderId: sub.folder.id,
			}),
		).toEqual({ moved: 1, skipped: 1 });
		const layout = JSON.parse(
			readFileSync(join(home, ".hitchquill", "chat-folders.json"), "utf8"),
		);
		expect(layout.membership).toEqual({ h1: sub.folder.id });
		expect(
			await run(context, "workspace.moveFolder", {
				city: "personal",
				folderId: created.folder.id,
				parentId: sub.folder.id,
			}),
		).toEqual({
			error: "A folder cannot be moved into itself or one of its children.",
		});
		expect(
			await run(context, "workspace.renameFolder", {
				city: "personal",
				folderId: sub.folder.id,
				name: "Quarter 3",
			}),
		).toEqual({ ok: true });
		const listed = (await run(context, "workspace.list")) as unknown as {
			folders: Array<{ name: string; parentId?: string }>;
			chats: Array<{ id: string; folderId?: string }>;
		};
		expect(listed.folders.map((folder) => folder.name)).toEqual([
			"Reports",
			"Quarter 3",
		]);
		expect(listed.chats.find((chat) => chat.id === "h1")?.folderId).toBe(
			sub.folder.id,
		);
		await run(context, "workspace.deleteFolder", {
			city: "personal",
			folderId: created.folder.id,
		});
		const after = JSON.parse(
			readFileSync(join(home, ".hitchquill", "chat-folders.json"), "utf8"),
		);
		expect(after).toEqual({ version: 1, folders: [], membership: {} });
	});

	it("pins, renames, deletes, forks and restarts in the chat's own folder", async () => {
		const { context, shop, calls, settings } = fakeHost();
		expect(
			await run(context, "workspace.pin", { sessionId: "s1", pinned: true }),
		).toEqual({ pinned: ["s1"] });
		await run(context, "workspace.pin", { sessionId: "h1", pinned: true });
		expect(settings.get("workspace.pinned")).toEqual(["h1", "s1"]);
		await run(context, "workspace.rename", {
			folder: shop,
			sessionId: "s1",
			title: " Fix the basket ",
		});
		await run(context, "workspace.delete", { folder: shop, sessionId: "s1" });
		expect(settings.get("workspace.pinned")).toEqual(["h1"]);
		expect(
			await run(context, "workspace.fork", { folder: shop, sessionId: "s1" }),
		).toEqual({ sessionId: "forked", title: "Fork" });
		await run(context, "workspace.restartDaemon", { folder: shop });
		expect(
			calls.map(([root, what, params]) => [root === shop, what, params]),
		).toEqual([
			[true, "rename", { sessionId: "s1", title: "Fix the basket" }],
			[true, "delete", { sessionId: "s1", includeChildren: true }],
			[true, "fork", { sessionId: "s1", sideChat: false }],
			[true, "restart", undefined],
		]);
		expect(
			await run(context, "workspace.summary", { sessionId: "h1" }),
		).toMatchObject({ summary: "About plans" });
		expect(await run(context, "workspace.export", { sessionId: "h1" })).toEqual(
			{ content: "# Chat" },
		);
	});

	it("remembers dismissed failures", async () => {
		const { context, settings } = fakeHost();
		await run(context, "workspace.dismissFailure", { sessionIds: ["h1"] });
		expect(Object.keys(settings.get("workspace.dismissed") as object)).toEqual([
			"h1",
		]);
	});

	it("refuses bad fields and folders that are not the app's", async () => {
		const { context } = fakeHost();
		await expect(
			run(context, "workspace.rename", { sessionId: "../x", title: "t" }),
		).rejects.toThrow("sessionId is not a valid id");
		await expect(
			run(context, "workspace.rename", { sessionId: "h1", title: "  " }),
		).rejects.toThrow("title is empty");
		await expect(
			run(context, "workspace.moveChats", {
				city: "personal",
				sessionIds: "h1",
			}),
		).rejects.toThrow("sessionIds is not a list");
		await expect(
			run(context, "workspace.createFolder", {
				city: "git:somewhere/else",
				name: "x",
			}),
		).rejects.toThrow("That project is not one of the app's");
		await expect(
			run(context, "workspace.delete", { folder: "/etc", sessionId: "h1" }),
		).rejects.toThrow("HitchQuill does not work in that folder");
		await expect(
			run(context, "workspace.pin", { sessionId: "h1", pinned: "yes" }),
		).rejects.toThrow("pinned is not yes or no");
		await expect(
			run(context, "workspace.createFolder", {
				city: "personal",
				name: "x".repeat(121),
			}),
		).rejects.toThrow("name is too long");
	});

	it("removes only folders added in the app, and reveals a project", async () => {
		const { context, settings, shop, calls } = fakeHost();
		expect(
			await run(context, "workspace.removeFolder", { city: "git:x/shop" }),
		).toMatchObject({ removed: false });
		settings.set("folders", [shop]);
		expect(
			await run(context, "workspace.removeFolder", { city: "git:x/shop" }),
		).toEqual({ removed: true });
		expect(settings.get("folders")).toEqual([]);
		await run(context, "workspace.reveal", { city: "git:x/shop" });
		expect(calls.at(-1)).toEqual([shop, "open", undefined]);
	});
});

describe("allSummaries", () => {
	it("reads a big folder a page at a time, never past the daemon's limit", async () => {
		const chats = Array.from({ length: 2500 }, (_, i) => ({ id: `c${i}` }));
		const asked: Array<{ limit: number; offset: number }> = [];
		const client = {
			listSessionSummaries: async (params: {
				limit: number;
				offset: number;
			}) => {
				asked.push(params);
				if (params.limit > 1000) throw new Error("Too big");
				return chats.slice(params.offset, params.offset + params.limit);
			},
		};
		const got = await allSummaries(client);
		expect(got).toHaveLength(2000);
		expect(asked).toEqual([
			{ limit: 1000, offset: 0 },
			{ limit: 1000, offset: 1000 },
		]);
		chats.length = 30;
		asked.length = 0;
		expect(await allSummaries(client)).toHaveLength(30);
		expect(asked).toHaveLength(1);
	});
});
