import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type SearchResult = {
	indexedFiles: number;
	results: Array<{ path: string; lines: string; preview: string }>;
};

type Update = {
	method?: string;
	params: { runId?: string; event: { type: string; result?: string } };
};

const created: string[] = [];

afterEach(async () => {
	// The daemon may still be saving its last turn in there.
	for (const path of created.splice(0))
		await rm(path, {
			recursive: true,
			force: true,
			maxRetries: 20,
			retryDelay: 50,
		});
});

async function temporary(prefix: string): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), prefix));
	created.push(path);
	return path;
}

/** A daemon on `root` whose every turn makes one semanticSearch call. Its own
 * state lives outside the workspace so that it is never what gets indexed. */
async function searcher(root: string, query: string) {
	const state = await temporary("hitchquill-semantic-state-");
	const messages: Update[] = [];
	const server = new AgentServer(
		new DeterministicFakeProvider({
			events: [
				{
					type: "tool_request",
					request: { id: "search", tool: "semanticSearch", query, limit: 10 },
					reason: "find relevant code",
				},
				{ type: "done" },
			],
		}),
		(message) => messages.push(message as Update),
		new SessionStore(join(state, "sessions.json")),
		{
			workspaceRoot: root,
			checkpointRoot: join(state, "checkpoints"),
			harnesses: { defaultHarnessId: "native" },
		},
	);
	let turn = 0;
	return async (): Promise<SearchResult> => {
		turn++;
		const runId = randomUUID();
		const events = () =>
			messages
				.filter(
					(message) =>
						message.method === "session/update" &&
						message.params.runId === runId,
				)
				.map((message) => message.params.event);
		await server.receive({
			jsonrpc: "2.0",
			id: turn,
			method: "session/prompt",
			params: { sessionId: randomUUID(), runId, prompt: "search" },
		});
		await expect
			.poll(() => events().some((event) => event.type === "done"), {
				timeout: 10_000,
			})
			.toBe(true);
		const result = events().find((event) => event.type === "tool_result");
		return JSON.parse(result?.result ?? "");
	};
}

const indexFile = (root: string) =>
	join(root, ".hitchquill", "index", "embeddings.jsonl");

async function workspace(): Promise<string> {
	const root = await temporary("hitchquill-semantic-root-");
	await writeFile(join(root, "edited.ts"), "function parseInvoice() {}\n");
	await writeFile(join(root, "deleted.ts"), "function parseInvoiceOld() {}\n");
	await writeFile(join(root, "same.ts"), "function bakeCake() {}\n");
	return root;
}

async function changeFiles(root: string): Promise<void> {
	await writeFile(
		join(root, "edited.ts"),
		"// moved\n\nfunction parseInvoiceTotals() {}\n",
	);
	await rm(join(root, "deleted.ts"));
	await mkdir(join(root, "src"));
	await writeFile(
		join(root, "src", "added.ts"),
		"function parseInvoiceTax() {}\n",
	);
}

function expectCurrent(found: SearchResult): void {
	const byPath = new Map(found.results.map((item) => [item.path, item]));
	expect([...byPath.keys()].sort()).toEqual([
		"edited.ts",
		"same.ts",
		"src/added.ts",
	]);
	expect(byPath.get("edited.ts")?.preview).toContain("parseInvoiceTotals");
	expect(byPath.get("edited.ts")?.lines).toMatch(/^3-/);
	expect(found.indexedFiles).toBe(3);
}

describe("semanticSearch freshness", () => {
	it("sees edited, added and deleted files in a running daemon", async () => {
		const root = await workspace();
		const search = await searcher(root, "parse invoice");
		expect((await search()).indexedFiles).toBe(3);
		await changeFiles(root);
		expectCurrent(await search());
	});

	it("sees changes made while no daemon was running", async () => {
		const root = await workspace();
		await (await searcher(root, "parse invoice"))();
		await changeFiles(root);
		expectCurrent(await (await searcher(root, "parse invoice"))());
		// And what it found is what the next daemon starts from.
		const saved = await readFile(indexFile(root), "utf8");
		expect(saved).toContain("parseInvoiceTax");
		expect(saved).not.toContain("parseInvoiceOld");
	});

	it("writes the index again only when a file changed", async () => {
		const root = await workspace();
		const search = await searcher(root, "parse invoice");
		await search();
		const longAgo = new Date("2020-01-01T00:00:00Z");
		await utimes(indexFile(root), longAgo, longAgo);
		await search();
		await (await searcher(root, "parse invoice"))();
		expect((await stat(indexFile(root))).mtime).toEqual(longAgo);
		await changeFiles(root);
		await search();
		expect((await stat(indexFile(root))).mtime).not.toEqual(longAgo);
	});

	it("rebuilds an index saved by an older version", async () => {
		const root = await workspace();
		await mkdir(join(root, ".hitchquill", "index"), { recursive: true });
		await writeFile(
			indexFile(root),
			JSON.stringify({
				path: "gone.ts",
				startLine: 1,
				endLine: 1,
				content: "function parseInvoice() {}",
				contentHash: "0",
				vector: new Array(256).fill(1 / 16),
			}),
		);
		await changeFiles(root);
		expectCurrent(await (await searcher(root, "parse invoice"))());
	});

	it("still answers when the index cannot be saved", async () => {
		const root = await workspace();
		// A file where the folder should go.
		await mkdir(join(root, ".hitchquill"), { recursive: true });
		await writeFile(join(root, ".hitchquill", "index"), "");
		const search = await searcher(root, "parse invoice");
		await search();
		await changeFiles(root);
		expectCurrent(await search());
	});
});
