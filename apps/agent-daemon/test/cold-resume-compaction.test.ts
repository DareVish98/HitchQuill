import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistCacheStateIn } from "../src/cache-state-persist.js";
import {
	noteCall,
	promptCacheExpired,
	resetCacheTtlPolicy,
} from "../src/cache-ttl-policy.js";
import {
	coldCompactionTokens,
	coldResumeLimits,
	compactsAtWorkingSize,
	resolveContextLimits,
} from "../src/context-limits.js";
import { resetCacheSupport } from "../src/prompt-cache.js";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { clearTranscripts } from "../src/transcript-cache.js";
import { waitFor } from "./support/wait-for.js";

// A turn that starts on an expired prompt cache writes everything it sends to
// the cache again. A big chat is compacted first, so it writes a summary and
// the latest turn instead of the whole conversation.

const ENV = [
	"HITCHQUILL_COMPACT_AT_TOKENS",
	"HITCHQUILL_COLD_COMPACT_AT_TOKENS",
	"HITCHQUILL_FORK_SUMMARY",
];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
	for (const key of ENV) saved[key] = process.env[key];
	clearTranscripts();
	resetCacheTtlPolicy();
	resetCacheSupport();
});
afterEach(() => {
	vi.useRealTimers();
	persistCacheStateIn(undefined);
	resetCacheTtlPolicy();
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe("cold-resume limits", () => {
	const opus = () => resolveContextLimits("databricks-claude-opus-5-5");

	it("lowers the trigger to 60K and compacts to a working size", () => {
		const cold = coldResumeLimits(opus());
		expect(coldCompactionTokens()).toBe(60_000);
		expect(cold?.compactionThresholdTokens).toBe(60_000);
		expect(cold?.targetPostCompactionTokens).toBeLessThanOrEqual(16_000);
		expect(cold && compactsAtWorkingSize(cold)).toBe(true);
	});

	it("leaves alone a trigger the user set, manual or no compaction, and the off switch", () => {
		expect(
			coldResumeLimits(
				resolveContextLimits("databricks-claude-opus-5-5", {
					chat: { compactionThresholdPercent: 80 },
				}),
			),
		).toBeUndefined();
		for (const strategy of ["manual", "off"] as const)
			expect(
				coldResumeLimits(
					resolveContextLimits("databricks-claude-opus-5-5", {
						chat: { strategy },
					}),
				),
			).toBeUndefined();
		expect(
			coldResumeLimits(opus(), { HITCHQUILL_COLD_COMPACT_AT_TOKENS: "0" }),
		).toBeUndefined();
	});
});

describe("when a prompt cache has expired", () => {
	it("goes by the lifetime the last call asked for", () => {
		const now = Date.now();
		noteCall("short", now - 6 * 60_000, 80_000, false);
		noteCall("long", now - 30 * 60_000, 80_000, true);
		noteCall("old", now - 61 * 60_000, 80_000, true);
		noteCall("warm", now - 60_000, 80_000, false);
		expect(promptCacheExpired("short", now)).toBe(true);
		expect(promptCacheExpired("long", now)).toBe(false);
		expect(promptCacheExpired("old", now)).toBe(true);
		expect(promptCacheExpired("warm", now)).toBe(false);
	});

	it("counts a chat with no call on record as expired only when cache state is saved", async () => {
		expect(promptCacheExpired("never")).toBe(false);
		persistCacheStateIn(await mkdtemp(join(tmpdir(), "hitchquill-cold-")));
		expect(promptCacheExpired("never")).toBe(true);
	});
});

type Body = { stream?: boolean; messages: Array<Record<string, unknown>> };
type Wire = { params?: { runId?: string; event?: { type?: string } } };

function textOf(message: Record<string, unknown> | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part as { text?: string }).text ?? "").join("");
}

async function chat() {
	// The working-size trigger is far away: only the cold trigger can fire.
	process.env.HITCHQUILL_COMPACT_AT_TOKENS = "100000";
	process.env.HITCHQUILL_COLD_COMPACT_AT_TOKENS = "3000";
	process.env.HITCHQUILL_FORK_SUMMARY = "0";
	const root = await mkdtemp(join(tmpdir(), "hitchquill-cold-resume-"));
	const bodies: Body[] = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "databricks",
			id: "dbx",
			workspaceUrl: "https://workspace.example.com",
			apiMode: "serving-endpoints",
			auth: { type: "databricks-pat", token: "t" },
			defaultModel: "team_claude-opus-5-5",
		} as never,
		async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as Body;
			if (!body.stream)
				return new Response(
					JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
				);
			bodies.push(body);
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta: { content: `Answer ${"a".repeat(1_600)}` } }] })}\n\ndata: ${JSON.stringify({ choices: [{}], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			);
		},
		async () => undefined,
	);
	const events: Wire[] = [];
	const store = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		provider,
		(message) => events.push(message as Wire),
		store,
		{ workspaceRoot: root, userMemoryPath: join(root, "no-memory.md") },
	);
	const send = async (runId: string, prompt: string) => {
		await server.receive({
			jsonrpc: "2.0",
			id: runId,
			method: "session/prompt",
			params: {
				sessionId: "c",
				runId,
				prompt,
				permissionMode: "unrestricted",
			},
		});
		await waitFor(
			() =>
				events.some(
					(message) =>
						message.params?.runId === runId &&
						["done", "error"].includes(message.params?.event?.type ?? ""),
				),
			{ timeoutMs: 20_000 },
		);
	};
	for (let index = 0; index < 5; index++)
		await send(`r${index}`, `turn-${index} ${"q".repeat(800)}`);
	await store.setChatSummary(
		"c",
		"ROLLING-MARKER Goal: the cold-resume test.",
		new Date().toISOString(),
	);
	return { bodies, send, store, server };
}

describe("a turn on an expired cache", () => {
	it("compacts a big chat first, led by its rolling summary", async () => {
		const { bodies, send, store, server } = await chat();
		try {
			const before = bodies.at(-1)?.messages.length ?? 0;
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3_600_000 });
			await send("r5", "back after lunch");
			const sent = bodies.at(-1)?.messages ?? [];
			expect(sent.length).toBeLessThan(before);
			expect(JSON.stringify(sent)).toContain("ROLLING-MARKER");
			expect(textOf(sent.at(-1))).toContain("back after lunch");
			const session = await store.get("c");
			expect(session?.activeCompactionId).toBeDefined();
		} finally {
			await server.shutdown();
		}
	}, 60_000);

	it("leaves the same chat alone while its cache is warm", async () => {
		const { bodies, send, store, server } = await chat();
		try {
			const before = bodies.at(-1)?.messages.length ?? 0;
			await send("r5", "right back");
			expect(bodies.at(-1)?.messages.length).toBeGreaterThan(before);
			expect((await store.get("c"))?.activeCompactionId).toBeUndefined();
		} finally {
			await server.shutdown();
		}
	}, 60_000);

	it("is off with HITCHQUILL_COLD_COMPACT_AT_TOKENS=0", async () => {
		const { send, store, server } = await chat();
		try {
			process.env.HITCHQUILL_COLD_COMPACT_AT_TOKENS = "0";
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3_600_000 });
			await send("r5", "back after lunch");
			expect((await store.get("c"))?.activeCompactionId).toBeUndefined();
		} finally {
			await server.shutdown();
		}
	}, 60_000);
});
