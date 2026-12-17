import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type AgentProvider,
	DeterministicFakeProvider,
	type ProviderEvent,
} from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

/* A run must always end with a "done" or "error" event and release its chat.
 * A chat that never hears an end stays on "thinking" for good. */

type Message = Record<string, unknown>;

async function setup(provider: AgentProvider) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-run-ends-"));
	const messages: Message[] = [];
	const store = new SessionStore(join(root, "sessions.json"));
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		store,
		{ workspaceRoot: root },
	);
	const events = () =>
		messages
			.filter((message) => message.method === "session/update")
			.map(
				(message) =>
					(message.params as { event: Record<string, unknown> }).event,
			);
	let id = 100;
	const call = async (method: string, params: unknown) => {
		const mine = id++;
		await server.receive({ jsonrpc: "2.0", id: mine, method, params });
		await waitFor(() => messages.some((message) => message.id === mine), {
			intervalMs: 10,
		});
		return messages.find((message) => message.id === mine) as {
			result?: Record<string, unknown>;
		};
	};
	return { server, store, events, call };
}

describe("a run that fails still ends", () => {
	it("when learning the context window fails because the chat cannot be read", async () => {
		const flag = { failReads: false };
		const provider: AgentProvider = {
			// biome-ignore lint/correctness/useYield: it fails after one event
			async *complete(): AsyncGenerator<
				ProviderEvent,
				void,
				string | undefined
			> {
				yield { type: "text", text: "starting" };
				flag.failReads = true;
				throw new Error("This model's maximum context length is 8000 tokens");
			},
		};
		const { server, store, events, call } = await setup(provider);
		const read = store.get.bind(store);
		store.get = (async (...args: Parameters<typeof read>) => {
			if (flag.failReads) throw new Error("the chat file cannot be read");
			return read(...args);
		}) as typeof store.get;
		const unhandled: unknown[] = [];
		const onRejection = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			await call("session/prompt", {
				sessionId: "s1",
				runId: "r1",
				prompt: "work",
			});
			// Before the fix: no terminal event and an unhandled rejection.
			await waitFor(() => events().some((event) => event.type === "error"), {
				intervalMs: 10,
				timeoutMs: 5000,
			});
			flag.failReads = false;
			expect(events().find((event) => event.type === "error")?.message).toMatch(
				/maximum context length/,
			);
			const activity = await call("session/activity", { sessionId: "s1" });
			expect(activity.result?.active).toBe(false);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
			await server.shutdown();
		}
	}, 20_000);

	it("when the terminal event itself cannot be written", async () => {
		const { server, events, call } = await setup(
			new DeterministicFakeProvider({
				events: [{ type: "text", text: "hi" }, { type: "done" }],
			}),
		);
		type Emit = (sessionId: string, runId: string, event: unknown) => void;
		const internals = server as unknown as {
			emit: Emit;
			active: Map<string, unknown>;
		};
		const emit = internals.emit.bind(server);
		internals.emit = (sessionId, runId, event) => {
			if ((event as { type: string }).type === "done")
				throw new Error("the run store is closed");
			emit(sessionId, runId, event);
		};
		const unhandled: unknown[] = [];
		const onRejection = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			await call("session/prompt", {
				sessionId: "s1",
				runId: "r1",
				prompt: "work",
			});
			await waitFor(() => events().some((event) => event.type === "text"), {
				intervalMs: 10,
			});
			// The run is released even though its end could not be announced.
			await waitFor(() => internals.active.size === 0, {
				intervalMs: 10,
				timeoutMs: 5000,
			});
			expect(unhandled).toEqual([]);
			const activity = await call("session/activity", { sessionId: "s1" });
			expect(activity.result?.active).toBe(false);
		} finally {
			process.off("unhandledRejection", onRejection);
			await server.shutdown();
		}
	}, 20_000);
});
