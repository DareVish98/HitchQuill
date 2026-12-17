import { readFileSync } from "node:fs";
import { SubagentListParams } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import {
	COMPACT_OBJECTIVE_CHARS,
	COMPACT_RESULT_CHARS,
	compactSubagentForList,
} from "../src/subagent-list-view.js";

// The Agents view asked for every sub-agent run, full reports included, every
// two seconds: about 70 MB a minute for a few hundred finished runs, which got
// the window disconnected for falling behind. A status view needs who and how
// it ended; the whole report is subagent/get.

function run(index: number, size = 8_000) {
	return {
		id: `run-${index}`,
		parentRunId: "parent",
		sessionId: "s1",
		definitionId: "explore",
		objective: `Investigate item ${index}. ${"detail ".repeat(400)}`,
		mode: "background",
		status: "completed",
		model: "databricks-claude-sonnet-5-5",
		tools: ["readFile", "grepSearch", "listDir"],
		tokenBudget: 100_000,
		tokensUsed: 5_000,
		executionProfile: "read-only",
		createdAt: "2026-11-13T10:00:00.000Z",
		updatedAt: "2026-11-13T10:05:00.000Z",
		result: `Report ${index}. ${"finding ".repeat(size / 8)}`,
		evidence: [{ criterion: "c", artifact: "a".repeat(500) }],
	};
}

describe("compact sub-agent list", () => {
	it("keeps who and how it ended, and shortens the text", () => {
		const compact = compactSubagentForList(run(1));
		expect(compact.id).toBe("run-1");
		expect(compact.status).toBe("completed");
		expect(compact.model).toBe("databricks-claude-sonnet-5-5");
		expect(compact.sessionId).toBe("s1");
		expect(compact.createdAt).toBe("2026-11-13T10:00:00.000Z");
		expect(compact.objective.length).toBeLessThanOrEqual(
			COMPACT_OBJECTIVE_CHARS + 1,
		);
		expect(compact.result?.length).toBeLessThanOrEqual(
			COMPACT_RESULT_CHARS + 1,
		);
		expect(compact.objective.endsWith("…")).toBe(true);
		expect(compact.evidence).toEqual([]);
		expect(compact.tools).toEqual([]);
	});

	it("leaves short text alone and does not invent a result", () => {
		const compact = compactSubagentForList({
			...run(2),
			objective: "Short task",
			result: undefined,
			error: "boom",
		});
		expect(compact.objective).toBe("Short task");
		expect(compact.result).toBeUndefined();
		expect(compact.error).toBe("boom");
	});

	it("is a small fraction of the full list", () => {
		const runs = Array.from({ length: 300 }, (_, index) => run(index));
		const full = JSON.stringify(runs).length;
		const compact = JSON.stringify(runs.map(compactSubagentForList)).length;
		expect(full).toBeGreaterThan(3_000_000);
		expect(compact).toBeLessThan(full / 5);
	});

	it("is something a client can ask for, and the daemon answers it", () => {
		expect(SubagentListParams.parse({ compact: true }).compact).toBe(true);
		expect(SubagentListParams.parse({}).compact).toBeUndefined();
		const server = readFileSync(
			new URL("../src/server.ts", import.meta.url),
			"utf8",
		);
		expect(server).toMatch(
			/params\.compact \? runs\.map\(compactSubagentForList\) : runs/,
		);
	});
});
