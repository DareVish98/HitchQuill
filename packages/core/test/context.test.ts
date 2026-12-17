import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	boundToolResultForContext,
	ContextService,
	compactStaleToolCallArguments,
	compactStaleToolResults,
	extractWorkspaceSymbols,
	redactSecrets,
	relevantExcerpt,
} from "../src/index.js";

describe("repository context", () => {
	it("selects a matching range from an oversized automatically found file", () => {
		const content = `${"header\n".repeat(200)}function targetFeature() {}\n${"tail\n".repeat(200)}`;
		const excerpt = relevantExcerpt(content, "targetFeature", 160);
		expect(excerpt).toContain("targetFeature");
		expect(excerpt.length).toBeLessThanOrEqual(160);
		expect(excerpt).toContain("Earlier content omitted");
	});
	it("searches deterministically while honoring ignores and budgets", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-context-"));
		await mkdir(join(root, "src"));
		await mkdir(join(root, "ignored"));
		await writeFile(
			join(root, ".gitignore"),
			"ignored\n*.log\n!important.log\n",
		);
		await writeFile(
			join(root, "src", "account.ts"),
			"export function loadAccount() {\n  return 'account';\n}\n",
		);
		await writeFile(
			join(root, "ignored", "secret.ts"),
			"function accountSecret() {}",
		);
		await writeFile(join(root, "noise.log"), "account noise");
		await writeFile(join(root, "important.log"), "account release");
		const service = new ContextService(root);
		const first = await service.resolve({
			query: "account",
			limit: 20,
			exclusions: [],
			includeGitState: false,
			diagnostics: [],
			recentEdits: [],
			ids: [],
			tokenBudget: 20,
			perItemTokenBudget: 5,
		});
		const second = await service.resolve({
			query: "account",
			limit: 20,
			exclusions: [],
			includeGitState: false,
			diagnostics: [],
			recentEdits: [],
			ids: [],
			tokenBudget: 20,
			perItemTokenBudget: 5,
		});
		expect(first.items.map((item) => item.id)).toEqual(
			second.items.map((item) => item.id),
		);
		expect(
			first.items.every((item) => item.provenance.path !== "ignored/secret.ts"),
		).toBe(true);
		expect(
			first.items.some((item) => item.provenance.path === "important.log"),
		).toBe(true);
		expect(
			first.items.every((item) => item.provenance.path !== "noise.log"),
		).toBe(true);
		expect(first.items.some((item) => item.truncated)).toBe(true);
		expect(
			first.omitted.some((item) => item.reason === "per-item-budget"),
		).toBe(true);
	});

	it("rejects binary, large, and escaping symlink files", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-safe-context-"));
		const outside = await mkdtemp(
			join(tmpdir(), "hitchquill-outside-context-"),
		);
		await writeFile(join(root, "binary.ts"), Buffer.from([0, 1, 2, 3]));
		await writeFile(join(root, "large.ts"), "needle".repeat(100));
		await writeFile(join(outside, "escaped.ts"), "const needle = true");
		await symlink(outside, join(root, "linked"));
		const result = await new ContextService(root, { maxFileBytes: 20 }).search({
			query: "needle",
			limit: 20,
			exclusions: [],
			includeGitState: false,
			diagnostics: [],
			recentEdits: [],
		});
		expect(result.items).toEqual([]);
	});

	it("extracts pragmatic symbols for supported language families", () => {
		const fixtures = [
			["a.ts", "export function alpha() {}"],
			["a.cs", "public class Alpha {}"],
			["a.kt", "data class Alpha(val id: String)"],
			["a.py", "def alpha():\n  pass"],
		] as const;
		for (const [path, content] of fixtures) {
			expect(
				extractWorkspaceSymbols(path, content)[0]?.name.toLowerCase(),
			).toBe("alpha");
		}
	});

	it("redacts built-in and configured secret formats", () => {
		expect(
			redactSecrets(
				"password=hunter22 token=CUSTOM-123456789 ghp_abcdefghijklmnopqrstuvwxyz",
				["CUSTOM-[0-9]+"],
			),
		).not.toMatch(/hunter22|CUSTOM-123456789|ghp_abcdefghijklmnopqrstuvwxyz/);
	});

	it("leaves short tool output untouched but bounds long output with a notice", () => {
		const short = "commit abc123\nAuthor: someone";
		expect(boundToolResultForContext(short)).toBe(short);

		const long = "x".repeat(20_000);
		const bounded = boundToolResultForContext(long, 8_000);
		expect(bounded.startsWith("x".repeat(3_600))).toBe(true);
		expect(bounded.length).toBeLessThan(long.length);
		expect(bounded).toMatch(/compacted/i);
		expect(bounded).toMatch(/20,000 characters total/);
		expect(bounded).toMatch(/narrower scope/i);
		expect(bounded).toMatch(/Reference: [a-f0-9]{12}/);
	});

	it("prioritizes errors and diff markers when compacting large tool output", () => {
		const noisy = [
			...Array.from({ length: 300 }, (_, index) => `ordinary output ${index}`),
			"ERROR: packages/core/src/context.ts:42 failed",
			"@@ -40,2 +40,3 @@",
			...Array.from({ length: 300 }, (_, index) => `more output ${index}`),
		].join("\n");
		const bounded = boundToolResultForContext(noisy, 1_000);
		expect(bounded).toContain("ERROR: packages/core/src/context.ts:42 failed");
		expect(bounded).toContain("@@ -40,2 +40,3 @@");
	});

	it("bounds megabyte-scale tool output without materializing every line", () => {
		const bounded = boundToolResultForContext("line\n".repeat(250_000), 4_000);
		expect(bounded.length).toBeLessThanOrEqual(4_000);
		expect(bounded).toMatch(/1,250,000 characters total/);
		expect(bounded).toMatch(/full result reference [a-f0-9]{12}/);
	});

	it("condenses tool results older than the recent window, leaving recent ones and non-tool messages alone", () => {
		const messages = [
			{ role: "system", content: "You are HitchQuill." },
			...Array.from({ length: 10 }, (_, index) => [
				{ role: "assistant", content: null, toolCallId: index },
				{ role: "tool", content: `${index}:${"y".repeat(2_000)}` },
			]).flat(),
			{ role: "user", content: "keep going" },
		];
		const compacted = compactStaleToolResults(messages, {
			keepRecentToolResults: 3,
			maxStaleLength: 100,
		});

		const toolMessages = compacted.filter((m) => m.role === "tool");
		expect(toolMessages).toHaveLength(10);
		// The 7 oldest tool results (10 - keepRecentToolResults) get condensed...
		for (const message of toolMessages.slice(0, 7)) {
			expect(message.content.length).toBeLessThan(2_000);
			expect(message.content).toMatch(/condensed/i);
		}
		// ...the most recent 3 stay exactly as they were.
		for (const [offset, message] of toolMessages.slice(7).entries()) {
			expect(message.content).toBe(`${offset + 7}:${"y".repeat(2_000)}`);
		}
		// Non-tool messages are untouched, and the input array itself isn't
		// mutated -- callers rely on the original growing list staying intact
		// across rounds (see provider.ts's complete() loop).
		expect(compacted[0]).toBe(messages[0]);
		expect(messages.filter((m) => m.role === "tool")[0].content).toBe(
			`0:${"y".repeat(2_000)}`,
		);
	});

	it("is a no-op once tool results are within the keep-recent window", () => {
		const messages = [
			{ role: "tool", content: "y".repeat(2_000) },
			{ role: "tool", content: "z".repeat(2_000) },
		];
		expect(
			compactStaleToolResults(messages, { keepRecentToolResults: 6 }),
		).toBe(messages);
	});

	it("replaces repeated tool output with a compact reference", () => {
		const repeated = "same expensive output".repeat(200);
		const messages = [
			{ role: "tool", content: repeated },
			{ role: "assistant", content: "checking again" },
			{ role: "tool", content: repeated },
		];
		const compacted = compactStaleToolResults(messages, {
			keepRecentToolResults: 3,
		});
		expect(compacted[0]?.content).toMatch(/Output compacted/);
		expect(compacted[2]?.content).toMatch(/Duplicate tool output omitted/);
	});

	it("keeps a short repeated result: the same reply twice is two replies", () => {
		const reply = "The user is running this plan as an orchestration.";
		const messages = [
			{ role: "tool", content: reply },
			{ role: "assistant", content: "ok" },
			{ role: "tool", content: reply },
		];
		const compacted = compactStaleToolResults(messages, {
			keepRecentToolResults: 3,
		});
		expect(compacted[2]?.content).toBe(reply);
	});

	it("never swaps a plan tool's reply for a duplicate note, whatever its size", () => {
		// A plan sent back with the same hand-over note twice: the model saw
		// "duplicate output omitted" the second time and could not tell the plan
		// had been handed to an orchestration.
		const reply = "Feedback: handed over to an orchestration. ".repeat(40);
		const planned = (id: string) => ({
			role: "assistant",
			content: "",
			toolRequest: { id, tool: "proposePlan", arguments: {} },
		});
		const messages = [
			planned("c1"),
			{ role: "tool", content: reply, toolCallId: "c1" },
			planned("c2"),
			{ role: "tool", content: reply, toolCallId: "c2" },
		];
		const compacted = compactStaleToolResults(messages, {
			keepRecentToolResults: 3,
		});
		expect(compacted[3]?.content).toBe(reply);
		// A big repeat from an ordinary tool is still collapsed.
		const read = (id: string) => ({
			role: "assistant",
			content: "",
			toolRequest: { id, tool: "readFile", arguments: {} },
		});
		const reads = compactStaleToolResults(
			[
				read("r1"),
				{ role: "tool", content: reply, toolCallId: "r1" },
				read("r2"),
				{ role: "tool", content: reply, toolCallId: "r2" },
			],
			{ keepRecentToolResults: 3 },
		);
		expect(reads[3]?.content).toMatch(/Duplicate tool output omitted/);
	});

	it("bounds even recent persisted tool output before provider replay", () => {
		const messages = [{ role: "tool", content: "x".repeat(20_000) }];
		const compacted = compactStaleToolResults(messages, {
			keepRecentToolResults: 3,
			maxRecentLength: 1_000,
		});
		expect(compacted[0]?.content.length).toBeLessThan(2_000);
		expect(compacted[0]?.content).toMatch(/Output compacted/);
	});
});

