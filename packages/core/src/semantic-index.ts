import { createHash } from "node:crypto";
import { extractWorkspaceSymbols } from "./context.js";

export type CodeChunk = {
	path: string;
	startLine: number;
	endLine: number;
	content: string;
	contentHash: string;
};

export interface Embedder {
	readonly dimensions: number;
	embed(texts: string[]): Promise<number[][]>;
}

const DEFAULT_DIMENSIONS = 256;
const CHUNK_WINDOW_LINES = 60;

function sha1(text: string): string {
	return createHash("sha1").update(text).digest("hex");
}

// extractWorkspaceSymbols() only recognizes a handful of source extensions
// (see SOURCE_EXTENSIONS in context.ts) and returns [] for everything else
// -- fall back to fixed-size line windows for those (docs, config, anything
// it doesn't parse) so every file is still searchable, just at coarser
// granularity than a real function/class chunk.
export function chunkFile(path: string, content: string): CodeChunk[] {
	const symbols = extractWorkspaceSymbols(path, content);
	if (symbols.length > 0) {
		return symbols.map((symbol) => ({
			path,
			startLine: symbol.range.startLine,
			endLine: symbol.range.endLine,
			content: symbol.content,
			contentHash: sha1(symbol.content),
		}));
	}
	const lines = content.split("\n");
	if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) return [];
	const chunks: CodeChunk[] = [];
	for (let start = 0; start < lines.length; start += CHUNK_WINDOW_LINES) {
		const end = Math.min(start + CHUNK_WINDOW_LINES, lines.length);
		const slice = lines.slice(start, end).join("\n");
		if (!slice.trim()) continue;
		chunks.push({
			path,
			startLine: start + 1,
			endLine: end,
			content: slice,
			contentHash: sha1(slice),
		});
	}
	return chunks;
}

// Splits camelCase/PascalCase/snake_case/kebab-case identifiers into their
// sub-words in addition to plain word splitting, so a hashed bag-of-words
// vector for e.g. "extractWorkspaceSymbols" shares dimensions with a query
// like "workspace symbols" the way a human skimming the identifier would.
export function tokenizeCode(text: string): string[] {
	return text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_\-./]+/g, " ")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word.length > 1);
}

function hashToken(token: string, dimensions: number): number {
	// FNV-1a, truncated to a fixed number of buckets -- no vocabulary to
	// build or ship, which is the entire point of "the hashing trick."
	let hash = 0x811c9dc5;
	for (let i = 0; i < token.length; i++) {
		hash ^= token.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) % dimensions;
}

// Zero-dependency, fully local default embedder: a hashed bag-of-words
// vector. Not as good at true semantic matching as a trained neural
// embedding model, but genuinely useful for code search (identifier/comment
// token overlap correlates well with relevance), and needs no network call,
// no model download, and no API key -- "store it locally, nothing special."
// A real embedding provider can implement this same Embedder interface
// later as a drop-in replacement without the index/search code changing.
export class HashingEmbedder implements Embedder {
	constructor(readonly dimensions = DEFAULT_DIMENSIONS) {}

	async embed(texts: string[]): Promise<number[][]> {
		return texts.map((text) => this.embedOne(text));
	}

	private embedOne(text: string): number[] {
		const vector = new Array(this.dimensions).fill(0) as number[];
		for (const token of tokenizeCode(text)) {
			const bucket = hashToken(token, this.dimensions);
			vector[bucket] = (vector[bucket] ?? 0) + 1;
		}
		let normSquared = 0;
		for (const value of vector) normSquared += value * value;
		const norm = Math.sqrt(normSquared) || 1;
		return vector.map((value) => value / norm);
	}
}

// HashingEmbedder's vectors are already L2-normalized, so a plain dot
// product already equals cosine similarity -- kept as its own named export
// so a future Embedder that doesn't normalize internally still has a
// correct similarity function to call.
export function cosineSimilarity(a: number[], b: number[]): number {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) {
		const valueA = a[i] ?? 0;
		const valueB = b[i] ?? 0;
		dot += valueA * valueB;
		normA += valueA * valueA;
		normB += valueB * valueB;
	}
	const denominator = Math.sqrt(normA) * Math.sqrt(normB);
	return denominator === 0 ? 0 : dot / denominator;
}

