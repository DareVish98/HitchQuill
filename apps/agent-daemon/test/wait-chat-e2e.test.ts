import {
	chmod,
	mkdir,
	mkdtemp,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@hitchquill/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenAICompatibleProvider } from "../src/provider.js";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import { waitFor } from "./support/wait-for.js";

// The live chats, end to end: the model's tool calls (as JSON over the wire)
// → the real provider's argument mapping → the real daemon → real processes
// and a fake `glab` on PATH. Nothing in between is stubbed.

type Call = [name: string, args: Record<string, unknown>];
/** Picks the model's next call from the tool results so far. */
type Script = (results: string[]) => Call | undefined;

let root: string;
let bin: string;
const servers: AgentServer[] = [];

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "hitchquill-wait-chat-")));
	bin = join(root, "bin");
	await mkdir(bin);
	// A job that is running for two polls, then succeeds.
	await writeFile(
		join(bin, "glab"),
		`#!/bin/sh
n=$(cat "${root}/glab-count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${root}/glab-count"
if [ "$1" != "api" ]; then echo "usage: glab api" >&2; exit 2; fi
if [ $n -lt 3 ]; then echo '{"id":53125701,"status":"running"}'; else echo '{"id":53125701,"status":"success"}'; fi
`,
	);
	await chmod(join(bin, "glab"), 0o755);
	process.env.PATH = `${bin}:${process.env.PATH}`;
});
afterAll(async () => {
	for (const server of servers) await server.shutdown();
	await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

let chats = 0;
async function chat(script: Script) {
	const sessionId = `chat-${++chats}`;
	const events: AgentEvent[] = [];
	const provider = new OpenAICompatibleProvider(
		{
			kind: "openai-compatible",
			id: "scripted",
			baseUrl: "https://api.example.com/v1",
			defaultModel: "code-model",
			auth: { type: "none" },
		},
		async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as {
				messages: Array<{ role: string; content: unknown }>;
			};
			const results = body.messages
				.filter((message) => message.role === "tool")
				.map((message) =>
					typeof message.content === "string"
						? message.content
						: JSON.stringify(message.content),
				);
			const call = script(results);
			const delta = call
				? {
						tool_calls: [
							{
								index: 0,
								id: `call${results.length}`,
								function: { name: call[0], arguments: JSON.stringify(call[1]) },
							},
						],
					}
				: { content: "Done." };
			return new Response(
				`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`,
				{ status: 200 },
			);
		},
		async () => undefined,
	);
	const sessions = new SessionStore(join(root, `${Math.random()}.json`));
	const server = new AgentServer(
		provider,
		(message) => {
			const event = (message as { params?: { event?: AgentEvent } }).params
				?.event;
			if (event) events.push(event);
		},
		sessions,
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	servers.push(server);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: {
			sessionId,
			runId: `${sessionId}-run`,
			prompt: "Redeploy the preview and wait for it",
			permissionMode: "unrestricted",
		},
	});
	await waitFor(
		async () =>
			["completed", "failed"].includes(
				(await sessions.get(sessionId))?.runs.at(-1)?.status ?? "",
			),
		60_000,
	);
	const results = events
		.filter((event) => event.type === "tool_result")
		.map((event) => String((event as { result?: unknown }).result ?? ""));
	return { events, results };
}

const of = (events: AgentEvent[], type: string) =>
	events.filter((event) => event.type === type) as Array<
		AgentEvent & Record<string, unknown>
	>;

