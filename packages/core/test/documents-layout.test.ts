import { describe, expect, it } from "vitest";
import {
	contentRuns,
	IDENTITY,
	multiply,
} from "../src/documents/pdf-content.js";
import type { Font } from "../src/documents/pdf-fonts.js";
import {
	assembleParagraphs,
	buildLines,
	estimateAdvance,
	layoutText,
	type TextLine,
	type TextRun,
} from "../src/documents/pdf-layout.js";

const run = (
	text: string,
	x: number,
	y: number,
	width: number,
	size = 10,
): TextRun => ({
	text,
	x,
	y,
	width,
	size,
});

/** A line as buildLines would give it, for testing paragraph joining. */
const line = (
	text: string,
	y: number,
	x = 72,
	width = 400,
	size = 10,
): TextLine => ({
	text,
	x,
	xEnd: x + width,
	y,
	size,
});

describe("rebuilding lines from positioned text", () => {
	it("puts words on one baseline into one line, in x order, spaced by their gaps", () => {
		const lines = buildLines([
			run("world", 130, 700, 25),
			run("Hello", 100, 700, 25),
			run("again", 160, 700, 25),
		]);
		expect(lines.map((l) => l.text)).toEqual(["Hello world again"]);
	});

	it("does not split a word that was written a letter at a time", () => {
		const lines = buildLines([
			run("g", 100, 700, 5),
			run("oals", 105.2, 700, 20),
			run("m", 140, 700, 8),
			run("entor", 148, 700, 25),
		]);
		expect(lines[0]?.text).toBe("goals mentor");
	});

	it("treats a large gap as a table cell or column boundary", () => {
		const lines = buildLines([
			run("Name", 72, 700, 25),
			run("Amount", 300, 700, 30),
		]);
		expect(lines[0]?.text).toBe("Name\tAmount");
	});

	it("reads top to bottom, and keeps a slightly raised run on its line", () => {
		const lines = buildLines([
			run("second", 72, 680, 30),
			run("first", 72, 700, 25),
			run("2", 98, 703.5, 5, 6), // a superscript
		]);
		expect(lines.map((l) => l.text)).toEqual(["first2", "second"]);
	});

	it("reads text printed twice in the same place once", () => {
		const lines = buildLines([
			run("Bold", 100, 700, 20),
			run("Bold", 100.2, 700, 20),
		]);
		expect(lines[0]?.text).toBe("Bold");
	});

	it("ignores runs that are only spaces or have no position", () => {
		const lines = buildLines([
			run("  ", 100, 700, 5),
			run("x", Number.NaN, 700, 5),
			run("kept", 100, 690, 20),
		]);
		expect(lines.map((l) => l.text)).toEqual(["kept"]);
	});
});

describe("joining lines into paragraphs", () => {
	it("joins lines at ordinary leading and leaves a blank line between paragraphs", () => {
		const text = assembleParagraphs([
			line(
				"The quick brown fox jumps over the lazy dog and keeps running",
				700,
			),
			line("until it reaches the far side of the field.", 688, 72, 300),
			line("A new paragraph starts here after a gap.", 650, 72, 300),
		]);
		expect(text).toBe(
			"The quick brown fox jumps over the lazy dog and keeps running until it reaches the far side of the field.\n\nA new paragraph starts here after a gap.",
		);
	});

	it("keeps list items, table rows and headings on their own lines", () => {
		const text = assembleParagraphs([
			line("Instructions:", 700, 72, 80, 14),
			line(
				"• first item that is long enough to run to the margin of the page",
				680,
			),
			line("• second item", 668, 72, 100),
			line("Name\tAmount", 650),
			line("Total\t12", 638),
		]);
		// The table rows are 18 below the list: more than ordinary leading.
		expect(text).toBe(
			[
				"Instructions:",
				"• first item that is long enough to run to the margin of the page",
				"• second item",
				"",
				"Name\tAmount",
				"Total\t12",
			].join("\n"),
		);
	});

	it("joins the wrapped lines of a list item despite their hanging indent", () => {
		const text = assembleParagraphs([
			line(
				"• You will fill out the form and email it to your mentor by Wednesday of",
				700,
				72,
				400,
			),
			line("Week 10 (or Wednesday of Week 23).", 688, 90, 220),
			line("• Name the email subject", 676, 72, 140),
		]);
		expect(text).toBe(
			"• You will fill out the form and email it to your mentor by Wednesday of Week 10 (or Wednesday of Week 23).\n• Name the email subject",
		);
	});

	it("closes up a hyphenated word at a line end, and ends a paragraph at a short sentence", () => {
		const text = assembleParagraphs([
			line(
				"This sentence is long enough that it wraps near the right mar-",
				700,
			),
			line("gin and then it ends.", 688, 72, 120),
			line("Next sentence follows.", 676, 72, 120),
		]);
		expect(text).toBe(
			"This sentence is long enough that it wraps near the right margin and then it ends.\nNext sentence follows.",
		);
	});

	it("does not join lines of different sizes, and returns nothing for no lines", () => {
		expect(
			assembleParagraphs([
				line("Title", 700, 72, 60, 20),
				line("Body text here that is long enough", 676, 72, 300, 10),
			]),
		).toBe("Title\nBody text here that is long enough");
		expect(assembleParagraphs([])).toBe("");
		expect(layoutText([])).toBe("");
	});

	it("goes straight from runs to paragraphs", () => {
		expect(
			layoutText([
				run("One", 72, 700, 15),
				run("two", 92, 700, 15),
				run("three", 72, 688, 25),
			]),
		).toBe("One two three");
	});
});

