import { describe, expect, it } from "vitest";
import {
	crewFloors,
	crewState,
	crewSteps,
	fitTitle,
	hoverCard,
	siteLine,
	stackFloors,
	withoutOrchestrations,
} from "./floors.js";

const PROMPT =
	"Carry out this plan: ## Context A long plan with many words in it that must never show.";

const crew = (id, state, steps = [], status = "Running") => ({
	id,
	kind: "crew",
	name: `Build ${id}`,
	label: "Orchestration",
	status,
	state,
	job: PROMPT,
	children: steps.map((s, i) => ({
		id: `${id}-${i}`,
		title: "A step",
		state: s,
	})),
});

describe("orchestrations as floors", () => {
	it("takes orchestrations off the map and packs the plots left", () => {
		const out = withoutOrchestrations([
			{ id: "a", kind: "folder", plot: 0 },
			crew("x", "Working"),
			{ id: "b", kind: "schedule", plot: 3 },
			{ id: "c", kind: "folder", plot: 1 },
		]);
		expect(out.map((site) => [site.id, site.plot])).toEqual([
			["a", 0],
			["c", 1],
			["b", 2],
		]);
	});

	it("gives running and waiting orchestrations the first floors", () => {
		const floors = crewFloors([
			crew("done", "Complete"),
			{ id: "f", kind: "folder" },
			crew("run", "Working"),
			crew("wait", "Waiting"),
		]);
		expect(floors.map((site) => site.id)).toEqual(["wait", "run", "done"]);
		expect(
			crewFloors(Array.from({ length: 9 }, (_, i) => crew(`${i}`, "Idle"))),
		).toHaveLength(6);
	});

	it("names state and step progress", () => {
		const site = crew("x", "Working", ["Complete", "Complete", "Working"]);
		expect(crewState(site)).toBe("Running");
		expect(crewState(crew("y", "Idle", [], "Ready"))).toBe("Idle");
		expect(crewState(crew("z", "Waiting", [], "Needs you"))).toBe("Needs you");
		expect(crewSteps(site)).toBe("2 of 3 steps");
		expect(crewSteps(crew("n", "Idle"))).toBe("No steps yet");
	});

	it("never shows an orchestration's prompt in a hover card", () => {
		const card = hoverCard(crew("x", "Working", ["Complete", "Working"]));
		expect(card).not.toContain("Carry out");
		expect(card).toContain("Running");
		expect(card).toContain("1 of 2 steps");
		expect(siteLine(crew("x", "Idle"))).not.toContain("Carry out");
		expect(siteLine({ kind: "schedule", job: "Every day" })).toBe("Every day");
	});

	it("escapes names in the hover card", () => {
		expect(hoverCard({ name: "<b>x</b>", state: "Idle" })).not.toContain("<b>");
	});

	it("cuts long titles with an ellipsis", () => {
		expect(fitTitle("a".repeat(60), 10)).toBe(`${"a".repeat(9)}…`);
		expect(fitTitle("short")).toBe("short");
	});

	it("stacks a floor per orchestration on the cutaway", () => {
		const inner = '<svg class="insideArt" viewBox="0 0 780 436"><rect/></svg>';
		expect(stackFloors(inner, 3, [])).toBe(inner);
		const out = stackFloors(inner, 3, [
			crew("x", "Working"),
			crew("y", "Idle"),
		]);
		expect(out.match(/data-crew="/g)).toHaveLength(2);
		expect(out).toContain('class="hq-lower"');
		expect(out).toContain("<rect/>");
		expect(out).not.toContain("Carry out");
	});
});
