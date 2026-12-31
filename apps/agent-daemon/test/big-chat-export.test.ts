import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ExportParts, MAX_EXPORT_PART_CHARS } from "../src/export-parts.js";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { MAX_MESSAGE_BYTES } from "../src/supervisor.js";

/** The heap the exporting process gets: what the daemon died at was larger. */
const HEAP_MB = 320;

function runChild(megabytes: number): Promise<{
	code: number | null;
	stdout: string;
	stderr: string;
}> {
	const entry = fileURLToPath(
		new URL("./support/big-export-child.ts", import.meta.url),
	);
	const child = spawn(
		process.execPath,
		[
			`--max-old-space-size=${HEAP_MB}`,
			"--expose-gc",
			"--import",
			pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
			entry,
		],
		{
			env: { ...process.env, BIG_EXPORT_MB: String(megabytes) },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (data) => {
		stdout += data;
	});
	child.stderr.on("data", (data) => {
		stderr += data;
	});
	return new Promise((resolve) =>
		child.once("exit", (code) => resolve({ code, stdout, stderr })),
	);
}

describe("exporting a big chat", () => {
	it("sends a 32 MB chat in parts within a small heap, all of it", async () => {
		const { code, stdout, stderr } = await runChild(32);
		expect(stderr).not.toContain("out of memory");
		expect(code, stderr).toBe(0);
		const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
			chatChars: number;
			segments: number;
			exportedChars: number;
			messages: number;
			lastContent: string;
			id: string;
			largestReply: number;
			refused: number;
			peakExtra: number;
		};
		expect(result.chatChars).toBeGreaterThanOrEqual(30 * 1024 * 1024);
		// The store keeps it as encrypted archived parts plus an active tail;
		// the export puts every message back, in order.
		expect(result.segments).toBeGreaterThan(0);
		expect(result.id).toBe("atlas");
		expect(result.exportedChars).toBeGreaterThanOrEqual(result.chatChars);
		expect(result.messages).toBeGreaterThan(25_000);
		expect(result.lastContent).toMatch(/^step \d+ "quoted"/);
		// No reply is refused as too large; each is a part, far under the cap.
		expect(result.refused).toBe(0);
		expect(result.largestReply).toBeLessThan(MAX_MESSAGE_BYTES / 4);
		// Its text is two bytes a character (it is not all ASCII): the export,
		// the client's parts and the whole they make are a few copies of it,
		// never the many a clone and a re-encoding of the whole made.
		expect(result.peakExtra).toBeLessThan(6 * 2 * result.chatChars);
	}, 120_000);
});

describe("export parts", () => {
	it("reads back exactly the whole export, in either format", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-export-parts-"));
		const store = new SessionStore(join(root, "sessions.json"), {
			encryptionKey: "export-parts-test-key",
			historyChunkBytes: 1_000,
			activeSessionTargetBytes: 2_500,
		});
		await store.beginRun("atlas", "run-1", "Start with token=abc123secret");
		for (let index = 0; index < 12; index++)
			await store.addMessage("atlas", {
				role: "assistant",
				content: `step ${index} "q" café ${"z".repeat(400)}`,
				runId: "run-1",
			});
		const replies = new Map<number, Record<string, unknown>>();
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => {
				const reply = message as {
					id: number;
					result?: Record<string, unknown>;
				};
				if (reply.result) replies.set(reply.id, reply.result);
			},
			store,
			{ workspaceRoot: root },
		);
		let id = 0;
		const ask = async (params: Record<string, unknown>) => {
			id += 1;
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/export",
				params: { sessionId: "atlas", ...params },
			});
			return replies.get(id) as {
				content: string;
				exportId?: string;
				next?: number;
			};
		};
		for (const format of ["json", "markdown"] as const)
			for (const shareSafe of [true, false]) {
				const whole = (await ask({ format, shareSafe })).content;
				const read: string[] = [];
				let part = await ask({ format, shareSafe, limit: 500 });
				read.push(part.content);
				while (part.next !== undefined) {
					part = await ask({
						format,
						shareSafe,
						limit: 500,
						exportId: part.exportId,
						offset: part.next,
					});
					read.push(part.content);
				}
				expect(read.length).toBeGreaterThan(2);
				expect(read.join("")).toBe(whole);
				expect(whole.includes("abc123secret")).toBe(!shareSafe);
				if (format === "json")
					expect(
						(JSON.parse(whole) as { messages: unknown[] }).messages,
					).toHaveLength(13);
				else expect(whole).toMatch(/^# .*\n\n## user\n\nStart/);
			}
	});

	it("reads an export back in parts across its pieces, then lets it go", () => {
		const parts = new ExportParts();
		const pieces = ["{", '"a":1', "", ',"b":"xyz"', "}"];
		const id = parts.keep(pieces);
		const whole = pieces.join("");
		const read: string[] = [];
		let offset: number | undefined = 0;
		while (offset !== undefined) {
			const part = parts.read(id, offset, 3);
			expect(part.total).toBe(whole.length);
			expect(part.content.length).toBeLessThanOrEqual(3);
			read.push(part.content);
			offset = part.next;
		}
		expect(read.join("")).toBe(whole);
		expect(parts.size).toBe(0);
		expect(() => parts.read(id, 0, 3)).toThrow(/no longer kept/);
	});

	it("never splits a two-unit character between parts", () => {
		const parts = new ExportParts();
		const id = parts.keep(["ab😀cd"]);
		const first = parts.read(id, 0, 3);
		expect(first.content).toBe("ab");
		expect(first.next).toBe(2);
		const second = parts.read(id, first.next ?? 0, 3);
		expect(second.content).toBe("😀c");
		const last = parts.read(id, second.next ?? 0, 3);
		expect(last.content).toBe("d");
		expect(last.next).toBeUndefined();
	});

	it("keeps only a few, drops one not read for a while, caps a part", () => {
		let now = 0;
		const parts = new ExportParts(2, 1_000, () => now);
		const first = parts.keep(["one"]);
		parts.keep(["two"]);
		parts.keep(["three"]);
		expect(parts.size).toBe(2);
		expect(() => parts.read(first, 0, 1)).toThrow(/no longer kept/);
		const big = parts.keep(["x".repeat(MAX_EXPORT_PART_CHARS + 10)]);
		expect(parts.read(big, 0, Number.MAX_SAFE_INTEGER).content.length).toBe(
			MAX_EXPORT_PART_CHARS,
		);
		now = 5_000;
		expect(() => parts.read(big, MAX_EXPORT_PART_CHARS, 10)).toThrow(
			/no longer kept/,
		);
	});
});