describe("live chat waits, end to end", () => {
	it("waits on a deploy job with glab api (the refused waits in the chat)", async () => {
		const { results } = await chat((done) =>
			done.length === 0
				? [
						"wait_for",
						{
							condition: "command",
							description: "Beacon preview canary deploy",
							command: "glab",
							args: ["api", "projects/acme%2Fbeacon/jobs/53125701"],
							success_pattern: '"status":"success"',
							failure_pattern: '"status":"(failed|canceled)"',
							interval_seconds: 5,
							timeout_seconds: 120,
						},
					]
				: undefined,
		);
		expect(results[0]).toMatch(/^Condition met after/);
		expect(results[0]).toContain('"status":"success"');
	}, 60_000);

	it("waits on a health check with curl until the server is up", async () => {
		let hits = 0;
		const http = createServer((_req, res) => {
			hits++;
			res.statusCode = hits < 3 ? 503 : 200;
			res.end(hits < 3 ? "starting" : "ok");
		});
		await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
		const { port } = http.address() as AddressInfo;
		try {
			const { results } = await chat((done) =>
				done.length === 0
					? [
							"wait_for",
							{
								condition: "command",
								description: "Preview health check",
								command: "curl",
								args: [
									"-s",
									"-o",
									"/dev/null",
									"-w",
									"%{http_code}",
									`http://127.0.0.1:${port}/health`,
								],
								success_pattern: "^200$",
								interval_seconds: 5,
								timeout_seconds: 60,
							},
						]
					: undefined,
			);
			expect(results[0]).toMatch(/^Condition met after/);
			expect(hits).toBe(3);
		} finally {
			http.close();
		}
	}, 60_000);

	it("refuses a polled shell pipeline and says what to poll instead", async () => {
		const { results } = await chat((done) =>
			done.length === 0
				? [
						"wait_for",
						{
							condition: "command",
							command: "sh",
							args: ["-c", "glab api projects/x/jobs/1 | jq -r .status"],
							success_pattern: "success",
						},
					]
				: undefined,
		);
		expect(results[0]).toMatch(
			/^Tool failed:.*not a shell script.*success_pattern/s,
		);
	});

	it("still refuses a glab api call that changes state", async () => {
		const { results } = await chat((done) =>
			done.length === 0
				? [
						"wait_for",
						{
							condition: "command",
							command: "glab",
							args: ["api", "-X", "POST", "projects/x/jobs/1/retry"],
							success_pattern: "x",
						},
					]
				: undefined,
		);
		expect(results[0]).toMatch(/^Tool failed:.*read-only/s);
	});

	it("runs a check in the background, streams it, and the wait sees it end", async () => {
		const { events, results } = await chat((done) => {
			if (done.length === 0)
				return [
					"run",
					{
						command: "sh",
						args: ["-c", "echo 'step 1'; sleep 1; echo 'step 2'; echo PASSED"],
						description: "Waited for Beacon preview deploy",
						run_in_background: true,
					},
				];
			if (done.length === 1) {
				const id = /process (\S+?)\./.exec(done[0] ?? "")?.[1];
				return [
					"wait_for",
					{ condition: "process", process_id: id, interval_seconds: 5 },
				];
			}
			return undefined;
		});
		expect(results[0]).toMatch(/^Started in the background as process /);
		const started = of(events, "tool_process").find(
			(event) => event.background,
		);
		expect(started).toBeDefined();
		const output = of(events, "tool_output")
			.filter((event) => event.requestId === started?.requestId)
			.map((event) => String(event.data))
			.join("");
		expect(output).toContain("step 1");
		expect(output).toContain("PASSED");
		expect(of(events, "tool_process_exit")[0]).toMatchObject({
			requestId: started?.requestId,
			exitCode: 0,
		});
		expect(results[1]).toMatch(/^Condition met after .* process /);
		expect(results[1]).toContain("PASSED");
	}, 60_000);

	it.each([
		[
			"nohup … & (the deploy poller)",
			["-c", "nohup sleep 30 >/dev/null 2>&1 & echo started"],
			false,
		],
		[
			"all output into a log (the V3 suite)",
			["-c", "echo hi > /tmp/v3.log 2>&1; tail /tmp/v3.log"],
			true,
		],
		[
			"tee into tail (the pre-push gate)",
			[
				"-c",
				"set -o pipefail; echo gate 2>&1 | tee /tmp/gate.log | tail -30; echo EXIT=$?",
			],
			true,
		],
	])(
		"refuses %s and tells the model to use run_in_background",
		async (_label, args, background) => {
			const { results } = await chat((done) =>
				done.length === 0
					? [
							"run",
							{
								command: "sh",
								args,
								description: "Ran it",
								...(background ? { run_in_background: true } : {}),
							},
						]
					: undefined,
			);
			expect(results[0]).toMatch(
				/^Tool failed:.*(run_in_background|without the redirect|without the `\| tail`)/s,
			);
		},
	);
});
