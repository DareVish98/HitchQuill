import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderModel } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelControlsGate } from "../src/model-controls-gate.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { resetUtilityModelCache, utilityModel } from "../src/utility-model.js";
import { waitFor } from "./support/wait-for.js";

const MODELS: ProviderModel[] = [
	{ id: "databricks-claude-haiku-5-5" },
	{ id: "databricks-claude-opus-5-5" },
	{ id: "databricks-gpt-6-1-sol" },
	{ id: "databricks-gemini-3-flash" },
	{ id: "grok-4" },
	{ id: "databricks-meta-llama-3-3-70b-instruct" },
] as ProviderModel[];

const roots: string[] = [];
afterEach(async () => {
	resetUtilityModelCache();
	for (const root of roots.splice(0))
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
});

async function serverWith(disabled: {
	disabledGroups: string[];
	disabledModels: string[];
}) {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-model-controls-"));
	roots.push(root);
	const out: Array<Record<string, any>> = [];
	const provider = {
		listModels: async () => MODELS,
		async *complete() {
			yield { type: "text" as const, text: "ok" };
			yield {
				type: "done" as const,
				usage: { inputTokens: 5, outputTokens: 1 },
			};
		},
	};
	const server = new AgentServer(
		provider as never,
		(message) => out.push(message as Record<string, any>),
		new SessionStore(join(root, "sessions.json")),
		{ workspaceRoot: root },
	);
	// The server's own start-up work (recovering chats, loading events) must be
	// done before a test ends and shuts it down.
	await (Reflect.get(server, "recovered") as Promise<unknown>);
	// What the control plane would have told the daemon.
	const gate = Reflect.get(server, "modelGate") as ModelControlsGate;
	Reflect.set(gate, "known", { controls: disabled, version: 1, fetchedAt: 0 });
	const prompt = (id: number, model: string) =>
		server.receive({
			jsonrpc: "2.0",
			id,
			method: "session/prompt",
			params: {
				sessionId: `s${id}`,
				runId: `r${id}`,
				prompt: "hello",
				model,
			},
		});
	// A run that was accepted writes to the store for a moment after it ends:
	// wait it out before the server is shut down.
	const finished = async () => {
		await waitFor(() =>
			out.some(
				(message) =>
					message.method === "session/update" &&
					message.params?.event?.type === "done",
			),
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
	};
	return {
		server,
		out,
		prompt,
		finished,
		listed: async () =>
			(
				await (
					Reflect.get(server, "provider") as {
						listModels(): Promise<ProviderModel[]>;
					}
				).listModels()
			).map((model) => model.id),
	};
}

describe("the daemon with models switched off", () => {
	it("hides them from every list the app builds a picker from", async () => {
		const t = await serverWith({
			disabledGroups: ["openai", "open-source"],
			disabledModels: ["grok-4"],
		});
		try {
			expect(await t.listed()).toEqual([
				"databricks-claude-haiku-5-5",
				"databricks-claude-opus-5-5",
				"databricks-gemini-3-flash",
			]);
		} finally {
			await t.server.shutdown();
		}
	});

	it("refuses a prompt for one, naming it, before anything starts", async () => {
		const t = await serverWith({
			disabledGroups: ["openai"],
			disabledModels: [],
		});
		try {
			await t.prompt(1, "databricks-gpt-6-1-sol");
			const reply = t.out.find((message) => message.id === 1);
			expect(reply?.error?.message).toBe(
				"databricks-gpt-6-1-sol has been turned off by your administrator (OpenAI models). Choose another model.",
			);
			// No run began for it.
			expect(
				t.out.some(
					(message) =>
						message.method === "session/update" &&
						message.params?.event?.type === "run_started",
				),
			).toBe(false);
		} finally {
			await t.server.shutdown();
		}
	});

	it("lets a model that is still on run as usual", async () => {
		const t = await serverWith({
			disabledGroups: ["openai"],
			disabledModels: [],
		});
		try {
			await t.prompt(2, "databricks-claude-opus-5-5");
			expect(t.out.find((message) => message.id === 2)?.error).toBeUndefined();
			await t.finished();
		} finally {
			await t.server.shutdown();
		}
	});

	it("does not pick a switched-off model for its own side work", async () => {
		// The cheap model for titles and summaries is normally Haiku. With
		// Anthropic switched off it must be the next cheapest, not a refusal.
		const t = await serverWith({
			disabledGroups: ["anthropic"],
			disabledModels: [],
		});
		try {
			resetUtilityModelCache();
			const provider = Reflect.get(t.server, "provider") as {
				listModels(): Promise<ProviderModel[]>;
			};
			expect(await utilityModel("databricks-claude-opus-5-5", provider)).toBe(
				"databricks-gemini-3-flash",
			);
		} finally {
			await t.server.shutdown();
		}
	});

	it("changes nothing when nothing is switched off", async () => {
		const t = await serverWith({ disabledGroups: [], disabledModels: [] });
		try {
			expect(await t.listed()).toHaveLength(MODELS.length);
			await t.prompt(3, "grok-4");
			expect(t.out.find((message) => message.id === 3)?.error).toBeUndefined();
			await t.finished();
		} finally {
			await t.server.shutdown();
		}
	});
});
