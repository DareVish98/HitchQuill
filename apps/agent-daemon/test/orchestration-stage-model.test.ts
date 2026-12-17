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

const parent = (metadata: Record<string, unknown>) =>
	({
		id: "p",
		activeModel: "parent-model",
		contextMetadata: metadata,
	}) as never;

async function chooser() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-stage-model-"));
	roots.push(root);
	const provider = {
		async *complete() {
			yield { type: "done" as const };
		},
	};
	const instance = new AgentServer(
		provider as never,
		() => undefined,
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	await (Reflect.get(instance, "recovered") as Promise<unknown>);
	const choose = (
		session: unknown,
		requested: string | undefined,
		title?: string,
	) =>
		(
			Reflect.get(instance, "orchestrationChildModel") as (
				p: unknown,
				r: string | undefined,
				f: string | undefined,
				t?: string,
			) => string | undefined
		).call(instance, session, requested, undefined, title);
	return { instance, choose };
}

describe("a stage the plan gave a model", () => {
	const picks = {
		orchestrationChildModels: { mode: "parent-picks" },
		orchestrationStageModels: { "merge and review": "strong-model" },
	};

	it("runs on that model, whatever the parent passes", async () => {
		const { instance, choose } = await chooser();
		try {
			expect(choose(parent(picks), "cheap-model", "Merge and review")).toBe(
				"strong-model",
			);
			// Titles match whatever the case or spacing.
			expect(choose(parent(picks), undefined, "  MERGE AND REVIEW ")).toBe(
				"strong-model",
			);
		} finally {
			await instance.shutdown();
		}
	});

	it("leaves every other stage to the parent's choice", async () => {
		const { instance, choose } = await chooser();
		try {
			expect(choose(parent(picks), "cheap-model", "G1 Draft store")).toBe(
				"cheap-model",
			);
			expect(choose(parent(picks), undefined, "G1 Draft store")).toBe(
				"parent-model",
			);
			expect(choose(parent(picks), "cheap-model")).toBe("cheap-model");
		} finally {
			await instance.shutdown();
		}
	});

	it("never overrides what the person fixed or shared", async () => {
		const { instance, choose } = await chooser();
		try {
			const fixed = parent({
				orchestrationChildModels: { mode: "fixed", model: "one-model" },
				orchestrationStageModels: { "merge and review": "strong-model" },
			});
			expect(choose(fixed, undefined, "Merge and review")).toBe("one-model");
			const same = parent({
				orchestrationChildModels: { mode: "same" },
				orchestrationStageModels: { "merge and review": "strong-model" },
			});
			expect(choose(same, undefined, "Merge and review")).toBe("parent-model");
		} finally {
			await instance.shutdown();
		}
	});
});
