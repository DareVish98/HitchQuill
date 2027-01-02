import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ContextService,
	chunkFile,
	cosineSimilarity,
	HashingEmbedder,
	LocalSemanticIndex,
	tokenizeCode,
} from "../src/index.js";

describe("chunkFile", () => {
	it("chunks a recognized source file at function/class boundaries", () => {
		const content = [
			"function alpha() {",
			"  return 1;",
			"}",
			"",
			"function beta() {",
			"  return 2;",
			"}",
		].join("\n");
		const chunks = chunkFile("src/example.ts", content);
		expect(chunks.map((chunk) => chunk.content)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("function alpha"),
				expect.stringContaining("function beta"),
			]),
		);
		for (const chunk of chunks) {
			expect(chunk.path).toBe("src/example.ts");
			expect(chunk.startLine).toBeGreaterThan(0);
			expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine);
		}
	});

	it("falls back to fixed-size line windows for files with no recognized symbols", () => {
		const lines = Array.from({ length: 130 }, (_, i) => `line ${i}`);
		const chunks = chunkFile("README.md", lines.join("\n"));
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks[0].startLine).toBe(1);
		// Windows are contiguous and cover the whole file.
		for (let i = 1; i < chunks.length; i++) {
			expect(chunks[i].startLine).toBe(chunks[i - 1].endLine + 1);
		}
		expect(chunks.at(-1)?.endLine).toBe(130);
	});

	it("returns no chunks for empty content", () => {
		expect(chunkFile("empty.md", "")).toEqual([]);
	});
});

describe("tokenizeCode", () => {
	it("splits camelCase, snake_case, and punctuation into sub-words", () => {
		expect(tokenizeCode("extractWorkspaceSymbols")).toEqual([
			"extract",
			"workspace",
			"symbols",
		]);
		expect(tokenizeCode("compact_stale_tool_results.ts")).toEqual([
			"compact",
			"stale",
			"tool",
			"results",
			"ts",
		]);
	});
});

describe("HashingEmbedder / cosineSimilarity", () => {
	it("produces normalized vectors and rates near-identical text as more similar than unrelated text", async () => {
		const embedder = new HashingEmbedder(64);
		const [a, b, c] = await embedder.embed([
			"function reviewMergeRequest(id) { return fetchDiff(id); }",
			"function reviewPullRequest(id) { return fetchDiff(id); }",
			"function bakeChocolateCake(oven) { return preheat(oven); }",
		]);
		const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
		expect(norm(a)).toBeCloseTo(1, 5);

		const related = cosineSimilarity(a, b);
		const unrelated = cosineSimilarity(a, c);
		expect(related).toBeGreaterThan(unrelated);
	});

	it("is deterministic for the same input", async () => {
		const embedder = new HashingEmbedder(32);
		const [first] = await embedder.embed(["hello world"]);
		const [second] = await embedder.embed(["hello world"]);
		expect(first).toEqual(second);
	});
});

