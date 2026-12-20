// Made-up chats: three chats, streamed replies, an approval card when you
// ask it to "run" something, an error for "fail", and a working Stop.
import { ago, emit, wait } from "./bus.js";

const message = (role, content, extra = {}) => ({
	id: crypto.randomUUID(),
	role,
	content,
	createdAt: ago(1),
	...extra,
});

export const chats = [
	{
		id: "chat-release",
		title: "Draft the release notes",
		createdAt: ago(300),
		updatedAt: ago(4),
		messages: [
			message("user", "Draft release notes for 1.0.7 from the merged PRs."),
			message("assistant", "", {
				toolRequest: { id: "t1", tool: "run", description: "List merged PRs" },
			}),
			message(
				"assistant",
				"Here's a draft:\n\n• The classic layout comes back after the app layout\n• No more Encrypted label on cities\n• The smoke test checks the shell",
			),
		],
	},
	{
		id: "chat-flaky",
		title: "Why is the login test flaky?",
		createdAt: ago(900),
		updatedAt: ago(80),
		messages: [
			message("user", "The login test fails about one run in ten. Why?"),
			message("assistant", "", {
				toolRequest: {
					id: "t2",
					tool: "readFile",
					description: "Read login.test.ts",
				},
			}),
			message(
				"assistant",
				"It waits a fixed 200 ms for the session cookie. On a slow runner the cookie lands later. Waiting for the cookie instead fixes it.",
			),
		],
	},
	{
		id: "chat-onboarding",
		title: "Plan the onboarding page",
		createdAt: ago(2000),
		updatedAt: ago(1500),
		messages: [message("user", "Sketch an onboarding page for new teammates.")],
	},
];

const runs = new Map();

async function play(chat, runId, prompt) {
	const run = runs.get(runId);
	const send = (event) => {
		if (!run.stopped) emit({ topic: "run", sessionId: chat.id, runId, event });
	};
	const end = (error) => {
		runs.delete(runId);
		chat.updatedAt = new Date().toISOString();
		emit({
			topic: "run",
			sessionId: chat.id,
			runId,
			end: true,
			...(error ? { error } : {}),
		});
	};
	await wait(300);
	send({ type: "reasoning", text: "" });
	await wait(500);
	if (/fail/i.test(prompt))
		return end("The model could not be reached. Try again.");
	if (/\brun\b/i.test(prompt)) {
		send({
			type: "tool_request",
			request: { id: "r1", tool: "run", description: "Run the tests" },
		});
		send({
			type: "approval_request",
			requestId: `${runId}-approval`,
			reason: "Running a command needs your approval",
			effect: "execute",
			command: "pnpm",
			args: ["test"],
		});
		const decision = await new Promise((resolve) => {
			run.decide = resolve;
		});
		if (run.stopped) return;
		if (decision === "deny") {
			send({ type: "text", text: "OK, I won't run it." });
			return end();
		}
		await wait(600);
	}
	const reply = `Here's what I found about "${prompt.slice(0, 60)}". This is a made-up reply streamed a few words at a time, so you can see how writing looks and try Stop.`;
	const words = reply.split(" ");
	for (let index = 0; index < words.length; index++) {
		if (run.stopped) return;
		send({ type: "text", text: (index ? " " : "") + words[index] });
		await wait(90);
	}
	chat.messages.push(message("assistant", reply));
	end();
}

export const chatHandlers = {
	"chat.list": () =>
		chats.map(({ messages, ...chat }) => ({
			...chat,
			isRunning: [...runs.values()].some((run) => run.chatId === chat.id),
		})),
	"chat.get": ({ sessionId }) =>
		structuredClone(chats.find((chat) => chat.id === sessionId) ?? null),
	"chat.create": () => {
		const chat = {
			id: `chat-${crypto.randomUUID().slice(0, 8)}`,
			title: "New chat",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			messages: [],
		};
		chats.push(chat);
		return chat;
	},
	"chat.send": ({ sessionId, prompt }) => {
		const chat = chats.find((item) => item.id === sessionId);
		if (!chat) throw new Error("That chat is gone");
		if (!chat.messages.length) chat.title = prompt.slice(0, 48);
		chat.messages.push(message("user", prompt));
		const runId = crypto.randomUUID();
		runs.set(runId, { chatId: chat.id });
		void play(chat, runId, prompt);
		return { runId, queued: false };
	},
	"chat.stop": ({ runId }) => {
		const run = runs.get(runId);
		if (!run) return { stopped: false };
		run.stopped = true;
		run.decide?.("deny");
		runs.delete(runId);
		emit({
			topic: "run",
			sessionId: run.chatId,
			runId,
			event: { type: "error", message: "Stopped", cancelled: true },
		});
		emit({ topic: "run", sessionId: run.chatId, runId, end: true });
		return { stopped: true };
	},
	"chat.decide": ({ runId, decision }) => {
		runs.get(runId)?.decide?.(decision);
		return { accepted: true };
	},
};
