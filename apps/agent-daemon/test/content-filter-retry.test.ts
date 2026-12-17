import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";

const profile = {
	kind: "databricks",
	id: "dbx",
	workspaceUrl: "https://workspace.example.com",
	apiMode: "serving-endpoints",
	auth: { type: "databricks-pat", token: "t" },
	defaultModel: "databricks-claude-opus-5-5",
} as never;

const sse = (chunks: unknown[]) =>
	new Response(
		[
			...chunks.map((c) => `data: ${JSON.stringify(c)}`),
			"data: [DONE]",
			"",
		].join("\n\n"),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
const filtered = () =>
	sse([{ choices: [{ delta: {}, finish_reason: "content_filter" }] }]);
const answered = () =>
	sse([
		{ choices: [{ delta: { content: "Reworded." } }] },
		{ choices: [{ delta: {}, finish_reason: "stop" }] },
	]);

async function run(replies: Array<() => Response>) {
	const bodies: Array<{ messages: Array<{ role: string; content: string }> }> =
		[];
	let streamed = 0;
	const provider = new OpenAICompatibleProvider(profile, async (_url, init) => {
		const body = JSON.parse(String(init?.body));
		if (!body.stream)
			return new Response(
				JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
			);
		bodies.push(body);
		const reply = replies[Math.min(streamed++, replies.length - 1)];
		return (reply as () => Response)();
	});
	const turn = provider.complete(
		{ sessionId: "c", runId: "r", prompt: "hello", context: [] } as never,
		new AbortController().signal,
	);
	const events: Array<{ type: string }> = [];
	let failure: unknown;
	try {
		for (;;) {
			const step = await turn.next();
			if (step.done) break;
			events.push(step.value as never);
		}
	} catch (error) {
		failure = error;
	}
	return { bodies, events, failure };
}

describe("content filter", () => {
	it("tells the model its reply was blocked and lets it answer again", async () => {
		const { bodies, events, failure } = await run([filtered, answered]);
		expect(failure).toBeUndefined();
		expect(bodies).toHaveLength(2);
		const last = bodies[1]?.messages.at(-1);
		expect(last?.role).toBe("user");
		expect(JSON.stringify(last?.content)).toContain(
			"content filter blocked your last reply",
		);
		expect(events.some((e) => e.type === "done")).toBe(true);
	});

	it("reports the block only after the retries are used up", async () => {
		const { bodies, failure } = await run([filtered]);
		expect(bodies).toHaveLength(3);
		expect(String(failure)).toContain("content_filter");
	});
});
