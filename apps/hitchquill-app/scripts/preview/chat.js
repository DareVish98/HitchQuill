// Made-up chats for the chat view, and a pretend daemon that streams runs.
// What a message asks for picks what the run shows: "run" (a command that
// needs approval, with Always allow and the sandbox), "edit" (a diff to
// apply, then a checkpoint), "ask" (questions), "plan" (a proposed plan),
// "post" (a message to approve and edit), "app" (using an app, with how long
// it stays allowed), "agent" (sub-agents), "mockup" (a drawn design), "wait"
// (a wait with Stop waiting), "fail" (an error), "long" (a long-chat note),
// "image" (a picture), and anything else a plain answer with a to-do list.
// Messages sent while a run works are steered, answered on the side ("?") or
// handed to a sub-agent ("also"); Alt+Enter queues them.
import { ago, emit, wait } from "./bus.js";

const id = () => crypto.randomUUID();

/** @param {string} role @param {string} content @param {Record<string, unknown>} [extra] */
const message = (role, content, extra = {}) => ({
	id: id(),
	role,
	content,
	createdAt: ago(1),
	...extra,
});

/** A saved tool call and its result. */
function step(minutes, runId, request, result) {
	const callId = `${runId}-${request.tool}-${minutes}`;
	return [
		message("assistant", "", {
			createdAt: ago(minutes),
			runId,
			toolRequest: { id: callId, ...request },
		}),
		message("tool", result, {
			createdAt: ago(minutes),
			runId,
			toolCallId: callId,
		}),
	];
}

const RELEASE_NOTES = `Here's a draft for **1.0.7**:

| Area | Change |
| --- | --- |
| Layout | The classic layout comes back after the app layout |
| Cities | No more *Encrypted* label |
| Checks | The smoke test checks the shell |

### Notes
- Three PRs were docs only, so they're left out.
- \`1.0.6\` had a hotfix; it's folded in here.`;

const PLAN = `# Onboarding page for new teammates

A single page that gets a new teammate from day one to their first change.

1. Gather what people ask in their first week from the help channel.
2. Write a short welcome with who to ask for what.
3. Add a checklist: accounts, laptop setup, the first task.
4. Link the three docs everyone reads first.
5. Review it with two people who joined recently.`;

const DIFF = `--- a/tests/login.test.ts
+++ b/tests/login.test.ts
@@ -12,9 +12,9 @@ describe("login", () => {
   it("keeps the session", async () => {
     await page.fill("#email", user.email);
     await page.fill("#password", user.password);
     await page.click("button[type=submit]");
-    await page.waitForTimeout(200);
+    await page.waitForResponse((response) => response.url().endsWith("/session"));
     const cookies = await page.context().cookies();
     expect(cookies.some((cookie) => cookie.name === "session")).toBe(true);
   });
 });`;

const MOCKUP = `<style>
.card{border:1px solid var(--border);border-radius:10px;padding:16px;max-width:420px}
h2{margin:0 0 6px;font-size:16px}
p{margin:0 0 12px;color:var(--muted)}
.row{display:flex;gap:8px}
button{border:0;border-radius:6px;padding:6px 12px;background:var(--accent);color:#fff;font:inherit}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--border)}
</style>
<div class="card"><h2>Welcome aboard</h2><p>Three steps to your first change. Most people finish in a morning.</p>
<div class="row"><button>Start the checklist</button><button class="ghost">Who to ask</button></div></div>`;

const IMAGE =
	"iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABO0lEQVR4nO3RwQ3CQBAEQUeCeDkeInHshOAAzAsJcdsuqd+j26vt8dwVbvv7C/TTAMcDHA9wPMDxAMcDHA9wPMDxAMcDHA9wPMDxAMcDHA9wPMDxAMcDHA9wPMDxAMcDHA9wPMDxAK/Y+3h913UK8IoBjgc4HuB4gOMBjgc4HuB4gOMBjgc4HuB4gOMBjge4AwB4xQDHAxwPcDzA8QDHAxwPcDzA8QDHAxwPcDzA8QDHAwxglX3AgAc2CAAwYMCTAQADBjwZADBgwJMBAAMGPBkAMGDAkwEAAwY8GaAJPOiDpu8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju8Dju9/Bh50gH3At94HHN8HHN8HHN8HHN8HHN8HHN8HHN8HHN8HHN8HHN8HHN8HHN8/AeGHeOxR9KsUAAAAAElFTkSuQmCC";

const older = Array.from({ length: 60 }, (_, index) =>
	message(
		index % 2 ? "assistant" : "user",
		index % 2
			? `Older answer ${Math.ceil(index / 2)}: the numbers for week ${Math.ceil(index / 2)} look steady.`
			: `How did week ${index / 2 + 1} go?`,
		{ createdAt: ago(60 * 24 * 7 - index * 30) },
	),
);

