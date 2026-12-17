import { describe, expect, it } from "vitest";
import {
	collapseRepeats,
	shapeCommandOutput,
} from "../src/tool-output-shape.js";

const ESC = String.fromCharCode(27);

describe("shapeCommandOutput", () => {
	it("leaves a small output exactly as it is", () => {
		const small = `${ESC}[31mred${ESC}[0m\nsame\nsame\nsame\nsame\n`;
		expect(shapeCommandOutput(small)).toEqual({
			text: small,
			collapsed: 0,
			changed: false,
		});
	});

	it("removes colour codes and keeps only the last state of a progress bar", () => {
		const filler = "x".repeat(2_000);
		const out = shapeCommandOutput(
			`${ESC}[32mok${ESC}[0m\n10%\r50%\r100% done\n${filler}`,
		).text;
		expect(out).toContain("ok\n100% done\n");
		expect(out).not.toContain(ESC);
		expect(out).not.toContain("10%");
	});

	it("collapses long runs of the same line and says how many", () => {
		const noisy = `start\n${"retrying connection\n".repeat(500)}end\n`;
		const shaped = shapeCommandOutput(noisy);
		expect(shaped.collapsed).toBe(499);
		expect(shaped.text).toContain(
			"retrying connection\n[line repeated 499 more times]\nend",
		);
		expect(shaped.text).toMatch(/Tidied: 499 repeated lines collapsed/);
		expect(shaped.text.length).toBeLessThan(noisy.length / 10);
	});

	it("squeezes blank-line runs to two", () => {
		const out = shapeCommandOutput(
			`a\n${"\n".repeat(30)}b\n${"y".repeat(2_000)}`,
		).text;
		expect(out.startsWith("a\n\n\nb\n")).toBe(true);
	});

	it("never drops distinct lines", () => {
		const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`);
		const shaped = shapeCommandOutput(lines.join("\n"));
		expect(shaped.text.split("\n")).toEqual(lines);
		expect(shaped.changed).toBe(false);
	});
});

describe("collapseRepeats", () => {
	it("keeps two repeats, collapses three or more, and ignores blank lines", () => {
		expect(
			collapseRepeats(["a", "a", "b", "b", "b", "b", "", "", "", "c"]),
		).toEqual({
			lines: ["a", "a", "b", "[line repeated 3 more times]", "", "", "", "c"],
			collapsed: 3,
		});
	});
});
