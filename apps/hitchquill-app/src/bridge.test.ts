import { describe, expect, it } from "vitest";
import { checkRequest } from "./bridge.js";

describe("checkRequest", () => {
	it("passes the allowed requests through", () => {
		expect(checkRequest({ kind: "chats" })).toEqual({ kind: "chats" });
		expect(
			checkRequest({ kind: "send", sessionId: "s-1", prompt: "hi", extra: 1 }),
		).toEqual({ kind: "send", sessionId: "s-1", prompt: "hi" });
		expect(
			checkRequest({
				kind: "decide",
				sessionId: "s",
				runId: "r",
				requestId: "q",
				decision: "deny",
			}),
		).toMatchObject({ decision: "deny" });
	});

	it("refuses anything else", () => {
		expect(() => checkRequest({ kind: "shell", command: "ls" })).toThrow(
			"not allowed",
		);
		expect(() => checkRequest(null)).toThrow();
		expect(() =>
			checkRequest({ kind: "chat", sessionId: "../../etc/passwd" }),
		).toThrow("not a valid id");
		expect(() =>
			checkRequest({ kind: "send", sessionId: "s", prompt: " " }),
		).toThrow("Write a message first");
		expect(() =>
			checkRequest({
				kind: "decide",
				sessionId: "s",
				runId: "r",
				requestId: "q",
				decision: "always",
			}),
		).toThrow("decision");
	});
});
