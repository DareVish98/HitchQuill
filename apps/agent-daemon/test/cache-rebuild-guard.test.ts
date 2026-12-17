import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCacheTtlPolicy } from "../src/cache-ttl-policy.js";
import { resetCacheSupport } from "../src/prompt-cache.js";
import { PromptCacheTracker } from "../src/prompt-cache-run.js";
import {
	modeReminder,
	stableSystemPrompt,
	toolsForPrompt,
} from "../src/provider.js";
import {
	clearTranscripts,
	reuseTranscript,
	saveTranscript,
	setIdentity,
	setUserIdentity,
	transcriptKey,
} from "../src/transcript-cache.js";

/**
 * A model of Anthropic's prompt cache, close enough to price a run:
 *  - an entry is written only at a block that carries `cache_control`;
 *  - a lookup starts at each marker and walks back at most 20 blocks for the
 *    longest prefix already written;
 *  - everything after the longest hit, up to the last marker, is written.
 * A change further back than 20 blocks from every marker finds nothing, and
 * the whole prompt after the system prompt is written again. That is what cost
 * $83 for one turn: 40 of its 603 calls rewrote 150-180K tokens each.
 */
class AnthropicCacheModel {
	private entries = new Set<string>();

	request(tools: unknown, messages: Array<Record<string, unknown>>) {
		const blocks: Array<{ key: string; tokens: number; marked: boolean }> = [];
		const push = (value: unknown, marked: boolean) =>
			blocks.push({
				key: JSON.stringify(value),
				tokens: Math.ceil(JSON.stringify(value).length / 4),
				marked,
			});
		const strip = (part: Record<string, unknown>) => {
			const { cache_control: _control, ...rest } = part;
			return rest;
		};
		push(tools, false);
		for (const message of messages) {
			const content = message.content;
			if (Array.isArray(content))
				for (const part of content as Array<Record<string, unknown>>)
					push(
						{ role: message.role, ...strip(part) },
						Boolean(part.cache_control),
					);
			else if (typeof content === "string" && content)
				// A string is one text block: the same bytes as a text part.
				push({ role: message.role, type: "text", text: content }, false);
			for (const call of (message.tool_calls as unknown[] | undefined) ?? [])
				push(call, false);
		}
		const prefix: string[] = [];
		let hash = "";
		for (const block of blocks) {
			hash = createHash("sha256").update(hash).update(block.key).digest("hex");
			prefix.push(hash);
		}
		const markers = blocks.flatMap((block, index) =>
			block.marked ? [index] : [],
		);
		let hit = -1;
		for (const marker of markers)
			for (let index = marker; index >= Math.max(0, marker - 20); index--)
				if (this.entries.has(prefix[index] as string)) {
					hit = Math.max(hit, index);
					break;
				}
		const last = markers.at(-1) ?? -1;
		let read = 0;
		let write = 0;
		blocks.forEach((block, index) => {
			if (index <= hit) read += block.tokens;
			else if (index <= last) write += block.tokens;
		});
		for (const marker of markers) this.entries.add(prefix[marker] as string);
		const total = blocks.reduce((sum, block) => sum + block.tokens, 0);
		return { read, write, total };
	}
}

const tools = [{ type: "function", function: { name: "run" } }];
const result = (index: number) => `${index}: ${"output line\n".repeat(300)}`;

function chatHistory(rounds: number) {
	const messages: Array<Record<string, unknown>> = [
		{ role: "system", content: "You are HitchQuill." },
	];
	for (let index = 0; index < rounds; index++) {
		messages.push({ role: "user", content: `request ${index}` });
		messages.push({
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: `h${index}`,
					type: "function",
					function: { name: "run", arguments: `{"n":${index}}` },
				},
			],
		});
		messages.push({
			role: "tool",
			tool_call_id: `h${index}`,
			content: result(index),
		});
		messages.push({ role: "assistant", content: `done ${index}` });
	}
	messages.push({ role: "user", content: "the new task" });
	return messages;
}

function round(messages: Array<Record<string, unknown>>, index: number) {
	messages.push({
		role: "assistant",
		content: `step ${index}`,
		tool_calls: [
			{
				id: `r${index}`,
				type: "function",
				function: { name: "run", arguments: `{"step":${index}}` },
			},
		],
	});
	messages.push({
		role: "tool",
		tool_call_id: `r${index}`,
		content: result(index),
	});
}

let pruneSetting: string | undefined;
beforeEach(() => {
	resetCacheTtlPolicy();
	resetCacheSupport();
	pruneSetting = process.env.HITCHQUILL_CONTEXT_PRUNE;
	// The passes below are made by hand, so where they change the prompt is
	// known exactly.
	process.env.HITCHQUILL_CONTEXT_PRUNE = "off";
});
afterEach(() => {
	if (pruneSetting === undefined) delete process.env.HITCHQUILL_CONTEXT_PRUNE;
	else process.env.HITCHQUILL_CONTEXT_PRUNE = pruneSetting;
});

