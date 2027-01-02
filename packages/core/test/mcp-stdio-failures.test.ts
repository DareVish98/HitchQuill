import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { McpClient, StdioMcpTransport } from "../src/mcp.js";

/* An MCP child that closes its input or dies while we write raised an 'error'
 * on its stdin with nothing listening: an uncaught exception, which in the
 * daemon's socket mode ended every session. vitest fails the run on any
 * unhandled error, so these tests fail without the listeners. */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("stdio MCP servers that go away mid-write", () => {
	it("rejects the write and reports the disconnect, without an uncaught error", async () => {
		const transport = new StdioMcpTransport({
			command: "sh",
			args: ["-c", "exec 0<&-; sleep 12"],
			cwd: tmpdir(),
		});
		const disconnects: Error[] = [];
		await transport.start(
			() => undefined,
			(error) => error && disconnects.push(error),
		);
		// Until the child has closed its input a write still goes through; how
		// soon that is depends on how busy the computer is.
		await vi.waitFor(
			() => expect(transport.send({ jsonrpc: "2.0", id: 1 })).rejects.toThrow(),
			{ timeout: 10_000, interval: 100 },
		);
		// A second write, after the first failed, is also an error, not a crash.
		await expect(transport.send({ jsonrpc: "2.0", id: 2 })).rejects.toThrow();
		await wait(100);
		expect(disconnects.length).toBeGreaterThan(0);
		await transport.stop();
	}, 15_000);

	it("tells the caller when the server sends a line that is too long", async () => {
		const transport = new StdioMcpTransport({
			command: process.execPath,
			args: [
				"-e",
				"process.stdout.write('x'.repeat(5000) + '\\n'); setTimeout(() => {}, 3000)",
			],
			cwd: tmpdir(),
			maxLineBytes: 100,
		});
		const disconnects: Error[] = [];
		await transport.start(
			() => undefined,
			(error) => error && disconnects.push(error),
		);
		await wait(800);
		// Before: stop() marked the shutdown as intended, so nobody was told and
		// every pending request waited for its own timeout.
		expect(disconnects.map((error) => error.message).join()).toMatch(
			/too long/,
		);
		await transport.stop();
	}, 15_000);

	it("the older client fails its pending requests instead of crashing", async () => {
		const client = new McpClient({
			command: "sh",
			args: ["-c", "exec 0<&-; sleep 1"],
			cwd: tmpdir(),
			allowedTools: [],
		});
		await expect(client.start()).rejects.toThrow();
		await client.stop();
	}, 15_000);
});
