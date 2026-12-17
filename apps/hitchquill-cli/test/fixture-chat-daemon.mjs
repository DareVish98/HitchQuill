// A scripted daemon for driving `hqai chat` in a real terminal (see
// chat-terminal.integration.test.ts). The prompt picks the script: "tools",
// "approve", "ask", "plan", "slow",
// "status" (an app_data request), "worktree", "suggest" (cloud and scheduled
// task proposals). Anything else gets a one-line answer.
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, terminal: false });
const send = (message) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const reply = (id, result) => send({ id, result });
const waiting = new Map();
const sequences = new Map();
const sessions = new Map();

function emit(sessionId, runId, event) {
	const sequence = sequences.get(runId) ?? 0;
	sequences.set(runId, sequence + 1);
	send({
		method: "session/update",
		params: { sessionId, runId, sequence, event },
	});
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitFor(key) {
	return new Promise((resolve) => waiting.set(key, resolve));
}

async function script(sessionId, runId, prompt) {
	const out = (event) => emit(sessionId, runId, event);
	const remember = (role, content) => {
		const session = sessions.get(sessionId) ?? [];
		session.push({
			id: `m${session.length}`,
			role,
			content,
			createdAt: new Date().toISOString(),
		});
		sessions.set(sessionId, session);
	};
	remember("user", prompt);
	if (prompt.includes("tools")) {
		out({
			type: "plan",
			sessionId,
			runId,
			items: [
				{ id: "1", text: "Read the code", status: "completed" },
				{ id: "2", text: "Run the tests", status: "in_progress" },
			],
			updatedAt: new Date().toISOString(),
		});
		out({ type: "text", text: "I'll **run the tests**.\n" });
		out({
			type: "tool_request",
			request: {
				id: "t1",
				tool: "run",
				command: "npm",
				args: ["test"],
				description: "Ran the tests",
			},
			reason: "check",
		});
		out({
			type: "tool_output",
			requestId: "t1",
			sequence: 0,
			stream: "stdout",
			data: "running 10 tests\n",
		});
		await pause(150);
		out({
			type: "tool_result",
			requestId: "t1",
			result: Array.from({ length: 10 }, (_, i) => `ok ${i}`).join("\n"),
		});
		out({
			type: "edit_preview",
			preview: {
				requestId: "t2",
				path: "src/a.ts",
				diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
			},
		});
		out({ type: "text", text: "All `10` tests pass.\n\n- one\n- two" });
		remember("assistant", "All 10 tests pass.");
		out({ type: "done" });
		return;
	}
	if (prompt.includes("approve")) {
		out({
			type: "approval_request",
			requestId: "a1",
			reason: "execute requires approval",
			effect: "execute",
			permissionMode: "review",
			permissionSource: "override",
			command: "rm",
			args: ["-rf", "build"],
			choices: ["this-time", "always", "deny"],
			grantOptions: [{ label: "rm -rf build", commandPattern: "rm -rf build" }],
		});
		const decision = await waitFor(`approval:${runId}:a1`);
		out({
			type: "text",
			text: `decision=${decision.decision} choice=${decision.choice ?? ""} grant=${decision.grant?.commandPattern ?? ""}`,
		});
		out({ type: "done" });
		return;
	}
	if (prompt.includes("ask")) {
		out({
			type: "clarification_request",
			requestId: "q1",
			question: "Which database?",
			options: ["Postgres", "SQLite"],
			recommendedOption: "Postgres",
			questions: [
				{
					id: "db",
					header: "Database",
					question: "Which database?",
					options: [
						{ label: "Postgres" },
						{ label: "SQLite", description: "a file" },
					],
					recommended: "Postgres",
				},
			],
		});
		const answer = await waitFor(`question:${runId}:q1`);
		out({
			type: "text",
			text: `answers=${JSON.stringify(answer.answers ?? answer.answer)}`,
		});
		out({ type: "done" });
		return;
	}
	if (prompt.includes("plan")) {
		out({
			type: "plan_proposal",
			sessionId,
			runId,
			requestId: "p1",
			plan: "1. Add the parser\n2. Test it",
		});
		const decision = await waitFor(`plan:p1`);
		out({
			type: "text",
			text: `plan=${decision.decision} feedback=${decision.feedback ?? ""}`,
		});
		out({ type: "done" });
		return;
	}
	if (prompt.includes("status")) {
		out({
			type: "app_data_request",
			requestId: "d1",
			name: "app_status",
		});
		const answer = await waitFor(`app:${runId}:d1`);
		const status = JSON.parse(answer.text);
		out({
			type: "text",
			text: `client=${status.client.split(" (")[0]} mode=${status.mode}`,
		});
		out({ type: "done" });
		return;
	}
	if (prompt.includes("worktree")) {
		// Session-scoped, like the daemon's: under a run id of its own.
		emit(sessionId, `work-location:${sessionId}`, {
			type: "work_location_changed",
			sessionId,
			workLocation: {
				mode: "new",
				path: process.cwd(),
				branch: "hitchquill/fixture-branch",
				baseRef: "main",
				baseCommit: "0123456789abcdef",
				nameSource: "auto",
			},
		});
		out({ type: "text", text: "in the worktree" });
		out({ type: "done" });
		return;
	}
	if (prompt.includes("suggest")) {
		out({
			type: "cloud_task_proposal",
			sessionId,
			runId,
			requestId: "c1",
			objective: "Upgrade the lint rules",
			spendBudgetUsd: 5,
		});
		out({
			type: "scheduled_task_proposal",
			sessionId,
			runId,
			requestId: "s1",
			name: "Morning check",
			prompt: "Check the build",
			schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
			when: "Every day at 9:00 AM",
			place: "computer",
			permissions: "read-only",
		});
		out({ type: "text", text: "suggested both" });
		out({ type: "done" });
		return;
	}
	if (prompt.includes("slow")) {
		const stop = waitFor(`cancel:${runId}`);
		for (let i = 0; i < 100; i++) {
			const cancelled = await Promise.race([
				stop,
				pause(100).then(() => false),
			]);
			if (cancelled) {
				out({ type: "error", message: "cancelled", cancelled: true });
				return;
			}
			out({ type: "text", text: `word${i} ` });
		}
		out({ type: "done" });
		return;
	}
	out({ type: "text", text: `echo: ${prompt}` });
	remember("assistant", `echo: ${prompt}`);
	out({ type: "done" });
}

lines.on("line", (line) => {
	const request = JSON.parse(line);
	const { id, method, params = {} } = request;
	if (method === "session/prompt") {
		const { sessionId, runId, prompt } = params;
		reply(id, { accepted: true, sessionId, runId });
		void script(sessionId, runId, prompt);
		return;
	}
	if (method === "approval/decide") {
		reply(id, { accepted: true });
		waiting.get(`approval:${params.runId}:${params.requestId}`)?.(params);
		return;
	}
	if (method === "clarification/answer") {
		reply(id, { accepted: true });
		waiting.get(`question:${params.runId}:${params.requestId}`)?.(params);
		return;
	}
	if (method === "plan/decide") {
		reply(id, { accepted: true, runId: "r" });
		waiting.get(`plan:${params.requestId}`)?.(params);
		return;
	}
	if (method === "app-view/answer") {
		reply(id, { accepted: true });
		waiting.get(`app:${params.runId}:${params.requestId}`)?.(params);
		return;
	}
	if (method === "session/workLocation/get") {
		reply(id, { workLocation: null });
		return;
	}
	if (method === "session/cancel") {
		reply(id, { cancelled: true });
		waiting.get(`cancel:${params.runId}`)?.(true);
		return;
	}
	if (method === "policy/command/get") {
		reply(id, {
			mode: "always-ask",
			grants: [],
			sandbox: { id: "none", available: false },
		});
		return;
	}
	if (method === "session/get") {
		const messages = sessions.get(params.sessionId);
		reply(
			id,
			messages
				? {
						id: params.sessionId,
						title: "fixture chat",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						rootSessionId: params.sessionId,
						messages,
						runs: [],
					}
				: null,
		);
		return;
	}
	if (method === "session/list-summaries") {
		reply(id, []);
		return;
	}
	if (id !== undefined) reply(id, {});
});
