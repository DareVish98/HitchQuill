import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BacklogLedger,
	describeMessage,
	formatBacklogSummary,
} from "../src/backlog-ledger.js";
import { shedOverflowingReply, writeWithinBacklog } from "../src/supervisor.js";

const update = (event: unknown) => ({
	jsonrpc: "2.0",
	method: "session/update",
	params: { sessionId: "s", runId: "r", sequence: 1, event },
});

describe("describeMessage", () => {
	it("names a session update after the event inside it", () => {
		expect(describeMessage(update({ type: "tool_result" }))).toBe(
			"session/update:tool_result",
		);
		expect(describeMessage(update({ type: "text_delta" }))).toBe(
			"session/update:text_delta",
		);
	});

	it("says what happened to a task", () => {
		expect(
			describeMessage(update({ type: "task", event: { type: "progress" } })),
		).toBe("session/update:task:progress");
	});

	it("uses the method of any other notification", () => {
		expect(describeMessage({ method: "session/overflow" })).toBe(
			"session/overflow",
		);
	});

	it("names a reply after the request it answers", () => {
		expect(describeMessage({ id: 4, result: {} }, "session/get")).toBe(
			"reply:session/get",
		);
		expect(describeMessage({ id: 4, result: {} })).toBe(
			"reply:unknown request",
		);
	});

	it("copes with anything else", () => {
		expect(describeMessage(undefined)).toBe("other");
		expect(describeMessage("text")).toBe("other");
		expect(describeMessage(update({}))).toBe("session/update:unknown");
	});
});

describe("BacklogLedger", () => {
	it("totals what a window was sent by kind, largest first", () => {
		const ledger = new BacklogLedger();
		const client = {};
		ledger.record(client, "a", 100, 1_000);
		ledger.record(client, "b", 5_000, 1_000);
		ledger.record(client, "a", 300, 2_000);
		const summary = ledger.summary(client, 3_000);
		expect(summary.bytes).toBe(5_400);
		expect(summary.messages).toBe(3);
		expect(summary.kinds).toEqual([
			{ kind: "b", bytes: 5_000, messages: 1 },
			{ kind: "a", bytes: 400, messages: 2 },
		]);
		expect(summary.largest).toEqual({ kind: "b", bytes: 5_000 });
	});

	it("keeps each window apart", () => {
		const ledger = new BacklogLedger();
		const one = {};
		const two = {};
		ledger.record(one, "a", 10, 0);
		ledger.record(two, "b", 20, 0);
		expect(ledger.summary(one, 1).kinds.map((item) => item.kind)).toEqual([
			"a",
		]);
		expect(ledger.summary(two, 1).kinds.map((item) => item.kind)).toEqual([
			"b",
		]);
	});

	it("forgets what was sent more than a minute ago", () => {
		const ledger = new BacklogLedger();
		const client = {};
		ledger.record(client, "old", 1_000, 0);
		ledger.record(client, "new", 10, 59_000);
		expect(
			ledger.summary(client, 61_000).kinds.map((item) => item.kind),
		).toEqual(["new"]);
		expect(ledger.summary(client, 200_000).messages).toBe(0);
	});

	it("drops old data as it records, so a long-lived window stays small", () => {
		const ledger = new BacklogLedger();
		const client = {};
		for (let second = 0; second < 600; second += 5)
			ledger.record(client, `k${second}`, 1, second * 1_000);
		const summary = ledger.summary(client, 600_000);
		expect(summary.messages).toBeLessThanOrEqual(13);
	});

	it("folds a flood of different kinds into one", () => {
		const ledger = new BacklogLedger();
		const client = {};
		for (let kind = 0; kind < 200; kind++)
			ledger.record(client, `kind-${kind}`, 1, 0);
		const summary = ledger.summary(client, 1);
		expect(summary.kinds.length).toBeLessThanOrEqual(65);
		expect(summary.messages).toBe(200);
	});

	it("reports nothing for a window it has not seen", () => {
		expect(new BacklogLedger().summary({}).messages).toBe(0);
	});
});

describe("formatBacklogSummary", () => {
	it("lists the biggest kinds with sizes and counts", () => {
		const ledger = new BacklogLedger();
		const client = {};
		ledger.record(client, "session/update:tool_result", 40 * 1_048_576, 0);
		for (let i = 0; i < 3; i++)
			ledger.record(client, "session/update:task:progress", 2_048, 0);
		const text = formatBacklogSummary(ledger.summary(client, 1));
		expect(text).toContain("last minute sent 40.0 MB in 4 messages");
		expect(text).toContain("session/update:tool_result 40.0 MB (1)");
		expect(text).toContain("session/update:task:progress 6 KB (3)");
		expect(text).toContain("largest single message session/update:tool_result");
	});

	it("shows only the top few kinds", () => {
		const ledger = new BacklogLedger();
		const client = {};
		for (let kind = 0; kind < 10; kind++)
			ledger.record(client, `k${kind}`, 1_000 + kind, 0);
		const text = formatBacklogSummary(ledger.summary(client, 1), 3);
		expect(text).toContain("k9");
		expect(text).toContain("k7");
		expect(text).not.toContain("k6 ");
	});

	it("says so when nothing was sent", () => {
		expect(formatBacklogSummary(new BacklogLedger().summary({}))).toBe(
			"nothing sent in the last minute",
		);
	});
});

describe("closing a window for falling behind", () => {
	afterEach(() => vi.restoreAllMocks());

	function fakeClient(waiting: number) {
		return {
			writable: true,
			writableLength: waiting,
			write: vi.fn(() => true),
			destroy: vi.fn(),
		};
	}

	it("says what the window was sent, when it can", () => {
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const client = fakeClient(200);
		writeWithinBacklog(client, "x", 100, () => "last minute sent 1.0 MB");
		expect(client.destroy).toHaveBeenCalled();
		expect(String(write.mock.calls[0]?.[0])).toContain(
			"closed a client that stopped reading",
		);
		expect(String(write.mock.calls[0]?.[0])).toContain(
			"; last minute sent 1.0 MB",
		);
	});

	it("still logs the line without a summary", () => {
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		writeWithinBacklog(fakeClient(200), "x", 100);
		expect(String(write.mock.calls[0]?.[0])).toMatch(
			/stopped reading \(\d+ MB waiting\)\n$/,
		);
	});

	it("does not ask for the summary unless the window is closed", () => {
		const detail = vi.fn(() => "never");
		writeWithinBacklog(fakeClient(0), "x", 100, detail);
		expect(detail).not.toHaveBeenCalled();
	});
});

describe("a reply that would overflow the window", () => {
	afterEach(() => vi.restoreAllMocks());

	it("fails that request and keeps the window connected", () => {
		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const message = { jsonrpc: "2.0", id: 7, result: { big: "x".repeat(200) } };
		const shed = shedOverflowingReply(
			message,
			`${JSON.stringify(message)}\n`,
			90,
			100,
		);
		expect(JSON.parse(shed ?? "{}")).toMatchObject({
			id: 7,
			error: { code: -32002 },
		});
	});

	it("sends a reply that fits, and leaves events alone", () => {
		const fits = { jsonrpc: "2.0", id: 1, result: {} };
		expect(
			shedOverflowingReply(fits, `${JSON.stringify(fits)}\n`, 0, 100),
		).toBeUndefined();
		const event = { jsonrpc: "2.0", method: "x", params: "y".repeat(500) };
		expect(
			shedOverflowingReply(event, `${JSON.stringify(event)}\n`, 90, 100),
		).toBeUndefined();
	});
});
