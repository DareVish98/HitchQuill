#!/usr/bin/env node
import { createInterface } from "node:readline";

const manifest = {
	schemaVersion: "1",
	id: "deterministic-fake-external",
	name: "Deterministic fake external harness",
	version: "1.0.0",
	protocol: { range: ">=1.0.0 <2.0.0" },
	transport: {
		type: "executable",
		executable: process.execPath,
		args: [new URL(import.meta.url).pathname],
	},
	trust: "user-local-unverified",
	capabilities: [
		"run.lifecycle",
		"prompt",
		"interrupt",
		"replay",
		"tool-proposals",
		"shutdown",
	],
	brokeredTools: ["file.read", "file.edit", "terminal"],
	models: [],
	dataResidency: ["local"],
	supplyChain: { license: "CC0-1.0" },
};

const events = new Map();
const input = createInterface({ input: process.stdin, terminal: false });

input.on("line", (line) => {
	if (!line.trim()) return;
	const request = JSON.parse(line);
	try {
		if (request.method === "initialize") {
			respond(request.id, {
				protocolVersion: "1.0.0",
				manifest,
				capabilities: manifest.capabilities,
				tools: manifest.brokeredTools,
				instanceId: `fake-${process.pid}`,
			});
		} else if (request.method === "health") {
			respond(request.id, { ok: true });
		} else if (request.method === "command") {
			const command = request.params;
			if (command.type === "run.prompt") {
				const { sessionId, runId } = command.context;
				const timestamp = new Date(0).toISOString();
				const brokerWorkflow = command.prompt.startsWith("broker:")
					? [
							event(
								sessionId,
								runId,
								1,
								"tool.proposal",
								{
									id: `read-${runId}`,
									tool: "file.read",
									operation: "read",
									arguments: { path: "README.md" },
									reason: "demonstrate a brokered workspace read",
									idempotencyKey: `read-${runId}`,
								},
								timestamp,
							),
							event(
								sessionId,
								runId,
								2,
								"tool.proposal",
								{
									id: `edit-${runId}`,
									tool: "file.edit",
									operation: "write",
									arguments: {
										path: "../forbidden.txt",
										content: "must be rejected",
									},
									reason: "demonstrate broker path enforcement",
									idempotencyKey: `edit-${runId}`,
								},
								timestamp,
							),
							event(
								sessionId,
								runId,
								3,
								"tool.proposal",
								{
									id: `terminal-${runId}`,
									tool: "terminal",
									operation: "run",
									arguments: { command: "printf", args: ["brokered terminal"] },
									reason: "demonstrate command policy and approval",
									idempotencyKey: `terminal-${runId}`,
								},
								timestamp,
							),
						]
					: [];
				const offset = brokerWorkflow.length;
				events.set(runId, [
					event(sessionId, runId, 0, "run.started", {}, timestamp),
					...brokerWorkflow,
					event(
						sessionId,
						runId,
						1 + offset,
						"text.delta",
						{ text: `Echo: ${command.prompt}` },
						timestamp,
					),
					event(
						sessionId,
						runId,
						2 + offset,
						"usage.reported",
						{
							inputTokens: command.prompt.length,
							outputTokens: command.prompt.length + 6,
							verified: false,
						},
						timestamp,
					),
					event(sessionId, runId, 3 + offset, "run.completed", {}, timestamp),
				]);
			}
			respond(request.id, { accepted: true });
		} else if (request.method === "events/subscribe") {
			respond(request.id, { subscribed: true });
			const { context, cursor } = request.params;
			for (const item of events.get(context.runId) ?? []) {
				if (item.cursor >= cursor) notify("runtime/event", item);
			}
		} else if (request.method === "shutdown") {
			respond(request.id, null);
			input.close();
		} else {
			throw new Error(`method not found: ${request.method}`);
		}
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: request.id ?? null,
				error: {
					code: -32602,
					message: error instanceof Error ? error.message : String(error),
				},
			})}\n`,
		);
	}
});

function event(sessionId, runId, cursor, type, data, timestamp) {
	return {
		protocolVersion: "1.0.0",
		sessionId,
		runId,
		cursor,
		eventId: `fake-${runId}-${cursor}`,
		timestamp,
		type,
		data,
	};
}

function respond(id, result) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function notify(method, params) {
	process.stdout.write(
		`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
	);
}
