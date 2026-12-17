import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCacheSupport } from "../src/prompt-cache.js";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { AgentServer, FORK_SUMMARY_INSTRUCTION } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { clearTranscripts } from "../src/transcript-cache.js";
import { waitFor } from "./support/wait-for.js";

// A long chat compacts with a summary the model writes as a fork of the turn
// that just ended: the same request plus one instruction, so the whole chat
// is read from the prompt cache instead of being sent again in full.

type Body = {
	stream?: boolean;
	messages: Array<Record<string, unknown>>;
	tools?: Array<{ function?: { name?: string } }>;
	reasoning_effort?: string;
	max_tokens?: number;
};
type Wire = {
	params?: { runId?: string; event?: { type?: string } };
};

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
const call = (id: string, name: string, args: unknown) =>
	sse(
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

function textOf(message: Record<string, unknown> | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part as { text?: string }).text ?? "").join("");
}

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

const SUMMARY = `1. Primary request and intent: FORKED-SUMMARY-MARKER keep the cache warm. ${"detail ".repeat(60)}`;
const ANSWER = `Answer ${"a".repeat(1_600)}`;

const servers: AgentServer[] = [];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
	clearTranscripts();
	resetCacheSupport();
	for (const key of ["HITCHQUILL_COMPACT_AT_TOKENS", "HITCHQUILL_FORK_SUMMARY"])
		saved[key] = process.env[key];
	process.env.HITCHQUILL_COMPACT_AT_TOKENS = "3000";
});
afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.shutdown()));
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function scenario(
	summaryReply: (body: Body) => Response | Promise<Response>,
) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-fork-summary-"));
	await writeFile(join(root, "a.txt"), "alpha\n");
	const requests: Array<{ label: string; body: Body }> = [];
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
			const body = JSON.parse(String(init?.body)) as Body;
			if (!body.stream)
				return new Response(
					JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
				);
			const last = body.messages.at(-1) ?? {};
			const lastText = textOf(last).trimStart();
			const label =
				last.role === "tool"
					? `after-${String(last.tool_call_id)}`
					: lastText.startsWith(FORK_SUMMARY_INSTRUCTION.slice(0, 40))
						? "summary"
						: (/^(turn-\d+|work|next)/.exec(lastText)?.[1] ?? "other");
			requests.push({ label, body });
			// The summary call's own tool rounds go back to the same reply.
			if (label === "summary" || label.startsWith("after-x"))
				return summaryReply(body);
			if (label === "work") return call("c1", "read_file", { path: "a.txt" });
			return text(ANSWER);
		},
		async () => undefined,
	);
	const events: Wire[] = [];
	const store = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		provider,
		(message) => events.push(message as Wire),
		store,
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
				reasoningEffort: "high",
			},
		});
		await waitFor(
			() =>
				events.some(
					(message) =>
						message.params?.runId === runId &&
						["done", "error"].includes(message.params?.event?.type ?? ""),
				),
			{ timeoutMs: 20_000 },
		);
	};
	// Four short turns stay under the trigger; the turn with a tool round
	// takes the chat past it.
	for (let index = 0; index < 4; index++)
		await send(`r${index}`, `turn-${index} ${"q".repeat(800)}`);
	await send("r4", `work ${"q".repeat(800)}`);
	return { requests, send, store, events };
}

describe("compaction summary forked from the warm cache", () => {
	it("repeats the turn's last request exactly, then compacts the next turn with it", async () => {
		const { requests, send, store } = await scenario(() => text(SUMMARY));
		await waitFor(() =>
			requests.some((request) => request.label === "summary"),
		);
		expect(requests.filter((r) => r.label === "summary")).toHaveLength(1);
		// No summary was started for the earlier, short turns.
		expect(requests.findIndex((r) => r.label === "summary")).toBe(
			requests.length - 1,
		);

		const lastOfTurn = requests.find((r) => r.label === "after-c1")?.body;
		const summary = requests.find((r) => r.label === "summary")?.body;
		const sent = unmarked(lastOfTurn?.messages ?? []);
		const forked = unmarked(summary?.messages ?? []);
		// The system prompt and the whole conversation as last sent, byte for
		// byte (so it is read from the cache) ...
		expect(forked.slice(0, sent.length)).toEqual(sent);
		// ... then the turn's reply and the instruction, and nothing else.
		expect(forked.slice(sent.length).map((message) => message.role)).toEqual([
			"assistant",
			"user",
		]);
		expect(textOf(forked.at(-1))).toBe(FORK_SUMMARY_INSTRUCTION);
		// Same tools and thinking settings: either would drop the cache.
		expect(summary?.tools?.map((tool) => tool.function?.name)).toEqual(
			lastOfTurn?.tools?.map((tool) => tool.function?.name),
		);
		expect(summary?.reasoning_effort).toBe(lastOfTurn?.reasoning_effort);

		// Its cost is the chat's, on the turn that started it.
		await waitFor(async () =>
			Boolean(
				(await store.get("c"))?.runs
					.find((run) => run.id === "r4")
					?.auxiliaryUsages?.some(
						(item) => item.purpose === "compaction-summary",
					),
			),
		);

		await send("r5", "next question");
		const next = unmarked(
			requests.find((request) => request.label === "next")?.body.messages ?? [],
		);
		expect(JSON.stringify(next)).toContain("FORKED-SUMMARY-MARKER");
		const session = await store.get("c");
		const active = session?.compactions.find(
			(item) => item.id === session.activeCompactionId,
		);
		expect(active?.kind).toBe("provider-summary");
		expect(active?.content).toContain("FORKED-SUMMARY-MARKER");
		// The new question is sent in full after the summary.
		expect(textOf(next.at(-1))).toContain("next question");
	}, 60_000);

	it("compacts without it when the summary call fails", async () => {
		const { requests, send, store, events } = await scenario(
			() => new Response("bad request", { status: 400 }),
		);
		await waitFor(() =>
			requests.some((request) => request.label === "summary"),
		);
		await send("r5", "next question");
		expect(
			events.some(
				(message) =>
					message.params?.runId === "r5" &&
					message.params?.event?.type === "error",
			),
		).toBe(false);
		const session = await store.get("c");
		const active = session?.compactions.find(
			(item) => item.id === session.activeCompactionId,
		);
		expect(active?.kind).toBe("deterministic-compaction");
	}, 60_000);

	it("refuses tools and gives up on a summary that keeps calling them", async () => {
		let calls = 0;
		const { requests, send, store } = await scenario(() => {
			calls++;
			return call(`x${calls}`, "read_file", { path: "a.txt" });
		});
		await waitFor(() => calls >= 3);
		// Each tool call was answered with a refusal, not run.
		const refusal = requests.find((r) => r.label === "after-x1")?.body;
		expect(textOf(refusal?.messages.at(-1))).toContain("Refused: no tools now");
		await send("r5", "next question");
		const session = await store.get("c");
		expect(
			session?.compactions.find(
				(item) => item.id === session.activeCompactionId,
			)?.kind,
		).toBe("deterministic-compaction");
	}, 60_000);

	it("is off with HITCHQUILL_FORK_SUMMARY=0", async () => {
		process.env.HITCHQUILL_FORK_SUMMARY = "0";
		const { requests, send, store } = await scenario(() => text(SUMMARY));
		await send("r5", "next question");
		expect(requests.some((request) => request.label === "summary")).toBe(false);
		const session = await store.get("c");
		expect(session?.activeCompactionId).toBeDefined();
	}, 60_000);
});
