import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { serverGapNote } from "../extension/media/usage-server-note.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the page says what it does not show when the server counts more", () => {
	const note = serverGapNote(500.61, 552.4);
	assert.match(note, /server for this period is \$552/);
	assert.match(note, /The \$51\.79 not shown here/);
	assert.match(
		note,
		/other computers, or from chats removed before HitchQuill kept a record/,
	);
});

test("it says so the other way too, when this computer has more than the server yet", () => {
	const note = serverGapNote(700, 650);
	assert.match(note, /\$650, \$50\.00 less than shown here/);
	assert.match(note, /has not reached the server yet/);
});

test("a gap that is rounding or time zones says nothing", () => {
	assert.equal(serverGapNote(100, 100.5), null);
	assert.equal(serverGapNote(552, 552.4), null);
	// under 2% of a large total is allowed to differ
	assert.equal(serverGapNote(981, 1000), null);
	assert.notEqual(serverGapNote(900, 1000), null);
	// nothing known: nothing said
	assert.equal(serverGapNote(10, undefined), null);
	assert.equal(serverGapNote(undefined, 10), null);
	assert.equal(serverGapNote(Number.NaN, 10), null);
});

test("the Usage tab counts deleted chats from the daemon's ledger and asks the server", () => {
	const usage = read("../extension/src/usage.ts");
	const page = read("../extension/media/library.js");
	// every daemon's ledger is read and turned into chats the audit store records
	assert.match(usage, /getUsageLedger\(\)/);
	assert.match(usage, /if \(present\.has\(entry\.session\.id\)\) continue;/);
	assert.match(usage, /messages: \[\],\s*runs: entry\.runs/);
	// the server's figure is asked per range, at most once a minute, and may be absent
	assert.match(usage, /Date\.now\(\) - this\.serverTotalsAt < 60_000/);
	assert.match(usage, /month: undefined/);
	assert.match(usage, /serverTotals: this\.serverTotals/);
	// the page shows the line under the total, never in the preview
	assert.match(
		page,
		/import \{ serverGapNote \} from "\.\/usage-server-note\.mjs"/,
	);
	assert.match(page, /serverNote\(summary, data\),\s*usageChart\(/);
	assert.match(page, /data\.state === "preview"\) return null/);
});

test("cloud task runs are their own line, counted by the server and added to the total", () => {
	const usage = read("../extension/src/usage.ts");
	const page = read("../extension/media/library.js");
	assert.match(usage, /serverCloud: this\.serverCloud/);
	assert.match(page, /data\.serverCloud\?\.\[summary\.range\]/);
	assert.match(page, /text: "Cloud tasks"/);
	// the headline is this computer's spend plus the cloud's, as the server counts it
	assert.match(page, /totals\.costUsd \+ \(cloud\?\.costUsd \?\? 0\)/);
	// the gap line leaves the cloud out, so it only names what is really missing
	assert.match(
		page,
		/data\.serverCloud\?\.\[summary\.range\]\?\.costUsd \?\? 0/,
	);
});
