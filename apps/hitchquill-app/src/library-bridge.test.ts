import { describe, expect, it } from "vitest";

import { LIBRARY_TABS, normalTab } from "../page/src/screens/library/tabs.js";

describe("Library section ids", () => {
	it("finds every section, camelCase ones too, whatever the case", () => {
		for (const tab of LIBRARY_TABS) {
			expect(normalTab(tab)).toBe(tab);
			expect(normalTab(tab.toLowerCase())).toBe(tab);
		}
		expect(normalTab(" OrchestrationSettings ")).toBe("orchestrationSettings");
		expect(normalTab("mcp")).toBe("connectors");
		expect(normalTab("nope")).toBeUndefined();
	});

	it("has Slack, right after Notifications", () => {
		const at = LIBRARY_TABS.indexOf("notifications");
		expect(LIBRARY_TABS[at + 1]).toBe("slack");
		expect(normalTab("Slack")).toBe("slack");
	});
});