describe("LocalSemanticIndex", () => {
	it("indexes files and ranks search results by relevance", async () => {
		const index = new LocalSemanticIndex(new HashingEmbedder(64));
		await index.indexFile(
			"src/mr-review.ts",
			"function reviewMergeRequest(id) {\n  return fetchDiff(id);\n}",
		);
		await index.indexFile(
			"src/cake.ts",
			"function bakeChocolateCake(oven) {\n  return preheat(oven);\n}",
		);

		const results = await index.search("merge request diff review", 5);
		expect(results.length).toBeGreaterThan(0);
		expect(results[0].path).toBe("src/mr-review.ts");
	});

	it("re-indexing a file replaces its old chunks instead of accumulating them", async () => {
		const index = new LocalSemanticIndex(new HashingEmbedder(32));
		await index.indexFile("a.ts", "function one() { return 1; }");
		const firstSize = index.size;
		await index.indexFile("a.ts", "function one() { return 1; }");
		expect(index.size).toBe(firstSize);
	});

	it("removeFile drops a file's chunks entirely", async () => {
		const index = new LocalSemanticIndex(new HashingEmbedder(32));
		await index.indexFile("a.ts", "function one() { return 1; }");
		expect(index.size).toBeGreaterThan(0);
		index.removeFile("a.ts");
		expect(index.size).toBe(0);
		expect(index.indexedFiles()).toEqual([]);
	});

	it("fileHash changes only when a file's indexed content actually changes", async () => {
		const index = new LocalSemanticIndex(new HashingEmbedder(32));
		await index.indexFile("a.ts", "function one() { return 1; }");
		const hash1 = index.fileHash("a.ts");
		await index.indexFile("a.ts", "function one() { return 1; }");
		expect(index.fileHash("a.ts")).toBe(hash1);
		await index.indexFile("a.ts", "function one() { return 2; }");
		expect(index.fileHash("a.ts")).not.toBe(hash1);
	});

	it("round-trips through serialize/deserialize without re-embedding", async () => {
		const embedder = new HashingEmbedder(32);
		const index = new LocalSemanticIndex(embedder);
		await index.indexFile("a.ts", "function one() { return 1; }");
		await index.indexFile("b.ts", "function two() { return 2; }");

		const restored = LocalSemanticIndex.deserialize(
			embedder,
			index.serialize(),
		);
		expect(restored.size).toBe(index.size);
		expect(restored.indexedFiles().sort()).toEqual(index.indexedFiles().sort());
		expect(restored.fileHash("a.ts")).toBe(index.fileHash("a.ts"));

		const results = await restored.search("one", 5);
		expect(results.length).toBeGreaterThan(0);
	});

	it("returns an empty result set for an empty index instead of erroring", async () => {
		const index = new LocalSemanticIndex(new HashingEmbedder(16));
		expect(await index.search("anything")).toEqual([]);
	});

	it("starts empty from an older or damaged saved index", async () => {
		const embedder = new HashingEmbedder(32);
		const otherSize = new LocalSemanticIndex(new HashingEmbedder(64));
		await otherSize.indexFile("a.ts", "function one() {}");
		const older = JSON.stringify({
			path: "a.ts",
			startLine: 1,
			endLine: 1,
			content: "function one() {}",
			contentHash: "0",
			vector: new Array(32).fill(0),
		});
		for (const data of [
			"",
			older,
			`${new LocalSemanticIndex(embedder).serialize()}\n{"path":"a.ts","chu`,
			otherSize.serialize(),
		])
			expect(
				LocalSemanticIndex.deserialize(embedder, data).indexedFiles(),
			).toEqual([]);
	});
});

describe("LocalSemanticIndex.refresh", () => {
	const embedder = new HashingEmbedder(32);

	async function workspace() {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-semantic-refresh-"));
		const context = new ContextService(root);
		const reads: string[] = [];
		return {
			root,
			/** Files read since the last call, sorted. */
			takeReads: () => reads.splice(0).sort(),
			source: {
				listFileStamps: () => context.listFileStamps(),
				readFileSafe: (path: string) => {
					reads.push(path);
					return context.readFileSafe(path);
				},
			},
		};
	}

	it("reads only new and changed files, also after a save and load", async () => {
		const { root, source, takeReads } = await workspace();
		await writeFile(join(root, "a.ts"), "function one() {}");
		await writeFile(join(root, "b.ts"), "function two() {}");
		await writeFile(join(root, "picture.bin"), Buffer.from([0, 1, 2]));
		await writeFile(join(root, "empty.ts"), "");
		const built = new LocalSemanticIndex(embedder);
		expect(await built.refresh(source)).toBe(true);
		expect(takeReads()).toEqual(["a.ts", "b.ts", "empty.ts", "picture.bin"]);

		const index = LocalSemanticIndex.deserialize(embedder, built.serialize());
		expect(await index.refresh(source)).toBe(false);
		expect(takeReads()).toEqual([]);

		await writeFile(join(root, "b.ts"), "function three() {}");
		await writeFile(join(root, "c.ts"), "function four() {}");
		await rm(join(root, "a.ts"));
		expect(await index.refresh(source)).toBe(true);
		expect(takeReads()).toEqual(["b.ts", "c.ts"]);
		expect(index.indexedFiles().sort()).toEqual(["b.ts", "c.ts"]);
		const found = await index.search("three", 5);
		expect(found[0]?.content).toBe("function three() {}");
	});

	it("sees an edit that keeps the size and puts the old time back", async () => {
		const { root, source } = await workspace();
		const path = join(root, "a.ts");
		const time = new Date("2026-01-01T00:00:00Z");
		await writeFile(path, "function one() {}");
		await utimes(path, time, time);
		const index = new LocalSemanticIndex(embedder);
		await index.refresh(source);
		await writeFile(path, "function two() {}");
		await utimes(path, time, time);
		expect(await index.refresh(source)).toBe(true);
		expect((await index.search("two", 1))[0]?.content).toBe(
			"function two() {}",
		);
	});
});
