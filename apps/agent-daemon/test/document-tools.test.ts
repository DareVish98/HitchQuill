import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDocx, buildXlsx, readDocument } from "@hitchquill/core";
import type { PromptParams } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderRunHooks } from "../src/provider.js";
import { buildExtendedToolRequest, toolsForPrompt } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// These tests check which tools the full catalog offers; the lean default is
// covered in lean-toolset.test.ts.
beforeAll(() => {
	process.env.HITCHQUILL_TOOLSET = "full";
});
afterAll(() => {
	delete process.env.HITCHQUILL_TOOLSET;
});

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
	params?: { event: Record<string, unknown> & { type: string } };
};

/** Runs one tool call as the agent and returns what it got back. */
async function callTool(
	root: string,
	request: Record<string, unknown>,
	options: {
		mode?: string;
		permissionMode?: string;
		decide?: "approve" | "deny";
	} = {},
) {
	let result = "";
	const sessionId = `s-${randomUUID()}`;
	const runId = `r-${randomUUID()}`;
	const messages: Message[] = [];
	const provider = {
		complete(
			_input: PromptParams,
			_signal: AbortSignal,
			_hooks?: ProviderRunHooks,
		): AsyncGenerator<ProviderEvent, void, string | undefined> {
			return (async function* () {
				result =
					((yield {
						type: "tool_request",
						request: { id: "t1", ...request },
						reason: "test",
					}) as string) ?? "";
				yield { type: "done" };
			})();
		},
	};
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		new SessionStore(join(root, ".hitchquill", "chat", "sessions.json")),
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	const events = (type: string) =>
		messages
			.filter(
				(m) => m.method === "session/update" && m.params?.event.type === type,
			)
			.map((m) => m.params?.event ?? { type });
	let nextId = 100;
	const call = async (method: string, params: unknown) => {
		const id = nextId++;
		await server.receive({ jsonrpc: "2.0", id, method, params });
		await waitFor(() => messages.some((m) => m.id === id));
		const reply = messages.find((m) => m.id === id);
		if (reply?.error) throw new Error(reply.error.message);
	};
	await call("session/prompt", {
		sessionId,
		runId,
		prompt: "go",
		context: [],
		permissionMode: options.permissionMode ?? "review",
		...(options.mode ? { mode: options.mode } : {}),
	});
	if (options.decide) {
		await waitFor(() => events("approval_request").length > 0);
		await call("approval/decide", {
			sessionId,
			runId,
			requestId: "t1",
			decision: options.decide,
		});
	}
	await waitFor(() => events("done").length > 0 || events("error").length > 0);
	return { result, approvals: events("approval_request") };
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

const sheets = [
	{
		name: "Budget",
		rows: [
			["Item", "Cost"],
			["Rent", 1200],
			["Total", { formula: "SUM(B2:B2)", value: 1200 }],
		],
	},
];
const blocks = [
	{ type: "title", text: "Plan" },
	{ type: "bullets", items: ["one", "two"] },
];

describe("tool definitions", () => {
	it("maps the model's arguments to requests", () => {
		expect(
			buildExtendedToolRequest("summarize_folder", "a", {
				path: "docs",
				recursive: true,
				detail: "list",
				maxChars: 5000,
			}),
		).toMatchObject({
			tool: "readFolder",
			path: "docs",
			recursive: true,
			detail: "list",
			maxChars: 5000,
		});
		expect(
			buildExtendedToolRequest("write_document", "b", {
				path: "x.xlsx",
				sheets,
			}),
		).toMatchObject({ tool: "writeDocument", path: "x.xlsx", sheets });
		expect(
			buildExtendedToolRequest("write_document", "c", {
				path: "x.docx",
				blocks,
				overwrite: true,
			}),
		).toMatchObject({ tool: "writeDocument", overwrite: true, blocks });
	});

	it("offers the folder reader in read-only modes and the writer only where writing is allowed", () => {
		const names = (mode: string) =>
			toolsForPrompt(
				{
					sessionId: "s",
					prompt: "x",
					context: [],
					mode,
				} as unknown as PromptParams,
				mode,
			).map((tool) => tool.function.name);
		expect(names("Ask")).toContain("summarize_folder");
		expect(names("Ask")).not.toContain("write_document");
		expect(names("Agent")).toContain("write_document");
	});
});

describe("summarize_folder", () => {
	it("reads the documents in a folder without asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-folder-"));
		await writeFile(join(root, "a.xlsx"), buildXlsx(sheets));
		await writeFile(join(root, "b.docx"), buildDocx(blocks as never));
		await writeFile(join(root, "c.txt"), "ignored");
		const { result, approvals } = await callTool(root, {
			tool: "readFolder",
			path: ".",
		});
		expect(approvals).toHaveLength(0);
		expect(result).toContain("2 documents");
		expect(result).toContain("Rent");
		expect(result).toContain("Plan");
		expect(result).toMatch(/1 other file not read/);
	});

	it("works in a read-only mode", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-folder-"));
		await writeFile(join(root, "a.xlsx"), buildXlsx(sheets));
		const { result } = await callTool(
			root,
			{ tool: "readFolder", path: ".", detail: "list" },
			{ mode: "Ask" },
		);
		expect(result).toContain("a.xlsx");
		expect(result).not.toContain("Tool failed");
	});

	it("says so when the folder is missing", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-folder-"));
		const { result } = await callTool(root, {
			tool: "readFolder",
			path: "nope",
		});
		expect(result).toMatch(/Tool failed/);
	});
});