export const chats = [
	{
		id: "chat-release",
		title: "Draft the release notes",
		createdAt: ago(300),
		updatedAt: ago(4),
		runs: [{ id: "run-release", status: "completed", startedAt: ago(6) }],
		messages: [
			message("user", "Draft release notes for 1.0.7 from the merged PRs.", {
				createdAt: ago(6),
				runId: "run-release",
			}),
			message("assistant", "Let me look at what was merged since 1.0.6.", {
				createdAt: ago(6),
				runId: "run-release",
				metadata: { reasoning: true },
			}),
			...step(
				5,
				"run-release",
				{
					tool: "run",
					command: "git",
					args: ["log", "--oneline", "v1.0.6..HEAD"],
				},
				"a1b2c3d Classic layout after app layout\nd4e5f6a Drop Encrypted label\n0a1b2c3 Smoke test checks the shell",
			),
			...step(
				5,
				"run-release",
				{ tool: "readFile", path: "CHANGELOG.md" },
				"# Changelog\n\n## 1.0.6\n- Hotfix for the city list\n",
			),
			message("assistant", RELEASE_NOTES, {
				createdAt: ago(4),
				runId: "run-release",
			}),
		],
		tasks: [],
	},
	{
		id: "chat-flaky",
		title: "Why is the login test flaky?",
		createdAt: ago(900),
		updatedAt: ago(80),
		runs: [{ id: "run-flaky", status: "completed", startedAt: ago(85) }],
		messages: [
			message("user", "The login test fails about one run in ten. Why?", {
				createdAt: ago(85),
				runId: "run-flaky",
				images: [
					{ name: "failures.png", mimeType: "image/png", dataBase64: IMAGE },
				],
			}),
			...step(
				84,
				"run-flaky",
				{ tool: "grepSearch", pattern: "waitForTimeout" },
				"tests/login.test.ts:16: await page.waitForTimeout(200);",
			),
			...step(
				83,
				"run-flaky",
				{ tool: "readFile", path: "tests/login.test.ts" },
				'describe("login", () => {\n  it("keeps the session", async () => {\n  …',
			),
			...step(
				82,
				"run-flaky",
				{
					tool: "task",
					description: "Check CI history",
					prompt: "Look at the last 50 CI runs",
				},
				"9 of 50 runs failed at the same line.",
			),
			message(
				"assistant",
				"It waits a fixed **200 ms** for the session cookie. On a slow runner the cookie lands later. Waiting for the `/session` response instead fixes it. Say *edit* and I'll make the change.",
				{ createdAt: ago(80), runId: "run-flaky" },
			),
		],
		tasks: [
			{
				taskId: "sub-ci-history",
				title: "Check CI history",
				status: "completed",
				result: "9 of the last 50 runs failed, all at the cookie check.",
				model: "preview-small",
				createdAt: ago(82),
			},
		],
	},
	{
		id: "chat-onboarding",
		title: "Plan the onboarding page",
		createdAt: ago(2000),
		updatedAt: ago(30),
		runs: [
			{ id: "run-onboarding", status: "waiting_approval", startedAt: ago(31) },
		],
		activeRunId: "run-onboarding",
		messages: [
			message(
				"user",
				"Sketch an onboarding page for new teammates. Plan it first.",
				{
					createdAt: ago(31),
					runId: "run-onboarding",
				},
			),
			...step(
				31,
				"run-onboarding",
				{ tool: "listDir", path: "docs" },
				"docs/welcome.md\ndocs/setup.md\ndocs/first-task.md",
			),
		],
		pending: [
			{
				runId: "run-onboarding",
				event: {
					type: "plan_proposal",
					requestId: "plan-onboarding",
					plan: PLAN,
					orchestration: {
						reason: "Writing, checking and reviewing can run as separate steps",
						stages: [
							{ title: "Gather questions", goal: "From the help channel" },
							{ title: "Write the page" },
							{ title: "Review with new joiners" },
						],
					},
				},
			},
		],
		tasks: [],
	},
	{
		id: "chat-history",
		title: "Weekly numbers, all year",
		createdAt: ago(60 * 24 * 8),
		updatedAt: ago(60 * 24),
		runs: [],
		older,
		messages: [
			message("user", "And this week?", { createdAt: ago(60 * 24 + 2) }),
			message(
				"assistant",
				"This week is up **4%** on last week, mostly from the west region.",
				{
					createdAt: ago(60 * 24),
				},
			),
		],
		compactions: [{ createdAt: ago(60 * 24 + 5), afterTokens: 18_400 }],
		tasks: [],
	},
];

/** @param {string} sessionId */
const find = (sessionId) => {
	const chat = chats.find((item) => item.id === sessionId);
	if (!chat) throw new Error("That chat is gone");
	chat.runs ??= [];
	chat.tasks ??= [];
	chat.queue ??= [];
	return chat;
};

/** Runs going now, by run. */
const runs = new Map();
/** Answers the person gives, by request. */
const waiters = new Map();
const preferences = new Map();
let grantMinutes = 30;

/** Waits for a decision on a request. @param {string} requestId */
const answer = (requestId) =>
	new Promise((resolve) => {
		waiters.set(requestId, resolve);
	});

/** @param {string} requestId @param {unknown} value */
function settle(requestId, value) {
	const resolve = waiters.get(requestId);
	waiters.delete(requestId);
	resolve?.(value);
	return Boolean(resolve);
}

