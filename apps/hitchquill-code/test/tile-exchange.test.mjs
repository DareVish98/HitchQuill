import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const read = (relative) =>
	readFileSync(new URL(relative, import.meta.url), "utf8");

const tile = (() => {
	const module = { exports: {} };
	new Function(
		"module",
		"exports",
		transformSync(read("../extension/src/tileExchange.ts"), {
			loader: "ts",
			format: "cjs",
		}).code,
	)(module, module.exports);
	return module.exports;
})();

test("a tile gets the last prompt and the last thing said, skipping turns that only ran tools", () => {
	// The shape of a real chat: narration between tool calls, tool results, and a
	// final assistant message with no words because the turn ended on a tool.
	const exchange = tile.lastExchange({
		messages: [
			{ role: "user", content: "Make the dashboard better" },
			{ role: "assistant", content: "I'll look at the page first." },
			{ role: "tool", content: "{...a tool result...}" },
			{
				role: "user",
				content: "Try now, I restarted after adding the permission",
			},
			{ role: "assistant", content: "" },
			{ role: "tool", content: "ok" },
			{
				role: "assistant",
				content: "Found a stray style. Reloading to confirm.",
			},
			{ role: "tool", content: "ok" },
			{ role: "assistant", content: "   " },
		],
	});
	assert.equal(
		exchange.user,
		"Try now, I restarted after adding the permission",
	);
	assert.equal(
		exchange.assistant,
		"Found a stray style. Reloading to confirm.",
	);
	// The tile can also be read back through: what was said, oldest first, with
	// tool results and empty turns left out.
	assert.deepEqual(exchange.turns, [
		{ role: "user", text: "Make the dashboard better" },
		{ role: "assistant", text: "I'll look at the page first." },
		{
			role: "user",
			text: "Try now, I restarted after adding the permission",
		},
		{ role: "assistant", text: "Found a stray style. Reloading to confirm." },
	]);
});

test("long text is cut with an ellipsis, the prompt at 400 and the answer at 3,000", () => {
	const exchange = tile.lastExchange({
		messages: [
			{ role: "user", content: "p".repeat(500) },
			{ role: "assistant", content: `${"a".repeat(3500)}` },
		],
	});
	assert.equal(exchange.user.length, 400);
	assert.ok(exchange.user.endsWith("…"));
	assert.equal(exchange.assistant.length, 3000);
	assert.ok(exchange.assistant.endsWith("…"));
});

test("a chat with only a prompt, only an answer, or nothing", () => {
	assert.deepEqual(
		tile.lastExchange({ messages: [{ role: "user", content: "hello" }] }),
		{ user: "hello", assistant: "", turns: [{ role: "user", text: "hello" }] },
	);
	assert.deepEqual(
		tile.lastExchange({ messages: [{ role: "assistant", content: "hi" }] }),
		{
			user: "",
			assistant: "hi",
			turns: [{ role: "assistant", text: "hi" }],
		},
	);
	assert.equal(tile.lastExchange({ messages: [] }), undefined);
	assert.equal(tile.lastExchange(undefined), undefined);
	assert.equal(
		tile.lastExchange({ messages: [{ role: "tool", content: "x" }] }),
		undefined,
	);
});

test("the chat's own record stands in when the daemon's session is not loaded yet", () => {
	assert.deepEqual(
		tile.exchangeOfHistory([
			{ role: "user", text: "Plan the ticket" },
			{ role: "assistant", text: "Here is the plan." },
		]),
		{
			user: "Plan the ticket",
			assistant: "Here is the plan.",
			turns: [
				{ role: "user", text: "Plan the ticket" },
				{ role: "assistant", text: "Here is the plan." },
			],
		},
	);
	assert.equal(tile.exchangeOfHistory([]), undefined);
	assert.equal(tile.exchangeOfHistory(undefined), undefined);
});

test("the grid's item for a chat opened in an editor carries the exchange", () => {
	// Every chat opened in an editor has a draft, and the Grid shows the draft's
	// item (the saved session's own is hidden as its duplicate). That builder did
	// not set `exchange`, so real tiles kept the clipped tail of the last answer.
	const host = read("../extension/src/multiChat.ts");
	const snapshot = host.slice(
		host.indexOf("const snapshot = {"),
		host.indexOf("...this.sessionsCache", host.indexOf("const snapshot = {")),
	);
	assert.match(snapshot, /\.\.\.drafts\.map\(\(draft\) => \(\{/);
	assert.match(
		snapshot,
		/exchange: draft\.sessionId\s*\?\s*\(lastExchange\(savedSessions\.get\(draft\.sessionId\)\) \?\?\s*exchangeOfHistory\(draft\.history\)\)\s*: undefined/,
	);
	// The helper has one home, imported where it is used.
	assert.match(
		host,
		/import \{ exchangeOfHistory, lastExchange \} from "\.\/tileExchange"/,
	);
	assert.doesNotMatch(host, /\nfunction lastExchange\(/);
});

test("a tile carries only the newest messages of a long chat", () => {
	const messages = Array.from({ length: 40 }, (_, index) => ({
		role: index % 2 ? "assistant" : "user",
		content: `message ${index}`,
	}));
	const { turns } = tile.lastExchange({ messages });
	assert.equal(turns.length, 16);
	assert.equal(turns[0].text, "message 24");
	assert.equal(turns.at(-1).text, "message 39");
});
