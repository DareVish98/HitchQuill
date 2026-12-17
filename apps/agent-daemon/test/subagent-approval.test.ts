import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { ProviderEvent } from "../src/provider.js";
import { AgentServer, isClosedPipe } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	params?: {
		sessionId?: string;
		runId?: string;
		event: Record<string, unknown> & { type: string };
	};
};

/** The parent delegates `npm test` to a foreground shell sub-agent, which
 * asks to run a command and reports whatever the approval decision was. */
function delegatingProvider(childResults: string[]) {
	return {
		complete(input: { sessionId: string }) {
			return (async function* (): AsyncGenerator<
				ProviderEvent,
				void,
				string | undefined
			> {
				if (input.sessionId.startsWith("subagent:")) {
					childResults.push(
						(yield {
							type: "tool_request",
							request: {
								id: "child-run",
								tool: "run",
								command: "node",
								args: ["-e", "console.log(1)"],
							},
							reason: "run the tests",
						}) ?? "",
					);
					yield { type: "done" };
					return;
				}
				yield {
					type: "tool_request",
					request: {
						id: "task-1",
						tool: "task",
						description: "Run tests",
						prompt: "Run npm test",
						subagentType: "shell",
						runInBackground: false,
					},
					reason: "delegate",
				};
				yield { type: "done" };
			})();
		},
	};
}

async function harness(childResults: string[]) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-subagent-approval-"));
	const messages: Message[] = [];
	// No session encryption key, like the CLI's one-shot daemon.
	const server = new AgentServer(
		delegatingProvider(childResults) as never,
		(message) => messages.push(message as Message),
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	let nextId = 1;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await server.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => messages.some((message) => message.id === id));
		return messages.find((message) => message.id === id)?.result ?? {};
	};
	const events = (type: string) =>
		messages
			.filter(
				(message) =>
					message.method === "session/update" &&
					message.params?.event.type === type,
			)
			.map((message) => message.params);
	return { call, events };
}

describe("foreground sub-agents", () => {
	it("start without a scheduler encryption key and ask for approval under their own run id", async () => {
		const childResults: string[] = [];
		const { call, events } = await harness(childResults);
		await call("session/prompt", {
			sessionId: "s",
			runId: "parent",
			prompt: "Use a sub-agent to run npm test",
			context: [],
			images: [],
			criteria: [],
			maxFixIterations: 0,
			permissionMode: "review",
		});
		await waitFor(() => events("approval_request").length > 0);
		const [request] = events("approval_request");
		expect(request?.sessionId).toBe("s");
		expect(request?.runId).not.toBe("parent");
		expect(request?.event.parentRunId).toBe("parent");
		await call("approval/decide", {
			sessionId: "s",
			runId: request?.runId,
			requestId: request?.event.requestId,
			decision: "deny",
			reason: "non-interactive",
		});
		await waitFor(() => events("done").length > 0);
		expect(childResults[0]).toBe("User denied this action: non-interactive");
	}, 20_000);
});

describe("a sub-agent's commands follow the permission mode it inherits", () => {
	const prompt = (permissionMode: string) => ({
		sessionId: "s",
		runId: "parent",
		prompt: "Use a sub-agent to run npm test",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode,
	});

	for (const mode of ["bypass", "unrestricted"]) {
		it(`runs without asking in ${mode} mode, as the main chat's own commands do`, async () => {
			const childResults: string[] = [];
			const { call, events } = await harness(childResults);
			await call("session/prompt", prompt(mode));
			// The chat does not wait on its worker: wait for the worker itself.
			await waitFor(() => childResults.length > 0);
			// It ran: no approval was ever asked, and the child saw the output.
			expect(events("approval_request")).toHaveLength(0);
			expect(childResults[0]).toContain("1");
		}, 20_000);
	}

	it("still asks in acceptEdits mode, where commands are not allowed without asking", async () => {
		const childResults: string[] = [];
		const { call, events } = await harness(childResults);
		await call("session/prompt", prompt("acceptEdits"));
		await waitFor(() => events("approval_request").length > 0);
		const [request] = events("approval_request");
		await call("approval/decide", {
			sessionId: "s",
			runId: request?.runId,
			requestId: request?.event.requestId,
			decision: "deny",
		});
		await waitFor(() => events("done").length > 0);
		expect(childResults[0]).toMatch(/denied/i);
	}, 20_000);
});

describe("closed pipes", () => {
	it("recognizes the errors a write gets once the reader is gone", () => {
		expect(isClosedPipe(Object.assign(new Error("x"), { code: "EPIPE" }))).toBe(
			true,
		);
		expect(
			isClosedPipe(Object.assign(new Error("x"), { code: "ENOENT" })),
		).toBe(false);
		expect(isClosedPipe(undefined)).toBe(false);
	});

	it("exits instead of looping when the client's pipes are gone", async () => {
		const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
		const daemon = spawn(
			process.execPath,
			[
				"--import",
				pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
				entry,
			],
			{
				cwd: await mkdtemp(join(tmpdir(), "hitchquill-daemon-pipes-")),
				env: { ...process.env, HITCHQUILL_PROVIDER: "local" },
				stdio: "pipe",
			},
		);
		const exited = new Promise<number | null>((resolve) =>
			daemon.once("exit", (code) => resolve(code)),
		);
		const initialize = (id: number) =>
			`${JSON.stringify({
				jsonrpc: "2.0",
				id,
				method: "initialize",
				params: {
					protocolVersion: "0.1",
					clientInfo: { name: "test", version: "0" },
					capabilities: {},
				},
			})}\n`;
		await new Promise<void>((resolve) => {
			daemon.stdout.once("data", () => resolve());
			daemon.stdin.write(initialize(1));
		});
		// The client dies: its read ends vanish, but its write end stays open
		// (as when another process inherited the pipe).
		daemon.stdout.destroy();
		daemon.stderr.destroy();
		daemon.stdin.write(initialize(2));
		const timer = setTimeout(() => daemon.kill("SIGKILL"), 15_000);
		try {
			expect(await exited).toBe(0);
		} finally {
			clearTimeout(timer);
		}
	}, 30_000);
});
