import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	noteCall,
	noteRunStart,
	noteStall,
	recordedGaps,
	resetCacheTtlPolicy,
	tailCanUseShortTtl,
} from "../src/cache-ttl-policy.js";
import { applyCacheBreakpoints } from "../src/prompt-cache.js";
import { PromptCacheTracker } from "../src/prompt-cache-run.js";
import { preferLongCacheTtl } from "../src/provider.js";

const MINUTE = 60_000;

/** How many gaps the policy has recorded for a chat (via the public check). */
function sessionGaps(session: string): number {
	return recordedGaps(session);
}

beforeEach(() => resetCacheTtlPolicy());
afterEach(() => vi.useRealTimers());

/** A chat that had one turn per gap, ending a minute before "now". Each turn
 * adds `grow` tokens, starting from `tokens`. */
function chatWithGaps(
	session: string,
	gaps: number[],
	{ tokens = 0, grow = 0 }: { tokens?: number; grow?: number } = {},
) {
	const span = gaps.reduce((sum, gap) => sum + gap + 30_000, 0);
	let at = Date.now() - span - MINUTE;
	let size = tokens;
	noteCall(session, at, size || undefined);
	for (const gap of gaps) {
		at += gap;
		noteRunStart(session, at);
		size += grow;
		noteCall(session, at + 30_000, size || undefined);
		at += 30_000;
	}
}

describe("which lifetime the tail uses", () => {
	it("starts a new chat on the short lifetime", () => {
		expect(tailCanUseShortTtl("new")).toBe(true);
	});

	it("keeps a young chat short even after it was left alone once", () => {
		chatWithGaps("young", [20 * MINUTE], { tokens: 6_000 });
		expect(tailCanUseShortTtl("young")).toBe(true);
	});

	it("keeps a big chat long when it has been left alone", () => {
		chatWithGaps("big", [MINUTE, 20 * MINUTE, MINUTE, 15 * MINUTE], {
			tokens: 300_000,
			grow: 30_000,
		});
		expect(tailCanUseShortTtl("big")).toBe(false);
	});

	it("lets a big chat go short when it is worked on continuously", () => {
		chatWithGaps("busy", Array(8).fill(MINUTE), {
			tokens: 300_000,
			grow: 60_000,
		});
		expect(tailCanUseShortTtl("busy")).toBe(true);
	});

	it("keeps an orchestrator that checks in every thirty seconds short", () => {
		chatWithGaps("watcher", Array(8).fill(30_000), {
			tokens: 400_000,
			grow: 60_000,
		});
		expect(tailCanUseShortTtl("watcher")).toBe(true);
	});

	it("goes long as soon as a big chat is left alone again", () => {
		chatWithGaps("again", Array(8).fill(MINUTE), {
			tokens: 300_000,
			grow: 60_000,
		});
		expect(tailCanUseShortTtl("again")).toBe(true);
		for (let i = 0; i < 3; i++)
			noteRunStart("again", Date.now() + (i + 1) * 1e9);
		expect(tailCanUseShortTtl("again")).toBe(false);
	});

	it("treats a chat with no id as unknown", () => {
		expect(tailCanUseShortTtl(undefined)).toBe(false);
	});
});

describe("one long run in a new chat", () => {
	const run = (
		session: string,
		minutes: number,
		onCall: (at: number) => void,
	) => {
		const start = Date.now() - minutes * MINUTE;
		noteRunStart(session, start);
		for (let i = 0; i < minutes * 2; i++) {
			const at = start + i * 30_000;
			noteCall(session, at, 15_000 + i * 6_000);
			onCall(at);
		}
	};

	it("stays on the short lifetime for its first ten minutes", () => {
		run("dashboard", 9, (at) =>
			expect(tailCanUseShortTtl("dashboard", at)).toBe(true),
		);
	});

	it("moves to the long lifetime once it has run long enough that the person has left", () => {
		const start = Date.now() - 20 * MINUTE;
		noteRunStart("long", start);
		noteCall("long", start, 15_000);
		noteCall("long", start + 11 * MINUTE, 130_000);
		expect(tailCanUseShortTtl("long", start + 11 * MINUTE)).toBe(false);
	});

	it("does not mistake a big chat's starting prompt for what the turn added", () => {
		// The first turn the daemon sees of a 300k-token chat (for example after
		// a restart): its starting size is not growth.
		const start = Date.now() - MINUTE;
		noteRunStart("resumed", start);
		noteCall("resumed", start, 300_000);
		noteCall("resumed", start + 30_000, 304_000);
		expect(tailCanUseShortTtl("resumed", start + 30_000)).toBe(false);
	});

	it("still goes long when a big existing chat then runs a short turn", () => {
		chatWithGaps("old", [MINUTE, 20 * MINUTE, MINUTE], {
			tokens: 300_000,
			grow: 5_000,
		});
		expect(tailCanUseShortTtl("old")).toBe(false);
	});
});

