import { describe, expect, it } from "vitest";
import { ManagedMcpClient, StreamableHttpMcpTransport } from "../src/mcp.js";

// A gateway that takes the token only in X-Api-Token and says 401 to anything else.
function gateway(good: string) {
	return async (_url: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		if (headers.get("x-api-token") !== good)
			return new Response('{"message":"Unauthorized"}', {
				status: 401,
				headers: { "content-type": "application/json" },
			});
		const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
		return new Response(
			`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } })}\n\n`,
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	};
}

function connector(good: string, token: { value?: string }) {
	return new ManagedMcpClient({
		id: "aria",
		transport: new StreamableHttpMcpTransport({
			url: "https://example.com/mcp/aria",
			tokenHeader: { name: "X-Api-Token", value: async () => token.value },
			fetch: gateway(good) as typeof fetch,
		}),
		allowedTools: [],
		autoDiscoverTools: false,
		reconnect: { maxAttempts: 1 },
	});
}

describe("a refused credential", () => {
	it("says what was sent, as a header, a length and a fingerprint, never the value", async () => {
		const token = { value: "the-wrong-value-0123456789" };
		const client = connector("the-right-value", token);
		await expect(client.reconnect()).rejects.toThrow(
			/returned 401 \[sent: X-Api-Token, 26 chars, #[0-9a-f]{8}\]/,
		);
		expect(client.health().lastError).not.toContain("the-wrong-value");
		expect(client.health().state).toBe("auth-required");
	});

	it("is forgotten when the failure is cleared, and the next attempt can succeed", async () => {
		const token: { value?: string } = { value: "wrong" };
		const client = connector("right", token);
		await expect(client.reconnect()).rejects.toThrow();
		expect(client.health().state).toBe("auth-required");
		client.clearFailure();
		expect(client.health()).toMatchObject({ state: "disconnected" });
		expect(client.health().lastError).toBeUndefined();
		token.value = "right";
		await client.reconnect();
		expect(client.health().state).toBe("healthy");
	});

	it("does not touch a healthy or a disabled server", async () => {
		const token = { value: "right" };
		const client = connector("right", token);
		await client.reconnect();
		client.clearFailure();
		expect(client.health().state).toBe("healthy");
		await client.disable();
		client.clearFailure();
		expect(client.health().state).toBe("disabled");
	});
});