type IndexedChunk = CodeChunk & { vector: number[] };

export type SemanticSearchResult = CodeChunk & { score: number };

// Brute-force in-memory search over the whole index -- deliberately the
// simplest thing that works. A repo in the tens of thousands of chunks is
// still a few hundred MB and a sub-100ms scan; there's no reason to reach
// for a real vector database until a repo's scale actually demands it, and
// swapping the storage/search internals later doesn't have to change this
// class's public shape.
export class LocalSemanticIndex {
	private readonly chunksByPath = new Map<string, IndexedChunk[]>();

	constructor(private readonly embedder: Embedder) {}

	get size(): number {
		let total = 0;
		for (const chunks of this.chunksByPath.values()) total += chunks.length;
		return total;
	}

	indexedFiles(): string[] {
		return [...this.chunksByPath.keys()];
	}

	/** A single hash summarizing everything currently indexed for `path` --
	 * lets a caller (see the daemon's index manager) skip re-chunking and
	 * re-embedding a file whose content hasn't changed since it was last
	 * indexed, without this class needing to know anything about mtimes or
	 * where the file actually lives on disk. */
	fileHash(path: string): string | undefined {
		const chunks = this.chunksByPath.get(path);
		if (!chunks || chunks.length === 0) return undefined;
		return sha1(chunks.map((chunk) => chunk.contentHash).join(""));
	}

	/** Re-chunks and re-embeds one file's content, replacing whatever was
	 * indexed for it before. This class doesn't cache or dedupe across
	 * calls itself -- pair with fileHash() to skip unchanged files. */
	async indexFile(path: string, content: string): Promise<number> {
		const chunks = chunkFile(path, content);
		if (chunks.length === 0) {
			this.chunksByPath.delete(path);
			return 0;
		}
		const vectors = await this.embedder.embed(
			chunks.map((chunk) => chunk.content),
		);
		const indexed = chunks.map((chunk, i) => ({
			...chunk,
			vector: vectors[i] ?? [],
		}));
		this.chunksByPath.set(path, indexed);
		return indexed.length;
	}

	removeFile(path: string): void {
		this.chunksByPath.delete(path);
	}

	async search(query: string, topK = 10): Promise<SemanticSearchResult[]> {
		if (this.size === 0) return [];
		const [queryVector = []] = await this.embedder.embed([query]);
		const scored: SemanticSearchResult[] = [];
		for (const chunks of this.chunksByPath.values()) {
			for (const chunk of chunks) {
				scored.push({
					path: chunk.path,
					startLine: chunk.startLine,
					endLine: chunk.endLine,
					content: chunk.content,
					contentHash: chunk.contentHash,
					score: cosineSimilarity(queryVector, chunk.vector),
				});
			}
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, topK);
	}

	/** One JSON object per line -- plain text, diff-friendly, and readable
	 * without any tooling. Deliberately not a database: this whole design
	 * is meant to stay "store it locally, nothing special" until an actual
	 * repo's scale demands otherwise. */
	serialize(): string {
		const lines: string[] = [];
		for (const chunks of this.chunksByPath.values()) {
			for (const chunk of chunks) lines.push(JSON.stringify(chunk));
		}
		return lines.join("\n");
	}

	static deserialize(embedder: Embedder, data: string): LocalSemanticIndex {
		const index = new LocalSemanticIndex(embedder);
		if (!data.trim()) return index;
		for (const line of data.split("\n")) {
			if (!line.trim()) continue;
			const chunk = JSON.parse(line) as IndexedChunk;
			const existing = index.chunksByPath.get(chunk.path) ?? [];
			existing.push(chunk);
			index.chunksByPath.set(chunk.path, existing);
		}
		return index;
	}
}
