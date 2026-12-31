import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	applyClaudeStyleArguments,
	chatToOpen,
	ExitCode,
	main,
	NON_INTERACTIVE_DENIAL,
	opensChatByDefault,
	updateReport,
} from "./index.js";

describe("hqai update", () => {
	const bundled =
		"file:///Applications/HitchQuill%20Code.app/Contents/Resources/app/extensions/hitchquill/cli/index.js";
	it("says the bundled copy updates with the app", () => {
		const report = updateReport(bundled, "0.1.0");
		expect(report.bundledWithApp).toBe(true);
		expect(report.message).toContain("updates with the app");
		expect(
			updateReport(
				"file:///Applications/HitchQuill.app/Contents/Resources/app/dist/cli.js",
				"2.0.66",
			).bundledWithApp,
		).toBe(true);
	});
	it("tells a separate install how to switch to the bundled one", () => {
		const report = updateReport(
			"file:///Users/me/.nvm/lib/node_modules/@hitchquill/cli/dist/index.js",
			"0.1.0",
		);
		expect(report.bundledWithApp).toBe(false);
		expect(report.message).toContain("npm uninstall -g @hitchquill/cli");
	});
});

describe("running hqai with no command", () => {
	const tty = { stdin: true, stdout: true };
	it("opens a chat in a terminal, like claude", () => {
		expect(opensChatByDefault(undefined, {}, tty)).toBe(true);
	});
	it("still prints usage for help, scripts, pipes and JSON", () => {
		expect(opensChatByDefault(undefined, { help: true }, tty)).toBe(false);
		expect(opensChatByDefault(undefined, { json: true }, tty)).toBe(false);
		expect(
			opensChatByDefault(undefined, {}, { stdin: false, stdout: true }),
		).toBe(false);
		expect(
			opensChatByDefault(undefined, {}, { stdin: true, stdout: false }),
		).toBe(false);
		expect(opensChatByDefault("ask", {}, tty)).toBe(false);
	});
});

describe("CLI exit codes", () => {
	it("returns usage without starting the daemon for unknown commands", async () => {
		await expect(main(["not-a-command"], {})).resolves.toBe(ExitCode.usage);
	});

	it("returns deterministic version output successfully", async () => {
		await expect(main(["version", "--json"], {})).resolves.toBe(
			ExitCode.success,
		);
	});

	it("fails closed when self-update has no signed channel", async () => {
		await expect(main(["update", "--json"], {})).resolves.toBe(
			ExitCode.unavailable,
		);
	});

	it("keeps the stdio daemon alive until foreground output completes", async () => {
		const fixture = fileURLToPath(
			new URL("../test/fixture-daemon.mjs", import.meta.url),
		);
		await expect(
			Promise.race([
				main(["ask", "hello", "--jsonl"], {
					HITCHQUILL_DAEMON_COMMAND: process.execPath,
					HITCHQUILL_DAEMON_ARGS: fixture,
				}),
				new Promise<number>((_, reject) =>
					setTimeout(
						() => reject(new Error("foreground response timed out")),
						2_000,
					),
				),
			]),
		).resolves.toBe(ExitCode.success);
	});

	it("answers a sub-agent's approval itself and says why a headless run denied it", async () => {
		const fixture = fileURLToPath(
			new URL("../test/fixture-daemon.mjs", import.meta.url),
		);
		const lines: string[] = [];
		const write = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string | Uint8Array) => {
			lines.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await expect(
				Promise.race([
					main(["run", "child approval", "--jsonl"], {
						HITCHQUILL_DAEMON_COMMAND: process.execPath,
						HITCHQUILL_DAEMON_ARGS: fixture,
					}),
					new Promise<number>((_, reject) =>
						setTimeout(
							() => reject(new Error("sub-agent approval never answered")),
							5_000,
						),
					),
				]),
			).resolves.toBe(ExitCode.success);
		} finally {
			process.stdout.write = write;
		}
		const output = lines.join("");
		expect(output).toContain("child=child-run decision=deny");
		expect(output).toContain(NON_INTERACTIVE_DENIAL.slice(0, 40));
		expect(output).toContain('"requestId":"child-request"');
	});
});

describe("claude-style arguments", () => {
	const tty = { stdin: true, stdout: true };
	const parse = (
		command: string | undefined,
		positionals: string[],
		flags: Record<string, string | boolean | string[]>,
		terminal = tty,
	) => {
		const parsed = { command, positionals, flags };
		applyClaudeStyleArguments(parsed, terminal);
		return parsed;
	};

	it("-p answers once as an agent run", () => {
		expect(parse(undefined, [], { print: "fix the build" })).toMatchObject({
			command: "agent",
			positionals: ["fix the build"],
		});
		expect(parse(undefined, [], { print: true }).command).toBe("agent");
	});

	it("a quoted prompt opens the chat with it; a single unknown word does not", () => {
		expect(parse("fix the failing test", [], {})).toMatchObject({
			command: "chat",
			positionals: ["fix the failing test"],
		});
		expect(parse("tyop", [], {}).command).toBe("tyop");
		expect(
			parse("fix the failing test", [], {}, { stdin: false, stdout: true })
				.command,
		).toBe("fix the failing test");
		expect(parse("fix the failing test", [], { json: true }).command).toBe(
			"fix the failing test",
		);
	});

	it("-c and -r open the chat", () => {
		expect(parse(undefined, [], { continue: true }).command).toBe("chat");
		expect(parse(undefined, [], { resume: "abc" }).command).toBe("chat");
	});
});

describe("which chat hqai chat opens", () => {
	const sessions = new Map([["old", { id: "old" }]]);
	const client = {
		getSession: async (id: string) => sessions.get(id) as never,
		listSessionSummaries: async () =>
			[
				{ id: "a", updatedAt: "2026-01-01T00:00:00Z" },
				{ id: "b", updatedAt: "2026-02-01T00:00:00Z" },
			] as never,
	};

	it("resumes a named chat, the latest one, or offers a picker", async () => {
		await expect(chatToOpen(client, { resume: "old" })).resolves.toEqual({
			sessionId: "old",
			resume: true,
			pick: false,
		});
		await expect(chatToOpen(client, { resume: "gone" })).rejects.toThrow(
			"no chat gone",
		);
		await expect(chatToOpen(client, { continue: true })).resolves.toMatchObject(
			{
				sessionId: "b",
				resume: true,
			},
		);
		await expect(chatToOpen(client, { resume: true })).resolves.toMatchObject({
			pick: true,
			resume: false,
		});
		// --session with a new id still starts a chat under that id.
		await expect(chatToOpen(client, { session: "new-id" })).resolves.toEqual({
			sessionId: "new-id",
			resume: false,
			pick: false,
		});
	});
});
