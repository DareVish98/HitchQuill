import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyFunction,
	outline,
	parseData,
	parseDelimited,
	parseQueryPath,
	queryDataFile,
	runQuery,
} from "../src/data-query.js";

const issues = {
	total: 4,
	issues: [
		{
			key: "A-1",
			status: "Done",
			points: 3,
			fields: { assignee: { name: "ann" }, labels: ["x"] },
		},
		{
			key: "A-2",
			status: "In Review",
			points: 5,
			fields: { assignee: { name: "bob" }, labels: [] },
		},
		{
			key: "A-3",
			status: "Done",
			points: 8,
			fields: { assignee: null, labels: ["y", "z"] },
		},
		{
			key: "A-4",
			status: "To Do",
			points: 1,
			fields: { assignee: { name: "ann" }, labels: [] },
		},
	],
};

describe("queries", () => {
	it("follows keys and indexes, including from the end", () => {
		expect(runQuery(issues, "total")).toBe(4);
		expect(runQuery(issues, "issues[0].key")).toBe("A-1");
		expect(runQuery(issues, "issues[-1].key")).toBe("A-4");
		expect(runQuery(issues, "issues[0].fields.assignee.name")).toBe("ann");
	});

	it("spreads over a list with [*], or a key on a list", () => {
		expect(runQuery(issues, "issues[*].key")).toEqual([
			"A-1",
			"A-2",
			"A-3",
			"A-4",
		]);
		expect(runQuery(issues, "issues.key")).toEqual([
			"A-1",
			"A-2",
			"A-3",
			"A-4",
		]);
	});

	it("filters with =, !=, ~=, and numeric comparisons", () => {
		expect(runQuery(issues, "issues[?status=Done].key")).toEqual([
			"A-1",
			"A-3",
		]);
		expect(runQuery(issues, "issues[?status!=Done].key")).toEqual([
			"A-2",
			"A-4",
		]);
		expect(runQuery(issues, "issues[?status~=review].key")).toEqual(["A-2"]);
		expect(runQuery(issues, "issues[?points>=5].key")).toEqual(["A-2", "A-3"]);
		expect(runQuery(issues, "issues[?fields.assignee.name=ann].key")).toEqual([
			"A-1",
			"A-4",
		]);
		expect(runQuery(issues, 'issues[?status="In Review"].key')).toEqual([
			"A-2",
		]);
	});

	it("takes quoted keys with dots, and a leading $", () => {
		expect(runQuery({ "a.b": { c: 1 } }, '["a.b"].c')).toBe(1);
		expect(runQuery(issues, "$.total")).toBe(4);
	});

	it("applies functions after a pipe", () => {
		expect(runQuery(issues, "issues | length")).toBe(4);
		expect(runQuery(issues, "issues[?status=Done] | length")).toBe(2);
		expect(runQuery(issues, "issues[*].status | unique")).toEqual([
			"Done",
			"In Review",
			"To Do",
		]);
		expect(runQuery(issues, "issues[*].points | sort | last")).toBe(8);
		expect(runQuery(issues, "issues[0] | keys")).toEqual([
			"key",
			"status",
			"points",
			"fields",
		]);
		expect(() => applyFunction([], "eval")).toThrow(/unknown function/);
	});

	it("returns undefined for a path that is not there, and rejects odd syntax", () => {
		expect(runQuery(issues, "nothing.here")).toBeUndefined();
		expect(() => parseQueryPath("a[b]")).toThrow(/cannot read/);
		expect(() => parseQueryPath("a[0")).toThrow(/not closed/);
	});
});

