/**
 * What the page may ask the main process for. The page is a plain web page
 * with no Node access; every request it sends passes through `checkRequest`,
 * which names the allowed calls and the shape of each one's input. Anything
 * else is refused before it reaches the daemon.
 */

export type BridgeRequest =
	| { kind: "chats" }
	| { kind: "chat"; sessionId: string }
	| { kind: "newChat"; title?: string }
	| { kind: "send"; sessionId: string; prompt: string }
	| { kind: "stop"; sessionId: string; runId: string }
	| {
			kind: "decide";
			sessionId: string;
			runId: string;
			requestId: string;
			decision: "approve" | "deny";
	  }
	| { kind: "folder" };

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_PROMPT = 200_000;

function id(value: unknown, name: string): string {
	if (typeof value !== "string" || !ID.test(value))
		throw new Error(`${name} is not a valid id`);
	return value;
}

export function checkRequest(input: unknown): BridgeRequest {
	if (!input || typeof input !== "object") throw new Error("Not a request");
	const request = input as Record<string, unknown>;
	switch (request.kind) {
		case "chats":
		case "folder":
			return { kind: request.kind };
		case "chat":
			return { kind: "chat", sessionId: id(request.sessionId, "sessionId") };
		case "newChat": {
			const title = request.title;
			if (
				title !== undefined &&
				(typeof title !== "string" || title.length > 200)
			)
				throw new Error("title is not valid");
			return title ? { kind: "newChat", title } : { kind: "newChat" };
		}
		case "send": {
			const prompt = request.prompt;
			if (typeof prompt !== "string" || !prompt.trim())
				throw new Error("Write a message first");
			if (prompt.length > MAX_PROMPT)
				throw new Error("The message is too long");
			return {
				kind: "send",
				sessionId: id(request.sessionId, "sessionId"),
				prompt,
			};
		}
		case "stop":
			return {
				kind: "stop",
				sessionId: id(request.sessionId, "sessionId"),
				runId: id(request.runId, "runId"),
			};
		case "decide": {
			const decision = request.decision;
			if (decision !== "approve" && decision !== "deny")
				throw new Error("decision is not valid");
			return {
				kind: "decide",
				sessionId: id(request.sessionId, "sessionId"),
				runId: id(request.runId, "runId"),
				requestId: id(request.requestId, "requestId"),
				decision,
			};
		}
		default:
			throw new Error("That request is not allowed");
	}
}
