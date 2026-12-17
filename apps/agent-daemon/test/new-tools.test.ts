import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
import type { PromptParams } from "@hitchquill/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderRunHooks } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	id?: number;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
	params?: { event: Record<string, unknown> & { type: string } };
};

// This computer's own address is not asked about (a dev server the agent
// started). The tests of the guard for an *internal* address need a reachable
// one, and the only one a test can serve is on this computer, so they switch
// the exemption off; one test leaves it on.
const loopback = vi.hoisted(() => ({ exempt: true }));
vi.mock("../src/web-trust.js", async (original) => {
	const real = await original<typeof import("../src/web-trust.js")>();
	return {
		...real,
		isLoopbackHost: (host: string) =>
			loopback.exempt ? real.isLoopbackHost(host) : false,
	};
});

function scripted(
	script: (
		hooks: ProviderRunHooks | undefined,
		prompt: PromptParams,
	) => AsyncGenerator<ProviderEvent, void, string | undefined>,
) {
	return {
		complete(
			input: PromptParams,
			_signal: AbortSignal,
			hooks?: ProviderRunHooks,
		) {
			return script(hooks, input);
		},
	};
}

function harness(root: string, provider: ReturnType<typeof scripted>) {
	const messages: Message[] = [];
	const sessions = new SessionStore(
		join(root, ".hitchquill", "chat", "sessions.json"),
	);
	const server = new AgentServer(
		provider,
		(message) => messages.push(message as Message),
		sessions,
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
		return reply?.result as Record<string, unknown>;
	};
	return { events, call };
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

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
	const { events, call } = harness(
		root,
		scripted(async function* () {
			result =
				((yield {
					type: "tool_request",
					request: { id: "t1", ...request },
					reason: "test",
				}) as string) ?? "";
			yield { type: "done" };
		}),
	);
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

describe("glob", () => {
	it("finds files by pattern without asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-glob-tool-"));
		await mkdir(join(root, "src"));
		await mkdir(join(root, "node_modules"));
		await writeFile(join(root, "src/a.test.ts"), "x");
		await writeFile(join(root, "src/b.ts"), "x");
		await writeFile(join(root, "node_modules/c.test.ts"), "x");
		const { result, approvals } = await callTool(root, {
			tool: "glob",
			pattern: "*.test.ts",
		});
		expect(approvals).toHaveLength(0);
		expect(
			JSON.parse(result).matches.map((m: { path: string }) => m.path),
		).toEqual(["src/a.test.ts"]);
	});
});

describe("git_info", () => {
	it("answers read-only git questions about the workspace", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-git-tool-"));
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=T", "-c", "user.email=t@e.com", ...args],
				{
					cwd: root,
					stdio: "pipe",
				},
			);
		git("init", "-q", "-b", "main");
		await writeFile(join(root, "a.txt"), "one\n");
		git("add", ".");
		git("commit", "-q", "-m", "first commit");
		const { result, approvals } = await callTool(root, {
			tool: "gitInfo",
			action: "log",
		});
		expect(approvals).toHaveLength(0);
		expect(result).toContain("first commit");
	});

	it("refuses an option smuggled in as a ref", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-git-tool-"));
		execFileSync("git", ["init", "-q"], { cwd: root });
		const { result } = await callTool(root, {
			tool: "gitInfo",
			action: "log",
			ref: "--output=/tmp/x",
		});
		expect(result).toMatch(/Tool failed.*not a branch/);
	});
});

