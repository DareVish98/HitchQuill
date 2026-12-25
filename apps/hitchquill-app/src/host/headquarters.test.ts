import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest does not read tsconfig paths: point the shared modules at their files.
vi.mock(
	"@shell/cityActivity",
	() => import("../../../hitchquill-code/extension/src/cityActivity"),
);
vi.mock(
	"@shell/cityIdentity",
	() => import("../../../hitchquill-code/extension/src/cityIdentity"),
);
vi.mock(
	"@shell/chatFolders",
	() => import("../../../hitchquill-code/extension/src/chatFolders"),
);
vi.mock(
	"@shell/headquartersFollow",
	() => import("../../../hitchquill-code/extension/src/headquartersFollow"),
);
vi.mock(
	"@shell/headquartersLogic",
	() => import("../../../hitchquill-code/extension/src/headquartersLogic"),
);
vi.mock(
	"@hitchquill/core/schedule",
	() => import("../../../../packages/core/src/schedule"),
);
// Cities are listed by `sources.listCities` below.
vi.mock("@shell/repoCities", () => ({ listCities: async () => [] }));
vi.mock(
	"@shell/scheduledTasks",
	() => import("../../../hitchquill-code/extension/src/scheduledTasks"),
);
// The Scheduled screen's store is replaced by `scheduledSource.list` below.
vi.mock("./scheduled.js", () => ({ scheduledService: () => undefined }));

import { dispatch } from "./dispatch.js";
import {
	type Daemon,
	headquartersHandlers,
	plotField,
	resetHeadquarters,
	scheduledSource,
	sources,
} from "./headquarters.js";
import type { HostContext } from "./types.js";

const HOME = "/home/you";
const SHOP = "/home/you/src/shop";
const SHOP_KEY = "git:example.com/demo/shop";
const iso = (minutesAgo: number) =>
	new Date(Date.now() - minutesAgo * 60_000).toISOString();

const look = {
	style: "Garden office",
	purpose: "personal",
	palette: {
		accent: "#7fc8a9",
		wall: "#d9d2c5",
		glow: "#ffe2b1",
		ground: "#2f3a33",
	},
} as const;

function run(
	runId: string,
	threadId: string,
	status: string,
	extra: Record<string, unknown> = {},
) {
	return {
		identity: { runId, threadId, kind: "primary" },
		status,
		cursor: 0,
		lastEventHash: "h",
		createdAt: iso(90),
		updatedAt: iso(60),
		completedAt: iso(60),
		artifacts: [],
		childRunIds: [],
		outputEventCount: 0,
		...extra,
	};
}

function fakeDaemon(): Daemon & { decided: unknown[] } {
	const decided: unknown[] = [];
	return {
		decided,
		listApprovals: async () => ({
			items: [
				{
					requestId: "req-1",
					sessionId: "chat-a",
					runId: "run-live",
					reason: "Wants to run a command",
					command: "npm",
					args: ["test"],
					createdAt: iso(3),
					effect: "execute",
					permissionMode: "default",
					permissionSource: "inherited",
				},
			],
		}),
		listSessionSummaries: async () => [
			{
				id: "chat-a",
				title: "Draft the notes",
				createdAt: iso(100),
				updatedAt: iso(3),
				isRunning: true,
			},
			{
				id: "lead",
				title: "Launch review",
				createdAt: iso(100),
				updatedAt: iso(5),
				isRunning: true,
			},
			{
				id: "step-1",
				title: "Check the list",
				createdAt: iso(100),
				updatedAt: iso(6),
				isRunning: false,
				parentSessionId: "lead",
			},
		],
		listRuns: async (params: { status?: string; threadId?: string } = {}) => {
			if (params.status === "completed")
				return [
					run("run-1", "step-1", "completed", {
						artifacts: [
							{
								kind: "merge-request",
								url: "https://example.com/mr/1",
							},
						],
					}),
					run("run-2", "chat-a", "completed"),
				];
			if (params.status === "running")
				return params.threadId === "chat-a" || !params.threadId
					? [run("run-live", "chat-a", "running")]
					: [];
			return [];
		},
		decideApproval: async (decision: unknown) => {
			decided.push(decision);
			return { accepted: true };
		},
		getRunEvents: async (params: { cursor?: number }) => ({
			events:
				(params.cursor ?? 0) === 0
					? [
							{
								kind: "run.output",
								payload: {
									agentEvent: {
										type: "tool_request",
										request: { tool: "readFile", path: "/x/notes.md" },
									},
								},
							},
							{ kind: "run.completed" },
						]
					: [],
			cursor: params.cursor ?? 0,
			nextCursor: 2,
			hasMore: false,
			gap: null,
		}),
		listMcp: async () => [
			{
				id: "tracker",
				enabled: true,
				health: { state: "auth_required", lastError: "401 Unauthorized" },
			},
		],
		listSubagents: async () => [
			{
				id: "sub-1",
				mode: "background",
				status: "running",
				objective: "Review the retry policy",
				definitionId: "reviewer",
			},
			{ id: "sub-2", mode: "inline", status: "running", objective: "x" },
		],
		getServerUsage: async () => ({
			available: true,
			costUsd: 1.5,
			requests: 3,
		}),
	} as unknown as Daemon & { decided: unknown[] };
}