describe("a stall inside a running turn", () => {
	it("moves a big chat to the long lifetime", () => {
		const start = Date.now() - 20 * MINUTE;
		noteCall("build", start, 300_000);
		noteStall("build", start + 10 * MINUTE);
		noteCall("build", start + 10 * MINUTE, 300_000);
		noteStall("build", start + 20 * MINUTE);
		expect(tailCanUseShortTtl("build")).toBe(false);
	});

	it("does not count quick calls, or the gaps between turns get crowded out", () => {
		const start = Date.now() - 20 * MINUTE;
		noteCall("quick", start, 300_000);
		for (let i = 0; i < 20; i++) {
			noteStall("quick", start + i * 20_000);
			noteCall("quick", start + i * 20_000, 300_000);
		}
		expect(sessionGaps("quick")).toBe(0);
	});

	it("does not count the same break twice", () => {
		const start = Date.now() - 20 * MINUTE;
		noteCall("once", start, 300_000);
		noteRunStart("once", start + 10 * MINUTE);
		noteStall("once", start + 10 * MINUTE);
		expect(sessionGaps("once")).toBe(1);
	});
});

describe("breakpoint lifetimes", () => {
	const messages = [
		{ role: "system", content: "system" },
		{ role: "user", content: "hello" },
		{ role: "assistant", content: "hi" },
		{ role: "user", content: "next" },
	];
	const ttls = (result: ReturnType<typeof applyCacheBreakpoints>) =>
		result.messages.map((message) => {
			const content = message.content;
			if (!Array.isArray(content)) return undefined;
			const control = (content.at(-1) as { cache_control?: { ttl?: string } })
				?.cache_control;
			return control ? (control.ttl ?? "5m") : undefined;
		});

	it("puts the long lifetime on the system marker and a short one on the tail", () => {
		const result = applyCacheBreakpoints(messages, {
			level: "full",
			longTtl: true,
			tailLongTtl: false,
			previousLength: 3,
		});
		const marked = ttls(result);
		expect(marked[0]).toBe("1h");
		expect(
			marked
				.slice(1)
				.filter(Boolean)
				.every((ttl) => ttl === "5m"),
		).toBe(true);
		expect(marked.slice(1).filter(Boolean).length).toBeGreaterThan(0);
	});

	it("never puts a long marker after a short one", () => {
		const result = applyCacheBreakpoints(messages, {
			level: "full",
			longTtl: false,
			tailLongTtl: true,
			previousLength: 3,
		});
		expect(
			ttls(result)
				.filter(Boolean)
				.every((ttl) => ttl === "5m"),
		).toBe(true);
	});

	it("keeps every marker long by default", () => {
		const result = applyCacheBreakpoints(messages, {
			level: "full",
			longTtl: true,
			previousLength: 3,
		});
		expect(
			ttls(result)
				.filter(Boolean)
				.every((ttl) => ttl === "1h"),
		).toBe(true);
	});
});

describe("the run's requests", () => {
	const tools = [{ type: "function", function: { name: "read_file" } }];
	const request = (session: string) => {
		const run = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "team_claude-opus-5-5",
			sessionId: session,
			preferLongTtl: true,
		});
		const prepared = run.prepare(
			[
				{ role: "system", content: "system" },
				{ role: "user", content: "hello" },
			],
			tools,
		);
		return JSON.stringify(prepared.messages);
	};

	it("asks for the short lifetime on the tail for a new chat", () => {
		const body = request("fresh");
		expect(body.match(/"ttl":"1h"/g)?.length).toBe(1);
		expect(body).toContain('"cache_control":{"type":"ephemeral"}');
	});

	it("asks for the long lifetime everywhere for a big chat that was left alone", () => {
		chatWithGaps("idle", [MINUTE, 20 * MINUTE], {
			tokens: 300_000,
			grow: 30_000,
		});
		expect(request("idle").match(/"ttl":"1h"/g)?.length).toBe(2);
	});
});

