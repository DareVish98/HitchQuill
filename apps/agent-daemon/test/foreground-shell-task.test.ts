import { describe, expect, it } from "vitest";
import { isForegroundShellTask } from "../src/server.js";

const task = (extra: Record<string, unknown>) =>
	({
		id: "t",
		tool: "task",
		description: "Run tests",
		prompt: "Run npm test",
		subagentType: "shell",
		runInBackground: false,
		...extra,
	}) as never;

describe("foreground shell workers", () => {
	it("keeps a command the parent waits on in the parent", () => {
		expect(isForegroundShellTask("fix the tests", task({}))).toBe(true);
	});

	it("allows background shell workers, other agent types and custom agents", () => {
		expect(isForegroundShellTask("x", task({ runInBackground: true }))).toBe(
			false,
		);
		expect(isForegroundShellTask("x", task({ subagentType: "explore" }))).toBe(
			false,
		);
		expect(isForegroundShellTask("x", task({ definitionId: "mine" }))).toBe(
			false,
		);
	});

	it("honors an explicit request to delegate", () => {
		expect(
			isForegroundShellTask("use a sub-agent to run the tests", task({})),
		).toBe(false);
	});
});
