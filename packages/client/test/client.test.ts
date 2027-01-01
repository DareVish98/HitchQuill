import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	HITCHQUILL_DAEMON_API_VERSION,
	HitchQuillClient,
	isDaemonAlive,
	isDaemonRegistryCompatible,
	JsonLineBuffer,
	JsonRpcClient,
	type RpcTransport,
	SocketDaemonTransport,
	stopDaemonProcess,
	writeDaemonRegistry,
} from "../src/index.js";

describe("JSON line buffering", () => {
	it("assembles a large response from chunks and resets between connections", () => {
		const buffer = new JsonLineBuffer();
		const received: string[] = [];
		const frame = JSON.stringify({ text: "x".repeat(1024 * 1024) });
		for (let offset = 0; offset < frame.length; offset += 1024) {
			buffer.push(frame.slice(offset, offset + 1024), (line) =>
				received.push(line),
			);
		}
		buffer.push('\n{"next":true}\npartial', (line) => received.push(line));
		expect(received).toEqual([frame, '{"next":true}']);
		buffer.clear();
		buffer.push('{"fresh":true}\n', (line) => received.push(line));
		expect(received.at(-1)).toBe('{"fresh":true}');
	});
});

describe("shared daemon compatibility", () => {
	const registry = {
		version: 1 as const,
		pid: 123,
		workspace: "/repo",
		endpoint: "/tmp/hitchquill.sock",
		token: "token",
		ready: true,
		startedAt: new Date(0).toISOString(),
	};

	it("rejects pre-versioned daemons and accepts the current API", () => {
		expect(isDaemonRegistryCompatible(registry)).toBe(false);
		expect(
			isDaemonRegistryCompatible({
				...registry,
				apiVersion: HITCHQUILL_DAEMON_API_VERSION,
			}),
		).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"relaunches a ready live daemon whose socket vanished",
		async () => {
			const directory = await mkdtemp(
				join(tmpdir(), "hitchquill-stale-socket-"),
			);
			const registryPath = join(directory, "daemon.json");
			const missingSocket = join(directory, "missing.sock");
			const launchError = new Error("replacement launched");
			let launches = 0;
			try {
				await writeDaemonRegistry(registryPath, {
					...registry,
					apiVersion: HITCHQUILL_DAEMON_API_VERSION,
					pid: process.pid,
					endpoint: missingSocket,
				});
				const transport = new SocketDaemonTransport(registryPath, async () => {
					launches++;
					throw launchError;
				});
				await expect(transport.start()).rejects.toBe(launchError);
				await expect(transport.start()).rejects.toBe(launchError);
				expect(launches).toBe(2);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
	);
	it("stops waiting when the daemon reports that it could not start", async () => {
		const directory = await mkdtemp(join(tmpdir(), "hitchquill-failed-start-"));
		const registryPath = join(directory, "daemon.json");
		try {
			const transport = new SocketDaemonTransport(registryPath, async () => {
				const failed = {
					...registry,
					apiVersion: HITCHQUILL_DAEMON_API_VERSION,
					pid: 0,
					ready: false,
					state: "failed",
					error: { code: "SESSION_STORE_KEY_MISSING", message: "no key" },
				};
				await writeDaemonRegistry(registryPath, failed);
				return failed;
			});
			const started = Date.now();
			await expect(transport.start()).rejects.toMatchObject({
				message: "no key",
				code: "SESSION_STORE_KEY_MISSING",
			});
			expect(Date.now() - started).toBeLessThan(5_000);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

class MemoryTransport implements RpcTransport {
	readonly sent: unknown[] = [];
	private readonly listeners = new Set<(message: unknown) => void>();
	private readonly closeListeners = new Set<(error?: Error) => void>();

	send(message: unknown): void {
		this.sent.push(message);
	}

	onMessage(listener: (message: unknown) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onClose(listener: (error?: Error) => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	emit(message: unknown): void {
		for (const listener of this.listeners) listener(message);
	}

	close(error?: Error): void {
		for (const listener of this.closeListeners) listener(error);
	}
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error("timed out waiting for client message");
}

describe("JSON-RPC client", () => {
	it("correlates responses received out of order", async () => {
		const transport = new MemoryTransport();
		const client = new JsonRpcClient(transport);
		const first = client.request<string>("first");
		const second = client.request<string>("second");
		await waitFor(() => transport.sent.length === 2);
		transport.emit({ jsonrpc: "2.0", id: 2, result: "two" });
		transport.emit({ jsonrpc: "2.0", id: 1, result: "one" });
		await expect(first).resolves.toBe("one");
		await expect(second).resolves.toBe("two");
	});

	it("takes an answer of nothing (no result key) as the answer", async () => {
		const transport = new MemoryTransport();
		const client = new JsonRpcClient(transport);
		const asked = client.request("session/get", { sessionId: "elsewhere" });
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1 });
		await expect(asked).resolves.toBeNull();
	});

	it("rejects an aborted request and ignores its late response", async () => {
		const transport = new MemoryTransport();
		const client = new JsonRpcClient(transport);
		const controller = new AbortController();
		const pending = client.request("slow", {}, { signal: controller.signal });
		controller.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow("cancelled");
		transport.emit({ jsonrpc: "2.0", id: 1, result: "late" });
	});
});

describe("HitchQuill client", () => {
	it("provides validated provider discovery methods", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const request = client.listProviderModels({
			profile: {
				kind: "openai-compatible",
				id: "local",
				baseUrl: "http://localhost:11434/v1",
				auth: { type: "none" },
			},
		});
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "provider/models",
			params: { profile: { id: "local" } },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: {
				models: [{ id: "model", source: "openai-model" }],
			},
		});
		await expect(request).resolves.toEqual({
			models: [{ id: "model", source: "openai-model" }],
		});
	});

	it("negotiates and validates typed provider capabilities", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const request = client.getProviderCapabilities({
			profile: {
				kind: "local",
				id: "ollama",
				server: "ollama",
				baseUrl: "http://127.0.0.1:11434/v1",
				auth: { type: "none" },
			},
			model: "coder",
			refresh: true,
		});
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "provider/capabilities",
			params: { profile: { id: "ollama" }, model: "coder", refresh: true },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: {
				protocolVersion: "1.0",
				profileId: "ollama",
				providerKind: "local",
				selectedModel: "coder",
				health: "healthy",
				capabilities: { chat: true, streaming: true, tools: true },
				models: [{ id: "coder", source: "local-model" }],
				checkedAt: "2026-09-22T12:00:00.000Z",
				source: "probe",
			},
		});
		await expect(request).resolves.toMatchObject({
			health: "healthy",
			capabilities: {
				chat: true,
				imageInput: false,
				localOffline: false,
			},
			issues: [],
		});
	});

	it("streams only events belonging to the correlated run", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;

		const prompted = client.prompt({
			sessionId: "session",
			runId: "run",
			prompt: "hello",
			context: [],
		});
		await waitFor(() => transport.sent.length === 2);
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { accepted: true, sessionId: "session", runId: "run" },
		});
		const handle = await prompted;
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "other",
				runId: "run",
				sequence: 0,
				event: { type: "text", text: "wrong" },
			},
		});
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "session",
				runId: "run",
				sequence: 0,
				event: { type: "text", text: "hello" },
			},
		});
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "session",
				runId: "run",
				sequence: 1,
				event: { type: "done" },
			},
		});
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events).toEqual([{ type: "text", text: "hello" }, { type: "done" }]);
	});

	it("hands sub-agent approval requests to a listener instead of dropping them", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const received: Array<[string, string, string]> = [];
		const stop = client.onChildApprovalRequest((sessionId, runId, event) =>
			received.push([sessionId, runId, event.requestId]),
		);
		const approval = (runId: string, requestId: string) => ({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "session",
				runId,
				sequence: 0,
				event: {
					type: "approval_request",
					requestId,
					reason: "execute requires approval",
					effect: "execute",
					parentRunId: "run",
				},
			},
		});
		transport.emit(approval("child", "a"));
		stop();
		transport.emit(approval("child", "b"));
		expect(received).toEqual([["session", "child", "a"]]);
	});

	it("ends active streams when the daemon transport closes", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "session",
			runId: "run",
			prompt: "hello",
			context: [],
		});
		await waitFor(() => transport.sent.length === 2);
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { accepted: true, sessionId: "session", runId: "run" },
		});
		const handle = await prompted;
		transport.close(new Error("daemon crashed"));
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events).toEqual([
			{ type: "error", message: "daemon crashed", cancelled: false },
		]);
	});

	it("retains queued lifecycle events emitted before prompt acknowledgement", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "session",
			runId: "queued-run",
			clientMessageId: "client-message",
			prompt: "steer next",
		});
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "session/prompt",
			params: {
				runId: "queued-run",
				clientMessageId: "client-message",
			},
		});
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "session",
				runId: "queued-run",
				sequence: 0,
				event: {
					type: "message_queued",
					messageId: "client-message",
					position: 1,
					prompt: "steer next",
				},
			},
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { accepted: true, queued: true },
		});
		const handle = await prompted;
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "session",
				runId: "queued-run",
				sequence: 1,
				event: { type: "done" },
			},
		});
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events.map((event) => event.type)).toEqual([
			"message_queued",
			"done",
		]);
	});

	it("orders 10,000 events without duplicate or gap delivery", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "bulk",
			runId: "bulk-run",
			prompt: "stream",
		});
		await waitFor(() => transport.sent.length === 2);
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { accepted: true, sessionId: "bulk", runId: "bulk-run" },
		});
		const handle = await prompted;
		const update = (sequence: number) =>
			transport.emit({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: "bulk",
					runId: "bulk-run",
					sequence,
					event: { type: "text", text: String(sequence) },
				},
			});
		update(1);
		update(0);
		update(0);
		for (let sequence = 2; sequence < 10_000; sequence++) update(sequence);
		transport.emit({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "bulk",
				runId: "bulk-run",
				sequence: 10_000,
				event: { type: "done" },
			},
		});
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events).toHaveLength(10_001);
		expect(
			events
				.slice(0, -1)
				.map((event) => (event.type === "text" ? Number(event.text) : -1)),
		).toEqual(Array.from({ length: 10_000 }, (_, sequence) => sequence));
		expect(events.at(-1)).toEqual({ type: "done" });
	});

	it("remaps idempotent retries to the original run and closes terminal retries", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "session",
			runId: "retry-run",
			clientMessageId: "stable-message",
			prompt: "same request",
		});
		await waitFor(() => transport.sent.length === 2);
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: {
				accepted: true,
				duplicate: true,
				runId: "original-run",
				status: "completed",
			},
		});
		const handle = await prompted;
		expect(handle.runId).toBe("original-run");
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events).toEqual([{ type: "done" }]);
	});

	it("sends explicit worktree inspection and integration decisions", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const inspect = client.inspectWorktreeIntegration({ taskId: "task-1" });
		await waitFor(() => transport.sent.length === 1);
		expect(transport.sent[0]).toMatchObject({
			method: "worktree/integration/inspect",
			params: { taskId: "task-1", testEvidence: [] },
		});
		const proposal = {
			id: "123e4567-e89b-42d3-a456-426614174000",
			worktreePath: "/repo/.hitchquill/worktrees/task-1",
			branch: "hitchquill/task-1",
			baseCommit: "base",
			headCommit: "child",
			targetHead: "target",
			targetStateDigest: "state",
			changedFiles: ["src/index.ts"],
			patch: "patch",
			commits: [],
			testEvidence: [],
			conflicts: [],
			hasUncommittedChanges: true,
			createdAt: "2026-09-22T12:00:00.000Z",
			digest: "digest",
		};
		transport.emit({ jsonrpc: "2.0", id: 1, result: proposal });
		await expect(inspect).resolves.toEqual(proposal);

		const decide = client.decideWorktreeIntegration({
			proposal,
			decision: "keep-branch",
		});
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "worktree/integration/decide",
			params: { decision: "keep-branch", proposal: { digest: "digest" } },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { decision: "keep-branch", changed: false },
		});
		await expect(decide).resolves.toMatchObject({
			decision: "keep-branch",
			changed: false,
		});
	});

	it("uses a prepare-confirm-execute protocol for Git mutations", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const prepared = client.prepareGitBranch({
			action: "create",
			branch: "codex/reviewed",
		});
		await waitFor(() => transport.sent.length === 1);
		expect(transport.sent[0]).toMatchObject({
			method: "git/branch/prepare",
			params: { action: "create", branch: "codex/reviewed" },
		});
		transport.emit({ jsonrpc: "2.0", id: 1, result: { id: "proposal" } });
		await expect(prepared).resolves.toMatchObject({ id: "proposal" });

		const confirmed = client.confirmGitMutation({
			proposalId: "123e4567-e89b-42d3-a456-426614174000",
			digest: "digest",
			confirmed: true,
		});
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "git/mutation/confirm",
			params: { confirmed: true, digest: "digest" },
		});
		transport.emit({ jsonrpc: "2.0", id: 2, result: { id: "confirmation" } });
		await expect(confirmed).resolves.toMatchObject({ id: "confirmation" });
	});

	it("queries canonical run projections and cursor pages", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const projection = client.getRun("run-1");
		await waitFor(() => transport.sent.length === 1);
		expect(transport.sent[0]).toMatchObject({
			method: "run/get",
			params: { runId: "run-1" },
		});
		transport.emit({ jsonrpc: "2.0", id: 1, result: null });
		await expect(projection).resolves.toBeNull();

		const page = client.getRunEvents({ runId: "run-1", cursor: 4, limit: 10 });
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "run/events",
			params: { runId: "run-1", cursor: 4, limit: 10 },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: {
				events: [],
				cursor: 4,
				nextCursor: 4,
				hasMore: false,
				gap: null,
			},
		});
		await expect(page).resolves.toMatchObject({ nextCursor: 4, gap: null });
	});
});

