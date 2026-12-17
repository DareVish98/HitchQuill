import { describe, expect, it } from "vitest";
import { ROLLING_SUMMARY_INSTRUCTION } from "../src/provider.js";
import { environmentSection } from "../src/session-store.js";

describe("rolling summary keeps where things run", () => {
	it("asks for an Environment section that is never shortened", () => {
		expect(ROLLING_SUMMARY_INSTRUCTION).toContain("Environment:");
		expect(ROLLING_SUMMARY_INSTRUCTION).toContain("never shorten or drop");
	});
});

describe("environmentSection", () => {
	it("takes a plain-text section up to the next heading", () => {
		const text = [
			"Goal:",
			"- Ship the page context.",
			"Environment:",
			"- NOVA runs on this Mac (make run-nova).",
			"- Beacon is in staging as the CI preview.",
			"Requests:",
			"- Rerun the batch.",
		].join("\n");
		const section = environmentSection(text);
		expect(section).toContain("NOVA runs on this Mac");
		expect(section).toContain("Beacon is in staging");
		expect(section).not.toContain("Rerun the batch");
		expect(section).not.toContain("Ship the page context");
	});

	it("takes a markdown bullet-heading section with indented items", () => {
		const text = [
			"- **Goal:**",
			"  - Ship it.",
			"- **Environment:**",
			"  - NOVA is local.",
			"  - Anchor version is pinned.",
			"- **Requests:**",
			"  - Rerun.",
		].join("\n");
		const section = environmentSection(text);
		expect(section).toContain("NOVA is local");
		expect(section).toContain("Anchor version is pinned");
		expect(section).not.toContain("Rerun");
	});

	it("is empty without an Environment heading, and ignores a bullet that merely says environment", () => {
		expect(environmentSection("Goal:\n- Do it.")).toBe("");
		expect(environmentSection("Goal:\n- environment variables are set")).toBe(
			"",
		);
	});

	it("is bounded", () => {
		const text = `Environment:\n${"- a fact\n".repeat(1000)}`;
		expect(environmentSection(text).length).toBeLessThanOrEqual(1_500);
	});
});
