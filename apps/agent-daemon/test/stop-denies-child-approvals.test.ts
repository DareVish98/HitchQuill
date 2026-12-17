import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Approval = {
	sessionId: string;
	runId: string;
	parentRunId?: string;
	resolve: (outcome: { approved: boolean; sandbox: boolean }) => void;
};

async function server() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-deny-"));
	return new AgentServer(
		new DeterministicFakeProvider(),
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
}

describe("stopping a run and the approvals of its subagents", () => {
	it("denies the subagent's pending approval too, but not when the run merely ends", async () => {
		const instance = await server();
		const internals = instance as unknown as {
			recovered: Promise<unknown>;
			approvals: Map<string, Approval>;
			denyApprovals(runId: string, withChildren?: boolean): void;
		};
		const parent = vi.fn();
		const child = vi.fn();
		const other = vi.fn();
		internals.approvals.set("p", {
			sessionId: "s",
			runId: "parent",
			resolve: parent,
		});
		internals.approvals.set("c", {
			sessionId: "s",
			runId: "child",
			parentRunId: "parent",
			resolve: child,
		});
		internals.approvals.set("o", {
			sessionId: "s",
			runId: "unrelated",
			parentRunId: "someone-else",
			resolve: other,
		});

		// A run that finishes keeps its background subagents (and their cards).
		internals.denyApprovals("parent");
		expect(parent).toHaveBeenCalledWith({ approved: false, sandbox: false });
		expect(child).not.toHaveBeenCalled();

		// Stop cancels the subagents with it: their cards can no longer be answered.
		internals.denyApprovals("parent", true);
		expect(child).toHaveBeenCalledWith({ approved: false, sandbox: false });
		// Another run's subagents are untouched.
		expect(other).not.toHaveBeenCalled();
		expect(internals.approvals.has("c")).toBe(false);
		expect(internals.approvals.has("o")).toBe(true);
		// Startup work must be over before the stores are closed.
		await internals.recovered;
		await instance.shutdown();
	});
});