describe("agentic loop client methods", () => {
	it("delivers a side answer that lands after its run's stream ended", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const late: Array<[string, string, string]> = [];
		client.onLateSessionEvent((sessionId, runId, event) =>
			late.push([sessionId, runId, event.type]),
		);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "s",
			runId: "main",
			prompt: "work",
			context: [],
		});
		await waitFor(() => transport.sent.length === 2);
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: { accepted: true, sessionId: "s", runId: "main" },
		});
		const handle = await prompted;
		const update = (sequence: number, event: Record<string, unknown>) =>
			transport.emit({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "s", runId: "main", sequence, event },
			});
		update(0, { type: "done" });
		const events = [];
		for await (const event of handle.events) events.push(event.type);
		expect(events).toEqual(["done"]);
		update(1, {
			type: "side_answer",
			sessionId: "s",
			runId: "main",
			messageId: "m",
			status: "done",
			text: "42",
		});
		update(2, { type: "task_report", messageId: "r", text: "Done" });
		// Ordinary run output for a finished run is still dropped.
		update(3, { type: "text", text: "stray" });
		expect(late).toEqual([
			["s", "main", "side_answer"],
			["s", "main", "task_report"],
		]);
	});

	it("announces a run the daemon started itself, once it can be followed", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const started: Array<[string, string]> = [];
		client.onUnfollowedRunStart((sessionId, runId) =>
			started.push([sessionId, runId]),
		);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const update = (runId: string, sequence: number, event: object) =>
			transport.emit({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "child", runId, sequence, event },
			});
		update("daemon-run", 0, {
			type: "run_started",
			messageId: "m",
			queued: false,
		});
		// Ordinary output of a run nobody follows is not an announcement.
		update("daemon-run", 1, { type: "text", text: "hi" });
		update("queued-run", 0, { type: "message_started", messageId: "q" });
		expect(started).toEqual([
			["child", "daemon-run"],
			["child", "queued-run"],
		]);
	});

	it("surfaces a routed follow-up and sends followup/reroute", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const initialized = client.initialize();
		await waitFor(() => transport.sent.length === 1);
		transport.emit({ jsonrpc: "2.0", id: 1, result: {} });
		await initialized;
		const prompted = client.prompt({
			sessionId: "s",
			runId: "follow",
			clientMessageId: "m",
			prompt: "also bump the version",
			context: [],
			delivery: "auto",
		});
		await waitFor(() => transport.sent.length === 2);
		expect(transport.sent[1]).toMatchObject({
			method: "session/prompt",
			params: { delivery: "auto" },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 2,
			result: {
				accepted: true,
				queued: false,
				runId: "follow",
				route: "subagent",
				reason: "Independent task",
				subagentId: "task-1",
				taskTitle: "Bump the version",
			},
		});
		const handle = await prompted;
		expect(handle).toMatchObject({
			queued: false,
			route: "subagent",
			routeReason: "Independent task",
			subagentId: "task-1",
			taskTitle: "Bump the version",
		});
		// Its own run never streams, so the handle ends immediately.
		const events = [];
		for await (const event of handle.events) events.push(event);
		expect(events).toEqual([]);
		const rerouted = client.rerouteFollowUp({
			sessionId: "s",
			messageId: "m",
			route: "side_question",
		});
		await waitFor(() => transport.sent.length === 3);
		expect(transport.sent[2]).toMatchObject({
			method: "followup/reroute",
			params: { sessionId: "s", messageId: "m", route: "side_question" },
		});
		transport.emit({
			jsonrpc: "2.0",
			id: 3,
			result: { accepted: true, route: "side_question", undone: true },
		});
		await expect(rerouted).resolves.toMatchObject({ undone: true });
		expect(() =>
			client.rerouteFollowUp({
				sessionId: "s",
				messageId: "m",
				route: "elsewhere" as "steer",
			}),
		).toThrow();
	});

	it("validates and sends plan, rewind, compact, commit, review and partial restore requests", async () => {
		const transport = new MemoryTransport();
		const client = new HitchQuillClient(transport);
		const calls: Array<[string, Promise<unknown>]> = [
			[
				"plan/decide",
				client.decidePlan({
					sessionId: "s",
					requestId: "p",
					decision: "approve",
					plan: "1. edited",
				}),
			],
			[
				"session/rewind",
				client.rewindSession({ sessionId: "s", toMessageId: "m" }),
			],
			["session/compact", client.compactSession("s")],
			[
				"git/commit/suggest",
				client.suggestCommitMessage({ sessionId: "s", runId: "r" }),
			],
			["review/run", client.runReview({ scope: "run", runId: "r" })],
			[
				"checkpoint/restore",
				client.restoreCheckpoint({ checkpointId: "c", paths: ["a.ts"] }),
			],
		];
		await waitFor(() => transport.sent.length === calls.length);
		const sent = transport.sent as Array<{
			id: number;
			method: string;
			params: unknown;
		}>;
		const byMethod = (method: string) =>
			sent.find((message) => message.method === method);
		expect(sent.map((message) => message.method).sort()).toEqual(
			calls.map(([method]) => method).sort(),
		);
		expect(byMethod("session/rewind")).toMatchObject({
			params: { sessionId: "s", toMessageId: "m", restoreCode: false },
		});
		expect(byMethod("review/run")).toMatchObject({
			params: { scope: "run", runId: "r" },
		});
		expect(byMethod("checkpoint/restore")).toMatchObject({
			params: { checkpointId: "c", paths: ["a.ts"] },
		});
		for (const message of sent)
			transport.emit({
				jsonrpc: "2.0",
				id: message.id,
				result: { method: message.method },
			});
		await expect(calls[0]?.[1]).resolves.toEqual({ method: "plan/decide" });
		expect(() =>
			client.decidePlan({
				sessionId: "s",
				requestId: "p",
				decision: "maybe" as "approve",
			}),
		).toThrow();
	});
});

