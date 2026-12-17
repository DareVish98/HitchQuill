import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeterministicFakeProvider } from "../src/provider.js";
import { AgentServer, boundPromptContext } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

type Message = {
	method?: string;
	params?: {
		event: {
			type: string;
			result?: unknown;
			items?: Array<{ path: string; content: string; truncated: boolean }>;
		};
	};
};

const events = (messages: Message[], type: string) =>
	messages
		.filter(
			(message) =>
				message.method === "session/update" &&
				message.params?.event.type === type,
		)
		.map((message) => message.params?.event);

async function runOnce(
	root: string,
	sessions: SessionStore,
	params: Record<string, unknown>,
	requests: Array<Record<string, unknown>>,
): Promise<Message[]> {
	const messages: Message[] = [];
	const server = new AgentServer(
		new DeterministicFakeProvider({
			events: [
				...requests.map((request) => ({
					type: "tool_request" as const,
					request: request as never,
					reason: "read attachment",
				})),
				{ type: "done" as const },
			],
		}),
		(message) => messages.push(message as Message),
		sessions,
		{ workspaceRoot: root, commandPolicy: "always-run" },
	);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: { sessionId: "s1", runId: "r1", prompt: "read it", ...params },
	});
	await waitFor(() => events(messages, "done").length > 0);
	return messages;
}

describe("attachment read grants", () => {
	it("pages through an external attachment, and its neighbours are readable too", async () => {
		const parent = await realpath(
			await mkdtemp(join(tmpdir(), "hitchquill-attachment-grant-")),
		);
		const root = join(parent, "workspace");
		const external = join(parent, "downloads");
		await mkdir(root);
		await mkdir(external);
		const attached = join(external, "huge.log");
		await writeFile(
			attached,
			Array.from({ length: 5_000 }, (_, index) => `entry ${index + 1}`).join(
				"\n",
			),
		);
		await writeFile(join(external, "neighbour.txt"), "not consented\n");
		const sessions = new SessionStore(join(parent, "sessions.json"));
		const messages = await runOnce(
			root,
			sessions,
			{
				context: [
					{
						id: "resource:huge",
						path: "external/downloads/huge.log",
						content:
							"[Attached file external/downloads/huge.log · showing lines 1–2,000 of 5,000]",
						reason: "user-dropped-resource",
						grantReadPath: attached,
					},
				],
			},
			[
				{
					id: "page",
					tool: "readFile",
					path: attached,
					offset: 4_999,
					limit: 5,
				},
				{ id: "near", tool: "readFile", path: join(external, "neighbour.txt") },
			],
		);
		const results = events(messages, "tool_result").map((event) =>
			String(event?.result),
		);
		expect(results[0]).toBe(
			`[${attached} · showing lines 4,999–5,000 of 5,000 · end of file]\nentry 4999\nentry 5000`,
		);
		// Files outside the workspace are readable in every mode; the grant only
		// existed to make them so.
		expect(results[1]).toContain("not consented");
		const audit = await readFile(join(root, ".hitchquill/audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"attachment.read.grant"');
		expect(audit).toContain('"action":"attachment.read"');
		expect(audit).toContain(attached);
	});

	it("reads a file outside the workspace without any attachment", async () => {
		const parent = await realpath(
			await mkdtemp(join(tmpdir(), "hitchquill-attachment-nogrant-")),
		);
		const root = join(parent, "workspace");
		await mkdir(root);
		const outside = join(parent, "secret.txt");
		await writeFile(outside, "private\n");
		const messages = await runOnce(
			root,
			new SessionStore(join(parent, "sessions.json")),
			{},
			[{ id: "read", tool: "readFile", path: outside }],
		);
		const [result] = events(messages, "tool_result").map((event) =>
			String(event?.result),
		);
		expect(result).toContain("private");
	});

	it("keeps a long read_file result whole instead of the 4,000-character tool bound", async () => {
		const parent = await realpath(
			await mkdtemp(join(tmpdir(), "hitchquill-read-bound-")),
		);
		const root = join(parent, "workspace");
		await mkdir(root);
		await writeFile(
			join(root, "long.ts"),
			Array.from(
				{ length: 1_500 },
				(_, index) => `export const v${index} = ${index};`,
			).join("\n"),
		);
		const sessions = new SessionStore(join(parent, "sessions.json"));
		const messages = await runOnce(root, sessions, {}, [
			{ id: "read", tool: "readFile", path: "long.ts" },
		]);
		const [result] = events(messages, "tool_result").map((event) =>
			String(event?.result),
		);
		expect(result).toContain("export const v1499 = 1499;");
		const stored = (await sessions.get("s1"))?.messages.find(
			(message) => message.role === "tool",
		);
		expect(stored?.content).toContain("export const v1499 = 1499;");
		expect(stored?.content).not.toContain("Output compacted");
	});
});

describe("prompt context budget", () => {
	const item = (path: string, content: string) => ({
		path,
		content,
		reason: "user-dropped-resource",
	});

	it("shortens an oversized attachment at a line with a visible marker", () => {
		const content = Array.from(
			{ length: 4_000 },
			(_, index) => `row ${index}`,
		).join("\n");
		const [bounded] = boundPromptContext([item("data.csv", content)], {
			totalAttachmentTokens: 100_000,
			perAttachmentTokens: 1_000,
		});
		expect(bounded?.content.length).toBeLessThan(4_400);
		expect(bounded?.content).toMatch(
			/\n\[HitchQuill shortened data\.csv here to fit this turn's context budget: showing lines 1–\d+ of 4,000 included lines\. Read the rest with read_file path "data\.csv" using offset\/limit\.\]$/,
		);
		expect(bounded?.content.split("\n").at(-2)).toMatch(/^row \d+$/);
	});

	it("never drops an item silently when the budget runs out", () => {
		const big = "x".repeat(40_000);
		const bounded = boundPromptContext(
			[
				item("AGENTS.md", big),
				{
					...item("external/notes.md", "y".repeat(8_000)),
					grantReadPath: "/tmp/notes.md",
				},
			],
			{ totalAttachmentTokens: 10_000, perAttachmentTokens: 10_000 },
		);
		expect(bounded).toHaveLength(2);
		expect(bounded[1]?.content).toBe(
			'[external/notes.md (about 2,000 tokens) was not inlined because this turn\'s context budget is used up. Read it with read_file path "/tmp/notes.md" using offset/limit.]',
		);
	});
});
