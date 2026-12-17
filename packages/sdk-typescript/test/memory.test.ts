import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	describeEvent,
	MEMORY_READ_LIMIT,
	memoryMentionsBranches,
	readUserMemory,
} from "../src/index.js";

function memoryFile(text: string | Buffer): string {
	const dir = mkdtempSync(join(tmpdir(), "memory-"));
	mkdirSync(join(dir, ".hitchquill"));
	const path = join(dir, ".hitchquill", "MEMORY.md");
	writeFileSync(path, text);
	return path;
}

const TEMPLATE = `# HitchQuill memory

Write preferences here that HitchQuill should follow across chats and repositories.
Keep instructions short and specific; HitchQuill reads the first 4,000 characters on each turn.
Do not put passwords, tokens, or other secrets here.

<!-- Examples (remove this comment and edit to suit your preferences):
- Do not post progress updates on Jira tickets unless I ask.
-->
`;

describe("readUserMemory", () => {
	it("reads what the person wrote, as much as HitchQuill reads of it", async () => {
		const mine = "My alias is jdoe. Name branches {alias}-{ticket}-{brief}.";
		expect(
			await readUserMemory({ path: memoryFile(`${TEMPLATE}\n${mine}\n`) }),
		).toContain(mine);
		const long = await readUserMemory({
			path: memoryFile(`${mine}\n${"x".repeat(9_000)}`),
		});
		expect(long?.length).toBe(MEMORY_READ_LIMIT);
	});

	it("sends nothing for a missing file, the untouched template, or an empty one", async () => {
		expect(
			await readUserMemory({
				path: join(tmpdir(), "no-such-dir", "MEMORY.md"),
			}),
		).toBeUndefined();
		expect(
			await readUserMemory({ path: memoryFile(TEMPLATE) }),
		).toBeUndefined();
		expect(
			await readUserMemory({ path: memoryFile("  \n\n ") }),
		).toBeUndefined();
	});

	it("sends nothing from a file too big for HitchQuill to read at all", async () => {
		expect(
			await readUserMemory({ path: memoryFile(Buffer.alloc(64_001, "a")) }),
		).toBeUndefined();
	});
});

describe("memoryMentionsBranches", () => {
	it("is true only when the memory talks about branches", () => {
		expect(memoryMentionsBranches(undefined)).toBe(false);
		expect(memoryMentionsBranches("Keep MR descriptions short.")).toBe(false);
		expect(memoryMentionsBranches("Branch names start with my alias.")).toBe(
			true,
		);
		expect(memoryMentionsBranches("name my branches {alias}-{ticket}")).toBe(
			true,
		);
	});
});

describe("a renamed branch in the event feed", () => {
	it("is said in words", () => {
		expect(
			describeEvent({
				type: "agent-run.progress",
				payload: { branch: "jdoe-PROJ-1234-Fix-it" },
			}),
		).toBe("branch is jdoe-PROJ-1234-Fix-it");
		expect(
			describeEvent({
				type: "agent-run.progress",
				payload: { toolCalls: 3, elapsedSeconds: 9, branch: "x" },
			}),
		).toBe("3 tool calls, 9s");
	});
});
