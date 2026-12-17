import { describe, expect, it } from "vitest";
import {
	parseYaml,
	parseYamlDocuments,
	YamlUnsupported,
} from "../src/yaml-lite.js";

describe("reading YAML", () => {
	it("reads mappings, nesting, sequences and scalars", () => {
		expect(
			parseYaml(
				[
					"# a comment",
					"name: HitchQuill",
					"count: 3",
					"ratio: 0.5",
					"on: true",
					"off: false",
					"nothing: ~",
					"empty:",
					"quoted: 'it''s'",
					'dq: "a\\nb"',
					"url: http://example.com/a#frag",
					"tags:",
					"  - a",
					"  - b",
					"owner:",
					"  name: Jane",
					"  team:",
					"    - infra",
				].join("\n"),
			),
		).toEqual({
			name: "HitchQuill",
			count: 3,
			ratio: 0.5,
			on: true,
			off: false,
			nothing: null,
			empty: null,
			quoted: "it's",
			dq: "a\nb",
			url: "http://example.com/a#frag",
			tags: ["a", "b"],
			owner: { name: "Jane", team: ["infra"] },
		});
	});

	it("reads lists of mappings, including sequences at the key's own indent", () => {
		expect(
			parseYaml(
				[
					"people:",
					"  - name: A",
					"    role: dev",
					"  - name: B",
					"    role: pm",
					"flat:",
					"- x",
					"- y",
				].join("\n"),
			),
		).toEqual({
			people: [
				{ name: "A", role: "dev" },
				{ name: "B", role: "pm" },
			],
			flat: ["x", "y"],
		});
	});

	it("reads block scalars and flow collections", () => {
		expect(
			parseYaml(
				[
					"folded: >-",
					"  one",
					"  two",
					"literal: |",
					"  line 1",
					"  line 2",
					"list: [a, 'b c', 3]",
					"map: {x: 1, y: [true, ~]}",
				].join("\n"),
			),
		).toEqual({
			folded: "one two",
			literal: "line 1\nline 2\n",
			list: ["a", "b c", 3],
			map: { x: 1, y: [true, null] },
		});
	});

	it("handles a leading document marker, blank lines and a BOM", () => {
		expect(parseYaml("﻿---\n\na: 1\n\nb: 2\n")).toEqual({ a: 1, b: 2 });
		expect(parseYaml("")).toBeNull();
	});

	it("keeps a colon inside a value and a quoted key", () => {
		expect(parseYaml('"a b": time 10:30\nc: d: e')).toEqual({
			"a b": "time 10:30",
			c: "d: e",
		});
	});

	it("refuses what it cannot make sense of, saying where", () => {
		const cases: Array<[string, RegExp]> = [
			["a: *missing", /line 1.*alias \*missing has no anchor/],
			["\ta: 1", /line 1.*tab indentation/],
			["a:\n\t- x", /line 2.*tab indentation/],
			['a: "not closed', /line 1.*not closed/],
			["a: [1, 2", /not closed/],
			['a: "bad \\q escape"', /line 1.*unknown escape/],
		];
		for (const [text, message] of cases) {
			expect(() => parseYaml(text), text).toThrow(YamlUnsupported);
			expect(() => parseYaml(text), text).toThrow(message);
		}
	});

	it("keeps the last value of a repeated key", () => {
		expect(parseYaml("a: 1\na: 2")).toEqual({ a: 2 });
	});
});

