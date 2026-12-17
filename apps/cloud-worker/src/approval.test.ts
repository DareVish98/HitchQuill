import type { AgentEvent } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { maskSecrets, summarizeApproval } from "./approval.js";

describe("maskSecrets", () => {
	it("hides what looks like a secret and leaves the rest", () => {
		expect(maskSecrets("NPM_TOKEN=abc123 pnpm install")).toBe(
			"NPM_TOKEN=*** pnpm install",
		);
		expect(
			maskSecrets("curl -H 'Authorization: Bearer abcdefgh12345678' x"),
		).toContain("Bearer ***");
		expect(maskSecrets("git clone https://user:hunter2@host/g/p.git")).toBe(
			"git clone https://user:***@host/g/p.git",
		);
		expect(maskSecrets("tool --api-key abcdef")).toBe("tool --api-key ***");
		expect(maskSecrets(`x ${"a".repeat(40)} y`)).toBe("x *** y");
		expect(maskSecrets("pnpm -r build && pnpm test")).toBe(
			"pnpm -r build && pnpm test",
		);
	});
});

describe("summarizeApproval", () => {
	const ask = (extra: object) =>
		({
			type: "approval_request",
			requestId: "a",
			reason: "the reason",
			effect: "execute",
			...extra,
		}) as Extract<AgentEvent, { type: "approval_request" }>;
	it("says the command, else the reason, on one line, short", () => {
		expect(summarizeApproval(ask({ command: "git", args: ["status"] }))).toBe(
			"git status",
		);
		expect(summarizeApproval(ask({}))).toBe("the reason");
		expect(summarizeApproval(ask({ reason: "a\n\n  b" }))).toBe("a b");
		const long = summarizeApproval(
			ask({ command: `echo ${"word ".repeat(100)}` }),
		);
		expect(long.length).toBe(240);
		expect(long.endsWith("...")).toBe(true);
	});
});
