import { describe, expect, it } from "vitest";
import { id, text } from "./check.js";
import { dispatch } from "./dispatch.js";
import { type Handlers, type HostContext, handler } from "./types.js";

const context = {} as HostContext;
const handlers: Handlers = {
	"chat.get": handler(
		(input) => ({ sessionId: id(input.sessionId, "sessionId") }),
		({ sessionId }) => ({ got: sessionId }),
	),
	"chat.send": handler(
		(input) => ({ prompt: text(input.prompt, "prompt") }),
		({ prompt }) => ({ prompt }),
	),
};

describe("dispatch", () => {
	it("runs an allowed request with its checked fields only", async () => {
		expect(
			await dispatch(
				handlers,
				{ kind: "chat.get", sessionId: "s-1", extra: 1 },
				context,
			),
		).toEqual({ got: "s-1" });
	});

	it("refuses unknown requests and bad fields", async () => {
		await expect(
			dispatch(handlers, { kind: "shell.run" }, context),
		).rejects.toThrow("not allowed");
		await expect(
			dispatch(handlers, { kind: "toString" }, context),
		).rejects.toThrow("not allowed");
		await expect(dispatch(handlers, null, context)).rejects.toThrow(
			"Not a request",
		);
		await expect(
			dispatch(handlers, { kind: "chat.get", sessionId: "../../x" }, context),
		).rejects.toThrow("not a valid id");
		await expect(
			dispatch(handlers, { kind: "chat.send", prompt: "  " }, context),
		).rejects.toThrow("empty");
	});
});