/** @param {number} history */
const usage = (history) => ({
	availableInputTokens: 200_000,
	thresholdTokens: 150_000,
	historyTokens: history,
	historyUserTokens: Math.round(history * 0.3),
	historyAssistantTokens: Math.round(history * 0.4),
	historyToolTokens: Math.round(history * 0.3),
	attachmentTokens: 1200,
	overhead: {
		toolTokens: 9800,
		mcpTokens: 2100,
		skillTokens: 800,
		instructionTokens: 1400,
		systemPromptTokens: 3200,
	},
	chatCost: {
		spentUsd: 0.42 + history / 100_000,
		calls: 6,
		approximate: true,
		cacheHitRate: 0.91,
		subagentUsd: 0.08,
		subagentCalls: 2,
	},
});

class Run {
	/** @param {any} chat @param {string} runId */
	constructor(chat, runId) {
		this.chat = chat;
		this.runId = runId;
		this.stopped = false;
		this.steps = 0;
		/** @type {Array<{ id: string, prompt: string }>} */
		this.notes = [];
		if (!chat.runs.some((run) => run.id === runId))
			chat.runs.push({
				id: runId,
				status: "running",
				startedAt: new Date().toISOString(),
			});
		chat.activeRunId = runId;
		runs.set(runId, this);
	}

	/** @param {any} event */
	send(event) {
		if (this.stopped) return;
		emit({ topic: "run", sessionId: this.chat.id, runId: this.runId, event });
	}

	/** @param {number} ms */
	async pause(ms) {
		await wait(ms);
		if (this.stopped) throw new Error("stopped");
	}

	/** A tool call with its result. @param {any} request @param {string} result @param {number} [ms] */
	async tool(request, result, ms = 500) {
		const requestId = `${this.runId}-${++this.steps}`;
		this.send({ type: "tool_request", request: { id: requestId, ...request } });
		await this.pause(ms);
		this.send({ type: "tool_result", requestId, result, durationMs: ms });
		this.chat.messages.push(
			message("assistant", "", {
				runId: this.runId,
				toolRequest: { id: requestId, ...request },
			}),
			message("tool", result, { runId: this.runId, toolCallId: requestId }),
		);
	}

	/** Streams words. @param {string} text */
	async say(text) {
		for (const word of text.split(/(?<= )/)) {
			this.send({ type: "text", text: word });
			await this.pause(35);
		}
		this.chat.messages.push(message("assistant", text, { runId: this.runId }));
	}

	/** @param {string} text */
	async think(text) {
		for (const piece of text.match(/.{1,24}/g) ?? []) {
			this.send({ type: "reasoning", text: piece });
			await this.pause(30);
		}
	}

	/** @param {any[]} items */
	plan(items) {
		this.send({
			type: "plan",
			items: items.map((item) => ({ ...item })),
			explanation: "Kept up to date as it works.",
		});
	}

	finish() {
		this.send({
			type: "context_usage",
			usage: usage(12_000 + this.chat.messages.length * 900),
		});
		this.send({
			type: "done",
			usage: { inputTokens: 4210, outputTokens: 612, cachedInputTokens: 2900 },
		});
		this.end("completed");
	}

	/** @param {string} status */
	end(status) {
		runs.delete(this.runId);
		const record = this.chat.runs.find((run) => run.id === this.runId);
		if (record) record.status = status;
		this.chat.activeRunId = undefined;
		this.chat.updatedAt = new Date().toISOString();
		emit({
			topic: "run",
			sessionId: this.chat.id,
			runId: this.runId,
			end: true,
		});
		const next = this.chat.queue.shift();
		if (next)
			setTimeout(() => start(this.chat, next.prompt, next.id, true), 300);
	}

	/** @param {string} text */
	fail(text) {
		this.send({ type: "error", message: text });
		this.end("failed");
	}

	/** Notes sent while it works reach it here. */
	async readNotes() {
		const notes = this.notes;
		this.notes = [];
		for (const note of notes) {
			this.send({ type: "steering_delivered", steeringId: note.id });
			this.chat.messages.push(
				message("user", note.prompt, { id: note.id, runId: this.runId }),
			);
			await this.pause(300);
		}
		if (notes.length)
			await this.say(
				`Noted: "${notes.at(-1)?.prompt.slice(0, 60)}". I'll take that into account. `,
			);
	}
}

