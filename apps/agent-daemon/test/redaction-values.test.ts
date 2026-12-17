import { redactSecrets } from "@hitchquill/core";
import { describe, expect, it } from "vitest";
import { loadRedactionValues } from "../src/index.js";

describe("hiding a cloud task's secret values from what goes to the model", () => {
	it("masks each listed value wherever it turns up, including text with regex characters", () => {
		const patterns: Array<string | RegExp> = [];
		// Built in pieces so no line looks like a real token to the repository's
		// secret scan (it flags a "dapi" followed by 20 characters).
		const fakeToken = ["dap", "i", "0".repeat(22)].join("");
		loadRedactionValues("values.json", patterns, () =>
			JSON.stringify(["xoxb-1234-abcd", "pa$$w.rd(1)+x", fakeToken]),
		);
		const text = `curl -H 'Authorization: Bearer xoxb-1234-abcd' and pa$$w.rd(1)+x then ${fakeToken}`;
		const masked = redactSecrets(text, patterns);
		expect(masked).not.toContain("xoxb-1234-abcd");
		expect(masked).not.toContain("pa$$w.rd(1)+x");
		expect(masked).toContain("[REDACTED]");
		// A look-alike that is not the value is left alone.
		expect(redactSecrets("pa$$wXrd(1)+x", patterns)).toBe("pa$$wXrd(1)+x");
	});

	it("follows the file in place, so a renewed token is hidden too", () => {
		const patterns: Array<string | RegExp> = [];
		let file = JSON.stringify(["old-token-value"]);
		loadRedactionValues("v.json", patterns, () => file);
		const held = patterns;
		expect(redactSecrets("old-token-value new-token-value", held)).toBe(
			"[REDACTED] new-token-value",
		);
		file = JSON.stringify(["old-token-value", "new-token-value"]);
		loadRedactionValues("v.json", patterns, () => file);
		expect(held).toBe(patterns);
		expect(redactSecrets("old-token-value new-token-value", held)).toBe(
			"[REDACTED] [REDACTED]",
		);
	});

	it("skips values too short to mean anything, keeps the last list when the file is damaged", () => {
		const patterns: Array<string | RegExp> = [];
		loadRedactionValues("v.json", patterns, () =>
			JSON.stringify(["a", "12", "good-secret-1"]),
		);
		expect(patterns).toHaveLength(1);
		loadRedactionValues("v.json", patterns, () => "{not json");
		expect(patterns).toHaveLength(1);
		loadRedactionValues("v.json", patterns, () => {
			throw new Error("gone");
		});
		expect(patterns).toHaveLength(1);
		loadRedactionValues("v.json", patterns, () =>
			JSON.stringify({ not: "a list" }),
		);
		expect(patterns).toHaveLength(1);
	});
});
