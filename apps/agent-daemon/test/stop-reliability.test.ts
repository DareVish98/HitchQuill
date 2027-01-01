import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Message = {
	id?: number;
	method?: string;
	params?: { event?: Record<string, unknown> };
	result?: { cancelled?: boolean };
};

async function serverWithStuckRun() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-stop-"));
	const messages: Message[] = [];
	const server = new AgentServer(
		new DeterministicFakeProvider(),
		(message) => messages.push(message as Message),
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	// A run that never notices the stop signal: registered, never finishing.
	const controller = new AbortController();
	const internals = server as unknown as {
		active: Map<string, { sessionId: string; controller: AbortController }>;
	};
	internals.active.set("stuck", { sessionId: "s1", controller });
	return { server, messages, controller, active: internals.active };
}

const terminal = (messages: Message[]) =>
	messages.filter(
		(message) =>
			message.method === "session/update" &&
			["done", "error"].includes(String(message.params?.event?.type)),
	);

afterEach(() => vi.unstubAllEnvs());

describe("Stop never leaves a chat looking busy", () => {
	it("ends a run that ignores Stop after the grace period, once", async () => {
		vi.stubEnv("HITCHQUILL_STOP_GRACE_MS", "150");
		const { server, messages, controller, active } = await serverWithStuckRun();
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/cancel",
			params: { sessionId: "s1" },
		});
		expect(controller.signal.aborted).toBe(true);
		expect(messages.find((message) => message.id === 1)?.result).toEqual({
			cancelled: true,
		});
		// Still registered: it has not stopped yet.
		expect(active.has("stuck")).toBe(true);
		expect(terminal(messages)).toHaveLength(0);
		await vi.waitFor(() => expect(terminal(messages)).toHaveLength(1), {
			timeout: 3_000,
		});
		expect(active.has("stuck")).toBe(false);
		expect(terminal(messages)[0]?.params?.event).toMatchObject({
			type: "error",
			cancelled: true,
		});
		expect(String(terminal(messages)[0]?.params?.event?.message)).toContain(
			"didn't respond to Stop",
		);
		// Nothing more happens later.
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(terminal(messages)).toHaveLength(1);
	});

	it("ends it at once when asked to force", async () => {
		const { server, messages, active } = await serverWithStuckRun();
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/cancel",
			params: { sessionId: "s1", force: true },
		});
		await vi.waitFor(() => expect(terminal(messages)).toHaveLength(1));
		expect(active.has("stuck")).toBe(false);
		expect(terminal(messages)[0]?.params?.event).toMatchObject({
			type: "error",
			cancelled: true,
		});
	});

	it("leaves a run alone that finished by itself in the meantime", async () => {
		vi.stubEnv("HITCHQUILL_STOP_GRACE_MS", "100");
		const { server, messages, active } = await serverWithStuckRun();
		await server.receive({
			jsonrpc: "2.0",
			id: 1,
			method: "session/cancel",
			params: { sessionId: "s1" },
		});
		active.delete("stuck");
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(terminal(messages)).toHaveLength(0);
	});

	it("reports whether a chat has a run going, so a stale 'working' can be found", async () => {
		const { server, messages, active } = await serverWithStuckRun();
		const ask = async (id: number) => {
			await server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/activity",
				params: { sessionId: "s1" },
			});
			return messages.find((message) => message.id === id)?.result;
		};
		expect(await ask(1)).toEqual({ active: true, runningHere: true });
		active.delete("stuck");
		expect(await ask(2)).toEqual({ active: false, runningHere: false });
	});
});

describe("what used to leave a run stuck", () => {
	const never = () => new Promise<never>(() => {});

	async function startedServer(events: unknown[] = [{ type: "done" }]) {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-stuck-"));
		const messages: Message[] = [];
		const server = new AgentServer(
			new DeterministicFakeProvider({ events: events as never }),
			(message) => messages.push(message as Message),
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root },
		);
		const internals = server as unknown as Record<string, unknown> & {
			active: Map<string, unknown>;
		};
		const prompt = (id: number, runId: string) =>
			server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/prompt",
				params: { sessionId: "s1", runId, prompt: "go" },
			});
		const cancel = (id: number, extra: Record<string, unknown> = {}) =>
			server.receive({
				jsonrpc: "2.0",
				id,
				method: "session/cancel",
				params: { sessionId: "s1", ...extra },
			});
		const reply = (id: number) => messages.find((message) => message.id === id);
		return { server, messages, internals, prompt, cancel, reply };
	}

	it("Stop during prompt setup cancels it, and no run starts afterwards", async () => {
		const { internals, messages, prompt, cancel, reply, server } =
			await startedServer();
		// Checking what the model supports used to be able to take forever.
		internals.assertProviderSupports = never;
		(
			internals as { configuredProviderProfile?: unknown }
		).configuredProviderProfile = {};
		const sending = prompt(1, "setup-run");
		await new Promise((resolve) => setTimeout(resolve, 100));
		await server.receive({
			jsonrpc: "2.0",
			id: 5,
			method: "session/activity",
			params: { sessionId: "s1" },
		});
		expect(reply(5)?.result).toEqual({ active: true, runningHere: true });
		await cancel(2);
		expect(reply(2)?.result).toEqual({ cancelled: true });
		await sending;
		expect(reply(1)?.result).toMatchObject({
			accepted: true,
			duplicate: true,
			status: "cancelled",
			runId: "setup-run",
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(internals.active.size).toBe(0);
		expect(
			messages.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event?.type === "run_started",
			),
		).toBe(false);
		// Nothing is left to stop.
		await cancel(3);
		expect(reply(3)?.result).toEqual({ cancelled: false });
	});

	it("Stop while a run is gathering its context ends it at once", async () => {
		const { internals, messages, prompt, cancel } = await startedServer();
		internals.skillsIndexContext = never;
		const sending = prompt(1, "gather-run");
		await vi.waitFor(() => expect(internals.active.size).toBe(1), {
			timeout: 3_000,
		});
		const started = Date.now();
		await cancel(2);
		await vi.waitFor(() => expect(terminal(messages)).toHaveLength(1), {
			timeout: 3_000,
		});
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(terminal(messages)[0]?.params?.event).toMatchObject({
			type: "error",
			cancelled: true,
		});
		await sending;
		await vi.waitFor(() => expect(internals.active.size).toBe(0));
	});

	it("a chat store that never answers can't hold up the end of a stopped run", async () => {
		const { internals, messages, prompt, cancel, server } =
			await startedServer();
		internals.skillsIndexContext = never;
		const sending = prompt(1, "store-run");
		await vi.waitFor(() => expect(internals.active.size).toBe(1), {
			timeout: 3_000,
		});
		// From here the store never completes a write.
		const sessions = (
			server as unknown as {
				sessions: { updateRun: () => Promise<never> };
			}
		).sessions;
		sessions.updateRun = never;
		await cancel(2);
		await vi.waitFor(() => expect(terminal(messages)).toHaveLength(1), {
			timeout: 8_000,
		});
		await sending;
		expect(terminal(messages)[0]?.params?.event).toMatchObject({
			type: "error",
			cancelled: true,
		});
	});
});
