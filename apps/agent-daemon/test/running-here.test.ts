import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

/* A chat saved with an unfinished run (copied mid-turn from another place, or
 * left by a stop) is not running here: the daemon says which it runs. */

type Message = Record<string, unknown>;

describe("which chats the daemon runs", () => {
	it("tells a saved unfinished run from one it is running", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-running-here-"));
		const messages: Message[] = [];
		const store = new SessionStore(join(root, "sessions.json"));
		const server = new AgentServer(
			new DeterministicFakeProvider(),
			(message) => messages.push(message as Message),
			store,
			{ workspaceRoot: root },
		);
		let id = 100;
		const call = async (method: string, params: unknown) => {
			const mine = id++;
			await server.receive({ jsonrpc: "2.0", id: mine, method, params });
			await waitFor(() => messages.some((message) => message.id === mine), {
				intervalMs: 10,
			});
			return (
				messages.find((message) => message.id === mine) as {
					result?: unknown;
				}
			).result;
		};
		try {
			await store.create({ id: "copied", title: "Copied mid-turn" });
			await store.beginRun("copied", "r1", "work");
			const summaries = (await call("session/list-summaries", {})) as Array<{
				id: string;
				isRunning: boolean;
				runningHere?: boolean;
			}>;
			expect(
				summaries.find((summary) => summary.id === "copied"),
			).toMatchObject({ isRunning: true, runningHere: false });
			expect(
				await call("session/activity", { sessionId: "copied" }),
			).toMatchObject({ active: false, runningHere: false });
		} finally {
			await server.shutdown();
		}
	}, 20_000);
});