describe("anchors, aliases, merge keys and tags", () => {
	it("reads a GitLab CI file with defaults merged into jobs", () => {
		expect(
			parseYaml(
				[
					".defaults: &defaults",
					"  image: node:22",
					"  tags: [docker, linux]",
					"  variables:",
					"    CI: 'true'",
					"",
					"lint:",
					"  <<: *defaults",
					"  script:",
					"    - pnpm lint",
					"",
					"test:",
					"  <<: *defaults",
					"  image: node:24",
					"  script: [pnpm test]",
				].join("\n"),
			),
		).toEqual({
			".defaults": {
				image: "node:22",
				tags: ["docker", "linux"],
				variables: { CI: "true" },
			},
			lint: {
				image: "node:22",
				tags: ["docker", "linux"],
				variables: { CI: "true" },
				script: ["pnpm lint"],
			},
			test: {
				image: "node:24",
				tags: ["docker", "linux"],
				variables: { CI: "true" },
				script: ["pnpm test"],
			},
		});
	});

	it("shares an anchored value, in lists and as a scalar", () => {
		expect(
			parseYaml(
				"env: &env prod\nitems:\n  - &first one\n  - *first\nagain: *env",
			),
		).toEqual({ env: "prod", items: ["one", "one"], again: "prod" });
	});

	it("merges a list of mappings, the earlier winning, and explicit keys always win", () => {
		expect(
			parseYaml(
				[
					"a: &a {x: 1, y: 1}",
					"b: &b {y: 2, z: 2}",
					"c:",
					"  <<: [*a, *b]",
					"  z: 9",
				].join("\n"),
			),
		).toMatchObject({ c: { x: 1, y: 1, z: 9 } });
	});

	it("lets the later of two << keys win, as PyYAML does", () => {
		expect(
			parseYaml(
				[
					"a: &a {s: first, only_a: 1}",
					"b: &b {s: second}",
					"c:",
					"  <<: *a",
					"  <<: *b",
				].join("\n"),
			),
		).toMatchObject({ c: { s: "second", only_a: 1 } });
	});

	it("reads tags: custom ones are ignored, !!str and !!int force the type", () => {
		expect(
			parseYaml(
				[
					"role: !Ref MyRole",
					`name: !Sub '\${Stack}-name'`,
					"list: !reference [.setup, script]",
					"code: !!str 123",
					"count: !!int '42'",
					"flag: !!bool true",
					"block: !Sub |",
					`  hello \${World}`,
				].join("\n"),
			),
		).toEqual({
			role: "MyRole",
			name: `\${Stack}-name`,
			list: [".setup", "script"],
			code: "123",
			count: 42,
			flag: true,
			block: `hello \${World}`,
		});
	});
});

describe("several documents", () => {
	it("reads every document of a manifest file", () => {
		const docs = parseYamlDocuments(
			[
				"apiVersion: v1",
				"kind: Namespace",
				"---",
				"apiVersion: v1",
				"kind: Service",
				"---",
				"kind: Pod",
			].join("\n"),
		);
		expect(docs).toEqual([
			{ apiVersion: "v1", kind: "Namespace" },
			{ apiVersion: "v1", kind: "Service" },
			{ kind: "Pod" },
		]);
	});

	it("handles a leading marker, directives, end markers and comment-only files", () => {
		expect(
			parseYamlDocuments("%YAML 1.2\n---\na: 1\n...\n---\nb: 2\n"),
		).toEqual([{ a: 1 }, { b: 2 }]);
		expect(parseYamlDocuments("# only a comment\n")).toEqual([]);
		expect(parseYamlDocuments("")).toEqual([]);
		expect(parseYamlDocuments("--- text value\n")).toEqual(["text value"]);
	});

	it("keeps anchors inside their own document", () => {
		expect(() => parseYamlDocuments("a: &x 1\n---\nb: *x\n")).toThrow(
			/alias \*x has no anchor/,
		);
	});

	it("parseYaml refuses several documents and says what to use", () => {
		expect(() => parseYaml("a: 1\n---\nb: 2")).toThrow(/parseYamlDocuments/);
		expect(parseYaml("a: 1\n---\n".replace("---\n", ""))).toEqual({ a: 1 });
	});
});

