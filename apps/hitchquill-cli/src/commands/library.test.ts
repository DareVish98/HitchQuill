import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HitchQuillClient } from "@hitchquill/client";
import type { Message } from "@hitchquill/protocol";
import { describe, expect, it, vi } from "vitest";
import {
	chatSlash,
	permissionTag,
	rewindToTurn,
	transcriptOf,
	userTurns,
} from "./chat.js";
import {
	applyCatalogToMcpConfig,
	connectorsCommand,
	initialEnabled,
	loadState,
	parseCatalog,
} from "./connectors.js";
import type { CommandIo } from "./io.js";
import { addMemory, listMemory, parseRules, removeMemory } from "./memory.js";
import { findSkill, skillsCommand } from "./skills.js";

async function makeIo(
	extra: Partial<CommandIo> & { env?: NodeJS.ProcessEnv } = {},
) {
	const home = await mkdtemp(join(tmpdir(), "hitchquill-cli-"));
	const workspace = join(home, "repo");
	await mkdir(workspace);
	const emitted: Array<{ value: unknown; text?: string }> = [];
	const io: CommandIo = {
		json: false,
		flags: {},
		workspace,
		emit: (value, text) => emitted.push({ value, text }),
		...extra,
		env: { HITCHQUILL_STATE_HOME: home, ...extra.env },
	};
	return { io, home, workspace, emitted };
}

const message = (id: string, role: Message["role"], content: string) =>
	({ id, role, content, createdAt: "2026-01-01T00:00:00Z" }) as Message;

describe("memory", () => {
	it("reads rules and skips headings and comments", () => {
		const rules = parseRules(
			"# HitchQuill memory\n\n<!-- example:\n- hidden rule here\n-->\n- Keep answers short\nUse tabs\n",
			"user",
		);
		expect(rules.map((rule) => rule.text)).toEqual([
			"Keep answers short",
			"Use tabs",
		]);
		expect(rules[0]?.id).toMatch(/^u-[0-9a-f]{6}$/);
	});

	it("adds, lists and removes personal and project rules", async () => {
		const { io, workspace } = await makeIo();
		const added = await addMemory(io, "Prefer small merge requests", "user");
		expect(added.added).toBe(true);
		expect(
			(await addMemory(io, "prefer small merge requests", "user")).reason,
		).toBe("already remembered");
		await addMemory(io, "Run biome before committing", "project");
		const rules = await listMemory(io);
		expect(rules.map((rule) => [rule.scope, rule.text])).toEqual([
			["user", "Prefer small merge requests"],
			["project", "Run biome before committing"],
		]);
		expect(
			await readFile(
				join(workspace, ".hitchquill/rules/saved-memory.md"),
				"utf8",
			),
		).toContain("- Run biome before committing");
		expect(await removeMemory(io, added.rule.id)).toBe(true);
		expect(await removeMemory(io, added.rule.id)).toBe(false);
		expect((await listMemory(io)).map((rule) => rule.scope)).toEqual([
			"project",
		]);
	});

	it("refuses rules the app would refuse", async () => {
		const { io } = await makeIo();
		await expect(addMemory(io, "short", "user")).rejects.toThrow(/8 and 500/);
		await addMemory(io, "x".repeat(300), "user");
		const full = await addMemory(io, "y".repeat(400), "user");
		expect(full.added).toBe(true);
		await expect(
			(async () => {
				for (let index = 0; index < 20; index++)
					await addMemory(io, `${index} ${"z".repeat(300)}`, "user").then(
						(result) => {
							if (!result.added) throw new Error(result.reason);
						},
					);
			})(),
		).rejects.toThrow(/full/);
	});
});

