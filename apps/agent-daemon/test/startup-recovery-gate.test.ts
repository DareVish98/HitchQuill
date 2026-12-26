import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer, answersDuringRecovery } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

/* After an update the new daemon recovers interrupted work before anything
 * else. Every request used to wait for all of it, so the chat list, chats,
 * connectors and usage stayed loading for up to a minute and a half and then
 * came in at once. Reads that do not depend on recovery are answered now. */

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0))
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
});

/** A store whose startup sweep does not finish until the test says so. */
class SlowRecoveryStore extends SessionStore {
	release!: () => void;
	private readonly held = new Promise<void>((resolve) => {
		this.release = resolve;
	});
	override async recoverInterrupted(): Promise<number> {
		await this.held;
		return super.recoverInterrupted();
	}
}

async function daemonMidRecovery() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-recovery-gate-"));
	roots.push(root);
	const path = join(root, "sessions.json");
	// Before the restart: one chat finished, one with a run still going.
	const before = new SessionStore(path);
	await before.create({ id: "done", title: "Finished chat" });
	await before.beginRun("busy", "run-1", "deploy it");
	const store = new SlowRecoveryStore(path);
	const out: Array<Record<string, any>> = [];
	const provider = {
		listModels: async () => [],
		async *complete() {
			yield {
				type: "done" as const,
				usage: { inputTokens: 1, outputTokens: 1 },
			};
		},
	};
	const server = new AgentServer(
		provider as never,
		(message) => out.push(message as Record<string, any>),
		store,
		{ workspaceRoot: root },
	);
	const answer = (id: number) =>
		out.find((message) => message.id === id) as Record<string, any> | undefined;
	const ask = (
		id: number,
		method: string,
		params: Record<string, unknown> = {},
	) => void server.receive({ jsonrpc: "2.0", id, method, params });
	const recovered = Reflect.get(server, "recovered") as Promise<unknown>;
	return { store, answer, ask, recovered };
}

describe("requests while the daemon is still recovering after a restart", () => {
	it("answers the chat list, a finished chat and connectors without waiting", async () => {
		const { store, answer, ask, recovered } = await daemonMidRecovery();
		ask(1, "daemon/health");
		ask(2, "session/list-summaries", { limit: 50 });
		ask(3, "session/get", { sessionId: "done" });
		ask(4, "mcp/list");
		await waitFor(() => [1, 2, 3, 4].every((id) => answer(id)));
		expect(
			answer(2)
				?.result.map((chat: { id: string }) => chat.id)
				.sort(),
		).toEqual(["busy", "done"]);
		expect(answer(3)?.result.title).toBe("Finished chat");
		store.release();
		await recovered;
	});

	it("holds a chat with a run going until recovery has marked that run interrupted", async () => {
		const { store, answer, ask, recovered } = await daemonMidRecovery();
		ask(1, "session/get", { sessionId: "busy" });
		ask(2, "daemon/health");
		await waitFor(() => answer(2));
		// Answering now would show a run that is not going.
		expect(answer(1)).toBeUndefined();
		store.release();
		await recovered;
		await waitFor(() => answer(1));
		expect(answer(1)?.result.runs[0].status).toBe("interrupted");
	});

	it("still makes anything that starts or changes work wait for recovery", async () => {
		const { store, answer, ask, recovered } = await daemonMidRecovery();
		ask(1, "session/rename", { sessionId: "done", title: "Renamed" });
		ask(2, "daemon/health");
		await waitFor(() => answer(2));
		expect(answer(1)).toBeUndefined();
		store.release();
		await recovered;
		await waitFor(() => answer(1));
		for (const method of [
			"session/prompt",
			"session/list",
			"session/search",
			"task/list",
		])
			expect(answersDuringRecovery(method)).toBe(false);
	});

	it("publishes and manages pages while old history cannot be opened", () => {
		for (const method of [
			"artifact/publish",
			"artifact/versions",
			"artifact/setLiveVersion",
			"artifact/setVisibility",
			"artifact/delete",
		])
			expect(answersDuringRecovery(method)).toBe(true);
	});
});