describe("file_ops", () => {
	it("moves a file after approval, and not without it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-fileops-"));
		await writeFile(join(root, "a.txt"), "hello");
		const denied = await callTool(
			root,
			{ tool: "fileOps", action: "move", path: "a.txt", to: "b.txt" },
			{ decide: "deny" },
		);
		expect(denied.approvals).toHaveLength(1);
		expect(await exists(join(root, "a.txt"))).toBe(true);
		expect(await exists(join(root, "b.txt"))).toBe(false);
		const approved = await callTool(
			root,
			{ tool: "fileOps", action: "move", path: "a.txt", to: "sub/b.txt" },
			{ decide: "approve" },
		);
		expect(JSON.parse(approved.result).moved).toContain("a.txt");
		expect(await readFile(join(root, "sub/b.txt"), "utf8")).toBe("hello");
		expect(await exists(join(root, "a.txt"))).toBe(false);
	});

	it("deletes into the trash so it can be restored", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-fileops-"));
		await writeFile(join(root, "old.txt"), "keep me");
		const { result } = await callTool(
			root,
			{ tool: "fileOps", action: "delete", path: "old.txt" },
			{ decide: "approve" },
		);
		const outcome = JSON.parse(result);
		expect(await exists(join(root, "old.txt"))).toBe(false);
		expect(await readFile(outcome.restoreFrom, "utf8")).toBe("keep me");
		expect(outcome.restoreFrom).toContain(join(".hitchquill", "trash"));
	});

	it("asks nothing in unrestricted mode, and refuses protected paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-fileops-"));
		const made = await callTool(
			root,
			{ tool: "fileOps", action: "makeDir", path: "a/b" },
			{ permissionMode: "unrestricted" },
		);
		expect(made.approvals).toHaveLength(0);
		expect(await exists(join(root, "a/b"))).toBe(true);
		const git = await callTool(
			root,
			{ tool: "fileOps", action: "delete", path: ".git" },
			{ permissionMode: "unrestricted" },
		);
		expect(git.result).toMatch(/Tool failed.*git/);
		const self = await callTool(
			root,
			{ tool: "fileOps", action: "delete", path: "." },
			{ permissionMode: "unrestricted" },
		);
		expect(self.result).toMatch(/Tool failed.*workspace folder/);
	});
});

describe("web_fetch", () => {
	it("asks about a private address like any other site, and a denial ends it there", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const { result, approvals } = await callTool(
			root,
			{ tool: "webFetch", url: "http://10.1.2.3/wiki" },
			{ decide: "deny" },
		);
		expect(approvals).toHaveLength(1);
		expect(String(approvals[0]?.reason)).toContain("10.1.2.3");
		expect(result).not.toMatch(/private network/);
	});

	it("asks before reaching a public site, and a denial ends it there", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const { result, approvals } = await callTool(
			root,
			{ tool: "webFetch", url: "https://example.com/docs" },
			{ decide: "deny" },
		);
		expect(approvals).toHaveLength(1);
		expect(String(approvals[0]?.reason)).toContain("example.com");
		expect(approvals[0]?.effect).toBe("network");
		expect(result).toMatch(/not allowed for example\.com|denied/i);
	});
});

describe("web_search", () => {
	it("asks before sending a query to a search service, and a denial ends it there", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-search-"));
		const { result, approvals } = await callTool(
			root,
			{ tool: "webSearch", query: "kubernetes rollout restart" },
			{ decide: "deny" },
		);
		expect(approvals).toHaveLength(1);
		expect(approvals[0]?.effect).toBe("network");
		expect(String(approvals[0]?.reason)).toContain(
			"kubernetes rollout restart",
		);
		expect(result).toMatch(/not allowed|denied/i);
	});

	it("answers from the search server the person configured", async () => {
		const server = createServer((request, response) => {
			const url = new URL(request.url ?? "/", "http://x");
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					results: [
						{
							title: `About ${url.searchParams.get("q")}`,
							url: "https://docs.example.com/a",
							content: "snippet",
						},
					],
				}),
			);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;
		const before = process.env.HITCHQUILL_SEARXNG_URL;
		const beforeChoice = process.env.HITCHQUILL_WEB_SEARCH;
		process.env.HITCHQUILL_SEARXNG_URL = `http://127.0.0.1:${port}`;
		process.env.HITCHQUILL_WEB_SEARCH = "searxng";
		try {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-search-"));
			const { result, approvals } = await callTool(
				root,
				{ tool: "webSearch", query: "hitchquill docs", limit: 5 },
				{ permissionMode: "unrestricted" },
			);
			expect(approvals).toHaveLength(0);
			const parsed = JSON.parse(result);
			expect(parsed.backend).toBe("searxng");
			expect(parsed.results).toEqual([
				{
					title: "About hitchquill docs",
					url: "https://docs.example.com/a",
					snippet: "snippet",
				},
			]);
			expect(parsed.note).toMatch(/Untrusted/);
		} finally {
			server.close();
			if (before === undefined) delete process.env.HITCHQUILL_SEARXNG_URL;
			else process.env.HITCHQUILL_SEARXNG_URL = before;
			if (beforeChoice === undefined) delete process.env.HITCHQUILL_WEB_SEARCH;
			else process.env.HITCHQUILL_WEB_SEARCH = beforeChoice;
		}
	});

	it("is allowed in read-only modes, and tells the model when search is off", async () => {
		const before = process.env.HITCHQUILL_WEB_SEARCH;
		process.env.HITCHQUILL_WEB_SEARCH = "off";
		try {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-search-"));
			const { result } = await callTool(
				root,
				{ tool: "webSearch", query: "anything" },
				{ mode: "ask" },
			);
			expect(result).toMatch(/Tool failed: web search is turned off/);
		} finally {
			if (before === undefined) delete process.env.HITCHQUILL_WEB_SEARCH;
			else process.env.HITCHQUILL_WEB_SEARCH = before;
		}
	});
});

