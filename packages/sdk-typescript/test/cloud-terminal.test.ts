import { describe, expect, it } from "vitest";
import { HitchQuillAgent } from "../src/index.js";

/** Stands in for the runtime's WebSocket. */
class FakeSocket extends EventTarget {
	static CONNECTING = 0;
	static OPEN = 1;
	static last: FakeSocket | undefined;
	readyState = FakeSocket.CONNECTING;
	binaryType = "blob";
	sent: string[] = [];
	closed = false;
	constructor(readonly url: string) {
		super();
		FakeSocket.last = this;
	}
	send(text: string) {
		this.sent.push(text);
	}
	close() {
		this.closed = true;
	}
	open() {
		this.readyState = FakeSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}
	receive(data: string | ArrayBuffer) {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
	end() {
		this.dispatchEvent(new Event("close"));
	}
}

function agent(calls: Array<{ url: string; init?: RequestInit }>) {
	return HitchQuillAgent.create({
		baseUrl: "https://hitchquill.example.test/",
		token: "hitchquill-cli.x",
		fetch: (async (url: string, init?: RequestInit) => {
			calls.push({ url, init });
			return new Response(
				JSON.stringify({
					path: "/v1/remote-tasks/terminal",
					ticket: "sealed+ticket/=",
					expiresAt: "2026-01-01T00:00:00Z",
				}),
			);
		}) as typeof fetch,
	});
}

describe("openCloudTerminal", () => {
	it("gets a ticket with the token, then connects without it", async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const output: string[] = [];
		const exits: unknown[] = [];
		let ready = 0;
		const terminal = await agent(calls).openCloudTerminal(
			"task-1",
			{
				onOutput: (data) => output.push(new TextDecoder().decode(data)),
				onReady: () => ready++,
				onExit: (info) => exits.push(info),
			},
			{ WebSocket: FakeSocket as never },
		);
		expect(calls[0]?.url).toBe(
			"https://hitchquill.example.test/v1/remote-tasks/task-1/terminal",
		);
		expect(calls[0]?.init?.method).toBe("POST");
		const socket = FakeSocket.last as FakeSocket;
		const url = new URL(socket.url);
		expect(url.protocol).toBe("wss:");
		expect(url.pathname).toBe("/v1/remote-tasks/terminal");
		expect(url.searchParams.get("ticket")).toBe("sealed+ticket/=");
		expect(socket.url).not.toContain("hitchquill-cli.x");
		expect(socket.binaryType).toBe("arraybuffer");

		// Typing before it connects is sent once it does.
		terminal.resize(100, 30);
		terminal.write("ls\r");
		expect(socket.sent).toEqual([]);
		socket.open();
		expect(socket.sent.map((text) => JSON.parse(text))).toEqual([
			{ type: "resize", cols: 100, rows: 30 },
			{ type: "input", data: "ls\r" },
		]);
		socket.receive('{"type":"ready"}');
		socket.receive(new TextEncoder().encode("hello").buffer as ArrayBuffer);
		expect(ready).toBe(1);
		expect(output).toEqual(["hello"]);
		socket.receive('{"type":"exit","code":3}');
		socket.end();
		// One exit, with the shell's code; the close after it adds nothing.
		expect(exits).toEqual([{ code: 3 }]);
		terminal.close();
		expect(socket.closed).toBe(true);
	});

	it("says why when the connection drops without an exit", async () => {
		const exits: unknown[] = [];
		await agent([]).openCloudTerminal(
			"task-1",
			{ onOutput: () => undefined, onExit: (info) => exits.push(info) },
			{ WebSocket: FakeSocket as never },
		);
		(FakeSocket.last as FakeSocket).end();
		expect(exits).toEqual([{ message: "The connection to the task closed." }]);
	});
});
