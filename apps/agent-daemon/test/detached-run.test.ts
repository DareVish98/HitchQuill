import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServer } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";
import {
	detachedRunRefusal,
	loggedBackgroundRefusal,
} from "../src/wait-tool.js";
import { waitFor } from "./support/wait-for.js";

// A chat that hid its deploy poller behind `nohup … &` with a log file: the
// person never saw it running, and the only way to know it ended was to
// poll the log. The model is told to use run_in_background, and now a
// foreground run that detaches is refused with that instruction.

const LIVE =
	"cd ~/src/beacon-page-context; J=$(glab api --method POST projects/x/jobs/1/retry | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"id\"])'); echo JOB=$J; rm -f .hitchquill/deploy.log; nohup sh .hitchquill/poll_deploy.sh $J $PWD/.hitchquill/deploy.log >/dev/null 2>&1 & echo started";

describe("detachedRunRefusal", () => {
	it.each([
		["the live chat's nohup … & poller", "sh", ["-c", LIVE]],
		["a trailing &", "sh", ["-c", "npm run dev > dev.log 2>&1 &"]],
		["& before more commands", "bash", ["-c", "make watch & sleep 2; curl x"]],
		["nohup as the command", "nohup", ["npm", "test"]],
		["setsid", "sh", ["-c", "setsid ./server"]],
		["disown", "bash", ["-c", "./server & disown"]],
	])("refuses %s", (_label, command, args) => {
		expect(detachedRunRefusal(command, args)).toMatch(/run_in_background/);
	});

	it.each([
		["&&", "sh", ["-c", "npm ci && npm test"]],
		["2>&1", "sh", ["-c", "npm test 2>&1 | tail -5"]],
		["&>", "bash", ["-c", "npm test &> out.txt; cat out.txt"]],
		["|&", "bash", ["-c", "npm test |& tail"]],
		["& inside a URL", "curl", ["-s", "https://x.test/a?b=1&c=2"]],
		[
			"& in a quoted URL in a script",
			"sh",
			["-c", "curl 'https://x/a?b=1&c=2'"],
		],
		["a word containing nohup", "grep", ["nohupx", "file"]],
	])("allows %s", (_label, command, args) => {
		expect(detachedRunRefusal(command, args)).toBeUndefined();
	});
});

describe("loggedBackgroundRefusal", () => {
	it.each([
		[
			"the live chat's V3 suite into /tmp/v3.log",
			"cd x && uv run pytest -q -n 8 tests > /tmp/v3.log 2>&1; echo EXIT=$?; tail -15 /tmp/v3.log",
		],
		["&> log", "npm test &> test.log"],
		[">> log 2>&1", "npm test >> test.log 2>&1"],
		["to /dev/null", "npm run dev > /dev/null 2>&1"],
	])("refuses %s", (_label, script) => {
		expect(loggedBackgroundRefusal("sh", ["-c", script])).toMatch(/tee/);
	});

	it.each([
		[
			"the live chat's pre-push gate through tee and tail",
			"set -o pipefail; cd x && uv run poe gate 2>&1 | tee /tmp/gate.log | tail -30; echo EXIT=$?",
		],
		["| tail -n 40", "npm test 2>&1 | tail -n 40"],
		["| head", "pytest -q | head -50"],
	])("refuses output held back by %s", (_label, script) => {
		expect(loggedBackgroundRefusal("sh", ["-c", script])).toMatch(
			/tail or head/,
		);
	});

	it.each([
		["plain output", "uv run pytest -q tests"],
		["2>&1 into tee", "npm test 2>&1 | tee test.log"],
		["tail -f on a log", "npm run dev | tail -f"],
		["tee", "npm test 2>&1 | tee test.log"],
		["only a generated file", "node gen.js > out.json && npm test"],
	])("allows %s", (_label, script) => {
		expect(loggedBackgroundRefusal("sh", ["-c", script])).toBeUndefined();
	});
});

const roots: string[] = [];
const servers: AgentServer[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.shutdown();
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function chatRun(request: Record<string, unknown>): Promise<string> {
	const root = await realpath(
		await mkdtemp(join(tmpdir(), "hitchquill-detach-")),
	);
	roots.push(root);
	const messages: Array<{
		params?: { event?: { type?: string; result?: unknown } };
	}> = [];
	const sessions = new SessionStore(join(root, ".hitchquill", "sessions.json"));
	const server = new AgentServer(
		{
			async *complete() {
				yield {
					type: "tool_request" as const,
					request: { id: "r1", tool: "run", args: [], ...request } as never,
					reason: "test",
				};
				yield { type: "done" as const };
			},
		},
		(message) => messages.push(message as (typeof messages)[number]),
		sessions,
		{ workspaceRoot: root, harnesses: { defaultHarnessId: "native" } },
	);
	servers.push(server);
	await server.receive({
		jsonrpc: "2.0",
		id: 1,
		method: "session/prompt",
		params: {
			sessionId: "chat",
			runId: "run-1",
			prompt: "Redeploy the preview",
			permissionMode: "unrestricted",
		},
	});
	await waitFor(async () =>
		["completed", "failed"].includes(
			(await sessions.get("chat"))?.runs.at(-1)?.status ?? "",
		),
	);
	return messages
		.filter((message) => message.params?.event?.type === "tool_result")
		.map((message) => String(message.params.event.result ?? ""))
		.join("\n");
}

describe("a chat's run that detaches", () => {
	it("is refused with the run_in_background instruction, and nothing starts", async () => {
		const result = await chatRun({
			command: "sh",
			args: ["-c", "nohup sleep 30 >/dev/null 2>&1 & echo started"],
		});
		expect(result).toMatch(/^Tool failed:.*run_in_background/s);
		expect(result).not.toContain("started");
	});

	it("a background run that logs everything to a file is refused", async () => {
		const result = await chatRun({
			command: "sh",
			args: ["-c", "echo hi > run.log 2>&1"],
			runInBackground: true,
		});
		expect(result).toMatch(/^Tool failed:.*tee/s);
	});

	it("a background run without the redirect starts", async () => {
		const result = await chatRun({
			command: "sh",
			args: ["-c", "echo hi"],
			runInBackground: true,
		});
		expect(result).toMatch(/^Started in the background/);
	});

	it("runs a plain command as before", async () => {
		const result = await chatRun({
			command: "sh",
			args: ["-c", "echo one && echo two 2>&1"],
		});
		expect(result).toContain("one");
		expect(result).toContain("two");
	});
});