describe("formats", () => {
	it("parses CSV and TSV, with quotes and newlines inside fields", () => {
		expect(parseDelimited('a,b\n1,"x, y"\n"2","line\nbreak"\n', ",")).toEqual([
			["a", "b"],
			["1", "x, y"],
			["2", "line\nbreak"],
		]);
		expect(parseData("name\tn\nA\t1\n", "x.tsv", "auto").data).toEqual([
			{ name: "A", n: "1" },
		]);
		expect(parseData('a,b\n"he said ""hi""",2', "x.csv", "auto").data).toEqual([
			{ a: 'he said "hi"', b: "2" },
		]);
	});

	it("reads JSON, JSON lines, and the JSON inside a saved MCP result", () => {
		expect(parseData('{"a":1}', "x.json", "auto").data).toEqual({ a: 1 });
		expect(parseData('{"a":1}\n{"a":2}\n', "x.jsonl", "auto").data).toEqual([
			{ a: 1 },
			{ a: 2 },
		]);
		const wrapped = JSON.stringify({
			content: [{ type: "text", text: JSON.stringify({ issues: [1, 2] }) }],
		});
		const parsed = parseData(wrapped, "r.txt", "auto");
		expect(parsed.data).toEqual({ issues: [1, 2] });
		expect(parsed.notes[0]).toMatch(/inside the saved tool result/);
		// The usual saved result also carries a status code and metadata.
		const withStatus = JSON.stringify({
			_meta: { note: "x" },
			content: [{ type: "text", text: JSON.stringify({ issues: [1] }) }],
			isError: false,
			statusCode: 200,
		});
		expect(parseData(withStatus, "r.txt", "auto").data).toEqual({
			issues: [1],
		});
		// Something that merely has a "content" list is not unwrapped.
		expect(
			parseData('{"content":[{"text":"hi"}],"title":"t"}', "r.json", "auto")
				.data,
		).toHaveProperty("title");
	});

	it("reads YAML, and says plainly when it cannot", () => {
		expect(parseData("a: 1\nb:\n  - x\n", "c.yml", "auto").data).toEqual({
			a: 1,
			b: ["x"],
		});
		expect(() => parseData("a:\n\t- x", "c.yaml", "auto")).toThrow(
			/read_file instead/,
		);
		// Anchors and several documents are read now.
		expect(parseData("a: &x 1\nb: *x", "c.yaml", "auto").data).toEqual({
			a: 1,
			b: 1,
		});
		const manifests = parseData("kind: A\n---\nkind: B\n", "m.yaml", "auto");
		expect(manifests.data).toEqual([{ kind: "A" }, { kind: "B" }]);
		expect(JSON.stringify(manifests)).toMatch(/2 YAML documents/);
	});

	it("says what went wrong with bad JSON", () => {
		expect(() => parseData("{nope", "x.json", "auto")).toThrow(
			/could not read this as JSON/,
		);
	});
});

describe("outline", () => {
	it("shows keys, sizes and the shape of a list's items", () => {
		const shape = outline(issues) as Record<string, unknown>;
		expect(shape.total).toBe("4");
		expect(shape.issues).toMatchObject({ _array: "4 items" });
		expect(JSON.stringify(shape.issues)).toContain("assignee");
		expect(outline([1, 2, 3])).toBe("array of 3 (number)");
		expect(outline("x".repeat(100))).toMatch(/^string \(100 chars\)/);
	});
});

describe("querying a file", () => {
	async function file(name: string, content: string) {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-data-"));
		const path = join(dir, name);
		await writeFile(path, content);
		return path;
	}

	it("gives an outline when there is no query", async () => {
		const result = await queryDataFile(
			await file("a.json", JSON.stringify(issues)),
			{
				format: "auto",
				limit: 50,
			},
		);
		expect(result.outline).toBe(true);
		expect(result.format).toBe("json");
	});

	it("answers a query, keeping only the fields asked for", async () => {
		const result = await queryDataFile(
			await file("a.json", JSON.stringify(issues)),
			{
				query: "issues[?status=Done]",
				fields: ["key", "fields.assignee.name"],
				format: "auto",
				limit: 50,
			},
		);
		expect(result.result).toEqual([
			{ key: "A-1", "fields.assignee.name": "ann" },
			{ key: "A-3", "fields.assignee.name": undefined },
		]);
	});

	it("cuts long lists and says so, and notes a query that matched nothing", async () => {
		const big = await file(
			"b.json",
			JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ i }))),
		);
		const cut = await queryDataFile(big, {
			query: "[*]",
			format: "auto",
			limit: 5,
		});
		expect(cut.truncated).toBe(true);
		expect((cut.result as unknown[]).at(-1)).toBe("… 95 more");
		const none = await queryDataFile(big, {
			query: "zzz",
			format: "auto",
			limit: 5,
		});
		expect(none.notes.join(" ")).toMatch(/matched nothing/);
		expect(none.result).toEqual([]);
	});

	it("refuses a folder", async () => {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-data-"));
		await expect(
			queryDataFile(dir, { format: "auto", limit: 5 }),
		).rejects.toThrow(/not a file/);
	});
});
