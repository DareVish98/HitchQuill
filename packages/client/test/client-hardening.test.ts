import { describe, expect, it } from "vitest";
import {
	DEFAULT_REQUEST_TIMEOUT_MS,
	JsonLineBuffer,
	JsonRpcClient,
	type RpcTransport,
} from "../src/index.js";

class QuietTransport implements RpcTransport {
	readonly sent: unknown[] = [];
	private readonly listeners = new Set<(message: unknown) => void>();

	send(message: unknown): void {
		this.sent.push(message);
	}

	onMessage(listener: (message: unknown) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(message: unknown): void {
		for (const listener of this.listeners) listener(message);
	}
}

describe("a line buffer that survives a failing consumer", () => {
	it("does not glue the next chunk onto a line whose consumer threw", () => {
		const buffer = new JsonLineBuffer();
		const received: string[] = [];
		expect(() =>
			buffer.push('{"a":1}\n', () => {
				throw new Error("listener failed");
			}),
		).toThrow("listener failed");
		buffer.push('{"b":2}\n', (line) => received.push(line));
		// Before the fix this was '{"a":1}{"b":2}': every later frame corrupted.
		expect(received).toEqual(['{"b":2}']);
	});

	it("drops a line that never ends, once, and reads the next one normally", () => {
		let overflows = 0;
		const buffer = new JsonLineBuffer(10, () => overflows++);
		const received: string[] = [];
		buffer.push("x".repeat(8), (line) => received.push(line));
		buffer.push("y".repeat(8), (line) => received.push(line));
		buffer.push("z".repeat(50), (line) => received.push(line));
		expect(overflows).toBe(1);
		buffer.push('tail\n{"ok":1}\n', (line) => received.push(line));
		expect(received).toEqual(['{"ok":1}']);
		expect(overflows).toBe(1);
	});

	it("drops a complete line longer than the limit", () => {
		let overflows = 0;
		const buffer = new JsonLineBuffer(5, () => overflows++);
		const received: string[] = [];
		buffer.push("0123456789\nok\n", (line) => received.push(line));
		expect(overflows).toBe(1);
		expect(received).toEqual(["ok"]);
	});
});

describe("JSON-RPC client", () => {
	it("keeps delivering a notification to the other listeners when one throws", async () => {
		const transport = new QuietTransport();
		const client = new JsonRpcClient(transport);
		await client.start();
		const seen: unknown[] = [];
		client.onNotification("tick", () => {
			throw new Error("bad listener");
		});
		client.onNotification("tick", (params) => seen.push(params));
		expect(() =>
			transport.emit({ jsonrpc: "2.0", method: "tick", params: { n: 1 } }),
		).not.toThrow();
		expect(seen).toEqual([{ n: 1 }]);
	});

	it("gives up on a request nobody answers, instead of waiting for ever", async () => {
		const client = new JsonRpcClient(new QuietTransport(), 50);
		await expect(client.request("stalled")).rejects.toThrow(
			"request timed out: stalled",
		);
	});

	it("lets a request name its own time, or none", async () => {
		const transport = new QuietTransport();
		const client = new JsonRpcClient(transport, 30);
		await expect(
			client.request("short", {}, { timeoutMs: 20 }),
		).rejects.toThrow("request timed out: short");
		// `0` opts out of the backstop: still waiting well past the default.
		let settled = false;
		const long = client.request("long", {}, { timeoutMs: 0 }).finally(() => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(settled).toBe(false);
		transport.emit({ jsonrpc: "2.0", id: 2, result: "late" });
		await expect(long).resolves.toBe("late");
	});

	it("has a backstop of a quarter of an hour by default", () => {
		expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(15 * 60_000);
	});
});
