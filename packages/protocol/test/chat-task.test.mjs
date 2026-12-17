import assert from "node:assert/strict";
import test from "node:test";
import { ToolRequest } from "../src/index.ts";

test("ChatTask accepts bounded create and status requests", () => {
	assert.deepEqual(
		ToolRequest.parse({
			id: "call-1",
			tool: "chatTask",
			action: "create",
			title: "API changes",
			prompt: "Implement profile endpoints and run tests.",
		}),
		{
			id: "call-1",
			tool: "chatTask",
			action: "create",
			title: "API changes",
			prompt: "Implement profile endpoints and run tests.",
		},
	);
	assert.equal(
		ToolRequest.parse({ id: "call-2", tool: "chatTask", action: "status" })
			.action,
		"status",
	);
	assert.throws(() =>
		ToolRequest.parse({
			id: "call-3",
			tool: "chatTask",
			action: "create",
			prompt: "x".repeat(20_001),
		}),
	);
});
