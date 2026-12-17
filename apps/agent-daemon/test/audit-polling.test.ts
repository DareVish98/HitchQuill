import { describe, expect, it } from "vitest";
import { isPollingRead } from "../src/server.js";

describe("audit of repeated reads", () => {
	it("leaves out the lists and status checks screens repeat, and keeps real actions", () => {
		for (const method of [
			"session/list",
			"session/list-summaries",
			"approval/list",
			"process/chatList",
			"terminal/list",
			"subagent/list",
			"custom-agent/list",
			"subagent/definitions",
			"session/activity",
			"daemon/health",
			"mcp/list",
		])
			expect(isPollingRead(method), method).toBe(true);
		for (const method of [
			"session/prompt",
			"artifact/publish",
			"harness/select",
			"shutdown",
			"session/get",
		])
			expect(isPollingRead(method), method).toBe(false);
	});
});