describe("estimating a width when a font gives none", () => {
	it("is narrow for i and l, wide for m and W, and a space for a space", () => {
		expect(estimateAdvance("i")).toBeLessThan(estimateAdvance("n"));
		expect(estimateAdvance("m")).toBeGreaterThan(estimateAdvance("n"));
		expect(estimateAdvance(" ")).toBe(278);
	});
});

/* ---------- the content stream interpreter ---------- */

/** A font whose every character is `advance` thousandths wide. */
const font = (advance: number): Font => ({
	codeBytes: 1,
	readable: true,
	width: () => advance,
});

const runsOf = (content: string, f: Font = font(500)) =>
	contentRuns(content, { fontFor: () => f }).runs;

describe("text positioning", () => {
	it("places a string at the text position, with a width from the advances", () => {
		const [first] = runsOf("BT /F1 10 Tf 100 700 Td (AB) Tj ET");
		expect(first).toMatchObject({
			text: "AB",
			x: 100,
			y: 700,
			width: 10,
			size: 10,
		});
	});

	it("continues after a string, and moves the line with Td, TD and T*", () => {
		const runs = runsOf(
			"BT /F1 10 Tf 12 TL 100 700 Td (A) Tj (B) Tj 0 -20 TD (C) Tj T* (D) Tj ET",
		);
		expect(runs.map((r) => [r.text, r.x, r.y])).toEqual([
			["A", 100, 700],
			["B", 105, 700],
			["C", 100, 680], // TD moves down 20 and sets the leading to 20
			["D", 100, 660], // T* moves down by that leading
		]);
	});

	it("applies character spacing, word spacing, horizontal scale and rise", () => {
		const runs = runsOf("BT /F1 10 Tf 2 Tc 100 700 Td (AB) Tj ET");
		expect(runs[0]?.width).toBe(14); // (5 + 2) * 2
		const spaced = runsOf("BT /F1 10 Tf 6 Tw 100 700 Td (A B) Tj ET");
		expect(spaced[0]?.width).toBe(21); // three glyphs of 5, plus 6 for the space
		const narrow = runsOf("BT /F1 10 Tf 50 Tz 100 700 Td (AB) Tj ET");
		expect(narrow[0]?.width).toBe(5);
		const raised = runsOf("BT /F1 10 Tf 4 Ts 100 700 Td (A) Tj ET");
		expect(raised[0]?.y).toBe(704);
	});

	it("uses Tm, and puts kerning in a TJ array on the line", () => {
		const runs = runsOf(
			"BT /F1 1 Tf 12 0 0 12 50 600 Tm [(A) -1000 (B)] TJ ET",
		);
		expect(runs.map((r) => [r.text, r.x, r.size])).toEqual([
			["A", 50 + 0, 12],
			["B", 50 + 12 * (0.5 + 1), 12],
		]);
	});

	it("scales and moves with cm, and restores with q and Q", () => {
		const runs = runsOf(
			"q 2 0 0 2 10 20 cm BT /F1 10 Tf 5 5 Td (A) Tj ET Q BT /F1 10 Tf 5 5 Td (B) Tj ET",
		);
		expect(runs[0]).toMatchObject({ text: "A", x: 20, y: 30, size: 20 });
		expect(runs[1]).toMatchObject({ text: "B", x: 5, y: 5, size: 10 });
	});

	it("moves down for ' and \"", () => {
		const runs = runsOf(
			"BT /F1 10 Tf 12 TL 100 700 Td (A) Tj (B) ' 2 1 (C) \" ET",
		);
		expect(runs.map((r) => [r.text, r.y])).toEqual([
			["A", 700],
			["B", 688],
			["C", 676],
		]);
	});

	it("draws a form XObject with Do, in its own matrix", () => {
		const runs = contentRuns("q 1 0 0 1 0 100 cm /Fm Do Q", {
			fontFor: () => font(500),
			form: (name) =>
				name === "Fm"
					? {
							content: "BT /F1 10 Tf 5 5 Td (inside) Tj ET",
							matrix: [1, 0, 0, 1, 10, 0],
							context: { fontFor: () => font(500) },
						}
					: undefined,
		}).runs;
		expect(runs[0]).toMatchObject({ text: "inside", x: 15, y: 105 });
	});

	it("multiplies matrices in PDF order", () => {
		expect(multiply([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 5, 5])).toEqual([
			2, 0, 0, 2, 5, 5,
		]);
		expect(multiply([1, 0, 0, 1, 5, 5], [2, 0, 0, 2, 0, 0])).toEqual([
			2, 0, 0, 2, 10, 10,
		]);
		expect(multiply(IDENTITY, IDENTITY)).toEqual(IDENTITY);
	});
});
