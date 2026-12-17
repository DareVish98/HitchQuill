import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { clearTranscripts } from "../src/transcript-cache.js";
import { waitFor } from "./support/wait-for.js";

// A turn that did real work (narration, a read, a command, an edit) and then
// stopped must stay in the model's history for whatever comes next: a typed
// "continue", the Resume button, "Retry with what was done", including
// across a daemon restart.

type Seen = {
	prompt: string;
	history: Array<{
		id: string;
		role: string;
		content: string;
		runId?: string;
		toolCallId?: string;
		toolRequest?: { id: string; tool: string };
		metadata?: Record<string, unknown>;
	}>;
};
type Wire = {
	id?: unknown;
	error?: unknown;
	params?: { runId?: string; event?: { type?: string; requestId?: string } };
};
type Kind = "provider" | "thrown" | "cancel" | "shutdown" | "crash";
type Path = "followup" | "resume" | "retry";

const LONG_COMMAND = [
	"-e",
	"console.log('partial-line'); setTimeout(() => {}, 30000)",
];

function scriptedProvider(kind: Kind, seen: Seen[], state: { calls: number }) {
	return {
		async *complete(prompt: Seen) {
			state.calls++;
			if (state.calls > 1) {
				seen.push(
					structuredClone({ prompt: prompt.prompt, history: prompt.history }),
				);
				yield { type: "text" as const, text: "Picking up from there." };
				yield { type: "done" as const };
				return;
			}
			yield { type: "text" as const, text: "Reading a.txt first." };
			yield {
				type: "tool_request" as const,
				request: { id: "t1", tool: "readFile", path: "a.txt" },
				reason: "inspect",
			};
			yield { type: "text" as const, text: "Now running the script." };
			yield {
				type: "tool_request" as const,
				request: {
					id: "t2",
					tool: "run",
					command: process.execPath,
					args: ["-e", "console.log('hi')"],
				},
				reason: "check",
			};
			yield {
				type: "tool_request" as const,
				request: {
					id: "t3",
					tool: "writeFile",
					path: "b.txt",
					content: "beta\n",
				},
				reason: "edit",
			};
			if (kind === "provider") {
				yield { type: "text" as const, text: "Halfway through" };
				throw new Error(
					"provider completion returned 503 after 5 retries: overloaded",
				);
			}
			if (kind === "thrown") throw new TypeError("stream parser exploded");
			yield {
				type: "tool_request" as const,
				request: {
					id: "t4",
					tool: "run",
					command: process.execPath,
					args: LONG_COMMAND,
				},
				reason: "long build",
			};
			yield { type: "done" as const };
		},
	};
}

const servers: AgentServer[] = [];
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.shutdown()));
});

async function scenario(kind: Kind, path: Path, restart: boolean) {
	const root = await mkdtemp(join(tmpdir(), `hitchquill-resume-${kind}-`));
	await writeFile(join(root, "a.txt"), "alpha\n");
	const storePath = join(root, "sessions.json");
	const seen: Seen[] = [];
	const state = { calls: 0 };
	const events: Array<Wire> = [];
	const make = () => {
		const server = new AgentServer(
			scriptedProvider(kind, seen, state) as never,
			(message) => events.push(message as Wire),
			new SessionStore(storePath),
			{
				workspaceRoot: root,
				commandPolicy: "always-run",
				userMemoryPath: join(root, "no-memory.md"),
			},
		);
		servers.push(server);
		return server;
	};
	const terminal = (runId: string) =>
		events.some(
			(message) =>
				message.params?.runId === runId &&
				["done", "error"].includes(message.params?.event?.type),
		);
	let server = make();
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: {
			sessionId: "s1",
			runId: "r1",
			prompt: "do the work",
			permissionMode: "unrestricted",
		},
	});
	if (kind === "cancel" || kind === "shutdown" || kind === "crash")
		await waitFor(() =>
			events.some(
				(message) =>
					message.params?.event?.type === "tool_output" &&
					message.params.event.requestId === "t4",
			),
		);
	if (kind === "cancel")
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/cancel",
			params: { sessionId: "s1" },
		});
	if (kind === "shutdown") {
		await server.shutdown();
		servers.splice(servers.indexOf(server), 1);
	}
	if (kind !== "shutdown" && kind !== "crash")
		await waitFor(() => terminal("r1"));
	// A crash leaves the first daemon wedged mid-command; a second daemon
	// on the same store takes over.
	if (restart || kind === "shutdown" || kind === "crash") {
		if (restart && kind !== "crash") {
			await server.shutdown();
			servers.splice(servers.indexOf(server), 1);
		}
		server = make();
	}
	if (path === "followup")
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/prompt",
			params: {
				sessionId: "s1",
				runId: "r2",
				prompt: "continue",
				permissionMode: "unrestricted",
			},
		});
	else
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/resume",
			params: {
				sessionId: "s1",
				runId: "r1",
				newRunId: "r2",
				intent: path,
				permissionMode: "unrestricted",
			},
		});
	expect(events.find((message) => message.id === 3)?.error).toBeUndefined();
	await waitFor(() => terminal("r2"));
	const store = new SessionStore(storePath);
	return { seen, events, store };
}

