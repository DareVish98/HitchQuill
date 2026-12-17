import type { PromptParams } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, toolsForPrompt } from "../src/provider.js";

// These tests check which tools the full catalog offers; the lean default is
// covered in lean-toolset.test.ts.
beforeAll(() => {
	process.env.HITCHQUILL_TOOLSET = "full";
});
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

function prompt(overrides: Partial<PromptParams> = {}): PromptParams {
	return {
		sessionId: "s",
		prompt: "hi",
		context: [],
		images: [],
		criteria: [],
		maxFixIterations: 0,
		permissionMode: "review",
		...overrides,
	} as PromptParams;
}

/** What request the provider builds when the model calls `name` with `args`. */
async function parsed(name: string, args: unknown): Promise<unknown> {
	let calls = 0;
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "new-tools",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		async () => {
			calls++;
			const body =
				calls === 1
					? `data: ${JSON.stringify({
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "c1",
												function: { name, arguments: JSON.stringify(args) },
											},
										],
									},
								},
							],
						})}\n\ndata: [DONE]\n\n`
					: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
			return new Response(body, { status: 200 });
		},
	);
	const stream = provider.complete(prompt(), new AbortController().signal);
	let request: unknown;
	while (true) {
		const step = await stream.next(request ? "result" : undefined);
		if (step.done) break;
		if (step.value.type === "tool_request") request = step.value.request;
	}
	return request;
}

describe("new tools reach the provider's tool list", () => {
	const names = (mode?: string) =>
		toolsForPrompt(prompt(mode ? { mode } : {})).map(
			(tool) => tool.function.name,
		);

	it("offers every new tool in the normal mode", () => {
		for (const name of [
			"glob",
			"file_ops",
			"git_info",
			"merge_request",
			"web_fetch",
			"web_search",
		])
			expect(names()).toContain(name);
	});

	it("keeps the one that changes files out of read-only modes", () => {
		for (const mode of ["Ask"]) {
			expect(names(mode)).not.toContain("file_ops");
			for (const name of [
				"glob",
				"git_info",
				"merge_request",
				"web_fetch",
				"web_search",
				"ci",
				"data_query",
				"kubectl",
				"read_document",
			])
				expect(names(mode)).toContain(name);
		}
	});

	it("shows run's folder option to the model", () => {
		const run = toolsForPrompt(prompt()).find(
			(tool) => tool.function.name === "run",
		);
		if (!run) throw new Error("run is not offered");
		const properties = (
			run.function.parameters as { properties: Record<string, unknown> }
		).properties;
		expect(properties).toHaveProperty("cwd");
	});
});

