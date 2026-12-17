import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "../src/session-store.js";

/* A chat too large to sweep at startup is swept the first time it is opened.
 * That sweep used to mark the runs interrupted and nothing else: the sidebar
 * kept saying "running", orphan tool calls got no result, the journal stayed. */

async function crashedLargeChat() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-lazy-recovery-"));
	const path = join(root, "sessions.json");
	const options = { startupRecoveryMaxSessionBytes: 4_096 };
	const writer = new SessionStore(path, options);
	await writer.beginRun("large", "run-1", "deploy it");
	await writer.addMessage("large", {
		role: "assistant",
		content: "x".repeat(8_192),
		runId: "run-1",
	});
	await writer.addMessage("large", {
		role: "assistant",
		content: "",
		runId: "run-1",
		toolRequest: { id: "call-1", tool: "run", arguments: { command: "make" } },
	} as never);
	writer.journal.record("large", {
		runId: "run-1",
		callId: "call-1",
		phase: "running",
		output: "compiling 12/40",
	});
	await writer.journal.settled();
	return { root, path, options };
}

describe("the first open of a chat too large for the startup sweep", () => {
	it("does everything the startup sweep does", async () => {
		const { root, path, options } = await crashedLargeChat();
		const reopened = new SessionStore(path, options);
		await reopened.recoverInterrupted();
		expect(reopened.deferredRecoverySessionIds()).toEqual(["large"]);
		const swept: Array<{ sessionId: string; runIds: string[] }> = [];
		reopened.onDeferredRecovery = ({ sessionId, runIds }) =>
			swept.push({ sessionId, runIds });
		// Until it is opened, the list still believes the run is going.
		const before = await reopened.listSummaries({});
		expect(before.find((entry) => entry.id === "large")?.isRunning).toBe(true);

		const session = await reopened.get("large");
		expect(session?.runs[0]?.status).toBe("interrupted");
		// The orphan tool call has an honest, durable result.
		const tool = session?.messages.find(
			(message) => message.role === "tool" && message.toolCallId === "call-1",
		);
		expect(tool?.content).toMatch(/may have partly completed/);
		expect(tool?.content).toMatch(/compiling 12\/40/);
		// The daemon is told, so it notes the problem and cancels what was left.
		expect(swept).toEqual([{ sessionId: "large", runIds: ["run-1"] }]);
		// The journal has been used up.
		const left = await readdir(join(root, "run-journal")).catch(() => []);
		expect(left.filter((name) => name.endsWith(".jsonl"))).toEqual([]);

		// A fresh start no longer sees a running chat.
		const fresh = new SessionStore(path, options);
		const after = await fresh.listSummaries({});
		expect(after.find((entry) => entry.id === "large")?.isRunning).toBe(false);
	});

	it("only sweeps once", async () => {
		const { path, options } = await crashedLargeChat();
		const reopened = new SessionStore(path, options);
		await reopened.recoverInterrupted();
		let calls = 0;
		reopened.onDeferredRecovery = () => {
			calls++;
		};
		await reopened.get("large");
		const messages = (await reopened.get("large"))?.messages.length;
		await reopened.get("large");
		expect(calls).toBe(1);
		expect((await reopened.get("large"))?.messages.length).toBe(messages);
	});
});