describe("connectors", () => {
	const catalog = parseCatalog([
		{
			id: "jira",
			name: "Jira",
			url: "https://mcp.example.com/v1",
			authType: "oauth",
			kind: "mcp",
			defaultEnabled: true,
		},
		{
			id: "docs",
			name: "Docs",
			command: "docs-mcp",
			args: ["--x"],
			authType: "none",
		},
		{ id: "bad id", url: "https://x" },
	]);

	it("parses only valid entries, sorted by name", () => {
		expect(catalog.map((entry) => entry.id)).toEqual(["docs", "jira"]);
	});

	it("writes enabled servers under the reserved prefix and keeps the user's own", () => {
		const config = applyCatalogToMcpConfig(
			{
				mcpServers: {
					mine: { url: "https://mine.example.com" },
					"catalog-old": { url: "x" },
				},
			},
			catalog,
			new Set(["jira", "docs"]),
		);
		expect(Object.keys(config.mcpServers ?? {}).sort()).toEqual([
			"catalog-docs",
			"catalog-jira",
			"mine",
		]);
		const own = applyCatalogToMcpConfig(
			{ mcpServers: { mine: { url: "https://mcp.example.com" } } },
			catalog,
			new Set(["jira"]),
		);
		expect(Object.keys(own.mcpServers ?? {})).toEqual(["mine"]);
	});

	it("switches on defaults the first time only", () => {
		expect(initialEnabled(catalog, [], []).enabled).toEqual(["jira"]);
		expect(initialEnabled(catalog, [], ["jira"]).enabled).toEqual([]);
	});

	it("loads the catalog, toggles, and updates mcp.json", async () => {
		const fetcher = vi.fn(async () =>
			Response.json([
				{ id: "docs", name: "Docs", command: "docs-mcp", authType: "none" },
			]),
		);
		const { io, home } = await makeIo({
			env: {
				HITCHQUILL_API_TOKEN: "t",
				HITCHQUILL_API_URL: "https://cp.example.com",
			},
		});
		const state = await loadState(io, fetcher as unknown as typeof fetch);
		expect(state.catalog).toHaveLength(1);
		const client = {} as HitchQuillClient;
		const open = vi.fn(async () => true);
		vi.stubGlobal("fetch", fetcher);
		await connectorsCommand(client, ["enable", "docs"], io, open);
		const config = JSON.parse(
			await readFile(join(home, ".hitchquill/mcp.json"), "utf8"),
		);
		expect(config.mcpServers["catalog-docs"].command).toBe("docs-mcp");
		await connectorsCommand(client, ["disable", "Docs"], io, open);
		expect(
			JSON.parse(await readFile(join(home, ".hitchquill/mcp.json"), "utf8"))
				.mcpServers,
		).toEqual({});
		vi.unstubAllGlobals();
	});

	it("explains how to get a catalog when there is none", async () => {
		const { io } = await makeIo();
		await expect(loadState(io)).rejects.toThrow(/HITCHQUILL_API_TOKEN/);
	});

	it("signs in to HitchQuill in the browser when no name is given", async () => {
		const { io, emitted } = await makeIo();
		const client = {
			signInArtifacts: async () => ({
				authorizeUrl: "https://login.example.com/x",
			}),
		} as unknown as HitchQuillClient;
		const open = vi.fn(async () => true);
		await connectorsCommand(client, ["sign-in"], io, open);
		expect(open).toHaveBeenCalledWith("https://login.example.com/x");
		expect(emitted[0]?.text).toMatch(/Opened your browser/);
	});
});

describe("skills", () => {
	const skills = [
		{
			id: "a",
			name: "Review",
			scope: "user",
			status: "ready",
			enabled: true,
			trusted: true,
			description: "",
		},
		{
			id: "b",
			name: "Review",
			scope: "team",
			status: "ready",
			enabled: true,
			trusted: true,
			description: "",
		},
		{
			id: "c",
			name: "Deploy",
			scope: "team",
			status: "disabled",
			enabled: false,
			trusted: false,
			description: "",
		},
	] as never[];

	it("finds by id, then by unambiguous name", () => {
		expect(findSkill(skills, "A").id).toBe("a");
		expect(findSkill(skills, "deploy").id).toBe("c");
		expect(() => findSkill(skills, "review")).toThrow(/several skills/);
		expect(() => findSkill(skills, "nope")).toThrow(/no skill/);
	});

	it("enables with trust on request", async () => {
		const { io, emitted } = await makeIo({ flags: { trust: true } });
		const setSkillState = vi.fn(async (params: { id: string }) => ({
			...(skills[2] as object),
			...params,
			name: "Deploy",
			enabled: true,
			trusted: true,
		}));
		const client = {
			listSkills: async () => ({ skills }),
			setSkillState,
		} as unknown as HitchQuillClient;
		await skillsCommand(client, ["enable", "deploy"], io);
		expect(setSkillState).toHaveBeenCalledWith({
			id: "c",
			enabled: true,
			trusted: true,
		});
		expect(emitted[0]?.text).toBe("Deploy: on");
	});
});

