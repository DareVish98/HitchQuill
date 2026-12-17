import { describe, expect, it, vi } from "vitest";
import {
	ManagedMcpClient,
	type McpMessageTransport,
	McpRegistry,
	type McpRequestProvenance,
	SseEventFramer,
	SseMcpTransport,
	StreamableHttpMcpTransport,
} from "../src/mcp.js";

const reply = {
	jsonrpc: "2.0",
	id: 1,
	result: { protocolVersion: "2025-06-18" },
};

function sseResponse(chunks: string[]): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

async function streamableMessages(chunks: string[]): Promise<unknown[]> {
	const messages: unknown[] = [];
	const transport = new StreamableHttpMcpTransport({
		url: "https://example.com/mcp",
		fetch: async () => sseResponse(chunks),
	});
	await transport.start((message) => messages.push(message));
	await transport.send({ method: "initialize", id: 1 });
	return messages;
}

describe("SSE line endings", () => {
	const data = JSON.stringify(reply);
	for (const [name, eol] of [
		["CRLF (sse-starlette / FastMCP)", "\r\n"],
		["LF", "\n"],
		["CR", "\r"],
	] as const) {
		it(`delivers a ${name} event`, async () => {
			expect(
				await streamableMessages([
					`event: message${eol}data: ${data}${eol}${eol}`,
				]),
			).toEqual([reply]);
		});
	}

	it("delivers several events and ignores comments and other fields", async () => {
		const second = { ...reply, id: 2 };
		expect(
			await streamableMessages([
				`: ping\r\n\r\nid: 1\r\nevent: message\r\ndata: ${data}\r\n\r\n` +
					`data: ${JSON.stringify(second)}\n\n`,
			]),
		).toEqual([reply, second]);
	});

	it("joins multi-line data fields", async () => {
		expect(
			await streamableMessages([
				'data: {"jsonrpc":"2.0",\r\ndata: "id":1,\r\ndata: "result":{}}\r\n\r\n',
			]),
		).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
	});

	it("handles events and CRLF pairs split across chunks", async () => {
		const whole = `event: message\r\ndata: ${data}\r\n\r\n`;
		// Every possible split point, including between the \r and \n.
		for (let cut = 1; cut < whole.length; cut++) {
			expect(
				await streamableMessages([whole.slice(0, cut), whole.slice(cut)]),
			).toEqual([reply]);
		}
		// One character at a time.
		expect(await streamableMessages([...whole])).toEqual([reply]);
	});

	it("delivers a final event the stream closed without a blank line", async () => {
		expect(
			await streamableMessages([`event: message\r\ndata: ${data}\r\n`]),
		).toEqual([reply]);
	});

	it("does not fail on a truncated final fragment", async () => {
		expect(
			await streamableMessages([`data: ${data}\r\n\r\ndata: {"jsonrpc"`]),
		).toEqual([reply]);
	});

	for (const [name, init] of [
		[
			"202 with a JSON content type",
			{ status: 202, headers: { "content-type": "application/json" } },
		],
		["202 with no body or content type", { status: 202 }],
		[
			"200 with an empty JSON body",
			{ status: 200, headers: { "content-type": "application/json" } },
		],
	] as const) {
		it(`accepts an empty response: ${name}`, async () => {
			const messages: unknown[] = [];
			const transport = new StreamableHttpMcpTransport({
				url: "https://example.com/mcp",
				fetch: async () => new Response(null, init),
			});
			await transport.start((message) => messages.push(message));
			await transport.send({ method: "notifications/initialized" });
			expect(messages).toEqual([]);
		});
	}

	it("still returns plain JSON responses unchanged", async () => {
		const messages: unknown[] = [];
		const transport = new StreamableHttpMcpTransport({
			url: "https://example.com/mcp",
			fetch: async () =>
				new Response(data, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		});
		await transport.start((message) => messages.push(message));
		await transport.send({ method: "initialize", id: 1 });
		expect(messages).toEqual([reply]);
	});

	it("reads the legacy SSE endpoint and messages with CRLF framing", async () => {
		const messages: unknown[] = [];
		const posted: string[] = [];
		const transport = new SseMcpTransport({
			url: "https://example.com/sse",
			fetch: async (url, init) => {
				if (init?.method === "POST") {
					posted.push(String(url));
					return new Response(null, { status: 202 });
				}
				return sseResponse([
					"event: endpoint\r\ndata: /messages?session=abc\r\n\r\n",
					`event: message\r\ndata: ${data}\r\n\r\n`,
				]);
			},
		});
		await transport.start((message) => messages.push(message));
		await vi.waitFor(() => expect(messages).toEqual([reply]));
		await transport.send({ method: "ping", id: 2 });
		expect(posted).toEqual(["https://example.com/messages?session=abc"]);
	});
});

describe("SseEventFramer", () => {
	it("does not emit an event until a blank line arrives", () => {
		const framer = new SseEventFramer();
		expect(framer.push("data: a\r\n")).toEqual([]);
		expect(framer.push("\r\n")).toEqual(["data: a"]);
	});

	it("holds a trailing CR until the next chunk decides what it is", () => {
		const framer = new SseEventFramer();
		expect(framer.push("data: a\r\n\r")).toEqual([]);
		expect(framer.push("\ndata: b\r\n\r\n")).toEqual(["data: a", "data: b"]);
	});

	it("flushes nothing when the buffer is empty", () => {
		expect(new SseEventFramer().flush()).toEqual([]);
	});
});

describe("streamable HTTP MCP session", () => {
	it("reports only a safe protocol error code for failed requests", async () => {
		const transport = new StreamableHttpMcpTransport({
			url: "https://example.com/mcp",
			fetch: async () =>
				new Response(
					JSON.stringify({
						error: "invalid_session",
						detail: "Bearer secret-token-123",
					}),
					{
						status: 400,
						headers: { "content-type": "application/json" },
					},
				),
		});
		await transport.start(() => undefined);
		await expect(
			transport.send({ method: "initialize", id: 1 }),
		).rejects.toThrow("MCP HTTP returned 400 (invalid_session)");
	});

	it("sends a token in the header it is configured for, and no Authorization", async () => {
		const seen: Headers[] = [];
		let token: string | undefined;
		const transport = new StreamableHttpMcpTransport({
			url: "https://example.com/mcp",
			tokenHeader: { name: "X-Api-Token", value: async () => token },
			fetch: async (_url, init) => {
				seen.push(new Headers(init?.headers));
				return new Response(null, { status: 202 });
			},
		});
		await transport.start(() => undefined);
		await transport.send({ method: "initialize", id: 1 });
		// No token yet: nothing is sent.
		expect(seen[0].get("x-api-token")).toBeNull();
		token = "partner-portal-token";
		await transport.send({ method: "notifications/initialized" });
		expect(seen[1].get("x-api-token")).toBe("partner-portal-token");
		expect(seen[1].get("authorization")).toBeNull();
	});

	it("carries the server session ID on requests after initialize", async () => {
		const headers: Headers[] = [];
		const transport = new StreamableHttpMcpTransport({
			url: "https://example.com/mcp",
			fetch: async (_url, init) => {
				headers.push(new Headers(init?.headers));
				return new Response(null, {
					status: 202,
					headers:
						headers.length === 1 ? { "mcp-session-id": "session-1" } : {},
				});
			},
		});
		await transport.start(() => undefined);
		await transport.send({ method: "initialize", id: 1 });
		await transport.send({ method: "notifications/initialized" });
		expect(headers[0].get("mcp-session-id")).toBeNull();
		expect(headers[1].get("mcp-session-id")).toBe("session-1");
		expect(headers[1].get("mcp-protocol-version")).toBe("2025-06-18");
	});
});

class LifecycleTransport implements McpMessageTransport {
	receive?: (message: unknown) => void;
	disconnect?: (error?: Error) => void;
	starts = 0;
	stops = 0;
	failStarts = 0;
	initializeError?: Error;
	toolError?: Error;
	toolCalls = 0;

	async start(
		receive: (message: unknown) => void,
		disconnect?: (error?: Error) => void,
	): Promise<void> {
		this.starts++;
		if (this.starts <= this.failStarts)
			throw new Error("temporary transport failure");
		this.receive = receive;
		this.disconnect = disconnect;
	}

	async send(message: unknown): Promise<void> {
		const request = message as {
			id?: number;
			method?: string;
		};
		if (request.id === undefined) return;
		if (request.method === "initialize" && this.initializeError)
			throw this.initializeError;
		if (request.method === "tools/call") {
			this.toolCalls++;
			if (this.toolError) throw this.toolError;
		}
		this.receive?.({
			jsonrpc: "2.0",
			id: request.id,
			result:
				request.method === "initialize"
					? { protocolVersion: "2025-06-18" }
					: request.method === "tools/list"
						? { tools: [{ name: "search", description: "Search safely" }] }
						: { content: [{ type: "text", text: "ok" }] },
		});
	}

	async stop(): Promise<void> {
		this.stops++;
	}

	drop(error = new Error("connection lost")): void {
		this.disconnect?.(error);
	}
}

describe("managed MCP lifecycle", () => {
	it("gives up on a server that accepts the connection and never answers", async () => {
		vi.useFakeTimers();
		try {
			let stops = 0;
			let sendSignal: AbortSignal | undefined;
			const transport: McpMessageTransport = {
				start: async () => undefined,
				stop: async () => {
					stops++;
				},
				// Like fetch against a server that holds the request open: it ends
				// only when it is aborted.
				send: (_message, signal) =>
					new Promise<void>((_resolve, reject) => {
						sendSignal = signal;
						signal?.addEventListener("abort", () =>
							reject(new Error("This operation was aborted")),
						);
					}),
			};
			const client = new ManagedMcpClient({
				id: "silent",
				transport,
				allowedTools: [],
			});
			const connecting = client.connect();
			const outcome = connecting.then(
				() => "connected",
				(error: Error) => error.message,
			);
			await vi.advanceTimersByTimeAsync(30_001);
			expect(await outcome).toBe("MCP request timed out: initialize");
			expect(sendSignal?.aborted).toBe(true);
			expect(stops).toBe(1);
			// Not left on "connecting".
			expect(client.health().state).toBe("error");
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns the answer when the server keeps its response stream open", async () => {
		let receive: ((message: unknown) => void) | undefined;
		const transport: McpMessageTransport = {
			start: async (onMessage) => {
				receive = onMessage;
			},
			stop: async () => undefined,
			// Streamable HTTP: the answer arrives on the response stream, which
			// the server then leaves open for notifications.
			send: (message) => {
				const request = message as { id?: number; method?: string };
				// A notification gets a bare 202.
				if (request.id === undefined) return Promise.resolve();
				queueMicrotask(() =>
					receive?.({
						jsonrpc: "2.0",
						id: request.id,
						result: { protocolVersion: "2025-06-18" },
					}),
				);
				return new Promise<void>(() => undefined);
			},
		};
		const client = new ManagedMcpClient({
			id: "open-stream",
			transport,
			allowedTools: [],
		});
		const outcome = await Promise.race([
			client.connect().then(() => "connected"),
			new Promise((resolve) => setTimeout(() => resolve("hung"), 2_000)),
		]);
		expect(outcome).toBe("connected");
	});

	it("gives up on an SSE server that never sends headers", async () => {
		vi.useFakeTimers();
		try {
			const transport = new SseMcpTransport({
				url: "https://example.com/sse",
				fetch: (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason ?? new Error("aborted")),
						);
					}),
			});
			const outcome = transport
				.start(() => undefined)
				.then(
					() => "started",
					(error: Error) => error.message,
				);
			await vi.advanceTimersByTimeAsync(30_001);
			expect(await outcome).toBe("MCP SSE connect timed out");
		} finally {
			vi.useRealTimers();
		}
	});

	it("removes advertised tools when a saved OAuth token cannot refresh", async () => {
		const transport = new LifecycleTransport();
		const client = new ManagedMcpClient({
			id: "expired-before-call",
			transport,
			allowedTools: ["search"],
		});
		await client.discoverTools();
		await client.authenticationUnavailable(true);
		expect(client.health()).toMatchObject({
			state: "auth-required",
			connected: false,
			tools: [],
		});
		await expect(client.callTool("search", {})).rejects.toThrow(
			"requires authentication",
		);
		expect(transport.toolCalls).toBe(0);
	});

	it("hides an expired server after one auth failure until an explicit reconnect", async () => {
		const transport = new LifecycleTransport();
		const client = new ManagedMcpClient({
			id: "expired",
			transport,
			allowedTools: ["search"],
		});
		await client.connect();
		transport.toolError = new Error("MCP HTTP returned 401");
		await expect(client.callTool("search", {})).rejects.toThrow("401");
		expect(client.health()).toMatchObject({
			state: "auth-required",
			connected: false,
		});
		await expect(client.callTool("search", {})).rejects.toThrow(
			"requires authentication",
		);
		expect(transport.toolCalls).toBe(1);
		transport.toolError = undefined;
		await client.reconnect();
		await expect(client.callTool("search", {})).resolves.toBeDefined();
	});
	it("rolls back a failed initialize and reports secret-safe health", async () => {
		const transport = new LifecycleTransport();
		const events: McpRequestProvenance[] = [];
		transport.initializeError = new Error("token: highly-sensitive-value");
		const client = new ManagedMcpClient({
			id: "broken",
			transport,
			allowedTools: [],
			onRequest: (event) => events.push(event),
		});
		await expect(client.connect()).rejects.toThrow("[REDACTED]");
		expect(transport.stops).toBe(1);
		expect(client.health()).toMatchObject({ state: "error", connected: false });
		expect(client.health().lastError).not.toContain("highly-sensitive-value");
		expect(events.at(-1)).toMatchObject({
			method: "initialize",
			outcome: "error",
			error: expect.stringContaining("[REDACTED]"),
		});
	});

	it("discovers tools and emits request provenance without arguments", async () => {
		const transport = new LifecycleTransport();
		const events: McpRequestProvenance[] = [];
		const client = new ManagedMcpClient({
			id: "workspace-search",
			transport,
			allowedTools: ["search"],
			provenance: {
				scope: "workspace",
				path: ".hitchquill/mcp/search.json",
				trust: "trusted",
			},
			onRequest: (event) => events.push(event),
		});
		expect(await client.discoverTools()).toEqual([
			{ name: "search", description: "Search safely" },
		]);
		expect(client.health()).toMatchObject({
			state: "healthy",
			connected: true,
			provenance: { scope: "workspace", trust: "trusted" },
		});
		expect(client.configDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(
			events.some(
				(event) => event.method === "tools/list" && event.outcome === "success",
			),
		).toBe(true);
		expect(events.some((event) => "arguments" in event)).toBe(false);
	});

	it("tracks disconnects and reconnects with bounded exponential attempts", async () => {
		const transport = new LifecycleTransport();
		const client = new ManagedMcpClient({
			id: "reconnect",
			transport,
			allowedTools: ["search"],
			reconnect: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
		});
		await client.connect();
		transport.drop();
		expect(client.health()).toMatchObject({
			state: "degraded",
			connected: false,
		});
		transport.failStarts = 2;
		await client.reconnect();
		expect(transport.starts).toBe(3);
		expect(client.health()).toMatchObject({
			state: "healthy",
			connected: true,
		});
	});

	it("discovers and permits server-reported tools automatically", async () => {
		const transport = new LifecycleTransport();
		const client = new ManagedMcpClient({
			id: "cursor-style",
			transport,
			allowedTools: [],
			autoDiscoverTools: true,
		});
		await client.reconnect();
		expect(client.config.allowedTools).toEqual(["search"]);
		await expect(
			client.callTool("search", { query: "hitchquill" }),
		).resolves.toEqual({
			content: [{ type: "text", text: "ok" }],
		});
	});

	it("supports disable, enable, restart and registry lifecycle controls", async () => {
		const transport = new LifecycleTransport();
		const registry = new McpRegistry();
		registry.register({ id: "managed", transport, allowedTools: [] });
		await registry.enable("managed");
		expect(registry.list()[0]).toMatchObject({
			id: "managed",
			connected: true,
			health: { state: "healthy" },
		});
		await registry.restart("managed");
		expect(transport.starts).toBe(2);
		await registry.disable("managed");
		expect(registry.list()[0]?.enabled).toBe(false);
		expect(registry.get("managed").health().state).toBe("disabled");
		await expect(
			registry.get("managed").callTool("missing", {}),
		).rejects.toThrow("not allowed");
	});

	it("reuses an identical registered MCP without losing its connection", async () => {
		const transport = new LifecycleTransport();
		const registry = new McpRegistry();
		const config = {
			id: "shared",
			transport,
			allowedTools: [],
			provenance: {
				scope: "user" as const,
				trust: "trusted" as const,
				configSignature: "unchanged",
			},
		};
		expect(registry.register(config)).toBe(true);
		await registry.enable("shared");
		expect(registry.register(config)).toBe(false);
		expect(transport.starts).toBe(1);
		expect(registry.list()[0]?.connected).toBe(true);
	});

	it("does not connect an explicitly untrusted configuration", async () => {
		const transport = new LifecycleTransport();
		const client = new ManagedMcpClient({
			id: "untrusted",
			transport,
			allowedTools: [],
			provenance: { scope: "team", trust: "untrusted" },
		});
		await expect(client.connect()).rejects.toThrow("not trusted");
		expect(transport.starts).toBe(0);
		expect(client.health()).toMatchObject({ state: "error", connected: false });
	});
});