/** What a message asks for. @param {Run} run @param {string} prompt @param {boolean} plan */
async function play(run, prompt, plan) {
	const text = prompt.toLowerCase();
	await run.pause(250);
	await run.think("Reading the request and deciding what to look at first. ");
	if (plan || /\bplan\b/.test(text)) {
		await run.tool(
			{ tool: "listDir", path: "docs" },
			"docs/welcome.md\ndocs/setup.md",
		);
		const requestId = `${run.runId}-plan`;
		run.send({
			type: "plan_proposal",
			requestId,
			plan: PLAN,
			orchestration: {
				reason: "The stages can run one after another",
				stages: [
					{ title: "Gather questions" },
					{ title: "Write the page" },
					{ title: "Review" },
				],
			},
		});
		const decision = /** @type {any} */ (await answer(requestId));
		run.send({ type: "plan_decision", requestId, decision: decision.decision });
		if (decision.decision !== "approve") {
			await run.say(
				decision.feedback
					? `Got it: "${decision.feedback}". I'll rework the plan with that.`
					: "I'll keep planning.",
			);
			return run.finish();
		}
	}
	if (/\bfail\b/.test(text)) {
		await run.tool(
			{
				tool: "run",
				command: "curl",
				args: ["-s", "https://example.com/status"],
			},
			"Tool failed: connection refused",
			400,
		);
		return run.fail(
			"The model provider could not be reached. Try again in a minute.",
		);
	}
	if (/\brun\b/.test(text)) {
		const requestId = `${run.runId}-run`;
		const args = ["test", "--filter", "login"];
		run.send({
			type: "tool_request",
			request: { id: requestId, tool: "run", command: "pnpm", args },
		});
		run.send({
			type: "approval_request",
			requestId,
			reason: "Running a command needs your approval",
			effect: "execute",
			command: "pnpm",
			args,
			choices: ["this-time", "always", "sandbox", "deny"],
			grantOptions: [
				{ label: "Always allow pnpm test", commandPattern: "pnpm test *" },
				{ label: "Always allow pnpm", commandPattern: "pnpm *" },
			],
		});
		const decision = /** @type {any} */ (await answer(requestId));
		const approved = decision.decision === "approve";
		run.send({
			type: "approval",
			requestId,
			decision: approved ? "approved" : "denied",
			reason: decision.reason,
		});
		if (!approved) {
			run.send({
				type: "tool_result",
				requestId,
				result: "Tool failed: denied",
			});
			await run.say(
				decision.reason
					? `OK, I won't run it. You said: "${decision.reason}".`
					: "OK, I won't run it.",
			);
			return run.finish();
		}
		const output =
			" ✓ login › keeps the session (812 ms)\n ✓ login › signs out (204 ms)\n\nTests  2 passed (2)";
		for (const line of output.split("\n")) {
			run.send({ type: "tool_output", requestId, data: `${line}\n` });
			await run.pause(150);
		}
		run.send({
			type: "tool_result",
			requestId,
			result:
				`${output}\n${decision.choice === "sandbox" ? "(ran in the sandbox)" : ""}`.trim(),
			durationMs: 1100,
		});
	}
	if (/\bedit\b/.test(text)) {
		const requestId = `${run.runId}-edit`;
		run.send({
			type: "tool_request",
			request: {
				id: requestId,
				tool: "searchReplace",
				path: "tests/login.test.ts",
			},
		});
		run.send({
			type: "edit_preview",
			preview: {
				requestId,
				path: "tests/login.test.ts",
				files: [{ path: "tests/login.test.ts", unified: DIFF }],
			},
		});
		run.send({
			type: "approval_request",
			requestId,
			reason: "Changing a file needs your approval",
			effect: "write",
		});
		const decision = /** @type {any} */ (await answer(requestId));
		const approved = decision.decision === "approve";
		run.send({
			type: "approval",
			requestId,
			decision: approved ? "approved" : "denied",
		});
		run.send({
			type: "tool_result",
			requestId,
			result: approved
				? "Edited tests/login.test.ts"
				: "Tool failed: the edit was rejected",
		});
		if (approved)
			run.send({
				type: "checkpoint",
				checkpoint: {
					id: `cp-${run.runId}`,
					paths: ["tests/login.test.ts"],
					createdAt: new Date().toISOString(),
				},
			});
	}
	if (/\b(ask|question)/.test(text)) {
		const requestId = `${run.runId}-ask`;
		run.send({
			type: "clarification_request",
			requestId,
			question: "A few things first",
			questions: [
				{
					id: "who",
					header: "Audience",
					question: "Who is the page for?",
					options: [
						{ label: "Engineers", description: "Setup and first change" },
						{ label: "Everyone", description: "Company basics" },
					],
					recommended: "Engineers",
				},
				{
					id: "parts",
					header: "Sections",
					question: "Which sections should it have?",
					multiSelect: true,
					options: [
						{ label: "Welcome" },
						{ label: "Checklist" },
						{ label: "Who to ask" },
					],
				},
				{
					id: "tone",
					header: "Tone",
					question: "How should it sound?",
					options: [{ label: "Friendly" }, { label: "Formal" }],
				},
			],
		});
		const reply = /** @type {any} */ (await answer(requestId));
		run.send({
			type: "clarification_answer",
			requestId,
			answer: reply.answer,
			answers: reply.answers,
		});
		await run.say(`Thanks. ${String(reply.answer).replace(/\n/g, " ")} `);
	}
	if (/\bpost\b/.test(text)) {
		const requestId = `${run.runId}-post`;
		run.send({
			type: "approval_request",
			requestId,
			reason: "Posting to a channel needs your approval",
			effect: "integration",
			post: {
				message:
					"Release notes for 1.0.7 are ready for review. The draft is in the shared folder.",
				where: "#releases",
			},
		});
		const decision = /** @type {any} */ (await answer(requestId));
		const approved = decision.decision === "approve";
		run.send({
			type: "approval",
			requestId,
			decision: approved ? "approved" : "denied",
		});
		await run.say(
			approved
				? `Posted${decision.editedMessage ? " your edited message" : ""} to #releases.`
				: "Not posted.",
		);
	}
	if (/\bapp\b/.test(text)) {
		const requestId = `${run.runId}-app`;
		run.send({
			type: "approval_request",
			requestId,
			reason: `HitchQuill will use the Notes app. It stays allowed for ${grantMinutes} minutes after you last use it.`,
			effect: "integration",
			subject: "app-control",
			grantMinutes,
		});
		const decision = /** @type {any} */ (await answer(requestId));
		const approved = decision.decision === "approve";
		run.send({
			type: "approval",
			requestId,
			decision: approved ? "approved" : "denied",
		});
		if (approved) {
			run.send({
				type: "notice",
				kind: "app_control",
				level: "warning",
				message: "HitchQuill is using Notes.",
			});
			await run.tool(
				{ tool: "appInput", app: "Notes", action: "type", text: "Checklist" },
				"Typed the checklist into a new note",
				900,
			);
		}
	}
	if (/\bagent/.test(text)) {
		const tasks = [
			["sub-docs", "Read the onboarding docs"],
			["sub-channel", "Summarise the help channel"],
		];
		for (const [taskId, title] of tasks) {
			run.send({
				type: "task",
				event: { type: "started", taskId, title, model: "preview-small" },
			});
			run.chat.tasks.push({
				taskId,
				title,
				status: "started",
				createdAt: new Date().toISOString(),
				model: "preview-small",
			});
		}
		for (let index = 0; index < 4; index++) {
			for (const [taskId, title] of tasks)
				run.send({
					type: "task",
					event: {
						type: "progress",
						taskId,
						title,
						message:
							index % 2
								? `Finished readFile: docs/part-${index}.md::ok`
								: `Running readFile: docs/part-${index}.md`,
					},
				});
			await run.pause(700);
		}
		for (const [taskId, title] of tasks) {
			const result = `${title}: the three things new people ask about most are accounts, the laptop and the first task.`;
			run.send({
				type: "task",
				event: { type: "completed", taskId, title, result },
			});
			const saved = run.chat.tasks.find((task) => task.taskId === taskId);
			if (saved) Object.assign(saved, { status: "completed", result });
			await run.pause(200);
		}
	}
	if (/\bmockup\b/.test(text)) {
		const requestId = `${run.runId}-mockup`;
		for (let index = 0; index < MOCKUP.length; index += 120) {
			run.send({
				type: "mockup_draft",
				id: requestId,
				title: "Welcome card",
				append: MOCKUP.slice(index, index + 120),
			});
			await run.pause(90);
		}
		run.send({
			type: "tool_request",
			request: {
				id: requestId,
				tool: "showMockup",
				title: "Welcome card",
				html: MOCKUP,
			},
		});
		await run.pause(200);
		run.send({ type: "tool_result", requestId, result: "Shown in the chat" });
	}
	if (/\bwait\b/.test(text)) {
		const requestId = `${run.runId}-wait`;
		run.send({
			type: "tool_request",
			request: {
				id: requestId,
				tool: "waitFor",
				condition: "command",
				command: "curl",
				args: ["-sf", "http://127.0.0.1:3000/health"],
				description: "the dev server",
				timeoutSeconds: 120,
			},
		});
		const ended = await Promise.race([
			answer(`${run.chat.id}:wait`),
			wait(30000).then(() => false),
		]);
		if (run.stopped) return;
		run.send({
			type: "tool_result",
			requestId,
			result: ended ? "Stopped waiting: you ended the wait." : "ok",
			durationMs: 8000,
		});
	}
	if (/\blong\b/.test(text))
		run.send({
			type: "notice",
			kind: "long_chat",
			level: "info",
			message:
				"This chat is long, so each message costs more. A new chat starts fresh.",
		});
	// Every run: a few steps and an answer, with its to-do list.
	const items = [
		{ id: "1", text: "Look at what is there", status: "in_progress" },
		{ id: "2", text: "Check the details", status: "pending" },
		{ id: "3", text: "Write the answer", status: "pending" },
	];
	run.plan(items);
	await run.tool(
		{
			tool: "grepSearch",
			pattern: prompt.split(" ").slice(0, 2).join(" ") || "notes",
		},
		"docs/welcome.md:3: Welcome to the team\ndocs/setup.md:1: Setup",
		600,
	);
	items[0].status = "completed";
	items[1].status = "in_progress";
	run.plan(items);
	await run.tool(
		{ tool: "readFile", path: "docs/welcome.md" },
		"# Welcome\n\nStart here.\nAsk in #help.\n",
		1200,
	);
	await run.readNotes();
	items[1].status = "completed";
	items[2].status = "in_progress";
	run.plan(items);
	await run.say(
		`Here's what I found about **${prompt.slice(0, 60) || "your files"}**.\n\n- The welcome doc is short and points to \`#help\`.\n- Setup is one page.\n\nThis is a made-up reply streamed a few words at a time, so you can try Stop.`,
	);
	items[2].status = "completed";
	run.plan(items);
	run.finish();
}

