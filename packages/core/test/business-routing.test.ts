import { describe, expect, it } from "vitest";
import { classifyBusinessTask } from "../src/auto-model-routing.js";

describe("business task classification", () => {
	const cases: Array<[string, string | undefined]> = [
		["Build a QBR deck for our retail client", "presentation"],
		["Turn this into five slides for Monday", "presentation"],
		["Make a dashboard of weekly spend by channel", "dashboard"],
		["Write an XLOOKUP to match these two sheets", "spreadsheet"],
		["Why did CPA go up on the spring campaign?", "campaign-review"],
		["Write a python script that renames these files", "script"],
		["Draft a 90-day go-to-market plan", "plan"],
		["Summarise this report in five bullets", "document"],
		["What does attribution window mean?", "quick-answer"],
		[
			"Hello there, can you help me with something that needs a long explanation of the whole situation because it is complicated and I have many details to share with you about my team and what we are trying to do this quarter across regions and products and budgets and so on and on and on, thanks a lot for your time and patience with this long message that keeps going",
			undefined,
		],
	];
	it.each(cases)("%s", (prompt, expected) => {
		expect(classifyBusinessTask({ prompt })).toBe(expected);
	});

	it("takes the first match, so a deck about a campaign is a presentation", () => {
		expect(
			classifyBusinessTask({ prompt: "Campaign results deck for the client" }),
		).toBe("presentation");
	});

	it("uses attached file types when the words are vague", () => {
		expect(
			classifyBusinessTask({
				prompt: "Take a look at this and tell me what you think",
				paths: ["/Users/x/Q3 numbers.xlsx"],
			}),
		).toBe("spreadsheet");
		expect(
			classifyBusinessTask({ prompt: "Fix it", paths: ["/tmp/readme.pdf"] }),
		).toBe("document");
	});
});