describe("a change far back in the prompt never rebuilds the whole cache", () => {
	it("rewrites only from the change on, for a prune pass and for a restart", () => {
		const cache = new AnthropicCacheModel();
		const tracker = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "databricks-claude-sonnet-5-5",
			sessionId: "chat",
			contextWindow: 1_000_000,
			preferLongTtl: true,
		});
		const messages = chatHistory(30);
		const savedReplayEnd = messages.length;
		const send = () => {
			const prepared = tracker.prepare(messages, tools);
			const usage = cache.request(tools, prepared.messages);
			tracker.committed(usage.total);
			return usage;
		};
		send();
		for (let index = 0; index < 40; index++) {
			round(messages, index);
			send();
		}

		// The end of the history this run started from stays marked, so the
		// entry a restart returns to is read on every call and does not expire.
		const held = tracker.prepare(messages, tools).messages[savedReplayEnd - 1];
		expect(JSON.stringify(held)).toContain("cache_control");

		// A prune pass condenses a result 30 rounds back: 60 blocks behind the
		// newest marker, far outside the 20-block lookback.
		const target = messages.length - 60;
		const before = messages
			.slice(0, target)
			.reduce(
				(sum, message) => sum + Math.ceil(JSON.stringify(message).length / 4),
				0,
			);
		messages[target] = {
			...(messages[target] as object),
			content: "[condensed]",
		};
		const pruned = send();
		expect(pruned.read).toBeGreaterThan(before * 0.9);
		expect(pruned.write).toBeLessThan(pruned.total - before * 0.9);

		for (let index = 40; index < 60; index++) {
			round(messages, index);
			send();
		}

		// A restart from a summary keeps the saved history and drops the run.
		messages.splice(savedReplayEnd, messages.length - savedReplayEnd, {
			role: "user",
			content: "Summary of the work so far. Carry on.",
		});
		tracker.restarted();
		const restarted = send();
		expect(restarted.write).toBeLessThan(restarted.total * 0.1);
		expect(restarted.read).toBeGreaterThan(restarted.total * 0.9);
	});

	it("keeps every ordinary call's write to what it added", () => {
		const cache = new AnthropicCacheModel();
		const tracker = new PromptCacheTracker({
			profileId: "p",
			sessionCacheKeys: false,
			model: "databricks-claude-sonnet-5-5",
			sessionId: "chat-2",
			contextWindow: 1_000_000,
			preferLongTtl: true,
		});
		const messages = chatHistory(10);
		let previous = 0;
		for (let index = 0; index < 60; index++) {
			const usage = cache.request(
				tools,
				tracker.prepare(messages, tools).messages,
			);
			tracker.committed(usage.total);
			if (index > 0)
				expect(usage.write).toBeLessThanOrEqual(usage.total - previous + 50);
			previous = usage.total;
			// A wide parallel round: eight calls and eight results at once.
			for (let call = 0; call < 8; call++) round(messages, index * 8 + call);
		}
	});
});

describe("a mode change never touches the cached prefix", () => {
	it("keeps the system prompt and tools, and the next turn reuses the reminders", () => {
		const environment = {
			date: "2026-12-03",
			platform: "darwin",
			workspace: "/w",
		};
		// The system prompt is the same in every writable mode and on every day.
		for (const mode of [undefined, "auto", "plan", "agent"])
			expect(stableSystemPrompt(mode, { environment })).toBe(
				stableSystemPrompt("auto", {
					environment: { ...environment, date: "2027-01-01" },
				}),
			);
		expect(stableSystemPrompt("auto", { environment })).not.toContain(
			"2026-12-03",
		);
		expect(modeReminder("plan", { environment })).toContain(
			"The user asked for a plan first",
		);
		expect(modeReminder("plan", { environment })).toContain("2026-12-03");
		expect(modeReminder("ask", { environment })).toBeUndefined();
		const names = (mode: string) =>
			toolsForPrompt({ sessionId: "s", prompt: "p", context: [], mode }).map(
				(tool) => tool.function.name,
			);
		expect(names("agent")).toEqual(names("plan"));
		expect(names("auto")).toEqual(names("plan"));

		// Turn 1 as sent: the prompt carries the start reminder, a tool result the
		// switch, and a reminder of its own follows a steering message.
		clearTranscripts();
		const key = transcriptKey("p", "m", "chat-modes");
		const prompt = {
			role: "user",
			content: "fix it\n\n<system-reminder>plan</system-reminder>",
		};
		setUserIdentity(prompt, "fix it");
		const call = {
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "c1",
					type: "function",
					function: { name: "propose_plan", arguments: "{}" },
				},
			],
		};
		const result = {
			role: "tool",
			tool_call_id: "c1",
			content: "approved\n\n<system-reminder>agent</system-reminder>",
		};
		const steering = { role: "user", content: "also the docs" };
		const reminder = {
			role: "user",
			content: "<system-reminder>agent</system-reminder>",
		};
		setIdentity(reminder, []);
		const done = { role: "assistant", content: "done" };
		saveTranscript(key, [
			{ role: "system", content: "s" },
			prompt,
			call,
			result,
			steering,
			reminder,
			done,
		]);

		// Turn 2 replays history, which stores none of the reminders.
		const replayed = [
			{ role: "system", content: "s" },
			{ role: "user", content: "fix it" },
			{ ...call },
			{ role: "tool", tool_call_id: "c1", content: "approved" },
			{ role: "user", content: "also the docs" },
			{ role: "assistant", content: "done" },
			{ role: "user", content: "next" },
		];
		const sent = reuseTranscript(key, replayed);
		expect(sent.map((message) => message.content)).toEqual([
			"s",
			prompt.content,
			null,
			result.content,
			"also the docs",
			reminder.content,
			"done",
			"next",
		]);
	});
});
