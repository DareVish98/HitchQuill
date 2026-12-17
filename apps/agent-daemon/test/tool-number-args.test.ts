import { describe, expect, it } from "vitest";
import { buildExtendedToolRequest } from "../src/provider.js";

describe("tool arguments a provider sends as text", () => {
	it("keeps click coordinates written as strings", () => {
		// What Claude through Bedrock sent: every click then failed as
		// "x and y must be inside the screenshot".
		expect(
			buildExtendedToolRequest("browser", "a", {
				action: "click",
				x: "1300",
				y: "757",
			}),
		).toMatchObject({ tool: "browser", action: "click", x: 1300, y: 757 });
		expect(
			buildExtendedToolRequest("browser", "b", {
				action: "scroll",
				x: 700,
				y: "400.5",
				deltaY: "-300",
			}),
		).toMatchObject({ x: 700, y: 400.5, deltaY: -300 });
	});

	it("still drops what is not a number", () => {
		const request = buildExtendedToolRequest("browser", "c", {
			action: "click",
			x: "left",
			y: "",
		});
		expect(request).not.toHaveProperty("x");
		expect(request).not.toHaveProperty("y");
	});
});
