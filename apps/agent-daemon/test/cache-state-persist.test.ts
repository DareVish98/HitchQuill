import { mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	flushCacheState,
	PERSIST_MAX_AGE_MS,
	persistCacheStateIn,
	readCacheState,
	writeCacheState,
} from "../src/cache-state-persist.js";
import {
	lastTailWasLong,
	msSinceLastCall,
	noteCall,
	resetCacheTtlPolicy,
} from "../src/cache-ttl-policy.js";
import { resetCacheSupport } from "../src/prompt-cache.js";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { clearTranscripts } from "../src/transcript-cache.js";

// A daemon restart used to forget what each chat last sent, so the next turn
// rebuilt its request differently from what the provider had cached (the
// turn's injected context, bounded tool results) and wrote all of it again.

type Body = { stream?: boolean; messages: Array<Record<string, unknown>> };

function sse(...events: unknown[]): Response {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
		{ status: 200 },
	);
}
const usage = {
	choices: [{}],
	usage: { prompt_tokens: 100, completion_tokens: 5 },
};

function unmarked(messages: Array<Record<string, unknown>>) {
	return messages.map((message) => {
		const content = message.content;
		if (!Array.isArray(content)) return message;
		const text = content
			.map((part) => (part as { text?: string }).text ?? "")
			.join("");
		return { ...message, content: text };
	});
}

beforeEach(() => {
	clearTranscripts();
	resetCacheTtlPolicy();
	resetCacheSupport();
});
afterEach(() => {
	persistCacheStateIn(undefined);
	clearTranscripts();
	resetCacheTtlPolicy();
});

const at = "2026-12-03T00:00:00.000Z";

/** One turn with a tool round, then the next turn after a "restart". */
async function turnThenRestartThenTurn() {
	const bodies: Body[] = [];
	let call = 0;
	const provider = () =>
		new OpenAICompatibleProvider(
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
				call++;
				if (call === 1)
					return sse(
						{
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "c1",
												function: {
													name: "read_file",
													arguments: JSON.stringify({ path: "a.txt" }),
												},
											},
										],
									},
								},
							],
						},
						usage,
					);
				return sse({ choices: [{ delta: { content: "Done." } }] }, usage);
			},
		);
	const first = {
		sessionId: "chat",
		runId: "r1",
		prompt: "read a.txt",
		// The turn's injected context rides on its user message as sent, and is
		// not stored with it: a rebuilt request leaves it out.
		context: [
			{
				path: "hitchquill://editor",
				content: "EDITOR STATE",
				reason: "active",
			},
		],
		history: [{ id: "u1", role: "user", content: "read a.txt", createdAt: at }],
		mode: "auto",
		criteria: [],
	};
	const stream = provider().complete(
		first as never,
		new AbortController().signal,
	);
	let requestId = "";
	let reply: string | undefined;
	for (;;) {
		const step = await stream.next(reply);
		reply = undefined;
		if (step.done) break;
		if (step.value.type === "tool_request") {
			requestId = step.value.request.id;
			reply = "alpha";
		}
	}
	flushCacheState();
	const lastOfTurn = bodies.at(-1);

	// A new daemon: nothing in memory.
	clearTranscripts();
	resetCacheTtlPolicy();
	const second = {
		...first,
		runId: "r2",
		prompt: "next",
		context: [],
		history: [
			...first.history,
			{
				id: "a1",
				role: "assistant",
				content: "",
				toolRequest: {
					id: requestId,
					tool: "readFile",
					arguments: { path: "a.txt" },
				},
				createdAt: at,
			},
			{
				id: "t1",
				role: "tool",
				content: "alpha",
				toolCallId: requestId,
				createdAt: at,
			},
			{ id: "a2", role: "assistant", content: "Done.", createdAt: at },
			{ id: "u2", role: "user", content: "next", createdAt: at },
		],
	};
	for await (const _event of provider().complete(
		second as never,
		new AbortController().signal,
	));
	return {
		sent: unmarked(lastOfTurn?.messages ?? []),
		next: unmarked(bodies.at(-1)?.messages ?? []),
	};
}

describe("cache state across a daemon restart", () => {
	it("sends the next turn's prefix exactly as the last daemon sent it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-cache-state-"));
		persistCacheStateIn(dir);
		const { sent, next } = await turnThenRestartThenTurn();
		expect(JSON.stringify(sent)).toContain("EDITOR STATE");
		expect(next.slice(0, sent.length)).toEqual(sent);
	});

	it("rebuilt it differently without the saved state (what this fixes)", async () => {
		const { sent, next } = await turnThenRestartThenTurn();
		expect(next.slice(0, sent.length)).not.toEqual(sent);
	});

	it("still knows the cache is warm and which lifetime it asked for", async () => {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-cache-state-"));
		persistCacheStateIn(dir);
		const now = Date.now();
		noteCall("chat", now - 60_000, 50_000, false);
		flushCacheState();
		resetCacheTtlPolicy();
		expect(lastTailWasLong("chat")).toBe(false);
		expect(msSinceLastCall("chat", now)).toBe(60_000);
	});

	it("ignores state older than the longest cache lifetime", async () => {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-cache-state-"));
		persistCacheStateIn(dir);
		const now = Date.now();
		writeCacheState("x", () => ({ a: 1 }));
		flushCacheState(now);
		expect(readCacheState("x", now + 1_000)).toEqual({ a: 1 });
		expect(readCacheState("x", now + PERSIST_MAX_AGE_MS + 1)).toBeUndefined();
	});

	it("keeps its files private to the user", async () => {
		const dir = join(
			await mkdtemp(join(tmpdir(), "hitchquill-cache-state-")),
			"state",
		);
		persistCacheStateIn(dir);
		writeCacheState("x", () => ({ a: 1 }));
		flushCacheState();
		expect((await stat(dir)).mode & 0o777).toBe(0o700);
		const [file] = await readdir(dir);
		expect(file).toBeDefined();
		expect((await stat(join(dir, file as string))).mode & 0o777).toBe(0o600);
	});

	it("writes nothing unless the daemon turns it on", async () => {
		persistCacheStateIn(undefined);
		writeCacheState("x", () => ({ a: 1 }));
		flushCacheState();
		expect(readCacheState("x")).toBeUndefined();
	});
});