const stopWords: Record<Kind, RegExp> = {
	provider: /failed with: provider completion returned 503/,
	thrown: /failed with: stream parser exploded/,
	cancel: /stopped before finishing \(cancelled by client\)/,
	shutdown: /interrupted \(daemon shut down before the run completed\)/,
	crash: /interrupted \(daemon restarted before the run completed\)/,
};

describe("resuming a stopped turn keeps everything it did", () => {
	const kinds: Kind[] = ["provider", "thrown", "cancel", "shutdown", "crash"];
	const paths: Path[] = ["followup", "resume", "retry"];
	for (const kind of kinds)
		for (const path of paths)
			for (const restart of kind === "crash" || kind === "shutdown"
				? [true]
				: [false, true])
				it(`${kind} → ${path}${restart ? " after a daemon restart" : ""}`, async () => {
					const { seen, store } = await scenario(kind, path, restart);
					expect(seen).toHaveLength(1);
					const history = seen[0]?.history ?? [];
					const calls = history
						.filter((message) => message.toolRequest)
						.map((message) => message.toolRequest?.id);
					const long = ["cancel", "shutdown", "crash"].includes(kind);
					expect(calls).toEqual(
						long ? ["t1", "t2", "t3", "t4"] : ["t1", "t2", "t3"],
					);
					const results = new Map(
						history
							.filter((message) => message.role === "tool")
							.map((message) => [message.toolCallId, message.content]),
					);
					expect(results.get("t1")).toContain("alpha");
					expect(results.get("t2")).toContain("hi");
					expect(results.get("t3")).toContain("b.txt");
					const narration = history
						.filter((message) => message.role === "assistant")
						.map((message) => message.content)
						.join("\n");
					expect(narration).toContain("Reading a.txt first.");
					expect(narration).toContain("Now running the script.");
					if (kind === "provider")
						expect(narration).toContain("Halfway through");
					if (kind === "cancel" || kind === "shutdown") {
						// The interrupted command keeps its partial output.
						expect(results.get("t4")).toMatch(/^Tool interrupted:/);
						expect(results.get("t4")).toContain("partial-line");
					}
					if (kind === "crash") {
						// The next start settles the orphan call, so the chat and every
						// later replay say the same thing about it.
						expect(results.get("t4")).toMatch(
							/^Tool interrupted: the app restarted/,
						);
					}
					// The stopped turn ends with a clearly marked outcome note,
					// right before the new request.
					const note = history.at(-2);
					expect(note).toMatchObject({
						role: "user",
						runId: "r1",
						metadata: { runOutcome: true },
					});
					expect(note?.content).toMatch(/^\[Previous turn stopped: /);
					expect(note?.content).toMatch(stopWords[kind]);
					expect(note?.content).toContain(
						long
							? `Last step: run ${process.execPath}`
							: "Last step: writeFile b.txt (completed)",
					);
					if (["cancel", "shutdown", "crash"].includes(kind))
						expect(note?.content).toContain("interrupted before it finished");
					expect(note?.content).toContain("files may already be modified");
					// No separate digest is prepended when the whole turn is present.
					expect(
						history.some((message) => message.metadata?.failureRecovery),
					).toBe(false);
					const last = history.at(-1);
					expect(last?.role).toBe("user");
					expect(last?.runId).toBe("r2");
					if (path === "followup") expect(last?.content).toBe("continue");
					if (path === "resume")
						expect(last?.content).toMatch(/^Resume the stopped turn:/);
					if (path === "retry") {
						expect(last?.content).toMatch(/^Try my previous request again/);
						expect(last?.content).toContain("do the work");
					}
					// The stopped turn itself is untouched (its work log stays).
					const session = await store.get("s1");
					expect(session?.runs.map((run) => run.id)).toEqual(["r1", "r2"]);
					expect(
						session?.messages.filter((message) => message.runId === "r1")
							.length,
					).toBeGreaterThanOrEqual(7);
					if (path !== "followup")
						expect(
							session?.messages.find(
								(message) => message.runId === "r2" && message.role === "user",
							)?.metadata,
						).toMatchObject({ resumeOf: "r1", resumeIntent: path });
				}, 20_000);
});

describe("prompt-cache prefix across a stopped turn", () => {
	function sse(...events: unknown[]): Response {
		return new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
			{ status: 200 },
		);
	}
	const usage = {
		choices: [{}],
		usage: { prompt_tokens: 100, completion_tokens: 5 },
	};
	const text = (value: string) =>
		sse({ choices: [{ delta: { content: value } }] }, usage);
	const call = (id: string, name: string, args: unknown, narration = "") =>
		sse(
			...(narration ? [{ choices: [{ delta: { content: narration } }] }] : []),
			{
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id,
									function: { name, arguments: JSON.stringify(args) },
								},
							],
						},
					},
				],
			},
			usage,
		);
	function unmarked(messages: Array<Record<string, unknown>>) {
		return messages.map((message) => {
			const content = message.content;
			if (!Array.isArray(content)) return message;
			const parts = content.map((part) => {
				const { cache_control: _marker, ...rest } = part as Record<
					string,
					unknown
				>;
				return rest;
			});
			return parts.length === 1 && parts[0]?.type === "text"
				? { ...message, content: parts[0].text }
				: { ...message, content: parts };
		});
	}

	it("reuses the stopped turn's sent prefix and rebuilds at most once", async () => {
		clearTranscripts();
		const root = await mkdtemp(join(tmpdir(), "hitchquill-resume-cache-"));
		await writeFile(join(root, "a.txt"), "alpha\n");
		const requests: Array<{
			label: string;
			messages: Array<Record<string, unknown>>;
		}> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "dbx",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
				defaultModel: "team_claude-opus-5-5",
			} as never,
			async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as {
					stream?: boolean;
					messages: Array<Record<string, unknown>>;
				};
				if (!body.stream)
					return new Response(
						JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
					);
				const last = body.messages.at(-1) ?? {};
				// Match the prompt itself (the start of the message), not the policy
				// and context blocks appended after it, which can contain any word.
				const lastText = (
					Array.isArray(last.content)
						? (last.content as Array<{ text?: string }>)
								.map((part) => part.text ?? "")
								.join("")
						: String(last.content ?? "")
				).trimStart();
				const label =
					last.role === "tool"
						? `after-${String(last.tool_call_id)}`
						: lastText.startsWith("first question")
							? "r0"
							: lastText.startsWith("do the work")
								? "r1"
								: lastText.startsWith("continue")
									? "r2"
									: "r3";
				requests.push({ label, messages: body.messages });
				if (label === "r0") return text("Hi.");
				if (label === "r1")
					return call(
						"c1",
						"read_file",
						{ path: "a.txt" },
						"Reading a.txt first.",
					);
				if (label === "after-c1") return call("c2", "list_dir", { path: "." });
				if (label === "after-c2")
					return new Response("overloaded", { status: 503 });
				return text(label === "r2" ? "Continuing." : "Done.");
			},
			async () => undefined,
		);
		const events: Array<Wire> = [];
		const server = new AgentServer(
			provider,
			(message) => events.push(message as Wire),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, userMemoryPath: join(root, "no-memory.md") },
		);
		servers.push(server);
		const send = async (runId: string, prompt: string) => {
			await server.receive({
				jsonrpc: "2.0",
				id: runId,
				method: "session/prompt",
				params: {
					sessionId: "c",
					runId,
					prompt,
					permissionMode: "unrestricted",
				},
			});
			await waitFor(() =>
				events.some(
					(message) =>
						message.params?.runId === runId &&
						["done", "error"].includes(message.params?.event?.type),
				),
			);
		};
		await send("r0", "first question");
		await send("r1", "do the work");
		expect(
			events.find(
				(message) =>
					message.params?.runId === "r1" &&
					message.params?.event?.type === "error",
			),
		).toBeDefined();
		await send("r2", "continue");
		await send("r3", "next");
		const first = (label: string) =>
			unmarked(
				requests.find((request) => request.label === label)?.messages ?? [],
			);
		const lastSentBeforeFailure = first("after-c1");
		const resumed = first("r2");
		// The resumed turn reuses exactly what the stopped turn last sent ...
		expect(resumed.slice(0, lastSentBeforeFailure.length)).toEqual(
			lastSentBeforeFailure,
		);
		// ... and then carries the rest of the stopped turn plus its outcome note.
		const tail = resumed.slice(lastSentBeforeFailure.length);
		expect(tail.map((message) => message.role)).toEqual([
			"assistant",
			"tool",
			"user",
			"user",
		]);
		expect(JSON.stringify(tail[0])).toContain("list_dir");
		expect(String(tail[2]?.content)).toMatch(
			/^\[Previous turn stopped: it failed/,
		);
		expect(String(tail[2]?.content)).toContain(
			"Last step: listDir . (completed)",
		);
		expect(JSON.stringify(resumed)).toContain("Reading a.txt first.");
		// The next turn keeps that whole request as its prefix: no second rebuild.
		const next = first("r3");
		expect(next.slice(0, resumed.length)).toEqual(resumed);
	});
});