describe("the model's calls become requests", () => {
	it("passes run's cwd, and leaves it out when blank", async () => {
		expect(
			await parsed("run", {
				command: "glab",
				args: ["mr", "list"],
				cwd: " /repos/other ",
			}),
		).toMatchObject({ tool: "run", command: "glab", cwd: "/repos/other" });
		expect(
			await parsed("run", { command: "ls", cwd: "  " }),
		).not.toHaveProperty("cwd");
	});

	it("parses glob", async () => {
		expect(
			await parsed("glob", { pattern: "**/*.ts", path: "src", limit: 10 }),
		).toMatchObject({
			tool: "glob",
			pattern: "**/*.ts",
			path: "src",
			limit: 10,
		});
	});

	it("parses file_ops", async () => {
		expect(
			await parsed("file_ops", { action: "move", path: "a", to: "b" }),
		).toMatchObject({ tool: "fileOps", action: "move", path: "a", to: "b" });
		expect(
			await parsed("file_ops", { action: "delete", path: "a" }),
		).toMatchObject({ tool: "fileOps", action: "delete", path: "a" });
	});

	it("parses git_info with its options", async () => {
		expect(
			await parsed("git_info", {
				action: "diff",
				cwd: "/repos/x",
				ref: "main",
				path: "src",
				staged: true,
				limit: 5,
			}),
		).toMatchObject({
			tool: "gitInfo",
			action: "diff",
			cwd: "/repos/x",
			ref: "main",
			path: "src",
			staged: true,
		});
	});

	it("parses git_info's grep options", async () => {
		expect(
			await parsed("git_info", {
				action: "grep",
				pattern: "TODO",
				fixed: true,
				ignoreCase: true,
				context: 2,
				ref: "main",
			}),
		).toMatchObject({
			tool: "gitInfo",
			action: "grep",
			pattern: "TODO",
			fixed: true,
			ignoreCase: true,
			context: 2,
			ref: "main",
		});
	});

	it("parses merge_request's actions, defaulting to the summary", async () => {
		expect(
			await parsed("merge_request", {
				action: "discussions",
				url: "https://g/x/-/merge_requests/1",
				unresolvedOnly: true,
			}),
		).toMatchObject({
			tool: "mergeRequest",
			action: "discussions",
			unresolvedOnly: true,
		});
		expect(
			await parsed("merge_request", { project: "a/b", iid: 2 }),
		).toMatchObject({
			action: "summary",
		});
		expect(
			await parsed("merge_request", {
				action: "changes",
				project: "a/b",
				iid: 2,
				path: "x.py",
			}),
		).toMatchObject({
			action: "changes",
			path: "x.py",
		});
	});

	it("parses ci", async () => {
		expect(
			await parsed("ci", {
				action: "log",
				jobName: "typescript",
				tailLines: 40,
				cwd: " /repo ",
			}),
		).toMatchObject({
			tool: "ci",
			action: "log",
			jobName: "typescript",
			tailLines: 40,
			cwd: "/repo",
		});
		expect(
			await parsed("ci", { action: "retry", jobId: 12, project: "a/b" }),
		).toMatchObject({
			action: "retry",
			jobId: 12,
		});
	});

	it("parses data_query", async () => {
		expect(
			await parsed("data_query", {
				path: "r.json",
				query: "a[*].b",
				fields: ["b", 3],
				limit: 5,
			}),
		).toMatchObject({
			tool: "dataQuery",
			path: "r.json",
			query: "a[*].b",
			fields: ["b", "3"],
			limit: 5,
		});
	});

	it("parses kubectl from a list or a single string, dropping a leading kubectl", async () => {
		expect(
			await parsed("kubectl", {
				args: ["get", "pods", "-o", "wide"],
				namespace: "beacon",
				timeoutMs: 5000,
			}),
		).toMatchObject({
			tool: "kubectl",
			args: ["get", "pods", "-o", "wide"],
			namespace: "beacon",
			timeoutMs: 5000,
		});
		expect(
			await parsed("kubectl", { args: "kubectl get pods -l 'app=a b'" }),
		).toMatchObject({
			args: ["get", "pods", "-l", "app=a b"],
		});
	});

	it("parses read_document, taking a sheet number as text", async () => {
		expect(
			await parsed("read_document", {
				path: "a.xlsx",
				sheet: 2,
				range: "B2:F40",
				maxChars: 9000,
			}),
		).toMatchObject({
			tool: "readDocument",
			path: "a.xlsx",
			sheet: "2",
			range: "B2:F40",
			maxChars: 9000,
		});
		expect(
			await parsed("read_document", { path: "a.pdf", pages: "1-3,7" }),
		).toMatchObject({
			pages: "1-3,7",
		});
	});

	it("parses web_search, with the limit optional", async () => {
		expect(
			await parsed("web_search", { query: "kubectl rollout" }),
		).toMatchObject({ tool: "webSearch", query: "kubectl rollout", limit: 8 });
		expect(await parsed("web_search", { query: "x", limit: 3 })).toMatchObject({
			limit: 3,
		});
		// A blank query is rejected by the protocol schema, not sent on.
		expect(await parsed("web_search", { query: "  " })).toBeUndefined();
	});

	it("parses merge_request and web_fetch", async () => {
		expect(
			await parsed("merge_request", { project: "team/beacon", iid: 3533 }),
		).toMatchObject({
			tool: "mergeRequest",
			project: "team/beacon",
			iid: 3533,
		});
		expect(
			await parsed("web_fetch", { url: "https://example.com", maxChars: 500 }),
		).toMatchObject({
			tool: "webFetch",
			url: "https://example.com",
			maxChars: 500,
		});
	});
});

