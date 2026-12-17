import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
	params?: { event: { type: string } };
};

async function startServer() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-audit-run-store-"));
	const messages: Message[] = [];
	const server = new AgentServer(
		{
			async *complete() {
				yield { type: "text" as const, text: "hello" };
				yield { type: "done" as const };
			},
		},
		(message) => messages.push(message as Message),
		new SessionStore(join(root, "sessions.json")),
		{
			workspaceRoot: root,
			auditPath: join(root, "audit.jsonl"),
			runStorePath: join(root, "runs.sqlite"),
		},
	);
	let nextId = 100;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await server.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => messages.some((m) => m.id === id));
		const reply = messages.find((m) => m.id === id);
		if (reply?.error) throw new Error(reply.error.message);
		return reply?.result;
	};
	return { root, messages, server, call };
}

describe("audit log and run store", () => {
	it("does not audit the sidebar's list polling, but still audits real actions", async () => {
		const { root, server, call } = await startServer();
		try {
			await call("session/list-summaries", { limit: 10 });
			await call("session/list-summaries", { limit: 10 });
			await call("approval/list", {});
			await call("session/list", {});
			await call("session/create", { sessionId: "audit-s", title: "x" });
			const ledger = await readFile(join(root, "audit.jsonl"), "utf8");
			const actions = ledger
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).action);
			expect(actions).toEqual(["session/create"]);
		} finally {
			await server.shutdown();
		}
	});

	it("builds the full session list once for requests that arrive together", async () => {
		const { server, call } = await startServer();
		try {
			await call("session/create", { sessionId: "list-s", title: "x" });
			const store = (server as unknown as { sessions: SessionStore }).sessions;
			const original = store.list.bind(store);
			let builds = 0;
			store.list = async (...args: Parameters<SessionStore["list"]>) => {
				builds += 1;
				await new Promise((resolve) => setTimeout(resolve, 50));
				return original(...args);
			};
			const lists = await Promise.all([
				call("session/list", {}),
				call("session/list", {}),
				call("session/list", {}),
			]);
			expect(builds).toBe(1);
			for (const list of lists) expect(Array.isArray(list)).toBe(true);
			// Once answered, the next request reads fresh data again.
			await call("session/list", {});
			expect(builds).toBe(2);
		} finally {
			await server.shutdown();
		}
	});

	it("exports diagnostics even when the audit ledger cannot be read as a whole", async () => {
		const { root, server, call } = await startServer();
		try {
			// A tangled old ledger: a line that is not a record, then a bad hash.
			await writeFile(
				join(root, "audit.jsonl"),
				'not json\n{"hash":"x","previousHash":"genesis"}\n',
			);
			const result = (await call("diagnostics/export", {})) as {
				audit: { valid: boolean; records: number };
			};
			expect(result.audit.valid).toBe(false);
			expect(result.audit.records).toBe(0);
		} finally {
			await server.shutdown();
		}
	});

	it("removes a deleted chat's run events", async () => {
		const { server, messages, call } = await startServer();
		try {
			for (const [session, run] of [
				["keep-s", "keep-r"],
				["drop-s", "drop-r"],
			] as const) {
				await call("session/prompt", {
					sessionId: session,
					runId: run,
					prompt: "hi",
					context: [],
				});
				await waitFor(() =>
					messages.some(
						(m) =>
							m.method === "session/update" &&
							m.params?.event.type === "done" &&
							JSON.stringify(m).includes(run),
					),
				);
			}
			const before = (await call("run/get", { runId: "drop-r" })) as unknown;
			expect(before).not.toBeNull();
			await call("session/delete", { sessionId: "drop-s" });
			expect(await call("run/get", { runId: "drop-r" })).toBeNull();
			const kept = (await call("run/get", { runId: "keep-r" })) as unknown;
			expect(kept).not.toBeNull();
		} finally {
			await server.shutdown();
		}
	});
});