describe("replayed narration survives every wire format", () => {
	const at = "2026-10-21T00:00:00.000Z";
	const history = [
		{ id: "u1", role: "user" as const, content: "do the work", createdAt: at },
		{
			id: "a1",
			role: "assistant" as const,
			content: "Reading a.txt first.",
			toolRequest: {
				id: "c1",
				tool: "readFile" as const,
				arguments: { path: "a.txt" },
			},
			createdAt: at,
		},
		{
			id: "t1",
			role: "tool" as const,
			content: "alpha",
			toolCallId: "c1",
			createdAt: at,
		},
		{ id: "u2", role: "user" as const, content: "continue", createdAt: at },
	];

	it("keeps a tool call's narration on the Responses API", async () => {
		let input: Array<Record<string, unknown>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "databricks",
				id: "responses-narration",
				workspaceUrl: "https://workspace.example.com",
				apiMode: "serving-endpoints",
				auth: { type: "databricks-pat", token: "t" },
			},
			async (_url, init) => {
				input = (JSON.parse(String(init?.body)) as { input: typeof input })
					.input;
				return new Response(
					JSON.stringify({
						output: [
							{
								type: "message",
								content: [{ type: "output_text", text: "ok" }],
							},
						],
					}),
				);
			},
		);
		for await (const _event of provider.complete(
			{
				sessionId: "s",
				prompt: "continue",
				context: [],
				model: "team_gpt-6-sol",
				history,
			},
			new AbortController().signal,
		));
		const call = input.findIndex((item) => item.call_id === "c1");
		expect(input[call - 1]).toEqual({
			role: "assistant",
			content: "Reading a.txt first.",
		});
		expect(input[call]).toMatchObject({ type: "function_call" });
		expect(input[call + 1]).toMatchObject({ type: "function_call_output" });
	});

	it("keeps narration when a model rejects saved tool history", async () => {
		const requests: Array<Array<Record<string, unknown>>> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "rejects-tools",
				baseUrl: "https://api.example.com/v1/",
				defaultModel: "some-model",
				auth: { type: "none" },
			},
			async (_input, init) => {
				requests.push(
					(
						JSON.parse(String(init?.body)) as {
							messages: Array<Record<string, unknown>>;
						}
					).messages,
				);
				if (requests.length === 1)
					return new Response(
						JSON.stringify({ message: "tool call found without a result" }),
						{ status: 400 },
					);
				return new Response(
					'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
				);
			},
		);
		for await (const _event of provider.complete(
			{ sessionId: "s2", prompt: "continue", context: [], history },
			new AbortController().signal,
		));
		expect(requests).toHaveLength(2);
		const retried = requests[1] ?? [];
		expect(
			retried.some((item) => item.role === "tool" || item.tool_calls),
		).toBe(false);
		expect(JSON.stringify(retried)).toContain("Reading a.txt first.");
	});
});

