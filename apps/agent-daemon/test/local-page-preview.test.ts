import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptParams } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The browser tool is only offered when a browser is installed, and where it is
// is read when the module loads. CI has none: name a file that exists (this
// test never launches it) before anything is imported, and put it back after.
const previousBrowserPath = vi.hoisted(() => {
	const previous = process.env.HITCHQUILL_BROWSER_PATH;
	process.env.HITCHQUILL_BROWSER_PATH = process.execPath;
	return previous;
});
afterAll(() => {
	if (previousBrowserPath === undefined)
		delete process.env.HITCHQUILL_BROWSER_PATH;
	else process.env.HITCHQUILL_BROWSER_PATH = previousBrowserPath;
});

import {
	DeterministicFakeProvider,
	OpenAICompatibleProvider,
} from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

type Previewer = {
	localPageAddress(runId: string, path: string): Promise<string>;
	closeRunBrowser(runId: string): void;
};

describe("opening a page the agent built", () => {
	let root = "";
	let outside = "";
	let server: AgentServer;
	let preview: Previewer;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "hitchquill-preview-ws-"));
		outside = mkdtempSync(join(tmpdir(), "hitchquill-preview-out-"));
		mkdirSync(join(root, "artifacts"));
		writeFileSync(join(root, "artifacts", "page.html"), "<title>Built</title>");
		writeFileSync(join(root, "artifacts", "data.json"), "{}");
		writeFileSync(join(outside, "secret.html"), "<p>not in the workspace</p>");
		symlinkSync(
			join(outside, "secret.html"),
			join(root, "artifacts", "link.html"),
		);
		server = new AgentServer(
			new DeterministicFakeProvider(),
			() => undefined,
			new SessionStore(join(root, "sessions.json")),
			{ workspaceRoot: root, runStorePath: join(root, "runs.sqlite") },
		);
		preview = server as unknown as Previewer;
	});
	afterAll(() => {
		preview.closeRunBrowser("run-1");
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	it("serves a workspace page from a local address, and the page loads", async () => {
		const address = await preview.localPageAddress(
			"run-1",
			"artifacts/page.html",
		);
		expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/page\.html$/);
		const reply = await fetch(address);
		expect(reply.status).toBe(200);
		expect(await reply.text()).toContain("<title>Built</title>");
	});

	it("takes a path as the model writes it: absolute, or from the workspace root", async () => {
		const absolute = await preview.localPageAddress(
			"run-1",
			join(root, "artifacts", "page.html"),
		);
		expect((await fetch(absolute)).status).toBe(200);
	});

	it("opens only an .html page that exists inside the workspace", async () => {
		await expect(
			preview.localPageAddress("run-1", "artifacts/data.json"),
		).rejects.toThrow(/only an \.html page/);
		await expect(
			preview.localPageAddress("run-1", "artifacts/missing.html"),
		).rejects.toThrow();
		await expect(
			preview.localPageAddress("run-1", "artifacts"),
		).rejects.toThrow();
		// Outside the workspace, by path or through a link in it: refused.
		await expect(
			preview.localPageAddress("run-1", join(outside, "secret.html")),
		).rejects.toThrow(/outside the workspace/);
		await expect(
			preview.localPageAddress("run-1", "artifacts/link.html"),
		).rejects.toThrow();
		await expect(
			preview.localPageAddress("run-1", "../../../etc/hosts.html"),
		).rejects.toThrow();
	});

	it("shuts the page server with the run's browser", async () => {
		const address = await preview.localPageAddress(
			"run-2",
			"artifacts/page.html",
		);
		expect((await fetch(address)).status).toBe(200);
		preview.closeRunBrowser("run-2");
		await new Promise((r) => setTimeout(r, 100));
		await expect(fetch(address)).rejects.toThrow();
	});
});

describe("the model's browser tool takes a path", () => {
	const sse = (data: unknown) =>
		new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
			status: 200,
		});
	const callTool = (id: string, args: unknown) =>
		sse({
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id,
								function: {
									name: "call_tool",
									arguments: JSON.stringify(args),
								},
							},
						],
					},
				},
			],
		});

	it("learns of path from the tool index and its schema, and open carries it", async () => {
		const bodies: Array<{
			tools?: Array<{ function: { name: string; description: string } }>;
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
				if (bodies.length === 1) return callTool("c1", { name: "browser" });
				if (bodies.length === 2)
					return callTool("c2", {
						name: "browser",
						args: { action: "open", path: "artifacts/page.html" },
					});
				return sse({ choices: [{ delta: { content: "done" } }] });
			},
			async () => {},
		);
		const stream = provider.complete(
			{
				sessionId: "s",
				prompt: "look at the page you made",
				context: [],
				images: [],
				criteria: [],
				maxFixIterations: 0,
				permissionMode: "review",
			} as PromptParams,
			new AbortController().signal,
		);
		const requests: Array<Record<string, unknown>> = [];
		let next = await stream.next();
		while (!next.done) {
			if (next.value.type === "tool_request")
				requests.push(next.value.request as Record<string, unknown>);
			next = await stream.next(
				next.value.type === "tool_request"
					? "Opened the local page."
					: undefined,
			);
		}
		// 1. The index the model starts from names the parameter and the use.
		const index =
			bodies[0]?.tools?.find((tool) => tool.function.name === "call_tool")
				?.function.description ?? "";
		expect(index).toMatch(/- browser\(action, url, path,/);
		expect(index).toMatch(/a page you built \(an \.html file, via path\)/);
		expect(index).toContain("existing signed-in tabs");
		// 2. Asking for the schema says what path is, and that url is not for it.
		const schema = JSON.stringify(
			bodies[1]?.messages.filter((message) => message.role === "tool"),
		);
		expect(schema).toContain("an .html file in this workspace");
		expect(schema).toContain("reach no network");
		expect(schema).toContain("Not for a page on this computer: use path");
		// 3. Opening with a path reaches the daemon as a browser request with it.
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			tool: "browser",
			action: "open",
			path: "artifacts/page.html",
		});
	});
});