describe("stopDaemonProcess", () => {
	const spawnChild = (script: string) =>
		spawn(process.execPath, ["-e", script], { stdio: "ignore" });
	const ready = () => new Promise((resolve) => setTimeout(resolve, 250));

	it("waits for a slow, graceful exit instead of carrying on after a moment", async () => {
		// Shuts down gracefully, which takes a while (like the real daemon).
		const child = spawnChild(
			"process.on('SIGTERM', () => setTimeout(() => process.exit(0), 700)); setInterval(() => {}, 1000)",
		);
		await ready();
		const pid = child.pid as number;
		const started = Date.now();
		expect(await stopDaemonProcess(pid, { graceMs: 5_000, pollMs: 20 })).toBe(
			"exited",
		);
		expect(Date.now() - started).toBeGreaterThanOrEqual(600);
		expect(isDaemonAlive(pid)).toBe(false);
	});

	it("kills a daemon that ignores the request to stop", async () => {
		const child = spawnChild(
			"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
		);
		await ready();
		const pid = child.pid as number;
		expect(
			await stopDaemonProcess(pid, {
				graceMs: 300,
				killedMs: 3_000,
				pollMs: 20,
			}),
		).toBe("killed");
		expect(isDaemonAlive(pid)).toBe(false);
	});

	it("does nothing for a daemon that is already gone", async () => {
		expect(await stopDaemonProcess(2_147_483_000)).toBe("already-stopped");
	});
});