describe("a turn stopped while waiting for approval", () => {
	it("records that the pending call did not run, then resumes with it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-resume-approval-"));
		const seen: Seen[] = [];
		let calls = 0;
		const provider = {
			async *complete(prompt: Seen) {
				calls++;
				if (calls > 1) {
					seen.push(
						structuredClone({ prompt: prompt.prompt, history: prompt.history }),
					);
					yield { type: "done" as const };
					return;
				}
				yield { type: "text" as const, text: "Deleting the build folder." };
				yield {
					type: "tool_request" as const,
					request: {
						id: "rm",
						tool: "run",
						command: "rm",
						args: ["-rf", "build"],
					},
					reason: "clean",
				};
				yield { type: "done" as const };
			},
		};
		const events: Wire[] = [];
		const server = new AgentServer(
			provider as never,
			(message) => events.push(message as Wire),
			new SessionStore(join(root, "sessions.json")),
			{
				workspaceRoot: root,
				commandPolicy: "always-ask",
				userMemoryPath: join(root, "no-memory.md"),
			},
		);
		servers.push(server);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: {
				sessionId: "s",
				runId: "r1",
				prompt: "clean up",
				permissionMode: "review",
			},
		});
		await waitFor(() =>
			events.some(
				(message) => message.params?.event?.type === "approval_request",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/cancel",
			params: { sessionId: "s" },
		});
		await waitFor(() =>
			events.some(
				(message) =>
					message.params?.runId === "r1" &&
					message.params?.event?.type === "error",
			),
		);
		await server.receive({
			jsonrpc: "2.0",
			id: 3,
			method: "session/resume",
			params: { sessionId: "s", newRunId: "r2", permissionMode: "review" },
		});
		await waitFor(() => seen.length === 1);
		const history = seen[0]?.history ?? [];
		const result = history.find((message) => message.toolCallId === "rm");
		expect(result?.content).toMatch(
			/^Tool did not run: the run stopped \(cancelled by client\) while this call was waiting for approval\./,
		);
		expect(history.at(-2)?.content).toContain(
			"Last step: run rm -rf build (did not run; it was waiting for approval)",
		);
		expect(history.at(-1)?.content).toMatch(/^Resume the stopped turn:/);
	});
});