describe("scalars over several lines", () => {
	it("folds a plain scalar that continues on deeper lines", () => {
		expect(
			parseYaml(
				"description: this is a long\n  description that continues\n  on three lines\nnext: 1",
			),
		).toEqual({
			description: "this is a long description that continues on three lines",
			next: 1,
		});
	});

	it("reads a value that starts on the next line, even when later lines are indented less", () => {
		expect(
			parseYaml("expression:\n    first part\n  second part\nthreshold: 1"),
		).toEqual({
			expression: "first part second part",
			threshold: 1,
		});
	});

	it("folds quoted scalars over lines, blank lines becoming breaks", () => {
		expect(parseYaml("a: \"one\n  two\n\n  three\"\nb: 'x\n  y'")).toEqual({
			a: "one two\nthree",
			b: "x y",
		});
		expect(parseYaml('a: "join\\\n   ed"')).toEqual({ a: "joined" });
	});

	it("keeps spaces inside a quoted scalar", () => {
		expect(parseYaml("a: 'ends with a space '\nb: \" lead\"")).toEqual({
			a: "ends with a space ",
			b: " lead",
		});
	});

	it("reads flow lists and maps that span lines, with comments between", () => {
		expect(
			parseYaml(
				[
					"a: [one,",
					"  two, # note",
					"  {k: v,",
					"   n: 1}]",
					"b: {x: 1,",
					"  y: [2, 3]}",
				].join("\n"),
			),
		).toEqual({ a: ["one", "two", { k: "v", n: 1 }], b: { x: 1, y: [2, 3] } });
	});

	it("reads an escape set: \\x, \\u, \\e, \\0 and friends", () => {
		expect(parseYaml('a: "\\x41\\u00e9\\t\\0"')).toEqual({ a: "A\u00e9\t\0" });
	});
});

describe("block scalars in detail", () => {
	it("keeps lines of only spaces beyond the block indent, and drops the rest", () => {
		expect(parseYaml("a: |\n  one\n    \n  two\n")).toEqual({
			a: "one\n  \ntwo\n",
		});
	});

	it("does not invent a final line break at the end of a file", () => {
		expect(parseYaml("a: |\n  text")).toEqual({ a: "text" });
		expect(parseYaml("a: |\n  text\n")).toEqual({ a: "text\n" });
		expect(parseYaml("a: |-\n  text\n\n")).toEqual({ a: "text" });
		expect(parseYaml("a: |+\n  text\n\n\nb: 1")).toEqual({
			a: "text\n\n\n",
			b: 1,
		});
	});

	it("keeps a blank line before the text of a folded block", () => {
		expect(parseYaml("a: >\n\n  one\n\n  two\n")).toEqual({
			a: "\none\ntwo\n",
		});
	});

	it("honours an explicit indentation indicator", () => {
		expect(parseYaml("a: |2\n    indented\n  base\n")).toEqual({
			a: "  indented\nbase\n",
		});
	});
});

describe("keys and numbers", () => {
	it("reads complex keys as text", () => {
		expect(parseYaml("? [a, b]\n: pair\n? plain\n: value")).toEqual({
			'["a","b"]': "pair",
			plain: "value",
		});
	});

	it("reads hex, octal, floats and infinities; underscores, leading zeros and huge integers stay text", () => {
		expect(
			parseYaml(
				"a: 0x1F\nb: 0o17\nc: 1.5e3\nd: .inf\ne: -.inf\nf: 1_000\ng: 007\nh: 1e3\ni: 9007199254740993",
			),
		).toEqual({
			a: 31,
			b: 15,
			c: 1500,
			d: Number.POSITIVE_INFINITY,
			e: Number.NEGATIVE_INFINITY,
			// YAML 1.2 has no digit separators.
			f: "1_000",
			g: "007",
			h: 1000,
			// Beyond 2^53 a number would silently change; the text keeps the digits.
			i: "9007199254740993",
		});
		expect(Number.isNaN((parseYaml("n: .nan") as { n: number }).n)).toBe(true);
	});

	it("leaves yes/no/on/off as text, as YAML 1.2 does", () => {
		expect(parseYaml("a: yes\nb: no\nc: on\nd: off")).toEqual({
			a: "yes",
			b: "no",
			c: "on",
			d: "off",
		});
	});

	it("reads a list inside a list, and a mapping inside a list inside a mapping", () => {
		expect(parseYaml("- - a\n  - b\n- - c")).toEqual([["a", "b"], ["c"]]);
		expect(
			parseYaml(
				"rules:\n  - name: x\n    match: [a]\n  - name: y\n    match: []",
			),
		).toEqual({
			rules: [
				{ name: "x", match: ["a"] },
				{ name: "y", match: [] },
			],
		});
	});
});

