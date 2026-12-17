import { describe, expect, it } from "vitest";
import { dashboardRequestedUser } from "./app.js";

describe("whose usage the dashboard answers with", () => {
	it("is the signed-in person's own when asked for self, whatever their role", () => {
		expect(dashboardRequestedUser("me", { self: "1" })).toBe("me");
		// naming someone else does not override self
		expect(dashboardRequestedUser("me", { self: "1", userId: "other" })).toBe(
			"me",
		);
	});

	it("is whoever the request names otherwise, and nobody (the handler then picks) when it names none", () => {
		expect(dashboardRequestedUser("me", { userId: "other" })).toBe("other");
		expect(dashboardRequestedUser("me", {})).toBeUndefined();
		expect(dashboardRequestedUser("me", { self: "0" })).toBeUndefined();
	});
});
