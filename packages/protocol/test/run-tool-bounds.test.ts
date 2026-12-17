import { describe, expect, it } from "vitest";
import { ToolRequest } from "../src/index.js";

const run = (extra: Record<string, unknown>) =>
	ToolRequest.safeParse({ id: "t", tool: "run", command: "ls", ...extra });

describe("the run tool's fields are bounded", () => {
	it("accepts an ordinary call", () => {
		const parsed = run({
			args: ["-la", "src"],
			cwd: "src",
			env: { CI: "1" },
			timeoutMs: 120_000,
			outputCapBytes: 1_000_000,
		});
		expect(parsed.success).toBe(true);
	});

	it("refuses an enormous command, argument list, argument or cwd", () => {
		expect(run({ command: "x".repeat(4097) }).success).toBe(false);
		expect(run({ args: Array.from({ length: 1025 }, () => "a") }).success).toBe(
			false,
		);
		expect(run({ args: ["x".repeat(262_145)] }).success).toBe(false);
		expect(run({ cwd: "x".repeat(4097) }).success).toBe(false);
	});

	it("refuses too many or too large environment variables", () => {
		const many = Object.fromEntries(
			Array.from({ length: 257 }, (_, index) => [`V${index}`, "1"]),
		);
		expect(run({ env: many }).success).toBe(false);
		expect(run({ env: { A: "x".repeat(32_769) } }).success).toBe(false);
		expect(run({ env: { ["K".repeat(257)]: "1" } }).success).toBe(false);
	});

	it("refuses a timeout or output cap beyond any sensible use", () => {
		expect(run({ timeoutMs: 86_400_001 }).success).toBe(false);
		expect(run({ outputCapBytes: 268_435_457 }).success).toBe(false);
		expect(run({ timeoutMs: 86_400_000 }).success).toBe(true);
	});
});
