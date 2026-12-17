import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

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

async function serverWithPlan(
	items: Array<{
		id: string;
		text: string;
		status: "pending" | "in_progress" | "completed";
	}>,
) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-plan-note-"));
	roots.push(root);
	const provider = {
		async *complete() {
			yield { type: "done" as const };
		},
	};
	const server = new AgentServer(
		provider as never,
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(server, "recovered") as Promise<unknown>);
	const sessions = Reflect.get(server, "sessions") as SessionStore;
	await sessions.beginRun("s", "r", "Do the work");
	if (items.length)
		await sessions.recordRunPlan("s", "r", {
			items,
			updatedAt: "2026-11-20T00:00:00.000Z",
		});
	const note = (): Promise<string> =>
		(
			Reflect.get(server, "openPlanNote") as (
				sessionId: string,
				runId: string,
			) => Promise<string>
		).call(server, "s", "r");
	return { server, note };
}

describe("telling the model its plan still has open items when a worker finishes", () => {
	it("names the open items and asks for the update in its next response", async () => {
		const { server, note } = await serverWithPlan([
			{ id: "1", text: "Trim stale tool-call args", status: "in_progress" },
			{ id: "2", text: "Add the cost hint", status: "pending" },
			{ id: "3", text: "Write tests", status: "pending" },
			{ id: "4", text: "Open the merge request", status: "completed" },
		]);
		try {
			const text = await note();
			expect(text).toContain("still has 3 open items");
			expect(text).toContain('"Trim stale tool-call args"');
			expect(text).toContain('"Write tests"');
			expect(text).not.toContain("Open the merge request");
			expect(text).toContain("next response");
			expect(text).toContain("not in a response of its own");
		} finally {
			await server.shutdown();
		}
	});

	it("says nothing when every item is done, or there is no plan", async () => {
		const done = await serverWithPlan([
			{ id: "1", text: "Only step", status: "completed" },
		]);
		const none = await serverWithPlan([]);
		try {
			expect(await done.note()).toBe("");
			expect(await none.note()).toBe("");
		} finally {
			await done.server.shutdown();
			await none.server.shutdown();
		}
	});

	it("keeps it short: four names at most, each trimmed", async () => {
		const long = "x".repeat(200);
		const { server, note } = await serverWithPlan(
			Array.from({ length: 6 }, (_, index) => ({
				id: String(index),
				text: `${index} ${long}`,
				status: "pending" as const,
			})),
		);
		try {
			const text = await note();
			expect(text).toContain("6 open items");
			expect(text).toContain(", …");
			expect(text).not.toContain(long);
			expect(text.split('"').length - 1).toBe(8);
		} finally {
			await server.shutdown();
		}
	});

	it("uses the singular for one item", async () => {
		const { server, note } = await serverWithPlan([
			{ id: "1", text: "Last step", status: "in_progress" },
		]);
		try {
			expect(await note()).toContain("still has 1 open item:");
		} finally {
			await server.shutdown();
		}
	});
});