it("preserves existing browser selection fields through the model call decoder", async () => {
	expect(
		await parsed("browser", {
			action: "select",
			browser: "chrome",
			tabId: "42:2",
		}),
	).toMatchObject({
		tool: "browser",
		action: "select",
		browser: "chrome",
		tabId: "42:2",
	});
	expect(
		await parsed("app_input", { action: "focus", windowId: 42 }),
	).toMatchObject({ tool: "appInput", action: "focus", windowId: 42 });
});

describe("show_mockup draws a design in the chat", () => {
	it("is offered in normal and read-only modes", () => {
		for (const mode of [undefined, "Ask", "Plan"])
			expect(
				toolsForPrompt(prompt(mode ? { mode } : {})).map(
					(tool) => tool.function.name,
				),
			).toContain("show_mockup");
	});

	it("becomes a showMockup request with the title and html", async () => {
		expect(
			await parsed("show_mockup", { title: "Login", html: "<b>hi</b>" }),
		).toMatchObject({
			tool: "showMockup",
			title: "Login",
			html: "<b>hi</b>",
		});
	});

	it("needs html", async () => {
		expect(await parsed("show_mockup", { title: "Empty" })).toBeUndefined();
	});
});

describe("show_mockup streams a live draft while the model writes", () => {
	it("yields mockup_draft pieces, then the finished request", async () => {
		const args = JSON.stringify({ title: "Card", html: "<p>hello world</p>" });
		const cut = args.indexOf("hello") + 3;
		const piece = (text: string, first = false) =>
			`data: ${JSON.stringify({
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									...(first ? { id: "c1" } : {}),
									function: {
										...(first ? { name: "show_mockup" } : {}),
										arguments: text,
									},
								},
							],
						},
					},
				],
			})}\n\n`;
		let calls = 0;
		const provider = new OpenAICompatibleProvider(
			{
				kind: "openai-compatible",
				id: "mockup-stream",
				baseUrl: "https://api.example.com/v1",
				defaultModel: "code-model",
				auth: { type: "none" },
			},
			async () => {
				calls++;
				const body =
					calls === 1
						? `${piece(args.slice(0, cut), true)}${piece(args.slice(cut))}data: [DONE]\n\n`
						: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
				return new Response(body, { status: 200 });
			},
		);
		const stream = provider.complete(prompt(), new AbortController().signal);
		const types: string[] = [];
		const drafts: Array<{ title?: string; append: string }> = [];
		let sent = false;
		while (true) {
			const step = await stream.next(sent ? "result" : undefined);
			if (step.done) break;
			types.push(step.value.type);
			if (step.value.type === "mockup_draft") drafts.push(step.value);
			if (step.value.type === "tool_request") sent = true;
		}
		expect(drafts.length).toBeGreaterThan(0);
		expect(drafts[0]).toMatchObject({ title: "Card" });
		expect(drafts[0]?.append.startsWith("<p>hel")).toBe(true);
		expect(types.indexOf("mockup_draft")).toBeLessThan(
			types.indexOf("tool_request"),
		);
	});
});

describe("git_rebase_push", () => {
	const names = (overrides: Partial<PromptParams> = {}) =>
		toolsForPrompt(prompt(overrides)).map((tool) => tool.function.name);

	it("is offered in a normal chat, but not read-only or to a sub-agent", () => {
		expect(names()).toContain("git_rebase_push");
		expect(names({ mode: "Ask" })).not.toContain("git_rebase_push");
		expect(names({ sessionId: "subagent:abc" })).not.toContain(
			"git_rebase_push",
		);
	});

	it("builds its request from the model's arguments", async () => {
		expect(
			await parsed("git_rebase_push", {
				onto: " origin/master ",
				remote: "origin",
				cwd: "  ",
			}),
		).toMatchObject({
			tool: "gitRebasePush",
			onto: "origin/master",
			remote: "origin",
		});
		expect(await parsed("git_rebase_push", {})).toMatchObject({
			tool: "gitRebasePush",
		});
		expect(await parsed("git_rebase_push", { cwd: "  " })).not.toHaveProperty(
			"cwd",
		);
	});
});
