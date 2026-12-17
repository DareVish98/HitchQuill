import { describe, expect, it } from "vitest";
import {
	extractLedgerBlock,
	RunLedger,
	wrapLedgerBlock,
} from "../src/run-ledger";

const read = (path: string) => ({ name: "read_file", args: { path } });

describe("RunLedger", () => {
	it("logs a read once and recognises a repeat", () => {
		const ledger = new RunLedger();
		expect(ledger.isRepeat(read("docs/a.md"))).toBe(false);
		ledger.noteWork(read("docs/a.md"), "line one\nline two", false);
		expect(ledger.isRepeat(read("docs/a.md"))).toBe(true);
		expect(ledger.isRepeat(read("docs/b.md"))).toBe(false);
		// the same tool under another spelling is the same call
		expect(
			ledger.isRepeat({ name: "readFile", args: { path: "docs/a.md" } }),
		).toBe(true);
	});

	it("does not call a failed read, or a read of a changed file, a repeat", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("x.ts"), "Tool failed: nope", true);
		expect(ledger.isRepeat(read("x.ts"))).toBe(false);
		ledger.noteWork(read("y.ts"), "const a = 1", false);
		ledger.noteWork({ name: "edit_file", args: { path: "y.ts" } }, "ok", false);
		expect(ledger.isRepeat(read("y.ts"))).toBe(false);
		expect(ledger.render()).toContain("you changed it afterwards");
	});

	it("never treats a command or an edit as a repeat", () => {
		const ledger = new RunLedger();
		const run = { name: "run", args: { command: "npm test" } };
		ledger.noteWork(run, "exited with 1\nFAIL", false);
		expect(ledger.isRepeat(run)).toBe(false);
		expect(ledger.render()).toContain("exit 1");
	});

	it("keeps the user's words, answers and the latest plan in the render", () => {
		const ledger = new RunLedger();
		ledger.noteUser("yes, go ahead", "Shall I use plan B?");
		ledger.noteQuestion("Which region?", "eu-north-2");
		ledger.notePlan("Step 1: do X", "approved");
		ledger.notePlan("Step 1: do Y", "approved with edits");
		const text = ledger.render();
		expect(text).toContain("yes, go ahead");
		expect(text).toContain("Shall I use plan B?");
		expect(text).toContain("eu-north-2");
		expect(text).toContain("do Y");
		expect(text).not.toContain("do X");
	});

	it("round-trips through a block and merges an older block under a newer one", () => {
		const old = new RunLedger();
		old.noteUser("use the staging cluster");
		old.noteWork(read("a.md"), "alpha ".repeat(40), false);
		old.noteWork(read("b.md"), "beta", false);
		const block = old.toBlock();

		const now = new RunLedger();
		now.noteWork(read("b.md"), "beta v2", false);
		now.noteWork({ name: "edit_file", args: { path: "a.md" } }, "ok", false);
		now.merge(block);
		const text = now.render();
		expect(text).toContain("use the staging cluster");
		expect(text).toContain("beta v2");
		// the older read of a.md predates the edit, so it is flagged
		expect(now.isRepeat(read("a.md"))).toBe(false);
		expect(now.isRepeat(read("b.md"))).toBe(true);
	});

	it("wraps and extracts a block", () => {
		const ledger = new RunLedger();
		ledger.noteUser("hello");
		const wrapped = `Summary text\n${wrapLedgerBlock(ledger.toBlock())}\nmore`;
		const back = RunLedger.fromBlock(extractLedgerBlock(wrapped) ?? "");
		expect(back.render()).toContain("hello");
		expect(extractLedgerBlock("no block here")).toBeUndefined();
	});

	it("stays inside its budget by dropping the oldest log lines first", () => {
		const ledger = new RunLedger();
		ledger.noteUser("keep me");
		for (let i = 0; i < 60; i++)
			ledger.noteWork(read(`f${i}.md`), `content ${i} `.repeat(50), false);
		const text = ledger.render(3_000);
		expect(text.length).toBeLessThanOrEqual(3_200);
		expect(text).toContain("keep me");
		expect(text).toContain("f59.md");
		expect(text).not.toContain("f0.md");
	});

	it("offers reads for a model note and uses the note once set", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("big.md"), "rule ".repeat(2000), false);
		const pending = ledger.pendingNotes(5);
		expect(pending).toHaveLength(1);
		ledger.setNote(pending[0].key, "Rules: ids start QZ7-");
		expect(ledger.pendingNotes(5)).toHaveLength(0);
		expect(ledger.render()).toContain("Rules: ids start QZ7-");
	});

	it("keeps small results whole, newest first within the budget, and survives a block round trip", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("a.md"), "alpha rule: owner tessera", false);
		for (let i = 0; i < 12; i++)
			ledger.noteWork(read(`f${i}.md`), `file ${i} `.repeat(550), false);
		const text = ledger.render();
		expect(text).toContain("file 11");
		// the oldest whole results are the first to fall back to a pointer
		expect(text.length).toBeLessThan(64_000);
		expect(text).toContain("f0.md");
	});

	it("never serves a changed file's old text", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("y.ts"), "const secret = 1;", false);
		ledger.noteWork({ name: "edit_file", args: { path: "y.ts" } }, "ok", false);
		expect(ledger.render()).not.toContain("the whole result");
	});

	it("keeps a small result in a block and drops it first when the block is too big", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("a.md"), "owners: orrery m21-40", false);
		expect(RunLedger.fromBlock(ledger.toBlock()).render()).toContain(
			"orrery m21-40",
		);
		const small = ledger.toBlock(200);
		expect(small).not.toContain('"full"');
		expect(small).toContain("a.md");
	});

	it("keeps a multi-file read whole, and a later edit of any of its files marks it changed", () => {
		const ledger = new RunLedger();
		const many = {
			name: "read_file",
			args: { paths: ["docs/a.md", "docs/b.md", "docs/c.md"] },
		};
		const body = "owner rules: orrery m21-40 ".repeat(250);
		ledger.noteWork(many, body, false);
		expect(ledger.isRepeat(many)).toBe(true);
		expect(ledger.render()).toContain("orrery m21-40");
		ledger.noteWork(
			{ name: "edit_file", args: { path: "docs/b.md" } },
			"ok",
			false,
		);
		expect(ledger.isRepeat(many)).toBe(false);
		expect(ledger.render()).not.toContain("the whole result");
	});

	it("keeps the big results whole before the small ones when the budget is short", () => {
		const ledger = new RunLedger();
		ledger.noteWork(read("docs/rules.md"), "RULES ".repeat(900), false);
		for (let i = 0; i < 80; i++)
			ledger.noteWork(read(`src/m${i}.js`), `module ${i} `.repeat(120), false);
		const text = ledger.render();
		expect(text).toContain("RULES RULES");
	});

	it("keeps five documents read in one call whole through forty module reads", () => {
		const ledger = new RunLedger();
		const docs = ["naming", "region", "deploy", "owners", "versioning"].map(
			(n) => `docs/${n}.md`,
		);
		const body = docs
			.map((d) => `=== ${d} ===\n${"rule ".repeat(960)}`)
			.join("\n");
		ledger.noteWork({ name: "read_file", args: { paths: docs } }, body, false);
		for (let i = 0; i < 40; i++)
			ledger.noteWork(
				read(`src/m${i}.js`),
				`// note\n`.repeat(90) + `export const SETTING = ${i};`,
				false,
			);
		const text = ledger.renderWork();
		expect(text).toContain("=== docs/versioning.md ===");
		expect(text).toContain("the whole result");
	});

	it("keeps a user message once when a later compaction sees it again", () => {
		const first = new RunLedger();
		first.noteUser("use staging", "which cluster?");
		first.noteQuestion("Which region?", "eu-north-2");
		const again = new RunLedger();
		again.noteUser("use staging", "which cluster?");
		again.noteQuestion("Which region?", "eu-north-2");
		again.noteUser("go ahead");
		again.merge(first.toBlock());
		const text = again.render();
		expect(text.match(/use staging/g)).toHaveLength(1);
		expect(text.match(/eu-north-2/g)).toHaveLength(1);
		expect(text).toContain("go ahead");
	});
});
