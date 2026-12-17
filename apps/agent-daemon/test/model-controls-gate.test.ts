import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ModelControlsGate,
	type ModelControlsSource,
	ModelDisabledError,
	modelOfCompletion,
} from "../src/model-controls-gate.js";

const completion = (url: string, body: unknown) =>
	[url, { method: "POST", body: JSON.stringify(body) }] as const;

describe("which model a request is for", () => {
	it("reads a serving endpoint's name from its path", () => {
		expect(
			modelOfCompletion(
				...completion(
					"https://dbc.example/serving-endpoints/databricks-claude-opus-5-5/invocations",
					{ messages: [] },
				),
			),
		).toBe("databricks-claude-opus-5-5");
	});

	it("reads the model from the body of a gateway request", () => {
		expect(
			modelOfCompletion(
				...completion("https://dbc.example/mlflow/v1/chat/completions", {
					model: "databricks-gpt-6-1-sol",
				}),
			),
		).toBe("databricks-gpt-6-1-sol");
	});

	it("leaves everything that is not a completion alone", () => {
		// Listing models, refreshing a token, a GET: never held up by the list.
		expect(
			modelOfCompletion("https://dbc.example/api/2.0/serving-endpoints", {
				method: "GET",
			}),
		).toBeUndefined();
		expect(
			modelOfCompletion("https://dbc.example/oidc/v1/token", {
				method: "POST",
				body: "grant_type=refresh_token",
			}),
		).toBeUndefined();
		expect(
			modelOfCompletion(
				...completion("https://dbc.example/api/2.0/sql/statements", {
					model: "x",
				}),
			),
		).toBeUndefined();
	});
});