/**
 * Starts a run.
 * @param {any} chat @param {string} prompt @param {string} [messageId] @param {boolean} [queued] @param {boolean} [plan]
 */
function start(chat, prompt, messageId = id(), queued = false, plan = false) {
	const runId = `run-${id().slice(0, 8)}`;
	const run = new Run(chat, runId);
	chat.messages.push(message("user", prompt, { id: messageId, runId }));
	run.send(
		queued
			? { type: "message_started", messageId }
			: { type: "run_started", messageId },
	);
	void play(run, prompt, plan).catch((error) => {
		if (String(error?.message) !== "stopped")
			run.fail(String(error?.message ?? error));
	});
	return runId;
}

/** A message sent while a run works. */
function followUp(chat, run, prompt, messageId, delivery) {
	if (delivery === "after_run") {
		chat.queue.push({
			id: messageId,
			prompt,
			delivery: "after_run",
			createdAt: new Date().toISOString(),
		});
		run.send({
			type: "message_queued",
			messageId,
			position: chat.queue.length,
		});
		return { runId: run.runId, queued: true, route: "queue" };
	}
	if (/\?\s*$/.test(prompt)) {
		run.send({
			type: "followup_routed",
			messageId,
			route: "side_question",
			reason: "It's a question",
		});
		setTimeout(
			() =>
				run.send({
					type: "side_answer",
					messageId,
					status: "done",
					text: `On the side: **${prompt.replace(/\?\s*$/, "")}**? About ten minutes.`,
				}),
			900,
		);
		return {
			runId: run.runId,
			route: "side_question",
			routeReason: "It's a question",
		};
	}
	if (/\balso\b/i.test(prompt)) {
		const taskId = `sub-${id().slice(0, 6)}`;
		const title = prompt.slice(0, 40);
		run.send({
			type: "followup_routed",
			messageId,
			route: "subagent",
			subagentId: taskId,
			taskTitle: title,
			reason: "It's separate work",
		});
		run.send({
			type: "task",
			event: { type: "started", taskId, title, model: "preview-small" },
		});
		chat.tasks.push({
			taskId,
			title,
			status: "started",
			createdAt: new Date().toISOString(),
		});
		setTimeout(() => {
			const result = "Done on the side.";
			run.send({
				type: "task",
				event: { type: "completed", taskId, title, result },
			});
			const saved = chat.tasks.find((task) => task.taskId === taskId);
			if (saved) Object.assign(saved, { status: "completed", result });
		}, 9000);
		return {
			runId: run.runId,
			route: "subagent",
			subagentId: taskId,
			taskTitle: title,
		};
	}
	run.notes.push({ id: messageId, prompt });
	run.send({
		type: "followup_routed",
		messageId,
		route: "steer",
		reason: "It changes this run",
	});
	return { runId: run.runId, route: "steer" };
}

