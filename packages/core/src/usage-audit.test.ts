import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	bestAvailableCost,
	readUsageAudit,
	usageAuditDirs,
	wholeMicros,
} from "./usage-audit.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const record = (runId: string, cost: number | null) => ({
	version: 1 as const,
	sessionId: "s",
	runId,
	title: "t",
	startedAt: "2026-11-02T10:00:00Z",
	model: "claude-sonnet-5-5",
	usage: {
		inputTokens: 1000,
		outputTokens: 1000,
		model: "claude-sonnet-5-5",
		calls: [
			{ inputTokens: 1000, outputTokens: 1000, model: "claude-sonnet-5-5" },
		],
	},
	estimatedCostUsd: cost,
	priceSnapshot: null,
});

describe("usage audit", () => {
	it("finds the app's folder on each platform, or the one named", () => {
		expect(usageAuditDirs({}, "darwin", "/Users/p")[0]).toBe(
			"/Users/p/Library/Application Support/HitchQuill Code/User/globalStorage/hitchquill-dev.hitchquill/usage-audit/v1",
		);
		expect(usageAuditDirs({}, "linux", "/home/p")[0]).toBe(
			"/home/p/.config/HitchQuill Code/User/globalStorage/hitchquill-dev.hitchquill/usage-audit/v1",
		);
		expect(
			usageAuditDirs({ HITCHQUILL_USAGE_AUDIT_DIR: "/x" }, "linux", "/h"),
		).toEqual(["/x"]);
	});

	it("reads each run once and counts what does not parse", async () => {
		const a = mkdtempSync(join(tmpdir(), "audit-"));
		const b = mkdtempSync(join(tmpdir(), "audit-"));
		dirs.push(a, b);
		writeFileSync(
			join(a, `${"1".repeat(64)}.json`),
			JSON.stringify(record("r1", 1)),
		);
		writeFileSync(
			join(b, `${"2".repeat(64)}.json`),
			JSON.stringify(record("r1", 1)),
		);
		writeFileSync(join(b, `${"3".repeat(64)}.json`), "{");
		writeFileSync(join(b, "notes.txt"), "ignored");
		mkdirSync(join(b, "sub"));
		const read = await readUsageAudit([a, b, join(a, "missing")]);
		expect(read.records).toHaveLength(1);
		expect(read.unreadable).toBe(1);
		expect(read.found).toEqual([a, b]);
	});

	it("keeps a saved run cost and prices a run without one", () => {
		expect(bestAvailableCost(record("r", 2.5) as never).amount).toBe(2.5);
		const priced = bestAvailableCost(record("r", null) as never);
		expect(priced.amount).toBeGreaterThan(0);
		expect(priced.verified).toBe(false);
		expect(wholeMicros(0.3690465)).toBe(0.369047);
	});
});
