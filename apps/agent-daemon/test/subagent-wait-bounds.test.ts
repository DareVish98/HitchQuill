import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Internals = {
	subagents: {
		get(id: string): Promise<{ status: string }>;
		isUnresponsive(id: string): boolean;
	};
	active: Map<string, unknown>;
	waitForSubagentCompletion(
		id: string,
		woken?: AbortSignal,
		parentRunId?: string,
	): Promise<{ status: string }>;
	recovered: Promise<unknown>;
	shutdown(): Promise<void>;
};

async function server(): Promise<Internals> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-subwait-"));
	const instance = new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	) as unknown as Internals;
	await instance.recovered;
	return instance;
}

const within = <T>(promise: Promise<T>, ms: number) =>
	Promise.race([
		promise,
		new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms)),
	]);

describe("foreground sub-agent wait", () => {
	it("stops waiting on a sub-agent that stopped making progress", async () => {
		const daemon = await server();
		try {
			daemon.subagents.get = async () => ({ status: "running" });
			daemon.subagents.isUnresponsive = () => true;
			const result = await within(
				daemon.waitForSubagentCompletion("child"),
				2_000,
			);
			expect(result).toEqual({ status: "running" });
		} finally {
			await daemon.shutdown();
		}
	});

	it("stops waiting when the parent run has ended", async () => {
		const daemon = await server();
		try {
			daemon.subagents.get = async () => ({ status: "running" });
			daemon.subagents.isUnresponsive = () => false;
			daemon.active.set("parent", {});
			const waiting = daemon.waitForSubagentCompletion(
				"child",
				undefined,
				"parent",
			);
			daemon.active.delete("parent");
			expect(await within(waiting, 2_000)).toEqual({ status: "running" });
		} finally {
			await daemon.shutdown();
		}
	});

	it("keeps waiting on a nested sub-agent whose parent is not a chat run", async () => {
		const daemon = await server();
		try {
			daemon.subagents.get = async () => ({ status: "running" });
			daemon.subagents.isUnresponsive = () => false;
			expect(
				await within(
					daemon.waitForSubagentCompletion("child", undefined, "subagent-run"),
					1_000,
				),
			).toBe("hung");
		} finally {
			await daemon.shutdown();
		}
	});
});
