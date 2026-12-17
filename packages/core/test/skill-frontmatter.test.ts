import { describe, expect, it } from "vitest";
import { frontmatter } from "../src/customization.js";

const doc = (body: string) => `---\n${body}\n---\n# Skill\n`;

describe("skill frontmatter", () => {
	it("reads a single-line value, quoted or not", () => {
		expect(
			frontmatter(doc("name: friendly\ndescription: 'Soft and round'")),
		).toEqual({ name: "friendly", description: "Soft and round" });
	});

	it("reads a folded block scalar instead of showing its marker", () => {
		const values = frontmatter(
			doc(
				"name: agent-feature-docs\ndescription: >-\n  Document an agent feature.\n  Use when the user asks for docs.\nlicense: MIT",
			),
		);
		expect(values.description).toBe(
			"Document an agent feature. Use when the user asks for docs.",
		);
		expect(values.license).toBe("MIT");
	});

	it("reads a literal block scalar, keeping its lines", () => {
		expect(
			frontmatter(doc("description: |\n  First line\n  Second line\nname: x"))
				.description,
		).toBe("First line\nSecond line");
	});

	it("does not fold an indented line into a plain value", () => {
		expect(frontmatter(doc("name: Review\n  description: ignored")).name).toBe(
			"Review",
		);
	});

	it("leaves a nested mapping out and keeps the keys around it", () => {
		const values = frontmatter(
			doc("name: x\nmetadata:\n  author: me\n  version: 2\ndescription: Hi"),
		);
		expect(values.name).toBe("x");
		expect(values.description).toBe("Hi");
		expect(values.metadata).toBe("");
	});
});