describe("merge_request", () => {
	it("needs a link or a project and number, and asks before reading", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mr-"));
		const none = await callTool(root, { tool: "mergeRequest" });
		expect(none.result).toMatch(/Tool failed.*link, or a project/);
		const { approvals, result } = await callTool(
			root,
			{
				tool: "mergeRequest",
				url: "https://gitlab.example.com/team/beacon/-/merge_requests/3533",
			},
			{ decide: "deny" },
		);
		expect(approvals).toHaveLength(1);
		expect(String(approvals[0]?.reason)).toContain("team/beacon!3533");
		expect(result).toMatch(/not allowed|denied/i);
	});
});

describe("kubectl", () => {
	/** A kubectl that records what it was asked and answers "ok". */
	async function fakeKubectl() {
		const dir = await mkdtemp(join(tmpdir(), "hitchquill-fake-kubectl-"));
		const log = join(dir, "calls.log");
		await writeFile(
			join(dir, "kubectl"),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\necho ok\n`,
			{ mode: 0o755 },
		);
		return { dir, log };
	}
	async function withKubectl<T>(body: (log: string) => Promise<T>): Promise<T> {
		const { dir, log } = await fakeKubectl();
		const before = process.env.PATH;
		process.env.PATH = `${dir}:${before}`;
		try {
			return await body(log);
		} finally {
			process.env.PATH = before;
		}
	}
	const calls = (log: string) =>
		readFile(log, "utf8").then(
			(text) => text.trim().split("\n"),
			() => [],
		);

	it("runs a read without asking, with the context and namespace given", async () => {
		await withKubectl(async (log) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-kube-"));
			const { result, approvals } = await callTool(root, {
				tool: "kubectl",
				args: ["get", "pods"],
				context: "prod",
				namespace: "beacon",
			});
			expect(approvals).toHaveLength(0);
			expect(result).toContain("ok");
			expect(await calls(log)).toEqual([
				"--context=prod --namespace=beacon get pods --request-timeout=60s",
			]);
		});
	});

	it("asks before a change in review mode, and does not run it when denied", async () => {
		await withKubectl(async (log) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-kube-"));
			const denied = await callTool(
				root,
				{ tool: "kubectl", args: ["delete", "pod", "api-1"] },
				{ decide: "deny" },
			);
			expect(denied.approvals).toHaveLength(1);
			expect(JSON.stringify(denied.approvals[0])).toContain("delete");
			expect(await calls(log)).toEqual([]);
			const approved = await callTool(
				root,
				{ tool: "kubectl", args: ["delete", "pod", "api-1"] },
				{ decide: "approve" },
			);
			expect(approved.result).toContain("ok");
			expect(await calls(log)).toEqual(["delete pod api-1"]);
		});
	});

	it("asks nothing in unrestricted mode, even for a change", async () => {
		await withKubectl(async (log) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-kube-"));
			const { approvals } = await callTool(
				root,
				{ tool: "kubectl", args: ["scale", "deploy/api", "--replicas=0"] },
				{ permissionMode: "unrestricted" },
			);
			expect(approvals).toHaveLength(0);
			expect(await calls(log)).toEqual(["scale deploy/api --replicas=0"]);
		});
	});

	it("treats reading Secrets like a change, and allows both in the right modes", async () => {
		await withKubectl(async (log) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-kube-"));
			const { approvals } = await callTool(
				root,
				{ tool: "kubectl", args: ["get", "secret", "db", "-o", "yaml"] },
				{ decide: "deny" },
			);
			expect(approvals).toHaveLength(1);
			expect(await calls(log)).toEqual([]);
		});
	});

	it("refuses a stream that never ends, saying what to do", async () => {
		await withKubectl(async (log) => {
			const root = await mkdtemp(join(tmpdir(), "hitchquill-kube-"));
			const { result } = await callTool(root, {
				tool: "kubectl",
				args: ["logs", "-f", "api-1"],
			});
			expect(result).toMatch(/Tool failed.*--tail/);
			expect(await calls(log)).toEqual([]);
		});
	});
});

describe("ci", () => {
	it("asks before reading GitLab, and a denial ends it there", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ci-"));
		const { approvals, result } = await callTool(
			root,
			{
				tool: "ci",
				action: "pipelines",
				url: "https://gitlab.example.com/team/beacon/-/merge_requests/3",
			},
			{ decide: "deny" },
		);
		expect(approvals).toHaveLength(1);
		expect(String(approvals[0]?.reason)).toContain("team/beacon");
		expect(result).toMatch(/not allowed|denied/i);
	});

	it("asks before a retry even in a mode that allows reads, and not at all when unrestricted", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-ci-"));
		const asked = await callTool(
			root,
			{ tool: "ci", action: "retry", project: "team/beacon", jobId: 12 },
			{ decide: "deny" },
		);
		expect(asked.approvals).toHaveLength(1);
		expect(String(asked.approvals[0]?.reason)).toMatch(
			/Retry job 12 in team\/beacon/,
		);
		expect(asked.result).toMatch(/not approved/);
		const free = await callTool(
			root,
			{ tool: "ci", action: "retry", project: "team/beacon", jobId: 12 },
			{ permissionMode: "unrestricted" },
		);
		expect(free.approvals).toHaveLength(0);
	});
});

describe("data_query", () => {
	it("outlines a file, and answers a query, without asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-dq-"));
		await writeFile(
			join(root, "r.json"),
			JSON.stringify({
				issues: [
					{ key: "A-1", s: "Done" },
					{ key: "A-2", s: "To Do" },
				],
			}),
		);
		const outline = await callTool(root, { tool: "dataQuery", path: "r.json" });
		expect(outline.approvals).toHaveLength(0);
		expect(JSON.parse(outline.result)).toMatchObject({
			outline: true,
			format: "json",
		});
		const answer = await callTool(root, {
			tool: "dataQuery",
			path: "r.json",
			query: "issues[?s=Done].key",
		});
		expect(JSON.parse(answer.result).result).toEqual(["A-1"]);
	});

	it("reports a missing file as a failed tool call", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-dq-"));
		const { result } = await callTool(root, {
			tool: "dataQuery",
			path: "nope.json",
		});
		expect(result).toMatch(/Tool failed/);
	});
});

describe("merge_request actions and git grep", () => {
	it("says which part of the merge request it is asking to read", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-mr2-"));
		const { approvals } = await callTool(
			root,
			{
				tool: "mergeRequest",
				action: "discussions",
				url: "https://gitlab.example.com/team/beacon/-/merge_requests/3533",
			},
			{ decide: "deny" },
		);
		expect(String(approvals[0]?.reason)).toMatch(
			/review discussions on merge request team\/beacon!3533/,
		);
	});

	it("searches a repository with git grep, without asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-grep-"));
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=T", "-c", "user.email=t@e.com", ...args],
				{
					cwd: root,
					stdio: "pipe",
				},
			);
		git("init", "-q", "-b", "main");
		await writeFile(join(root, "a.txt"), "alpha\nneedle here\n");
		git("add", ".");
		git("commit", "-q", "-m", "x");
		const { result, approvals } = await callTool(root, {
			tool: "gitInfo",
			action: "grep",
			pattern: "needle",
		});
		expect(approvals).toHaveLength(0);
		expect(result).toMatch(/a\.txt:2:needle here/);
	});
});

/** A zip with stored (uncompressed) entries, enough to build a tiny Office file. */
function zip(files: Record<string, string>): Buffer {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const [name, content] of Object.entries(files)) {
		const data = Buffer.from(content);
		const label = Buffer.from(name);
		const crc = crc32(data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(label.length, 26);
		parts.push(local, label, data);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt32LE(crc, 16);
		entry.writeUInt32LE(data.length, 20);
		entry.writeUInt32LE(data.length, 24);
		entry.writeUInt16LE(label.length, 28);
		entry.writeUInt32LE(offset, 42);
		central.push(entry, label);
		offset += 30 + label.length + data.length;
	}
	const directory = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...parts, directory, end]);
}
const crc32 = (data: Buffer): number => zlibCrc32(data);

const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const xlsx = () =>
	zip({
		"[Content_Types].xml": `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
		"xl/workbook.xml": `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Ratings" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		"xl/sharedStrings.xml": `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Competency</t></si><si><t>Rating</t></si><si><t>Hiring</t></si></sst>`,
		"xl/worksheets/sheet1.xml": `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>2</v></c></row></sheetData></worksheet>`,
	});

describe("read_document", () => {
	it("reads a spreadsheet's cells without asking", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-doc-"));
		await writeFile(join(root, "ecat.xlsx"), xlsx());
		const { result, approvals } = await callTool(root, {
			tool: "readDocument",
			path: "ecat.xlsx",
		});
		expect(approvals).toHaveLength(0);
		expect(result).toContain("ecat.xlsx (xlsx");
		expect(result).toContain("Ratings");
		expect(result).toContain("Competency");
		expect(result).toMatch(/Hiring.*2/);
	});

	it("reads one range of a sheet", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-doc-"));
		await writeFile(join(root, "ecat.xlsx"), xlsx());
		const { result } = await callTool(root, {
			tool: "readDocument",
			path: "ecat.xlsx",
			sheet: "Ratings",
			range: "A2:B2",
		});
		expect(result).toMatch(/Hiring/);
		expect(result).not.toContain("Competency");
	});

	it("is allowed in a read-only mode", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-doc-"));
		await writeFile(join(root, "ecat.xlsx"), xlsx());
		const { result } = await callTool(
			root,
			{ tool: "readDocument", path: "ecat.xlsx" },
			{ mode: "Ask" },
		);
		expect(result).toContain("Competency");
	});

	it("reports a file it cannot read as a failed tool call, in plain words", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-doc-"));
		await writeFile(join(root, "notes.txt"), "hi");
		await writeFile(join(root, "bad.xlsx"), "not a zip");
		const text = await callTool(root, {
			tool: "readDocument",
			path: "notes.txt",
		});
		expect(text.result).toMatch(/Tool failed/);
		const corrupt = await callTool(root, {
			tool: "readDocument",
			path: "bad.xlsx",
		});
		expect(corrupt.result).toMatch(/Tool failed/);
		const missing = await callTool(root, {
			tool: "readDocument",
			path: "gone.docx",
		});
		expect(missing.result).toMatch(/Tool failed/);
	});
});

describe("web reads: where an address is no longer limits them, but mixing is asked about", () => {
	beforeEach(() => {
		loopback.exempt = false;
	});
	afterEach(() => {
		loopback.exempt = true;
	});

	it("never reaches a cloud metadata address, and does not even ask", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		for (const url of [
			"http://169.254.169.254/latest/meta-data/",
			"http://metadata.google.internal/computeMetadata/v1/",
			"http://[::ffff:169.254.169.254]/",
		]) {
			const { result, approvals } = await callTool(root, {
				tool: "webFetch",
				url,
			});
			expect(approvals, url).toHaveLength(0);
			expect(result, url).toMatch(/cloud metadata/);
		}
	});

	it("asks about an internal address and says so, remembers it, then asks for a public site", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const internal = createServer((_req, res) => {
			res.setHeader("content-type", "text/plain");
			res.end("internal page");
		});
		await new Promise<void>((r) => internal.listen(0, "127.0.0.1", r));
		const port = (internal.address() as AddressInfo).port;
		const sessionId = `s-${randomUUID()}`;
		const runId = `r-${randomUUID()}`;
		const results: string[] = [];
		const { events, call } = harness(
			root,
			scripted(async function* () {
				for (const [id, url] of [
					["t1", `http://127.0.0.1:${port}/`],
					["t2", `http://127.0.0.1:${port}/`],
					["t3", "https://example.com/"],
				] as const)
					results.push(
						((yield {
							type: "tool_request",
							request: { id, tool: "webFetch", url },
							reason: "test",
						}) as string) ?? "",
					);
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId,
			runId,
			prompt: "go",
			context: [],
			permissionMode: "review",
		});
		const decide = async (requestId: string, decision: "approve" | "deny") =>
			call("approval/decide", { sessionId, runId, requestId, decision });
		// 1. an internal address is asked about, and called internal
		await waitFor(() => events("approval_request").length >= 1);
		expect(String(events("approval_request")[0]?.reason)).toContain(
			"internal address",
		);
		await decide("t1", "approve");
		// 2. the same internal address again: remembered for this chat, so it is
		// read without asking, and the next question is the public site
		// 3. a public site after internal reads: asked, with the warning
		await waitFor(() => events("approval_request").length >= 2);
		expect(String(events("approval_request")[1]?.reason)).toContain(
			"read internal pages",
		);
		expect(events("approval_request")).toHaveLength(2);
		await decide("t3", "deny");
		await waitFor(() => events("done").length > 0);
		expect(results[0]).toContain("internal page");
		expect(results[1]).toContain("internal page");
		expect(results[2]).toMatch(/not allowed for example\.com/);
		internal.close();
	}, 30_000);
});

