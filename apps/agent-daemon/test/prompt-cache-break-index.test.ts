import { beforeEach, describe, expect, it } from "vitest";
import { recordedGaps, resetCacheTtlPolicy } from "../src/cache-ttl-policy.js";
import { PromptCacheTracker } from "../src/prompt-cache-run.js";

const tools = [{ type: "function", function: { name: "read_file" } }];

function tracker() {
	return new PromptCacheTracker({
		profileId: "p",
		sessionCacheKeys: false,
		model: "team_claude-opus-5-5",
		sessionId: "chat",
		preferLongTtl: false,
	});
}

beforeEach(() => resetCacheTtlPolicy());

describe("where a cache break happened", () => {
	it("names the first earlier message that changed, and its role", () => {
		const run = tracker();
		run.prepare(
			[
				{ role: "system", content: "system" },
				{ role: "user", content: "first" },
				{ role: "assistant", content: "answer" },
				{ role: "user", content: "second" },
			],
			tools,
		);
		run.committed(1_000);
		const { facts } = run.prepare(
			[
				{ role: "system", content: "system" },
				{ role: "user", content: "first" },
				{ role: "assistant", content: "answer, edited" },
				{ role: "user", content: "second" },
				{ role: "user", content: "third" },
			],
			tools,
		);
		expect(facts).toMatchObject({
			prefixBreak: "messages",
			prefixBreakIndex: 1,
			prefixBreakRole: "assistant",
			prefixBreakOf: 4,
		});
	});

	it("adds nothing when the conversation only grew", () => {
		const run = tracker();
		const base = [
			{ role: "system", content: "system" },
			{ role: "user", content: "first" },
		];
		run.prepare(base, tools);
		run.committed(1_000);
		const { facts } = run.prepare(
			[...base, { role: "assistant", content: "more" }],
			tools,
		);
		expect(facts.prefixBreak).toBeUndefined();
		expect(facts.prefixBreakIndex).toBeUndefined();
	});
});

describe("where a turn stopped matching the chat's last request", () => {
	const turn = [
		{ role: "system", content: "system" },
		{ role: "user", content: "first" },
		{ role: "assistant", content: "answer" },
	];

	it("is recorded on the turn's first call, without counting it as a break", () => {
		const first = tracker();
		first.prepare(turn, tools);
		first.committed(1_000);
		const { facts } = tracker().prepare(
			[
				{ role: "system", content: "system" },
				{ role: "user", content: "first, with other context" },
				{ role: "assistant", content: "answer" },
				{ role: "user", content: "second" },
			],
			tools,
		);
		expect(facts).toMatchObject({
			prefixBreakIndex: 0,
			prefixBreakRole: "user",
			prefixBreakOf: 2,
		});
		// The cost summary only counts calls with a prefixBreak; an expected
		// change across turns (a compaction) must not look like a lost cache.
		expect(facts.prefixBreak).toBeUndefined();
	});

	it("records nothing when the turn only added to it", () => {
		const first = tracker();
		first.prepare(turn, tools);
		first.committed(1_000);
		const { facts } = tracker().prepare(
			[...turn, { role: "user", content: "second" }],
			tools,
		);
		expect(facts.prefixBreakIndex).toBeUndefined();
	});

	it("names a changed tool list", () => {
		const first = tracker();
		first.prepare(turn, tools);
		first.committed(1_000);
		const { facts } = tracker().prepare(turn, [
			...tools,
			{ type: "function", function: { name: "edit_file" } },
		]);
		expect(facts).toMatchObject({
			prefixBreakIndex: 0,
			prefixBreakRole: "tools",
		});
	});

	it("is not changed by a fork of the chat, which also starts no turn", () => {
		const first = tracker();
		first.prepare(turn, tools);
		first.committed(1_000);
		const fork = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "team_claude-opus-5-5",
			sessionId: "chat",
			preferLongTtl: false,
			fork: true,
		});
		// A turn start would have counted the time since the chat's last call.
		expect(recordedGaps("chat")).toBe(0);
		fork.prepare(
			[...turn, { role: "user", content: "write a summary" }],
			tools,
		);
		fork.committed(1_000);
		const { facts } = tracker().prepare(
			[...turn, { role: "user", content: "second" }],
			tools,
		);
		expect(facts.prefixBreakIndex).toBeUndefined();
	});
});