describe("streamed text survives a crash", () => {
	async function untilStored(
		storePath: string,
		predicate: (
			messages: NonNullable<
				Awaited<ReturnType<SessionStore["get"]>>
			>["messages"],
		) => boolean,
	) {
		let messages: NonNullable<
			Awaited<ReturnType<SessionStore["get"]>>
		>["messages"] = [];
		await waitFor(
			async () => {
				const session = await new SessionStore(storePath).get("s");
				if (!session || !predicate(session.messages)) return false;
				messages = session.messages;
				return true;
			},
			{ intervalMs: 10, what: "the store" },
		);
		return messages;
	}

	it("keeps a reply cut off by a crash and resumes with it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-resume-crash-text-"));
		const storePath = join(root, "sessions.json");
		const seen: Seen[] = [];
		let calls = 0;
		const provider = {
			async *complete(prompt: Seen, signal: AbortSignal) {
				calls++;
				if (calls > 1) {
					seen.push(
						structuredClone({ prompt: prompt.prompt, history: prompt.history }),
					);
					yield { type: "done" as const };
					return;
				}
				yield { type: "text" as const, text: "The bug is in parse(); " };
				yield {
					type: "text" as const,
					text: "it drops the last token because",
				};
				// The daemon dies here, mid-reply.
				await new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason)),
				);
			},
		};
		const options = {
			workspaceRoot: root,
			userMemoryPath: join(root, "none.md"),
		};
		const crashed = new AgentServer(
			provider as never,
			() => undefined,
			new SessionStore(storePath),
			options,
		);
		await crashed.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s", runId: "r1", prompt: "find the bug" },
		});
		// Written as one coalesced checkpoint, not per chunk.
		const stored = await untilStored(storePath, (messages) =>
			messages.some((message) => message.metadata?.partial === true),
		);
		expect(stored.filter((message) => message.role === "assistant")).toEqual([
			expect.objectContaining({
				content: "The bug is in parse(); it drops the last token because",
				metadata: { partial: true },
			}),
		]);
		// A second daemon takes over the same store without the first shutting down.
		const events: Wire[] = [];
		const takeover = new AgentServer(
			provider as never,
			(message) => events.push(message as Wire),
			new SessionStore(storePath),
			options,
		);
		servers.push(takeover, crashed);
		await takeover.receive({
			jsonrpc: "2.0",
			id: 2,
			method: "session/resume",
			params: { sessionId: "s", newRunId: "r2" },
		});
		expect(events.find((message) => message.id === 2)?.error).toBeUndefined();
		await waitFor(() => seen.length === 1);
		const history = seen[0]?.history ?? [];
		expect(history.at(-3)).toMatchObject({
			role: "assistant",
			content: "The bug is in parse(); it drops the last token because",
			metadata: { partial: true },
		});
		expect(history.at(-2)?.content).toContain(
			"Its last reply above was cut off mid-way.",
		);
		expect(history.at(-2)?.content).toContain("interrupted");
	}, 20_000);

	it("replaces the checkpoint with the final reply, without duplicates", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-resume-final-text-"));
		const storePath = join(root, "sessions.json");
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const provider = {
			async *complete() {
				yield { type: "text" as const, text: "First half, " };
				await gate;
				yield { type: "text" as const, text: "second half." };
				yield {
					type: "tool_request" as const,
					request: { id: "t1", tool: "listDir", path: "." },
					reason: "look",
				};
				yield { type: "text" as const, text: "Done." };
				yield { type: "done" as const };
			},
		};
		const events: Wire[] = [];
		const server = new AgentServer(
			provider as never,
			(message) => events.push(message as Wire),
			new SessionStore(storePath),
			{ workspaceRoot: root, userMemoryPath: join(root, "none.md") },
		);
		servers.push(server);
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/prompt",
			params: { sessionId: "s", runId: "r1", prompt: "go" },
		});
		const draft = await untilStored(storePath, (messages) =>
			messages.some((message) => message.metadata?.partial === true),
		);
		const draftId = draft.find((message) => message.metadata?.partial)?.id;
		release();
		await waitFor(() =>
			events.some((message) => message.params?.event?.type === "done"),
		);
		const session = await new SessionStore(storePath).get("s");
		const assistant = (session?.messages ?? []).filter(
			(message) => message.role === "assistant",
		);
		expect(assistant.map((message) => message.content)).toEqual([
			"First half, second half.",
			"Done.",
		]);
		// The checkpoint became the tool call's narration, in place.
		expect(assistant[0]).toMatchObject({
			id: draftId,
			toolRequest: { id: "t1" },
		});
		expect(session?.messages.some((message) => message.metadata?.partial)).toBe(
			false,
		);
	}, 20_000);
});