let daemon: ReturnType<typeof fakeDaemon>;
let opened: string[];
let settings: Map<string, unknown>;
let context: HostContext;

beforeEach(() => {
	resetHeadquarters();
	daemon = fakeDaemon();
	opened = [];
	settings = new Map();
	context = {
		client: async (folder?: string) => {
			if (folder !== HOME && folder !== SHOP) throw new Error("not allowed");
			return daemon as never;
		},
		folders: async () => [
			{ path: HOME, name: "Personal", home: true },
			{ path: SHOP, name: "shop", home: false },
		],
		send: () => {},
		settings: {
			get: <T>(key: string) => settings.get(key) as T | undefined,
			set: async (key: string, value: unknown) => {
				settings.set(key, value);
			},
		},
		openExternal: async (target: string) => {
			opened.push(target);
		},
		appVersion: "0.0.0",
	};
	vi.spyOn(sources, "listCities").mockResolvedValue([
		{
			key: "personal",
			name: "Personal",
			roots: [HOME],
			primary: HOME,
			look: { ...look, palette: { ...look.palette } },
			traits: [],
			live: [HOME],
			provides: [],
			uses: [],
		},
		{
			key: SHOP_KEY,
			name: "Shop",
			roots: [SHOP],
			primary: SHOP,
			look: {
				style: "Industrial works",
				purpose: "backend",
				palette: {
					accent: "#ff7755",
					wall: "#cccccc",
					glow: "#ffeeaa",
					ground: "#334433",
				},
			},
			traits: [],
			live: [SHOP],
			provides: [],
			uses: [],
		},
	]);
	vi.spyOn(sources, "readFolders").mockReturnValue({
		folders: [
			{ id: "f-notes", name: "Notes" },
			{
				id: "f-launch",
				name: "Launch review",
				kind: "orchestration",
				parentSessionId: "lead",
				objective: "Get ready to launch",
			},
		],
		membership: { "chat-a": "f-notes", "step-1": "f-launch" },
	});
	scheduledSource.list = async () => ({
		tasks: [
			{
				id: "daily",
				name: "Morning check",
				prompt: "Check",
				folder: HOME,
				schedule: { kind: "daily", time: "08:00" },
				enabled: true,
			} as never,
		],
		runs: [],
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const ask = (kind: string, fields: Record<string, unknown> = {}) =>
	dispatch(headquartersHandlers, { kind, ...fields }, context) as Promise<
		// biome-ignore lint/suspicious/noExplicitAny: test results are read loosely
		any
	>;

describe("headquarters.model", () => {
	it("builds the shell's model from the folder's daemon", async () => {
		const result = await ask("headquarters.model", { visit: true });
		const { model, extras } = result.message;
		expect(result.here).toBe(true);
		expect(result.folder).toBeUndefined();
		expect(model.needs).toHaveLength(1);
		expect(model.needs[0].chat).toBe("Draft the notes");
		const ids = model.sites.map((site: { id: string }) => site.id);
		expect(ids).toEqual(
			expect.arrayContaining(["task:daily", "crew:f-launch", "agent:sub-1"]),
		);
		expect(ids).not.toContain("agent:sub-2");
		const crew = model.sites.find(
			(site: { id: string }) => site.id === "crew:f-launch",
		);
		expect(crew.sessionId).toBe("lead");
		expect(crew.children.map((child: { id: string }) => child.id)).toEqual([
			"step-1",
		]);
		expect(crew.children[0].state).toBe("Complete");
		// Where each building opens, kept off the model the page draws.
		expect(result.navs["crew:f-launch"]).toEqual({
			route: "orchestrations",
			arg: { id: "f-launch" },
		});
		expect(result.navs["task:daily"].route).toBe("scheduled");
		expect(crew.nav).toBeUndefined();
		expect(extras.incidents.map((item: { id: string }) => item.id)).toContain(
			"signin:tracker",
		);
		expect(extras.spend).toMatchObject({ available: true, costUsd: 1.5 });
		expect(result.mini).toMatchObject({ waiting: 1 });
		expect(model.rooms.map((room: { name: string }) => room.name)).toContain(
			"Notes",
		);
	});

	it("reports changes since a visit more than half an hour ago", async () => {
		settings.set(
			"hitchquill.headquarters.lastVisit:personal",
			Date.now() - 3 * 3_600_000,
		);
		const first = await ask("headquarters.model", { visit: true });
		expect(first.message.model.away).toBeTruthy();
		await ask("headquarters.dismissAway");
		const after = await ask("headquarters.model", {});
		expect(after.message.model.away).toBeFalsy();
	});

	it("shows another city, with the folder its chats open in", async () => {
		const result = await ask("headquarters.model", { city: SHOP_KEY });
		expect(result.here).toBe(false);
		expect(result.folder).toBe(SHOP);
		expect(result.navs["crew:f-launch"].arg).toEqual({
			id: "f-launch",
			folder: SHOP,
		});
		await expect(
			ask("headquarters.model", { city: "git:example.com/nope" }),
		).rejects.toThrow("not known");
	});
});

describe("decisions", () => {
	it("decides only what the city waits on", async () => {
		expect(
			await ask("headquarters.decide", { requestId: "req-1", approve: true }),
		).toEqual({ decided: true });
		expect(daemon.decided[0]).toMatchObject({
			sessionId: "chat-a",
			runId: "run-live",
			decision: "approve",
			choice: "this-time",
		});
		expect(
			await ask("headquarters.decide", { requestId: "req-9", approve: false }),
		).toEqual({ decided: false });
		await expect(
			ask("headquarters.decide", { requestId: "../x" }),
		).rejects.toThrow("not a valid id");
		await expect(
			ask("headquarters.decide", { requestId: "req-1", approve: "yes" }),
		).rejects.toThrow("yes or no");
	});
});

describe("buildings, incidents and memories", () => {
	it("names, swaps and groups only buildings on the map", async () => {
		await ask("headquarters.model", {});
		await ask("headquarters.persona", {
			id: "agent:sub-1",
			value: { name: "Rex", tool: "Testing", colour: "Mint", admin: true },
		});
		expect(settings.get("hitchquill.headquarters.personas")).toEqual({
			"agent:sub-1": { name: "Rex", tool: "Testing", colour: "Mint" },
		});
		await expect(
			ask("headquarters.persona", { id: "agent:other", value: {} }),
		).rejects.toThrow("not on the map");
		const before = settings.get("hitchquill.headquarters.plots") as Record<
			string,
			number
		>;
		await ask("headquarters.swap", { a: "task:daily", b: "agent:sub-1" });
		const after = settings.get("hitchquill.headquarters.plots") as Record<
			string,
			number
		>;
		expect(after["task:daily"]).toBe(before["agent:sub-1"]);
		await expect(
			ask("headquarters.swap", { a: "task:daily", b: "nope" }),
		).rejects.toThrow("not on the map");
		await ask("headquarters.autoLayout");
		expect(settings.get("hitchquill.headquarters.plots")).toEqual({});
	});

	it("sends each recovery to the screen that fixes it", async () => {
		await ask("headquarters.model", {});
		expect(await ask("headquarters.recover", { id: "signin:tracker" })).toEqual(
			{
				nav: {
					route: "library",
					arg: { tab: "connectors", connector: "tracker" },
				},
			},
		);
		expect(await ask("headquarters.recover", { id: "made-up" })).toEqual({
			nav: null,
		});
	});

	it("opens only a memory's own https link", async () => {
		const result = await ask("headquarters.model", {});
		const memory = result.message.extras.memories.find(
			(item: { url?: string }) => item.url,
		);
		expect(memory).toBeTruthy();
		expect(await ask("headquarters.memoryUrl", { id: memory.id })).toEqual({
			opened: true,
		});
		expect(opened).toEqual(["https://example.com/mr/1"]);
		expect(await ask("headquarters.memoryUrl", { id: "other" })).toEqual({
			opened: false,
		});
	});

	it("keeps a look clean", async () => {
		const { look: saved } = await ask("headquarters.look", {
			value: { title: "Base\u0007 camp", theme: "Copper", mascot: "Nope" },
		});
		expect(saved).toMatchObject({
			title: "Base camp",
			theme: "Copper",
			mascot: "Coral",
		});
	});
});

describe("following a run", () => {
	it("finds the running run and describes its steps", async () => {
		const started = await ask("headquarters.follow", { sessionId: "chat-a" });
		expect(started).toMatchObject({ runId: "run-live", done: false });
		const page = await ask("headquarters.followEvents", {
			runId: "run-live",
			cursor: 0,
		});
		expect(page.done).toBe(true);
		expect(page.cursor).toBe(2);
		expect(page.lines.join(" ")).toContain("notes.md");
		const idle = await ask("headquarters.follow", { sessionId: "lead" });
		expect(idle).toMatchObject({ done: true });
	});
});

describe("the world", () => {
	it("shows the Personal folder once, not as a second plain-folder city", async () => {
		const listed = await sources.listCities({
			roots: [],
			looks: {},
			clean: (value) => value as never,
		});
		vi.spyOn(sources, "listCities").mockResolvedValue([
			...listed,
			{ ...listed[0], key: HOME, name: "Personal" } as never,
		]);
		const { world } = await ask("headquarters.world", { fresh: true });
		expect(world.cities.map((city: { key: string }) => city.key)).toEqual([
			"personal",
			SHOP_KEY,
		]);
		expect(world.here).toBe("personal");
	});

	it("lists every city with live counts", async () => {
		const { world } = await ask("headquarters.world", {});
		expect(world.cities.map((city: { key: string }) => city.key)).toEqual([
			"personal",
			SHOP_KEY,
		]);
		expect(world.here).toBe("personal");
		expect(world.waiting).toBe(2);
		const shop = world.cities.find(
			(city: { key: string }) => city.key === SHOP_KEY,
		);
		expect(shop).toMatchObject({ waiting: 1, live: true, folder: SHOP });
		// The tab counts only this app's own decisions, as the shell does.
		expect(await ask("headquarters.attention")).toEqual({ waiting: 1 });
	});

	it("checks island moves and city looks", async () => {
		expect(plotField({ x: 2, y: -3 })).toEqual({ x: 2, y: -3 });
		expect(() => plotField({ x: 9, y: 0 })).toThrow("not a valid number");
		expect(() => plotField({ x: 1.5, y: 0 })).toThrow("not a valid number");
		expect(
			await ask("headquarters.islandMove", {
				key: SHOP_KEY,
				plot: { x: 1, y: 1 },
			}),
		).toEqual({ moved: true });
		await expect(
			ask("headquarters.islandMove", { key: "nope", plot: { x: 0, y: 0 } }),
		).rejects.toThrow("not known");
		await ask("headquarters.cityLook", {
			key: SHOP_KEY,
			value: { purpose: "data", palette: { accent: "#112233" } },
		});
		expect(settings.get("hitchquill.headquarters.cityLooks")).toEqual({
			[SHOP_KEY]: { purpose: "data", palette: { accent: "#112233" } },
		});
		await expect(
			ask("headquarters.cityLook", {
				key: SHOP_KEY,
				value: { purpose: "castle" },
			}),
		).rejects.toThrow("not valid");
		await expect(
			ask("headquarters.cityLook", {
				key: SHOP_KEY,
				value: { purpose: "data", palette: { accent: "red;x" } },
			}),
		).rejects.toThrow();
		await ask("headquarters.cityLook", { key: SHOP_KEY, value: null });
		expect(settings.get("hitchquill.headquarters.cityLooks")).toEqual({});
	});
});

describe("liveRun", () => {
	it("does not count a run left marked running long ago", async () => {
		const { liveRun } = await import("./headquarters.js");
		const now = Date.parse("2026-12-23T21:00:00Z");
		expect(liveRun({ updatedAt: "2026-12-23T20:55:00Z" }, now)).toBe(true);
		expect(liveRun({ updatedAt: "2026-11-26T11:21:04Z" }, now)).toBe(false);
		expect(liveRun({}, now)).toBe(false);
	});
});