describe("hostile files", () => {
	it("refuses an escape that is not a character", () => {
		expect(() => parseYaml('a: "\\U00110000"')).toThrow(YamlUnsupported);
		expect(parseYaml('a: "\\U0001F600"')).toEqual({ a: "\u{1F600}" });
	});

	it("says so, instead of overflowing the stack, when nesting is extreme", () => {
		for (const text of [
			"- ".repeat(50_000),
			`a: ${"[".repeat(20_000)}`,
			Array.from({ length: 5000 }, (_, i) => `${" ".repeat(i)}k:`).join("\n"),
		])
			expect(() => parseYaml(text), text.slice(0, 20)).toThrow(YamlUnsupported);
	});

	it("scans an unclosed quote once, not again for every line", () => {
		const text = `k: "oops\n${"x\n".repeat(60_000)}`;
		const started = Date.now();
		expect(() => parseYaml(text)).toThrow(/not closed/);
		// About 7 seconds for 16,000 lines before the fix.
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("treats __proto__ as an ordinary key", () => {
		const read = parseYaml("__proto__: {polluted: 1}\nb: 2") as Record<
			string,
			unknown
		>;
		expect(Object.keys(read)).toEqual(["__proto__", "b"]);
		expect((read as { polluted?: number }).polluted).toBeUndefined();
		const flow = parseYaml("{__proto__: {x: 1}}") as Record<string, unknown>;
		expect(Object.keys(flow)).toEqual(["__proto__"]);
		expect(({} as { x?: number }).x).toBeUndefined();
	});

	it("refuses aliases that expand into far too much data, and still reads ordinary ones", () => {
		// Nine levels, each listing the one before ten times: under 600 bytes, 10^9 nodes.
		const lines = ["a0: &a0 [x, x, x, x, x, x, x, x, x, x]"];
		for (let level = 1; level < 10; level++)
			lines.push(
				`a${level}: &a${level} [${Array.from({ length: 10 }, () => `*a${level - 1}`).join(", ")}]`,
			);
		expect(lines.join("\n").length).toBeLessThan(700);
		expect(() => parseYaml(lines.join("\n"))).toThrow(/aliases/);
		// The same through block aliases.
		const block = ["a0: &a0 [x, x, x, x, x, x, x, x, x, x]"];
		for (let level = 1; level < 10; level++) {
			block.push(`a${level}: &a${level}`);
			for (let i = 0; i < 10; i++) block.push(`  - *a${level - 1}`);
		}
		expect(() => parseYaml(block.join("\n"))).toThrow(/aliases/);
		// A hundred jobs merging one set of defaults is fine.
		const ci = [".d: &d {image: node, script: [a, b, c]}"];
		for (let job = 0; job < 100; job++) ci.push(`j${job}:\n  <<: *d`);
		const read = parseYaml(ci.join("\n")) as Record<string, { image: string }>;
		expect(read.j99?.image).toBe("node");
	});

	it("reads an apostrophe inside a plain flow item", () => {
		expect(parseYaml("a: [don't, b]")).toEqual({ a: ["don't", "b"] });
		expect(parseYaml("a: {k: it's, j: 'quoted, one'}")).toEqual({
			a: { k: "it's", j: "quoted, one" },
		});
		expect(parseYaml("a: ['x', \"y\"]")).toEqual({ a: ["x", "y"] });
	});
});