describe("compactStaleToolCallArguments", () => {
	const call = (id: string, tool: string, args: Record<string, unknown>) => ({
		role: "assistant",
		content: "",
		toolRequest: { id, tool, arguments: args },
	});
	const big = { command: "x".repeat(2_000) };

	it("elides big arguments of old calls and keeps the recent ones", () => {
		const messages = Array.from({ length: 6 }, (_, index) =>
			call(`c${index}`, "run", big),
		);
		const compacted = compactStaleToolCallArguments(messages);
		for (const message of compacted.slice(0, 3)) {
			expect(JSON.stringify(message.toolRequest.arguments).length).toBeLessThan(
				300,
			);
			expect(message.toolRequest.arguments).toEqual({
				_elided: expect.stringMatching(/^run arguments \(\d+ chars\) dropped/),
			});
		}
		expect(compacted.map((m) => m.toolRequest.id)).toEqual(
			messages.map((m) => m.toolRequest.id),
		);
		expect(compacted.map((m) => m.toolRequest.tool)).toEqual(
			messages.map((m) => m.toolRequest.tool),
		);
		for (const index of [3, 4, 5])
			expect(compacted[index]).toBe(messages[index]);
		// Deterministic: the same input compacts to the same output.
		expect(compactStaleToolCallArguments(messages)).toEqual(compacted);
	});

	it("keeps small arguments of old calls", () => {
		const messages = [
			call("a", "run", { command: "ls" }),
			...Array.from({ length: 3 }, (_, index) => call(`r${index}`, "run", big)),
		];
		expect(compactStaleToolCallArguments(messages)).toBe(messages);
	});

	it("never elides pinned tools", () => {
		const pinned = [
			"ask_user",
			"askUser",
			"propose_plan",
			"proposePlan",
			"update_plan",
			"updatePlan",
		];
		const messages = [
			...pinned.map((tool) => call(`p-${tool}`, tool, big)),
			...Array.from({ length: 3 }, (_, index) => call(`r${index}`, "run", big)),
		];
		const compacted = compactStaleToolCallArguments(messages);
		expect(compacted).toBe(messages);
	});

	it("returns the input unchanged when nothing is old enough or big enough", () => {
		const fewCalls = [call("a", "run", big), call("b", "run", big)];
		expect(compactStaleToolCallArguments(fewCalls)).toBe(fewCalls);
		const others = [
			{ role: "user", content: "hi" },
			{ role: "tool", content: "y".repeat(2_000) },
		];
		expect(compactStaleToolCallArguments(others)).toBe(others);
		expect(compactStaleToolCallArguments([])).toEqual([]);
	});

	it("does not mutate its input", () => {
		const messages = Array.from({ length: 5 }, (_, index) =>
			call(`c${index}`, "run", { command: "x".repeat(2_000) }),
		);
		const snapshot = JSON.stringify(messages);
		const compacted = compactStaleToolCallArguments(messages, {
			keepRecentToolCalls: 1,
		});
		expect(compacted).not.toBe(messages);
		expect(JSON.stringify(messages)).toBe(snapshot);
	});
});
