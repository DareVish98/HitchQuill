import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { condenseCommandOutput } from "../src/test-output.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("condenseCommandOutput", () => {
	it("keeps every failing node:test result in full and drops the passing ones", () => {
		const raw = fixture("node-test-failing.tap");
		const out = condenseCommandOutput(raw);
		expect(out.length).toBeLessThan(raw.length * 0.6);
		for (const name of [
			"median odd numeric sort",
			"daysBetween negative rounds toward zero",
			"csv escaped quote",
			"lowStock inclusive",
		])
			expect(out).toContain(name);
		expect(out).not.toMatch(/\(node:/);
		// the diagnostics the model needs to find the bug survive
		expect(raw.match(/^not ok \d+/gm)?.length).toBe(4);
		expect(out.match(/not ok \d+/g)?.length).toBe(4);
		expect(out).toMatch(/expected:/);
		expect(out).toMatch(/actual:/);
		expect(out).toMatch(/# pass 10/);
		expect(out).toMatch(/# fail 4/);
		expect(out).toContain(
			"10 passing tests omitted; failing tests shown in full",
		);
		expect(out).not.toMatch(/^ok \d+/m);
		expect(out).not.toContain("duration_ms: 0.");
	});

	it("reduces a long all-passing nested TAP run to a count and the totals", () => {
		const raw = fixture("nested-tap-passing.tap");
		const out = condenseCommandOutput(raw);
		expect(out.length).toBeLessThan(raw.length / 4);
		expect(out).toMatch(/^\[\d+ passing tests omitted\]/);
		expect(out).not.toMatch(/ok \d+ - /);
	});

	it("leaves short output, non-TAP output and tests-free output alone", () => {
		expect(condenseCommandOutput("ok 1 - a\nok 2 - b\n")).toBe(
			"ok 1 - a\nok 2 - b\n",
		);
		const build = `${"compiling module\n".repeat(400)}done\n`;
		expect(condenseCommandOutput(build)).toBe(build);
	});

	it("keeps non-TAP lines around the tests, such as npm banners and errors", () => {
		const passing = Array.from(
			{ length: 80 },
			(_, i) =>
				`ok ${i + 1} - case number ${i + 1} behaves as documented in the spec`,
		).join("\n");
		const out = condenseCommandOutput(
			`> pkg@1.0.0 test\n> tape test/*.js\n\nTAP version 13\n${passing}\nnot ok 81 - the broken one\n  ---\n  operator: equal\n  expected: 1\n  actual: 2\n  ...\n\n1..81\n# tests 81\n# pass 80\n# fail 1\n\nnpm ERR! Test failed.`,
		);
		expect(out).toContain("> pkg@1.0.0 test");
		expect(out).toContain("not ok 81 - the broken one");
		expect(out).toContain("expected: 1");
		expect(out).toContain("# fail 1");
		expect(out).toContain("npm ERR! Test failed.");
		expect(out).toContain("80 passing tests omitted");
		expect(out).not.toContain("case number 40");
	});
});
