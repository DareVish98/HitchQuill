import { describe, expect, it } from "vitest";
import {
	boundedCiRepair,
	ingestCiLog,
	normalizeFindings,
} from "../src/review.js";

describe("review and CI workflows", () => {
	it("keeps actionable findings on changed lines and suppresses duplicates", () => {
		const finding = {
			path: "src/a.ts",
			line: 2,
			severity: "high" as const,
			title: "Null access",
			body: "Value may be undefined",
		};
		const first = normalizeFindings(
			[finding, { ...finding }, { ...finding, line: 9 }],
			{ "src/a.ts": new Set([2]) },
		);
		expect(first).toHaveLength(1);
		expect(
			normalizeFindings(
				[finding],
				{ "src/a.ts": new Set([2]) },
				new Set([first[0]?.fingerprint as string]),
			),
		).toEqual([]);
	});

	it("keeps a stable anchor and fingerprint when context moves lines", () => {
		const finding = {
			path: "src/a.ts",
			line: 2,
			severity: "medium" as const,
			title: "Unchecked result",
			body: "The result is used before validation",
			anchorContext: "const value = lookup().value;",
		};
		const first = normalizeFindings([finding], { "src/a.ts": new Set([2]) });
		const moved = normalizeFindings([{ ...finding, line: 12 }], {
			"src/a.ts": new Set([12]),
		});
		expect(moved[0]?.fingerprint).toBe(first[0]?.fingerprint);
		expect(moved[0]?.anchor).toMatchObject({ path: "src/a.ts", line: 12 });
		expect(moved[0]?.anchor.contextHash).toBe(first[0]?.anchor.contextHash);
	});

	it("redacts and bounds CI logs before analysis", () => {
		const log = ingestCiLog({
			content: `access_token=supersecret\n${"x".repeat(100)}`,
			maxBytes: 40,
		});
		expect(log.content).toContain("access_token=[REDACTED]");
		expect(log.content).not.toContain("supersecret");
		expect(log.ingestedBytes).toBeLessThanOrEqual(40);
		expect(log.truncated).toBe(true);
	});

	it("bounds CI auto-fix loops and requires patch approval", async () => {
		const applied: string[] = [];
		const attempts = await boundedCiRepair({
			maxAttempts: 3,
			diagnose: async (attempt) => ({
				diagnosis: `attempt ${attempt}`,
				patch: `patch ${attempt}`,
			}),
			approvePatch: async () => true,
			applyPatch: async (patch) => {
				applied.push(patch);
			},
			verify: async (attempt) => attempt === 2,
		});
		expect(attempts).toHaveLength(2);
		expect(applied).toEqual(["patch 1", "patch 2"]);
		expect(attempts.status).toBe("passed");
		expect(attempts.blockers).toEqual([]);
	});

	it("requires separate approval for remote retries", async () => {
		const retried: number[] = [];
		const result = await boundedCiRepair({
			maxAttempts: 2,
			diagnose: async () => ({ diagnosis: "retry the failed job" }),
			approvePatch: async () => true,
			applyPatch: async () => undefined,
			approveRetry: async () => false,
			retry: async (attempt) => {
				retried.push(attempt);
			},
			verify: async () => false,
		});
		expect(retried).toEqual([]);
		expect(result.status).toBe("blocked");
		expect(result.blockers).toEqual(["attempt 1: remote CI retry denied"]);
		expect(result[0]?.passed).toBe(false);
	});

	it("ends at the attempt limit with an actionable blocker summary", async () => {
		const result = await boundedCiRepair({
			maxAttempts: 2,
			diagnose: async (attempt) => ({ diagnosis: `failure ${attempt}` }),
			approvePatch: async () => true,
			applyPatch: async () => undefined,
			verify: async () => false,
		});
		expect(result).toHaveLength(2);
		expect(result.status).toBe("exhausted");
		expect(result.blockers[0]).toContain("did not pass after 2 attempt");
	});

	it("enforces a hard ceiling on configured CI repair attempts", async () => {
		const result = await boundedCiRepair({
			maxAttempts: 99,
			diagnose: async (attempt) => ({ diagnosis: `failure ${attempt}` }),
			approvePatch: async () => true,
			applyPatch: async () => undefined,
			verify: async () => false,
		});
		expect(result).toHaveLength(10);
		expect(result.status).toBe("exhausted");
		expect(result.blockers[0]).toContain("after 10 attempt");
	});
});