describe("write_document", () => {
	it("asks first in review mode, then saves a workbook our reader can open", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		const { result, approvals } = await callTool(
			root,
			{ tool: "writeDocument", path: "reports/budget.xlsx", sheets },
			{ decide: "approve" },
		);
		expect(approvals).toHaveLength(1);
		expect(String(approvals[0]?.reason)).toMatch(
			/Create .*budget\.xlsx.*Excel workbook, 1 sheet, 3 rows/,
		);
		expect(JSON.parse(result)).toMatchObject({
			kind: "Excel workbook",
			replaced: false,
		});
		const read = await readDocument(join(root, "reports/budget.xlsx"));
		expect(read.text).toContain("Rent");
		expect(read.text).toContain("SUM(B2:B2)");
	});

	it("saves a Word document", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		await callTool(
			root,
			{ tool: "writeDocument", path: "plan.docx", blocks },
			{ decide: "approve" },
		);
		expect((await readDocument(join(root, "plan.docx"))).text).toContain("two");
	});

	it("saves nothing when the request is denied", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		const { result } = await callTool(
			root,
			{ tool: "writeDocument", path: "no.xlsx", sheets },
			{ decide: "deny" },
		);
		expect(result).toMatch(/not approved/);
		expect(await exists(join(root, "no.xlsx"))).toBe(false);
	});

	it("saves a new file without asking when edits are accepted, but asks before replacing", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		const made = await callTool(
			root,
			{ tool: "writeDocument", path: "a.docx", blocks },
			{ permissionMode: "acceptEdits" },
		);
		expect(made.approvals).toHaveLength(0);
		expect(await exists(join(root, "a.docx"))).toBe(true);
		const again = await callTool(
			root,
			{ tool: "writeDocument", path: "a.docx", blocks },
			{ permissionMode: "acceptEdits" },
		);
		expect(again.result).toMatch(/already exists/);
		const replaced = await callTool(
			root,
			{
				tool: "writeDocument",
				path: "a.docx",
				blocks: [{ type: "paragraph", text: "new text" }],
				overwrite: true,
			},
			{ permissionMode: "acceptEdits", decide: "approve" },
		);
		expect(String(replaced.approvals[0]?.reason)).toMatch(/Replace/);
		expect((await readDocument(join(root, "a.docx"))).text).toContain(
			"new text",
		);
		expect(
			(await readdir(root)).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	});

	it("never asks in bypass mode", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		const { approvals } = await callTool(
			root,
			{ tool: "writeDocument", path: "a.xlsx", sheets },
			{ permissionMode: "bypass" },
		);
		expect(approvals).toHaveLength(0);
		expect(await exists(join(root, "a.xlsx"))).toBe(true);
	});

	it("refuses the wrong extension, missing content and bad cells, before asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		for (const request of [
			{ path: "a.pdf", sheets },
			{ path: "a.xlsx", blocks },
			{ path: "a.docx", sheets },
			{ path: "a.xlsx", sheets: [{ name: "a/b", rows: [] }] },
			{
				path: "a.xlsx",
				sheets: [{ name: "S", rows: [[{ date: "nonsense" }]] }],
			},
		]) {
			const { result, approvals } = await callTool(root, {
				tool: "writeDocument",
				...request,
			});
			expect(result, JSON.stringify(request)).toMatch(/Tool failed/);
			expect(approvals).toHaveLength(0);
		}
		expect(await readdir(root)).not.toContain("a.xlsx");
	}, 30_000);

	it("names the full path when asking to save outside the workspace, and protects git data", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-write-doc-"));
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-outside-"));
		const external = join(outside, "elsewhere.xlsx");
		const asked = await callTool(
			root,
			{ tool: "writeDocument", path: external, sheets },
			{ decide: "deny" },
		);
		expect(String(asked.approvals[0]?.reason)).toContain(external);
		expect(await exists(external)).toBe(false);
		const git = await callTool(
			root,
			{ tool: "writeDocument", path: ".git/config.xlsx", sheets },
			{ permissionMode: "bypass" },
		);
		expect(git.result).toMatch(/Tool failed/);
		expect(await exists(join(root, ".git/config.xlsx"))).toBe(false);
	});
});