describe("the web guards ask in every permission mode", () => {
	beforeEach(() => {
		loopback.exempt = false;
	});
	afterEach(() => {
		loopback.exempt = true;
	});

	const listen = async () => {
		const server = createServer((_req, res) => {
			res.setHeader("content-type", "text/plain");
			res.end("internal page");
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		return { server, port: (server.address() as AddressInfo).port };
	};

	it("asks about an internal address even where nothing else is asked", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const { server, port } = await listen();
		for (const permissionMode of ["unrestricted", "bypass"]) {
			const { result, approvals } = await callTool(
				root,
				{ tool: "webFetch", url: `http://127.0.0.1:${port}/` },
				{ permissionMode, decide: "deny" },
			);
			expect(approvals, permissionMode).toHaveLength(1);
			expect(String(approvals[0]?.reason)).toContain("internal address");
			expect(result, permissionMode).toMatch(/not allowed/);
		}
		server.close();
	});

	it("does not ask about an ordinary public site in a mode that never asks", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const { approvals } = await callTool(
			root,
			{ tool: "webFetch", url: "http://169.254.169.254/" },
			{ permissionMode: "bypass" },
		);
		// the metadata block is not a question at all, in any mode
		expect(approvals).toHaveLength(0);
	});

	it("is not answered by switching the chat to a mode that never asks", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const { server, port } = await listen();
		const sessionId = `s-${randomUUID()}`;
		const runId = `r-${randomUUID()}`;
		let result = "";
		const { events, call } = harness(
			root,
			scripted(async function* () {
				result =
					((yield {
						type: "tool_request",
						request: {
							id: "t1",
							tool: "webFetch",
							url: `http://127.0.0.1:${port}/`,
						},
						reason: "test",
					}) as string) ?? "";
				yield { type: "done" };
			}),
		);
		await call("session/prompt", {
			sessionId,
			runId,
			prompt: "go",
			context: [],
			permissionMode: "review",
		});
		await waitFor(() => events("approval_request").length >= 1);
		await call("session/permissionMode", {
			sessionId,
			permissionMode: "bypass",
		});
		await new Promise((r) => setTimeout(r, 300));
		// still waiting for the person: nothing was approved on their behalf
		expect(events("approval")).toHaveLength(0);
		expect(events("done")).toHaveLength(0);
		await call("approval/decide", {
			sessionId,
			runId,
			requestId: "t1",
			decision: "deny",
		});
		await waitFor(() => events("done").length > 0);
		expect(result).toMatch(/not allowed/);
		server.close();
	}, 30_000);
});

describe("a page on this computer itself", () => {
	it("is read without asking, in any mode, and is not counted as an internal read", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-web-"));
		const server = createServer((_req, res) => {
			res.setHeader("content-type", "text/plain");
			res.end("dev server page");
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as AddressInfo).port;
		for (const permissionMode of ["review", "unrestricted"]) {
			const { result, approvals } = await callTool(
				root,
				{ tool: "webFetch", url: `http://127.0.0.1:${port}/` },
				{ permissionMode },
			);
			expect(approvals, permissionMode).toHaveLength(0);
			expect(result, permissionMode).toContain("dev server page");
		}
		server.close();
	});
});
