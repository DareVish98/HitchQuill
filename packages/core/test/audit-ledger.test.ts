import {
	appendFile,
	mkdtemp,
	readdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLedger } from "../src/index.js";

const entry = (action: string, metadata?: Record<string, unknown>) => ({
	actor: "test",
	action,
	effect: "read" as const,
	outcome: "success" as const,
	...(metadata ? { metadata } : {}),
});

async function directory() {
	return mkdtemp(join(tmpdir(), "hitchquill-audit-ledger-"));
}

describe("audit ledger across restarts", () => {
	it("continues the chain when the daemon starts again", async () => {
		const path = join(await directory(), "audit.jsonl");
		const first = new AuditLedger(path);
		await first.record(entry("a"));
		await first.record(entry("b"));
		// A new instance is what a restarted daemon has.
		const second = new AuditLedger(path);
		const third = await second.record(entry("c"));
		expect(third.sequence).toBe(3);
		const lines = (await readFile(path, "utf8")).trim().split("\n");
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[2] ?? "{}").previousHash).toBe(
			JSON.parse(lines[1] ?? "{}").hash,
		);
		expect(await second.verify()).toEqual({ valid: true, records: 3 });
	});

	it("survives a write cut short by a crash, and still catches a removed record", async () => {
		const path = join(await directory(), "audit.jsonl");
		const ledger = new AuditLedger(path);
		await ledger.record(entry("a"));
		await ledger.record(entry("b"));
		await appendFile(path, '{"id":"torn","sequence":3,"hash":"abc'); // no newline
		const restarted = new AuditLedger(path);
		const next = await restarted.record(entry("c"));
		expect(next.sequence).toBe(3);
		const verified = await restarted.verify();
		expect(verified).toMatchObject({ valid: true, records: 3, torn: 1 });
		// Dropping a whole record from the middle breaks the chain.
		const lines = (await readFile(path, "utf8")).split("\n");
		await writeFile(path, [lines[0], lines[2], lines[3], ""].join("\n"));
		expect((await restarted.verify()).valid).toBe(false);
	});

	it("reads old ledgers that start the chain over at every restart", async () => {
		const path = join(await directory(), "audit.jsonl");
		// Two sessions of the old kind: each starts at sequence 1, "genesis".
		await new AuditLedger(path).record(entry("a"));
		await rotateOldChain(path);
		const verified = await new AuditLedger(path).verify();
		expect(verified.valid).toBe(true);
		expect(verified.restarts).toBe(1);
	});

	it("stays one chain when two daemons write the same file", async () => {
		const path = join(await directory(), "audit.jsonl");
		const first = new AuditLedger(path);
		const second = new AuditLedger(path);
		await first.record(entry("a"));
		await second.record(entry("b")); // second started before "a" was written
		await first.record(entry("c"));
		await second.record(entry("d"));
		expect(await first.verify()).toEqual({ valid: true, records: 4 });
		const sequences = (await readFile(path, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).sequence);
		expect(sequences).toEqual([1, 2, 3, 4]);
	});

	it("keeps arrays as arrays when it redacts", async () => {
		const path = join(await directory(), "audit.jsonl");
		const ledger = new AuditLedger(path);
		const record = await ledger.record(
			entry("files", {
				files: ["a.ts", "b.ts", { token: "password=hunter22" }],
				nested: { list: [1, 2] },
			}),
		);
		expect(record.metadata.files).toEqual([
			"a.ts",
			"b.ts",
			{ token: expect.not.stringContaining("hunter22") },
		]);
		expect(Array.isArray(record.metadata.files)).toBe(true);
		expect(record.metadata.nested).toEqual({ list: [1, 2] });
	});
});

/** Appends a second "session" the way the old ledger did: a chain restart. */
async function rotateOldChain(path: string) {
	const { createHash } = await import("node:crypto");
	const body = {
		id: "old-2",
		sequence: 1,
		recordedAt: new Date().toISOString(),
		actor: "test",
		action: "b",
		effect: "read",
		outcome: "success",
		metadata: {},
		previousHash: "genesis",
	};
	const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	await appendFile(path, `${JSON.stringify({ ...body, hash })}\n`);
}

describe("audit ledger rotation", () => {
	it("starts a new file at the size limit, keeps the chain across files, and prunes old ones", async () => {
		const dir = await directory();
		const path = join(dir, "audit.jsonl");
		const ledger = new AuditLedger(path, [], { maxBytes: 600, maxSegments: 2 });
		for (let index = 0; index < 40; index++)
			await ledger.record(entry(`action-${index}`));
		const names = (await readdir(dir)).sort();
		const segments = names.filter((name) => name.startsWith("audit.jsonl."));
		expect(segments.length).toBe(2); // older ones were deleted
		expect(names).toContain("audit.jsonl");
		// What is left is still one unbroken chain, from the oldest kept record on.
		const all = await ledger.verify();
		expect(all.valid).toBe(true);
		expect(all.segments).toBe(3);
		expect(all.records).toBeGreaterThan(5);
		// A restart picks up after the newest record, in the right file.
		const again = new AuditLedger(path, [], { maxBytes: 600, maxSegments: 2 });
		const next = await again.record(entry("after-restart"));
		expect(next.sequence).toBe(41);
		expect((await again.verify()).valid).toBe(true);
		// Verifying only the current file reads far less and is still valid.
		const current = await again.verify({ segments: 1 });
		expect(current.valid).toBe(true);
		expect(current.records).toBeLessThan(all.records);
	});

	it("continues from the newest segment when the current file is gone", async () => {
		const dir = await directory();
		const path = join(dir, "audit.jsonl");
		const ledger = new AuditLedger(path, [], { maxBytes: 300 });
		for (let index = 0; index < 10; index++)
			await ledger.record(entry(`a-${index}`));
		const { rm } = await import("node:fs/promises");
		await rm(path);
		const restarted = new AuditLedger(path, [], { maxBytes: 300 });
		const record = await restarted.record(entry("next"));
		// The records that were in the deleted file are gone; what counts is that
		// the new one links to the last record of the newest segment.
		const names = (await readdir(dir)).filter((n) =>
			n.startsWith("audit.jsonl."),
		);
		const newest = (
			await readFile(join(dir, names.sort().at(-1) ?? ""), "utf8")
		)
			.trim()
			.split("\n")
			.at(-1);
		expect(record.sequence).toBe(JSON.parse(newest ?? "{}").sequence + 1);
		expect(record.previousHash).toBe(JSON.parse(newest ?? "{}").hash);
		expect((await restarted.verify()).valid).toBe(true);
	});

	it("verifies a ledger far larger than a string without reading it whole", async () => {
		const path = join(await directory(), "audit.jsonl");
		const ledger = new AuditLedger(path, [], { maxBytes: 1024 * 1024 * 1024 });
		// One big record: a 3 MB metadata value, as old tool-call records had.
		await ledger.record(entry("big", { prompt: "x".repeat(3 * 1024 * 1024) }));
		await ledger.record(entry("after"));
		expect(await new AuditLedger(path).verify()).toEqual({
			valid: true,
			records: 2,
		});
		// And a restart finds the tail past the big record.
		const next = await new AuditLedger(path).record(entry("again"));
		expect(next.sequence).toBe(3);
	});
});
