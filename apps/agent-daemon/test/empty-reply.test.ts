import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

async function run(events: unknown[]) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-empty-reply-"));
	const out: Array<Record<string, any>> = [];
	const server = new AgentServer(
		new DeterministicFakeProvider({ events: events as never }),
		(message) => out.push(message as Record<string, any>),
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: { sessionId: "s1", runId: "r1", prompt: "hello" },
	});
	const events$ = () =>
		out
			.filter((message) => message.method === "session/update")
			.map((message) => message.params.event);
	return { root, server, out, events: events$ };
}

describe("a model that answers with nothing", () => {
	it("is a failure the person sees, not a silent success", async () => {
		const t = await run([
			{
				type: "done",
				usage: { inputTokens: 70_000, outputTokens: 0, modelCalls: 2 },
			},
		]);
		try {
			await waitFor(() => t.events().some((event) => event?.type === "error"), {
				timeoutMs: 15_000,
			});
			const error = t.events().find((event) => event?.type === "error");
			expect(String(error?.message)).toContain("empty reply");
			expect(String(error?.message)).toContain("switch to another model");
		} finally {
			await t.server.shutdown();
			await rm(t.root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});

	it("still succeeds when the model said something", async () => {
		const t = await run([
			{ type: "text", text: "Hello." },
			{
				type: "done",
				usage: { inputTokens: 70_000, outputTokens: 4, modelCalls: 1 },
			},
		]);
		try {
			await waitFor(() => t.events().some((event) => event?.type === "done"), {
				timeoutMs: 15_000,
			});
			expect(t.events().some((event) => event?.type === "error")).toBe(false);
		} finally {
			await t.server.shutdown();
			await rm(t.root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});
});

describe("a queued message that cannot start", () => {
	it("is reported to the chat instead of silently staying queued", async () => {
		const t = await run([{ type: "text", text: "ok" }, { type: "done" }]);
		try {
			const start = Reflect.get(t.server, "startNextSteeringOrReport") as (
				sessionId: string,
			) => Promise<void>;
			Reflect.set(t.server, "startNextSteering", async () => {
				throw new Error("the chat file cannot be read");
			});
			await start.call(t.server, "s1");
			const notice = t
				.events()
				.find(
					(event) =>
						event?.type === "notice" &&
						String(event.message).includes("could not start"),
				);
			expect(notice?.level).toBe("warning");
			expect(String(notice?.message)).toContain("the chat file cannot be read");
			expect(String(notice?.message)).toContain("stays queued");
		} finally {
			await t.server.shutdown();
			await rm(t.root, {
				recursive: true,
				force: true,
				maxRetries: 10,
				retryDelay: 100,
			});
		}
	});
});