describe("a chat's own cache lifetime", () => {
	const tools = [{ type: "function", function: { name: "read_file" } }];
	const request = (
		session: string,
		cacheTtl: "auto" | "5m" | "1h" | undefined,
	) => {
		const run = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "team_claude-opus-5-5",
			sessionId: session,
			preferLongTtl: preferLongCacheTtl(session, cacheTtl),
			cacheTtl,
		});
		return JSON.stringify(
			run.prepare(
				[
					{ role: "system", content: "system" },
					{ role: "user", content: "hello" },
				],
				tools,
			).messages,
		);
	};

	it("5 minutes: no 1-hour lifetime anywhere, even for a big chat left alone", () => {
		chatWithGaps("own-5m", [MINUTE, 20 * MINUTE], {
			tokens: 300_000,
			grow: 30_000,
		});
		expect(request("own-5m", "5m")).not.toContain('"ttl":"1h"');
	});

	it("1 hour: the tail is long even for a new, quick chat the policy would keep short", () => {
		expect(request("own-fresh-auto", "auto").match(/"ttl":"1h"/g)?.length).toBe(
			1,
		);
		expect(request("own-fresh-1h", "1h").match(/"ttl":"1h"/g)?.length).toBe(2);
	});

	it("the choice beats the environment switch, and auto leaves the policy alone", () => {
		process.env.HITCHQUILL_PROMPT_CACHE_TTL = "5m";
		try {
			expect(preferLongCacheTtl("c", "1h")).toBe(true);
			expect(preferLongCacheTtl("c", "auto")).toBe(false);
			expect(preferLongCacheTtl("c", undefined)).toBe(false);
		} finally {
			delete process.env.HITCHQUILL_PROMPT_CACHE_TTL;
		}
		expect(preferLongCacheTtl("c", "auto")).toBe(true);
		expect(preferLongCacheTtl("c", "5m")).toBe(false);
		expect(preferLongCacheTtl("subagent:x", undefined)).toBe(false);
	});
});

describe("a warm cache keeps its lifetime", () => {
	const tools = [{ type: "function", function: { name: "read_file" } }];
	/** A run that calls every 30 seconds for `minutes`, its prompt growing to
	 * 130K tokens, and reports how many 1-hour markers each request carried. */
	const longRun = (session: string, minutes: number) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T15:00:00Z"));
		const run = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "team_claude-opus-5-5",
			sessionId: session,
			preferLongTtl: true,
		});
		const messages: Array<Record<string, unknown>> = [
			{ role: "system", content: "system" },
			{ role: "user", content: "build the dashboard" },
		];
		const longMarkers: number[] = [];
		const send = (tokens: number) => {
			const body = JSON.stringify(run.prepare(messages, tools).messages);
			longMarkers.push(body.match(/"ttl":"1h"/g)?.length ?? 0);
			run.committed(tokens);
		};
		for (let i = 0; i < minutes * 2; i++) {
			send(15_000 + i * 6_000);
			messages.push({ role: "assistant", content: `step ${i}` });
			messages.push({ role: "user", content: `result ${i}` });
			vi.advanceTimersByTime(30_000);
		}
		return { longMarkers, send };
	};

	it("never moves a warm tail from 5 minutes to 1 hour as the run grows", () => {
		const { longMarkers, send } = longRun("growing", 14);
		// Short tail from the first call to the last: only the system marker is long.
		expect(new Set(longMarkers)).toEqual(new Set([1]));
		// Once the cache has expired the rebuild happens anyway, and the policy
		// may pick the long lifetime for what follows.
		vi.advanceTimersByTime(6 * MINUTE);
		const before = longMarkers.length;
		send(130_000);
		expect(longMarkers[before]).toBeGreaterThan(1);
	});

	it("used to switch mid-run (HITCHQUILL_CACHE_TTL_STICKY=0)", () => {
		process.env.HITCHQUILL_CACHE_TTL_STICKY = "0";
		try {
			const { longMarkers } = longRun("growing-old", 14);
			expect(longMarkers[0]).toBe(1);
			expect(Math.max(...longMarkers)).toBeGreaterThan(1);
		} finally {
			delete process.env.HITCHQUILL_CACHE_TTL_STICKY;
		}
	});
});
