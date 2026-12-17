import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	besideMascot,
	EYES,
	MASCOT_WIDTH,
	type Mood,
	mascotRows,
	moodFor,
} from "./mascot.js";
import { displayWidth, palette, stripAnsi } from "./text.js";

const moods = Object.keys(EYES) as Mood[];
const pack = new URL(
	"../../../hitchquill-code/branding/source/hq/cli/moods/",
	import.meta.url,
);

describe("the HQ mascot", () => {
	it("draws every mood exactly as the brand pack's text art", () => {
		for (const mood of moods) {
			const art = readFileSync(new URL(`HQ-cli-${mood}.txt`, pack), "utf8")
				.split("\n")
				.filter(Boolean);
			const rows = mascotRows(mood, palette(false)).map((row) => row.trimEnd());
			expect(rows).toEqual(art);
		}
	});

	it("colors only the eyes, in #FF3915 where the terminal has true color", () => {
		const rows = mascotRows("ready", palette(true, true));
		expect(rows[0]).not.toContain("\u001b[");
		expect(rows[2]).not.toContain("\u001b[");
		expect(rows[1]).toContain("\u001b[38;2;255;57;21m▌▐\u001b[39m");
		expect(mascotRows("ready", palette(true, false))[1]).toContain(
			"\u001b[38;5;202m",
		);
	});

	it("is the same width in every row and mood", () => {
		for (const mood of moods)
			for (const row of mascotRows(mood, palette(true, true)))
				expect(displayWidth(stripAnsi(row))).toBe(MASCOT_WIDTH);
	});

	it("puts text beside the rows it is given", () => {
		const rows = besideMascot("happy", palette(false), ["", "Done in 3s"]);
		expect(rows[0]).toBe(mascotRows("happy", palette(false))[0]);
		expect(rows[1]).toMatch(/\^\^▐█ {3}Done in 3s$/);
		expect(rows).toHaveLength(3);
	});

	it("picks the mood from what the chat is doing", () => {
		expect(moodFor({ verb: "Thinking" })).toBe("thinking");
		expect(moodFor({ verb: "Writing" })).toBe("working");
		expect(moodFor({ verb: "Running" })).toBe("working");
		expect(moodFor({ verb: "Running", waiting: true })).toBe("alert");
		expect(moodFor({ verb: "Thinking", interrupting: true })).toBe("alert");
	});
});
