import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReadOnlyCommand, ProcessManager } from "@hitchquill/core";
import { ToolRequest } from "@hitchquill/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	daemonWaitDeps,
	isServerCommand,
	runWaitFor,
	validateWaitRequest,
	type WaitDeps,
	type WaitForRequest,
	waitForRequestFromArgs,
} from "../src/wait-tool.js";

// The live chat: NOVA started with `dotnet run` in the background, then
// "Waiting on NOVA local startup" as a wait for that process. A server
// never exits, so the wait ran to its hour-long timeout while NOVA had
// long been up. A wait on a server ends once it prints its ready line.

let root: string;
let background: ProcessManager;
const started: string[] = [];

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "hitchquill-server-")));
	const bin = join(root, "bin");
	await mkdir(bin, { recursive: true });
	// A fake dotnet: builds, logs Serilog JSON, then serves until stopped.
	await writeFile(
		join(bin, "dotnet"),
		`#!/bin/sh
echo "Using launch settings from Properties/launchSettings.json..."
echo "Building..."
sleep 0.2
if [ -n "$FAIL_BUILD" ]; then echo "error CS1002: ; expected"; exit 1; fi
echo '{"@t":"2026-12-08T22:03:38Z","@m":"<TelemetryPlumber.Info> Started","ServiceName":"nova"}'
sleep 0.2
if [ -n "$CRASH" ]; then echo 'Unhandled exception. System.IO.IOException: Failed to bind to address http://127.0.0.1:18080: address already in use.'; fi
echo '{"@t":"2026-12-08T22:03:40Z","@m":"Now listening on: \\"http://localhost:18080\\"","ServiceName":"nova"}'
while true; do echo '{"@m":"<Telemetry.Event> heartbeat"}'; sleep 0.1; done
`,
		{ mode: 0o755 },
	);
	process.env.PATH = `${bin}:${process.env.PATH}`;
	background = new ProcessManager({ workspaceRoot: root });
});
afterEach(() => {
	for (const id of started.splice(0)) background.cancel(id);
});
afterAll(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

function deps(): WaitDeps {
	const real = daemonWaitDeps({
		root,
		runner: new ProcessManager({ workspaceRoot: root }),
		processes: [background],
		taskStatus: () => undefined,
		backgroundProcessIds: () => background.list(),
	});
	let offset = 0;
	return {
		...real,
		now: () => Date.now() + offset,
		async sleep(ms, signal) {
			offset += ms;
			await real.sleep(60, signal);
		},
	};
}

/** Starts a background command, as run_in_background does. */
async function startBackground(
	command: string,
	args: string[],
): Promise<string> {
	const process = await background.start({
		command,
		args,
		timeoutMs: 30_000,
	});
	started.push(process.id);
	return process.id;
}

async function wait(args: Record<string, unknown>) {
	const request = ToolRequest.parse(
		waitForRequestFromArgs("w", {
			condition: "process",
			interval_seconds: 5,
			timeout_seconds: 3600,
			...args,
		}),
	) as WaitForRequest;
	validateWaitRequest(request, isReadOnlyCommand);
	return runWaitFor(request, deps(), new AbortController().signal);
}

// The live chat's command, as the model ran it.
const NOVA = [
	"-c",
	"cd . && Nova__ApiBaseUrl=https://internal.example.com dotnet run --launch-profile Acme.Api.Host",
];

describe("a wait on a server started in the background", () => {
	it("ends once NOVA prints Now listening on, though it keeps running", async () => {
		const id = await startBackground("sh", NOVA);
		const result = await wait({
			process_id: id,
			description: "NOVA local startup",
		});
		expect(result.outcome).toBe("succeeded");
		expect(result.lastOutput).toMatch(/It is up: .*Now listening on/);
		expect(result.lastOutput).toMatch(/keeps running in the background/);
		expect(background.list()).toContain(id);
	});

	it("fails when the build fails (the server exits)", async () => {
		const id = await startBackground("sh", [
			"-c",
			`export FAIL_BUILD=1; ${NOVA[1]}`,
		]);
		const result = await wait({ process_id: id });
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/CS1002/);
	});

	it("fails on failure_pattern while the server is still running", async () => {
		const id = await startBackground("sh", [
			"-c",
			`export CRASH=1; ${NOVA[1]}`,
		]);
		const result = await wait({
			process_id: id,
			failure_pattern: "Unhandled exception|address already in use",
			success_pattern: "Application started|Now listening on",
		});
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/Failed to bind/);
	});

	it("keeps waiting while the server is still building", async () => {
		const id = await startBackground("sh", [
			"-c",
			"dotnet build-only; sleep 30",
		]);
		const result = await wait({
			process_id: id,
			success_pattern: "Now listening on: .*99999",
			timeout_seconds: 20,
		});
		expect(result.outcome).toBe("timed_out");
	});
});

describe("a wait on a background command with patterns", () => {
	it("success_pattern ends the wait on a line, not at exit", async () => {
		const id = await startBackground("sh", [
			"-c",
			"echo warming; sleep 0.2; echo READY; sleep 30",
		]);
		const result = await wait({ process_id: id, success_pattern: "^READY$" });
		expect(result.outcome).toBe("succeeded");
		expect(result.polls).toBeLessThan(10);
	});

	it("a command that ends without the success line fails", async () => {
		const id = await startBackground("sh", ["-c", "echo nothing; exit 0"]);
		const result = await wait({ process_id: id, success_pattern: "READY" });
		expect(result.outcome).toBe("failed");
		expect(result.lastOutput).toMatch(/without printing what success_pattern/);
	});

	it("a test suite that prints a listening line still waits for its end", async () => {
		const id = await startBackground("sh", [
			"-c",
			"echo 'test server listening on port 3000'; sleep 0.4; echo '12 passed'; exit 0",
		]);
		const result = await wait({ process_id: id });
		expect(result.outcome).toBe("succeeded");
		expect(result.lastOutput).toMatch(/12 passed/);
		expect(result.lastOutput).not.toMatch(/It is up/);
	});
});

describe("isServerCommand", () => {
	it.each([
		"zsh -lc cd x && dotnet run --launch-profile Acme.Api.Host",
		"npm run dev",
		"pnpm dev",
		"yarn start",
		"npx vite",
		"uvicorn app:main --reload",
		"python manage.py runserver",
		"python3 -m http.server 8000",
		"docker compose up",
		"kubectl port-forward svc/api 8080:80",
		"./gradlew bootRun",
	])("%s is a server", (line) => {
		expect(isServerCommand(line)).toBe(true);
	});

	it.each([
		"dotnet test",
		"dotnet build",
		"npm test",
		"npx vite build",
		"docker compose up -d",
		"pytest -q",
	])("%s is not", (line) => {
		expect(isServerCommand(line)).toBe(false);
	});
});