const summary = ({
	messages: _messages,
	older: _older,
	pending: _pending,
	...chat
}) => ({
	...chat,
	isRunning: Boolean(chat.activeRunId),
});

// The app shows everyone the developer chat; the business one stays
// reachable here for its own checks.
const edition = () =>
	globalThis.localStorage?.getItem("hq.preview.chatEdition") === "business"
		? "business"
		: "developer";
/** "Make default"'s model and effort. @type {{ model?: string, effort?: string }} */
let chatDefaults = {};

export const chatHandlers = {
	"chat.list": () => chats.map(summary),
	"chat.get": ({ sessionId }) =>
		structuredClone(chats.find((chat) => chat.id === sessionId) ?? null),
	"chat.open": ({ sessionId }) => {
		if (!chats.some((item) => item.id === sessionId)) return null;
		const chat = find(sessionId);
		return {
			...summary(chat),
			messages: chat.messages,
			runs: chat.runs,
			tasks: chat.tasks,
			compactions: chat.compactions ?? [],
			queue: chat.queue,
			hasOlder: Boolean(chat.older?.length),
			activeRunId: chat.activeRunId,
			lastStatus: chat.runs.at(-1)?.status,
			pending: chat.activeRunId ? (chat.pending ?? []) : [],
			approvals: [],
			streaming: Boolean(chat.activeRunId),
			preferences: preferences.get(sessionId) ?? {},
		};
	},
	"chat.older": ({ sessionId, cursor }) => {
		const all = find(sessionId).older ?? [];
		const end = cursor ? cursor.index : all.length;
		const from = Math.max(0, end - 20);
		return {
			messages: all.slice(from, end),
			nextCursor: from > 0 ? { sequence: 0, index: from } : undefined,
		};
	},
	"chat.create": ({ title }) => {
		const now = new Date().toISOString();
		const chat = {
			id: `chat-${id().slice(0, 8)}`,
			title: title || "New chat",
			createdAt: now,
			updatedAt: now,
			messages: [],
			runs: [],
			tasks: [],
			queue: [],
		};
		chats.push(chat);
		return chat;
	},
	"chat.send": ({
		sessionId,
		prompt,
		clientMessageId,
		delivery,
		plan,
		images: _images,
		files,
		folder: _folder,
		...rest
	}) => {
		const chat = find(sessionId);
		preferences.set(sessionId, {
			...(preferences.get(sessionId) ?? {}),
			...rest,
		});
		const messageId = clientMessageId ?? id();
		const text = [
			prompt,
			...(files ?? []).map((file) => `(attached ${file.name})`),
		]
			.filter(Boolean)
			.join(" ");
		const running = chat.activeRunId ? runs.get(chat.activeRunId) : undefined;
		if (running) return followUp(chat, running, text, messageId, delivery);
		return {
			runId: start(chat, text, messageId, false, Boolean(plan)),
			queued: false,
		};
	},
	"chat.resume": ({ sessionId, intent }) => {
		const chat = find(sessionId);
		const asked =
			[...chat.messages].reverse().find((item) => item.role === "user")
				?.content ?? "";
		return {
			runId: start(
				chat,
				intent === "retry"
					? `Try my previous request again, keeping what the stopped attempt did: ${asked}`
					: `Resume the stopped turn: ${asked}`,
			),
		};
	},
	"chat.follow": () => ({ following: true, already: true }),
	"chat.stop": ({ runId }) => {
		const run = runs.get(runId);
		if (!run) return { stopped: false };
		run.send({ type: "error", message: "Stopped", cancelled: true });
		run.stopped = true;
		for (const key of [...waiters.keys()])
			if (key.startsWith(runId)) settle(key, { decision: "deny" });
		run.end("cancelled");
		return { stopped: true };
	},
	"chat.decide": ({
		requestId,
		decision,
		choice,
		reason,
		editedMessage,
		grantMinutes: minutes,
	}) => {
		if (Number.isInteger(minutes)) grantMinutes = minutes;
		return {
			accepted: settle(requestId, { decision, choice, reason, editedMessage }),
		};
	},
	"chat.answer": ({ requestId, answer: text, answers }) => ({
		accepted: settle(requestId, { answer: text, answers }),
	}),
	"chat.plan": ({ sessionId, requestId, decision, feedback, plan }) => {
		if (settle(requestId, { decision, feedback, plan }))
			return { accepted: true };
		// The plan that waited while the chat was closed.
		const chat = find(sessionId);
		const pending = chat.pending?.find(
			(item) => item.event.requestId === requestId,
		);
		if (!pending) throw new Error("That plan is no longer waiting");
		chat.pending = [];
		const run = new Run(chat, pending.runId);
		run.send({ type: "plan_decision", requestId, decision });
		void (async () => {
			try {
				if (decision === "approve") {
					await run.tool(
						{ tool: "writeFile", path: "docs/onboarding.md" },
						"Wrote docs/onboarding.md",
						600,
					);
					await run.say(
						"The onboarding page is written: a welcome, the checklist and who to ask.",
					);
				} else
					await run.say(
						feedback
							? `I'll change the plan: ${feedback}`
							: "I'll keep planning.",
					);
				run.finish();
			} catch {
				// Stopped.
			}
		})();
		return { accepted: true };
	},
	"chat.rename": ({ sessionId, title }) => {
		find(sessionId).title = title.trim();
		return { title: title.trim() };
	},
	"chat.autoTitle": ({ sessionId, prompt }) => {
		const chat = find(sessionId);
		chat.title = prompt.replace(/\s+/g, " ").slice(0, 48) || "New chat";
		return { title: chat.title };
	},
	"chat.fork": ({ sessionId, throughMessageId, sideChat, title }) => {
		const from = find(sessionId);
		const through = throughMessageId
			? from.messages.findIndex((item) => item.id === throughMessageId)
			: from.messages.length - 1;
		const chat = {
			...structuredClone({ ...from, older: undefined }),
			id: `fork-${id().slice(0, 6)}`,
			title,
			activeRunId: undefined,
			pending: [],
			queue: [],
			sideChat,
			messages: structuredClone(from.messages.slice(0, through + 1)),
			updatedAt: new Date().toISOString(),
		};
		chats.push(chat);
		return chat;
	},
	"chat.delete": ({ sessionId }) => {
		const index = chats.findIndex((item) => item.id === sessionId);
		if (index >= 0) chats.splice(index, 1);
		return { deleted: 1 };
	},
	"chat.compact": ({ sessionId }) => {
		find(sessionId);
		return { estimatedTokens: 6400 };
	},
	"chat.rewind": ({ sessionId, toMessageId }) => {
		const chat = find(sessionId);
		const index = chat.messages.findIndex((item) => item.id === toMessageId);
		if (index >= 0) chat.messages.splice(index);
		return { ok: true };
	},
	"chat.export": ({ sessionId }) => {
		const chat = find(sessionId);
		return {
			content: `# ${chat.title}\n\n${chat.messages
				.filter((item) => item.content && item.role !== "tool")
				.map(
					(item) =>
						`**${item.role === "user" ? "You" : "HitchQuill"}:** ${item.content}`,
				)
				.join("\n\n")}\n`,
		};
	},
	"chat.models": () => [
		{
			id: "auto",
			label: "Auto (route by task and language)",
			description: "HitchQuill picks the model for each request",
			efforts: [],
		},
		{
			id: "deterministic-fake",
			label: "Preview model",
			description: "Made-up answers",
			efforts: [],
		},
		{
			id: "example/fast-model",
			label: "Fast model",
			description: "Quick answers",
			efforts: [],
		},
		// One model under several endpoints: the picker shows one row.
		...[
			"databricks-claude-opus-5-5",
			"general_use_claude-opus-5-5",
			"team_dev_claude-opus-5-5",
			"databricks-claude-haiku-4-5",
			"general_use_claude-haiku-4-5",
		].map((id) => ({ id, label: id, description: "", efforts: [] })),
	],
	"chat.skills": () => ({
		skills: [
			{
				id: "spreadsheet",
				name: "spreadsheet",
				description: "Make an Excel spreadsheet from data",
			},
			{ id: "slides", name: "slides", description: "Draft a slide deck" },
		],
	}),
	"chat.permission": ({ sessionId, permissionMode }) => {
		preferences.set(sessionId, {
			...(preferences.get(sessionId) ?? {}),
			permissionMode,
		});
		return { permissionMode };
	},
	"chat.preferences": ({ sessionId, folder: _folder, ...values }) => {
		preferences.set(sessionId, {
			...(preferences.get(sessionId) ?? {}),
			...values,
		});
		return { ok: true };
	},
	"chat.queue": ({ sessionId }) => ({ items: find(sessionId).queue }),
	"chat.queueRemove": ({ sessionId, messageId }) => {
		const chat = find(sessionId);
		chat.queue = chat.queue.filter((item) => item.id !== messageId);
		return { ok: true };
	},
	"chat.queueEdit": ({ sessionId, messageId, prompt }) => {
		const item = find(sessionId).queue.find((entry) => entry.id === messageId);
		if (item) item.prompt = prompt;
		return { ok: true };
	},
	"chat.queueMove": ({ sessionId, messageId, position }) => {
		const chat = find(sessionId);
		const moving = chat.queue.find((item) => item.id === messageId);
		if (!moving) return { ok: false };
		const rest = chat.queue.filter((item) => item.id !== messageId);
		rest.splice(position, 0, moving);
		chat.queue = rest;
		return { ok: true };
	},
	"chat.reroute": ({ sessionId, messageId, route }) => {
		const chat = find(sessionId);
		const run = chat.activeRunId ? runs.get(chat.activeRunId) : undefined;
		const item =
			chat.queue.find((entry) => entry.id === messageId) ??
			run?.notes.find((entry) => entry.id === messageId);
		if (!item || !run) return { ok: false };
		chat.queue = chat.queue.filter((entry) => entry.id !== messageId);
		run.notes = run.notes.filter((entry) => entry.id !== messageId);
		if (route === "steer") {
			run.notes.push(item);
			run.send({ type: "followup_routed", messageId, route: "steer" });
			return { ok: true };
		}
		if (route === "queue") {
			chat.queue.push(item);
			run.send({ type: "followup_routed", messageId, route: "queue" });
		} else
			followUp(
				chat,
				run,
				route === "side_question"
					? `${item.prompt.replace(/\?*$/, "")}?`
					: route === "subagent"
						? `also ${item.prompt}`
						: item.prompt,
				messageId,
				"next_step",
			);
		return { ok: true };
	},
	"chat.interrupt": ({ sessionId, messageId }) => {
		const chat = find(sessionId);
		const run = chat.activeRunId ? runs.get(chat.activeRunId) : undefined;
		if (run && messageId) void run.readNotes().catch(() => undefined);
		return { ok: true };
	},
	"chat.endWait": ({ sessionId }) => ({
		ended: settle(`${sessionId}:wait`, true),
	}),
	"chat.taskCancel": ({ taskId }) => {
		for (const chat of chats) {
			const task = chat.tasks?.find((item) => item.taskId === taskId);
			if (task && chat.activeRunId)
				runs.get(chat.activeRunId)?.send({
					type: "task",
					event: {
						type: "failed",
						taskId,
						title: task.title,
						error: "Cancelled",
						interrupted: true,
					},
				});
		}
		return { cancelled: true };
	},
	"chat.taskRetry": ({ taskId }) => ({ taskId, retried: true }),
	"chat.taskDetail": ({ taskId }) => {
		const task = chats
			.flatMap((chat) => chat.tasks ?? [])
			.find((item) => item.taskId === taskId);
		return {
			taskId,
			status: task?.status ?? "running",
			result: task?.result
				? `## ${task.title}\n\n${task.result}\n\n- Read 4 files\n- Checked the channel`
				: undefined,
		};
	},
	"chat.usage": ({ sessionId }) =>
		usage(12_000 + find(sessionId).messages.length * 900),
	"chat.restore": () => ({ restored: true }),
	"chat.nextPrompt": () => ({ text: "Turn this into a checklist I can share" }),
	"chat.revealFolder": () => ({ ok: true }),
	"chat.settings": () => ({
		edition: edition(),
		grantMinutes,
		defaults: chatDefaults,
	}),
	// What the provider says each model takes, asked when it's picked.
	"chat.modelEfforts": (/** @type {any} */ input) => ({
		efforts:
			input.model === "deterministic-fake"
				? ["low", "medium", "high", "xhigh", "max"]
				: String(input.model).startsWith("databricks-claude")
					? ["none", "low", "medium", "high", "xhigh", "max"]
					: [],
	}),
	"chat.setDefaults": (/** @type {any} */ input) => {
		chatDefaults = {
			model: String(input.model),
			...(input.effort ? { effort: String(input.effort) } : {}),
		};
		return chatDefaults;
	},
};
