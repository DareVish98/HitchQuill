import type { PromptParams } from "@hitchquill/protocol";
import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, toolsForPrompt } from "../src/provider.js";

function prompt(overrides: Partial<PromptParams> = {}): PromptParams {
	return {
		sessionId: "s",
		prompt: "look at the page",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...overrides,
	} as PromptParams;
}

const sse = (data: unknown) =>
	new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
		status: 200,
	});
const call = (id: string, args: unknown) =>
	sse({
		choices: [
			{
				delta: {
					tool_calls: [
						{
							index: 0,
							id,
							function: { name: "browser", arguments: JSON.stringify(args) },
						},
					],
				},
			},
		],
	});

describe("browser tool availability", () => {
	const names = (p: PromptParams) =>
		toolsForPrompt(p).map((tool) => tool.function.name);

	it("is never offered to subagents or in read-only modes", () => {
		expect(names(prompt({ sessionId: "subagent:x" }))).not.toContain("browser");
		for (const mode of ["Ask", "Plan"])
			expect(names(prompt({ mode }))).not.toContain("browser");
	});
});

describe("screenshots reach the model", () => {
	it("sends the newest two as images and shrinks older ones", async () => {
		const bodies: Array<{
			messages: Array<{ role: string; content: unknown }>;
		}> = [];
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "b",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "m",
				auth: { type: "none" },
			},
			async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return bodies.length <= 3
					? call(`c${bodies.length}`, { action: "screenshot" })
					: sse({ choices: [{ delta: { content: "done" } }] });
			},
			async () => {},
		);
		let n = 0;
		const stream = provider.complete(prompt(), new AbortController().signal, {
			drainToolImages: () => [
				{
					id: `i${++n}`,
					mimeType: "image/png",
					dataBase64: "AAAA",
				},
			],
		});
		let next = await stream.next();
		while (!next.done)
			next = await stream.next(
				next.value.type === "tool_request" ? "Screenshot taken." : undefined,
			);
		const last = bodies.at(-1)?.messages ?? [];
		const withImage = last.filter(
			(m) =>
				Array.isArray(m.content) &&
				m.content.some((part: { type?: string }) => part.type === "image_url"),
		);
		expect(withImage).toHaveLength(2);
		expect(
			last.filter((m) => String(m.content).includes("earlier screenshot")),
		).toHaveLength(1);
		// Image messages follow the tool result, never sit between a call and its result.
		const idx = last.findIndex((m) => m === withImage[0]);
		expect(last[idx - 1]?.role).toBe("tool");
	});
});