describe("the model controls gate", () => {
	const roots: string[] = [];
	afterEach(async () => {
		for (const root of roots.splice(0))
			await rm(root, { recursive: true, force: true });
	});

	function source(
		answers: Array<
			| { status: number; body: unknown }
			| Error
			| ((url?: string) => { status: number; body: unknown })
		>,
		options: { signedIn?: boolean; serverUrl?: string } = {},
	): ModelControlsSource & { reads: number } {
		let index = 0;
		const result = {
			reads: 0,
			signedIn: () => options.signedIn !== false,
			serverUrl: () => options.serverUrl ?? "https://hitchquill.example",
			get: async () => {
				result.reads++;
				const answer = answers[Math.min(index++, answers.length - 1)];
				if (answer instanceof Error) throw answer;
				if (typeof answer === "function") return answer();
				return answer as { status: number; body: unknown };
			},
		};
		return result;
	}

	const list = (groups: string[], models: string[], version = 1) => ({
		status: 200,
		body: { disabledGroups: groups, disabledModels: models, version },
	});

	it("blocks nothing until a list has been read", () => {
		const gate = new ModelControlsGate({ source: source([list([], [])]) });
		expect(gate.controls).toBeUndefined();
		expect(() => gate.check("databricks-gpt-6-1-sol")).not.toThrow();
		const models = [{ id: "a" }, { id: "grok-4" }];
		expect(gate.filter(models)).toBe(models);
	});

	it("refuses a switched-off model by name and says why", async () => {
		const gate = new ModelControlsGate({
			source: source([list(["xai"], ["gpt-5.6-sol"])]),
		});
		await gate.refresh();
		expect(() => gate.check("grok-4")).toThrow(ModelDisabledError);
		try {
			gate.check("grok-4");
		} catch (error) {
			expect(error).toMatchObject({ code: "model_disabled", model: "grok-4" });
			expect((error as Error).message).toBe(
				"grok-4 has been turned off by your administrator (xAI models). Choose another model.",
			);
		}
		// One model, under the spellings it goes by.
		expect(() => gate.check("team_gpt-5_6-sol")).toThrow(ModelDisabledError);
		expect(() => gate.check("databricks-claude-opus-5-5")).not.toThrow();
		expect(() => gate.check(undefined)).not.toThrow();
	});

	it("hides switched-off models from the lists people choose from", async () => {
		const gate = new ModelControlsGate({
			source: source([list(["open-source"], [])]),
		});
		await gate.refresh();
		expect(
			gate
				.filter([
					{ id: "databricks-claude-haiku-5-5" },
					{ id: "databricks-meta-llama-3-3-70b-instruct" },
					{ id: "databricks-gpt-oss-120b" },
					{ id: "databricks-gpt-6-1-sol" },
				])
				.map((model) => model.id),
		).toEqual(["databricks-claude-haiku-5-5", "databricks-gpt-6-1-sol"]);
	});

	it("keeps the last list when a read fails, so going offline lifts nothing", async () => {
		const gate = new ModelControlsGate({
			source: source([
				list(["xai"], []),
				new Error("network down"),
				{ status: 500, body: {} },
				{ status: 401, body: {} },
				{ status: 404, body: {} },
				{ status: 200, body: { nope: true } },
			]),
		});
		await gate.refresh();
		for (let attempt = 0; attempt < 5; attempt++) {
			expect(await gate.refresh()).toBe(false);
			expect(() => gate.check("grok-4")).toThrow(ModelDisabledError);
		}
	});

	it("applies a change when the admin turns a model back on", async () => {
		const gate = new ModelControlsGate({
			source: source([list(["xai"], [], 1), list([], [], 2)]),
		});
		await gate.refresh();
		expect(() => gate.check("grok-4")).toThrow();
		expect(await gate.refresh()).toBe(true);
		expect(() => gate.check("grok-4")).not.toThrow();
		expect(gate.version).toBe(2);
	});

	it("is switched off by the setting meant for developers", async () => {
		const gate = new ModelControlsGate({
			source: source([list(["anthropic"], [])]),
			enabled: false,
		});
		await gate.refresh();
		expect(() => gate.check("databricks-claude-opus-5-5")).not.toThrow();
		const inner = async () => new Response("ok");
		expect(gate.wrap(inner)).toBe(inner);
	});

	describe("on disk", () => {
		it("still applies after a restart with no network", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-model-gate-"));
			roots.push(root);
			const cachePath = join(root, "model-controls.json");
			const first = new ModelControlsGate({
				source: source([list(["openai"], ["grok-4"])]),
				cachePath,
			});
			await first.refresh();
			const saved = JSON.parse(await readFile(cachePath, "utf8"));
			expect(saved).toMatchObject({
				disabledGroups: ["openai"],
				disabledModels: ["grok-4"],
				serverUrl: "https://hitchquill.example",
			});
			// A new daemon, signed out and offline.
			const restarted = new ModelControlsGate({
				source: source([new Error("offline")], { signedIn: false }),
				cachePath,
			});
			await restarted.start();
			restarted.stop();
			expect(() => restarted.check("databricks-gpt-6-1-sol")).toThrow(
				ModelDisabledError,
			);
			expect(() => restarted.check("grok-4")).toThrow(ModelDisabledError);
			expect(() => restarted.check("databricks-claude-opus-5-5")).not.toThrow();
		});

		it("does not apply a list kept for a different control plane", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-model-gate-"));
			roots.push(root);
			const cachePath = join(root, "model-controls.json");
			await writeFile(
				cachePath,
				JSON.stringify({
					serverUrl: "https://another-company.example",
					disabledGroups: ["anthropic"],
					disabledModels: [],
					version: 3,
				}),
			);
			const gate = new ModelControlsGate({
				source: source([new Error("offline")], { signedIn: false }),
				cachePath,
			});
			await gate.start();
			gate.stop();
			expect(() => gate.check("databricks-claude-opus-5-5")).not.toThrow();
		});

		it("survives a damaged file", async () => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-model-gate-"));
			roots.push(root);
			const cachePath = join(root, "model-controls.json");
			await writeFile(cachePath, "{not json");
			const gate = new ModelControlsGate({
				source: source([new Error("offline")], { signedIn: false }),
				cachePath,
			});
			await expect(gate.start()).resolves.toBeUndefined();
			gate.stop();
			expect(gate.controls).toBeUndefined();
		});
	});

	describe("in front of the provider's fetch", () => {
		it("never sends a request for a switched-off model, and sends the rest", async () => {
			const gate = new ModelControlsGate({
				source: source([list(["openai"], [])]),
			});
			await gate.refresh();
			const sent: string[] = [];
			const wrapped = gate.wrap(async (input) => {
				sent.push(String(input));
				return new Response("{}");
			});
			await expect(
				wrapped(
					...completion(
						"https://dbc.example/serving-endpoints/databricks-gpt-6-1-sol/invocations",
						{ messages: [] },
					),
				),
			).rejects.toThrow(ModelDisabledError);
			expect(sent).toEqual([]);
			await wrapped(
				...completion(
					"https://dbc.example/serving-endpoints/databricks-claude-sonnet-5-5/invocations",
					{ messages: [] },
				),
			);
			// Listing endpoints is not a model request.
			await wrapped("https://dbc.example/api/2.0/serving-endpoints");
			expect(sent).toHaveLength(2);
		});
	});

	it("reads at start when signed in, and does not ask when signed out", async () => {
		const signedIn = source([list(["xai"], [])]);
		const gate = new ModelControlsGate({ source: signedIn, retryMs: 0 });
		await gate.start();
		for (let wait = 0; wait < 100 && !gate.controls; wait++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		gate.stop();
		expect(gate.controls?.disabledGroups).toEqual(["xai"]);
		const signedOut = source([list(["xai"], [])], { signedIn: false });
		const quiet = new ModelControlsGate({ source: signedOut, retryMs: 0 });
		await quiet.start();
		await new Promise((resolve) => setTimeout(resolve, 50));
		quiet.stop();
		expect(signedOut.reads).toBe(0);
	});
});
