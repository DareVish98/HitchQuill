import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";

const params = () =>
	({
		sessionId: "s",
		prompt: "do the work",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
	}) as PromptParams;

const sse = (text: string): string =>
	`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;

/** A request the provider accepts and never answers, as a real fetch behaves:
 * it only ends when its signal aborts. */
const hangs = (_url: unknown, init?: RequestInit): Promise<Response> =>
	new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => {
			const error = new Error("This operation was aborted");
			error.name = "AbortError";
			reject(error);
		});
	});

async function run(
	fetchImpl: (url: unknown, init?: RequestInit) => Promise<Response>,
) {
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "timeout",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		fetchImpl as never,
		async () => undefined,
	);
	const events: Array<Record<string, unknown>> = [];
	const stream = provider.complete(params(), new AbortController().signal);
	let error: unknown;
	try {
		while (true) {
			const step = await stream.next();
			if (step.done) break;
			events.push(step.value as Record<string, unknown>);
		}
	} catch (caught) {
		error = caught;
	}
	return { events, error };
}

afterEach(() => {
	delete process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS;
});

describe("a streaming model request that is never answered", () => {
	it("is given up on and asked again, instead of holding the run", async () => {
		process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS = "300";
		let calls = 0;
		const { events, error } = await run(async (url, init) => {
			calls++;
			if (calls === 1) return hangs(url, init);
			return new Response(sse("All done."), { status: 200 });
		});
		expect(error).toBeUndefined();
		expect(calls).toBe(2);
		const retry = events.find(
			(event) => event.type === "notice" && event.kind === "provider_retry",
		);
		expect(retry).toMatchObject({ reason: "timeout", attempt: 1 });
		expect(JSON.stringify(events)).toContain("All done.");
	});

	it("fails with a plain reason once every attempt has gone unanswered", async () => {
		process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS = "150";
		const { error } = await run(hangs);
		expect(String(error)).toMatch(/did not answer within .* s/);
		expect(String(error)).toMatch(/retries failed/);
	});

	it("does not cut off a reply that started and is still arriving", async () => {
		process.env.HITCHQUILL_MODEL_REQUEST_TIMEOUT_MS = "300";
		let calls = 0;
		const { events, error } = await run(async () => {
			calls++;
			// Headers now; the body is a little slower than the timeout.
			const body = new ReadableStream<Uint8Array>({
				async start(controller) {
					await new Promise((resolve) => setTimeout(resolve, 900));
					controller.enqueue(new TextEncoder().encode(sse("Slow but fine.")));
					controller.close();
				},
			});
			return new Response(body, { status: 200 });
		});
		expect(error).toBeUndefined();
		expect(calls).toBe(1);
		expect(JSON.stringify(events)).toContain("Slow but fine.");
	});
});
