import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunJournal } from "../src/run-journal.js";
import { SessionStore } from "../src/session-store.js";

async function dir() {
	return mkdtemp(join(tmpdir(), "hitchquill-journal-"));
}

describe("the run journal", () => {
	it("keeps only calls that never finished, with their last phase and output", async () => {
		const journal = new RunJournal(join(await dir(), "j"));
		journal.record("s1", { runId: "r1", callId: "a", phase: "running" });
		journal.record("s1", { runId: "r1", callId: "a", phase: "done" });
		journal.record("s1", { runId: "r1", callId: "b", phase: "running" });
		journal.record("s1", { runId: "r1", callId: "b", phase: "approval" });
		journal.record("s1", {
			runId: "r1",
			callId: "c",
			phase: "running",
			output: "building…",
		});
		journal.record("s2/odd id", { runId: "r2", callId: "d", phase: "running" });
		const open = await journal.unfinished();
		expect([...(open.get("s1")?.keys() ?? [])].sort()).toEqual(["b", "c"]);
		expect(open.get("s1")?.get("b")?.phase).toBe("approval");
		expect(open.get("s1")?.get("c")?.output).toBe("building…");
		expect(open.get("s2/odd id")?.has("d")).toBe(true);
	});

	it("writes output at most once every couple of seconds and keeps its tail", async () => {
		const root = join(await dir(), "j");
		const journal = new RunJournal(root);
		const start = new Date("2026-01-01T00:00:00Z");
		const later = new Date(start.getTime() + 2_500);
		journal.record(
			"s",
			{ runId: "r", callId: "a", phase: "running", output: "1" },
			start,
		);
		journal.record(
			"s",
			{ runId: "r", callId: "a", phase: "running", output: "12" },
			new Date(start.getTime() + 100),
		);
		journal.record(
			"s",
			{ runId: "r", callId: "a", phase: "running", output: "x".repeat(9_000) },
			later,
		);
		await journal.settled();
		const [file] = await readdir(root);
		const lines = (await readFile(join(root, file as string), "utf8"))
			.trim()
			.split("\n");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[1] as string).output).toHaveLength(4_000);
	});

	it("ignores a last line the crash cut off, and clears on request", async () => {
		const root = join(await dir(), "j");
		const journal = new RunJournal(root);
		journal.record("s", { runId: "r", callId: "a", phase: "running" });
		await journal.settled();
		const [file] = await readdir(root);
		const path = join(root, file as string);
		await writeFile(
			path,
			`${await readFile(path, "utf8")}{"runId":"r","callId":"b","pha`,
		);
		expect([...((await journal.unfinished()).get("s")?.keys() ?? [])]).toEqual([
			"a",
		]);
		await journal.clear("s");
		expect((await journal.unfinished()).size).toBe(0);
	});

	it("never throws when the directory cannot be written", async () => {
		const root = await dir();
		const blocker = join(root, "file");
		await writeFile(blocker, "x");
		const journal = new RunJournal(join(blocker, "sub"));
		expect(() =>
			journal.record("s", { runId: "r", callId: "a", phase: "running" }),
		).not.toThrow();
		await journal.settled();
		expect((await journal.unfinished()).size).toBe(0);
	});
});

describe("settling a crashed run on the next start", () => {
	async function crashedStore() {
		const root = await dir();
		const path = join(root, "sessions.json");
		const writer = new SessionStore(path);
		await writer.beginRun("chat", "run-1", "deploy it");
		for (const id of ["done", "waiting", "running"])
			await writer.addMessage("chat", {
				role: "assistant",
				content: "",
				runId: "run-1",
				toolRequest: { id, tool: "run", arguments: { command: "make" } },
			} as never);
		await writer.addMessage("chat", {
			role: "tool",
			content: "ok",
			toolCallId: "done",
			runId: "run-1",
		});
		writer.journal.record("chat", {
			runId: "run-1",
			callId: "waiting",
			phase: "approval",
		});
		writer.journal.record("chat", {
			runId: "run-1",
			callId: "running",
			phase: "running",
			output: "compiling 12/40",
		});
		await writer.journal.settled();
		return { path, root };
	}

	it("gives every orphan call a durable, honest result", async () => {
		const { path } = await crashedStore();
		const reopened = new SessionStore(path);
		expect(await reopened.recoverInterrupted()).toBe(1);
		const session = await reopened.get("chat");
		const tools = session?.messages.filter((m) => m.role === "tool") ?? [];
		expect(tools.map((m) => m.toolCallId).sort()).toEqual([
			"done",
			"running",
			"waiting",
		]);
		const waiting = tools.find((m) => m.toolCallId === "waiting");
		expect(waiting?.content).toMatch(/did not run/);
		expect(waiting?.metadata).toMatchObject({
			awaitingApproval: true,
			interrupted: true,
		});
		const running = tools.find((m) => m.toolCallId === "running");
		expect(running?.content).toMatch(/may have partly completed/);
		expect(running?.content).toMatch(/compiling 12\/40/);
		expect(tools.find((m) => m.toolCallId === "done")?.content).toBe("ok");
	});

	it("settles calls even when no journal survived, and never twice", async () => {
		const { path } = await crashedStore();
		const reopened = new SessionStore(path);
		await reopened.journal.clearAll();
		await reopened.recoverInterrupted();
		const first = (await reopened.get("chat"))?.messages.length;
		const again = new SessionStore(path);
		await again.recoverInterrupted();
		expect((await again.get("chat"))?.messages.length).toBe(first);
		const calls = (await again.get("chat"))?.messages.filter(
			(m) => m.role === "tool" && m.toolCallId === "running",
		);
		expect(calls).toHaveLength(1);
		expect(calls?.[0]?.content).toMatch(/may have partly completed/);
	});

	it("removes the journal once a start has used it", async () => {
		const { path, root } = await crashedStore();
		await new SessionStore(path).recoverInterrupted();
		const left = await readdir(join(root, "run-journal")).catch(() => []);
		expect(left.filter((n) => n.endsWith(".jsonl"))).toEqual([]);
	});
});