describe("chat commands", () => {
	const messages = [
		message("m1", "user", "first"),
		message("m2", "assistant", "ok"),
		message("m3", "user", "second\nline"),
	];

	it("numbers the user's turns", () => {
		expect(
			userTurns(messages).map((turn) => [turn.number, turn.id, turn.text]),
		).toEqual([
			[1, "m1", "first"],
			[2, "m3", "second line"],
		]);
		expect(transcriptOf(messages)).toEqual([
			"you: first",
			"assistant: ok",
			"you: second\nline",
		]);
	});

	it("rewinds to just before the chosen message", async () => {
		const rewindSession = vi.fn(async () => ({
			sessionId: "s",
			removedMessages: 2,
			restoredFiles: ["a.ts"],
		}));
		const client = {
			getSession: async () => ({ messages }),
			rewindSession,
		} as unknown as HitchQuillClient;
		await rewindToTurn(client, "s", 2, true);
		expect(rewindSession).toHaveBeenCalledWith({
			sessionId: "s",
			toMessageId: "m3",
			restoreCode: true,
		});
		await expect(rewindToTurn(client, "s", 9, false)).rejects.toThrow(
			/choose 1 to 2/,
		);
	});

	it("/rewind lists, then rewinds chat only by default", async () => {
		const rewindSession = vi.fn(async () => ({
			sessionId: "s",
			removedMessages: 1,
			restoredFiles: [],
		}));
		const client = {
			getSession: async () => ({ messages }),
			rewindSession,
		} as unknown as HitchQuillClient;
		const state = { sessionId: "s", mode: "agent", transcript: [] as string[] };
		await chatSlash("/rewind", [], state, client, ".");
		expect(state.transcript.join("\n")).toContain("1. first");
		state.transcript.length = 0;
		await chatSlash("/rewind", ["2"], state, client, ".");
		expect(rewindSession.mock.calls[0]).toEqual([
			{ sessionId: "s", toMessageId: "m3", restoreCode: false },
		]);
		expect(state.transcript.at(-1)).toBe("rewound 1 message");
	});

	it("/fork moves to the new chat and /compact compacts", async () => {
		const client = {
			forkSession: async () => ({ id: "s2" }),
			compactSession: async () => ({
				sessionId: "s",
				compactionId: "c1",
				beforeTokens: 900,
				afterTokens: 100,
			}),
		} as unknown as HitchQuillClient;
		const state = { sessionId: "s", mode: "agent", transcript: [] as string[] };
		await chatSlash("/fork", [], state, client, ".");
		expect(state.sessionId).toBe("s2");
		await chatSlash("/compact", [], state, client, ".");
		expect(state.transcript.at(-1)).toContain("900 → 100");
		await expect(
			chatSlash("/compact", ["preview"], state, client, "."),
		).resolves.toBe(false);
	});

	it("/mode and /perm validate; unrestricted warns", async () => {
		const setSessionPermissionMode = vi.fn(async () => ({
			accepted: true,
			updatedRuns: 0,
		}));
		const client = { setSessionPermissionMode } as unknown as HitchQuillClient;
		const state = {
			sessionId: "s",
			mode: "agent",
			transcript: [] as string[],
			permissionMode: undefined as string | undefined,
		};
		await chatSlash("/mode", ["plan"], state, client, ".");
		expect(state.mode).toBe("plan");
		await chatSlash("/mode", ["nope"], state, client, ".");
		expect(state.mode).toBe("plan");
		await chatSlash("/perm", ["unrestricted"], state, client, ".");
		expect(state.permissionMode).toBe("unrestricted");
		expect(setSessionPermissionMode).toHaveBeenCalledWith("s", "unrestricted");
		expect(state.transcript.at(-1)).toContain("without asking");
		await chatSlash("/perm", ["root"], state, client, ".");
		expect(state.permissionMode).toBe("unrestricted");
	});

	it("/attach reads a workspace file for the next message", async () => {
		const { workspace } = await makeIo();
		await writeFile(join(workspace, "notes.md"), "hello");
		const state = {
			sessionId: "s",
			mode: "agent",
			transcript: [] as string[],
			attachments: undefined as never,
		};
		await chatSlash(
			"/attach",
			["notes.md"],
			state,
			{} as HitchQuillClient,
			workspace,
		);
		expect(state.attachments).toEqual([
			{ path: "notes.md", content: "hello", reason: "tui-attach" },
		]);
		await chatSlash(
			"/attach",
			["missing.md"],
			state,
			{} as HitchQuillClient,
			workspace,
		);
		expect(state.transcript.at(-1)).toContain("not a file");
	});

	it("/skill attaches only an enabled, trusted skill", async () => {
		const listed = [
			{ id: "ok", name: "Ok", enabled: true, trusted: true, status: "ready" },
			{
				id: "off",
				name: "Off",
				enabled: false,
				trusted: false,
				status: "disabled",
			},
		];
		const client = {
			listSkills: async () => ({ skills: listed }),
			readSkill: async () => ({
				name: "Ok",
				path: "/s/SKILL.md",
				content: "do it",
			}),
		} as unknown as HitchQuillClient;
		const state = {
			sessionId: "s",
			mode: "agent",
			transcript: [] as string[],
			attachments: undefined as never,
		};
		await chatSlash("/skill", ["off"], state, client, ".");
		expect(state.transcript.at(-1)).toContain("hqai skills enable off --trust");
		await chatSlash("/skill", ["ok"], state, client, ".");
		expect(state.attachments).toEqual([
			{ path: "/s/SKILL.md", content: "do it", reason: "skill:ok" },
		]);
	});
});

describe("permission display", () => {
	it("shows unrestricted in amber and other modes plain", () => {
		expect(permissionTag("unrestricted", true)).toContain("\u001b[33m");
		expect(permissionTag("sandbox", true)).toBe("perm:sandbox");
		expect(permissionTag("unrestricted", false)).toBe("perm:unrestricted");
	});
});
