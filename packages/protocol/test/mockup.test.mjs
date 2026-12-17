import assert from "node:assert/strict";
import test from "node:test";
import { MOCKUP_MAX_CHARS, ToolRequest } from "../src/index.ts";

test("show_mockup is a tool request with bounded html", () => {
	const request = ToolRequest.parse({
		id: "m1",
		tool: "showMockup",
		title: "  Login  ",
		html: "<div>hi</div>",
	});
	assert.equal(request.tool, "showMockup");
	assert.equal(request.title, "Login");
	assert.throws(() =>
		ToolRequest.parse({ id: "m2", tool: "showMockup", html: "" }),
	);
	assert.throws(() =>
		ToolRequest.parse({
			id: "m3",
			tool: "showMockup",
			html: "x".repeat(MOCKUP_MAX_CHARS + 1),
		}),
	);
});
