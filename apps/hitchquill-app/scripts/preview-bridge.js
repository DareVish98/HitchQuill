// A stand-in for the Electron bridge (src/preload.ts) with made-up chats, so
// the page can be opened in a browser. Served only by scripts/preview.mjs.
// Ask for "run" to get an approval card, "fail" for an error; Stop works
// while a reply streams.
(() => {
	const now = Date.now();
	const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
	const message = (role, content, extra = {}) => ({
		id: crypto.randomUUID(),
		role,
		content,
		createdAt: at(1),
		...extra,
	});
	const chats = [
		{
			id: "chat-release",
			title: "Draft the release notes",
			createdAt: at(300),
			updatedAt: at(4),
			messages: [
				message("user", "Draft release notes for 1.0.7 from the merged PRs."),
				message("assistant", "", {
					toolRequest: {
						id: "t1",
						tool: "run",
						description: "List merged PRs",
					},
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
			createdAt: at(900),
			updatedAt: at(80),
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
			id: "chat-empty",
			title: "Plan the onboarding page",
			createdAt: at(2000),
			updatedAt: at(1500),
			messages: [
				message("user", "Sketch an onboarding page for new teammates."),
			],
		},
	];
	const listeners = new Set();
	const emit = (payload) => {
		for (const listener of listeners) listener(payload);
	};
	const runs = new Map();
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	async function play(chat, runId, prompt) {
		const run = runs.get(runId);
		const send = (event) => {
			if (!run.stopped) emit({ sessionId: chat.id, runId, event });
		};
		const end = (error) => {
			runs.delete(runId);
			chat.updatedAt = new Date().toISOString();
			emit({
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

	window.hq = {
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async request(request) {
			await wait(60);
			switch (request.kind) {
				case "folder":
					return { folder: "/Users/you", home: true };
				case "chats":
					return chats.map(({ messages, ...chat }) => ({
						...chat,
						isRunning: [...runs.values()].some((run) => run.chatId === chat.id),
					}));
				case "chat":
					return structuredClone(
						chats.find((chat) => chat.id === request.sessionId) ?? null,
					);
				case "newChat": {
					const chat = {
						id: `chat-${crypto.randomUUID().slice(0, 8)}`,
						title: "New chat",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						messages: [],
					};
					chats.push(chat);
					return chat;
				}
				case "send": {
					const chat = chats.find((item) => item.id === request.sessionId);
					if (!chat) throw new Error("That chat is gone");
					if (!chat.messages.length) chat.title = request.prompt.slice(0, 48);
					chat.messages.push(message("user", request.prompt));
					const runId = crypto.randomUUID();
					runs.set(runId, { chatId: chat.id });
					void play(chat, runId, request.prompt);
					return { runId, queued: false };
				}
				case "stop": {
					const run = runs.get(request.runId);
					if (!run) return { stopped: false };
					run.stopped = true;
					run.decide?.("deny");
					runs.delete(request.runId);
					emit({
						sessionId: request.sessionId,
						runId: request.runId,
						event: { type: "error", message: "Stopped", cancelled: true },
					});
					emit({
						sessionId: request.sessionId,
						runId: request.runId,
						end: true,
					});
					return { stopped: true };
				}
				case "decide": {
					runs.get(request.runId)?.decide?.(request.decision);
					return { accepted: true };
				}
				default:
					throw new Error("That request is not allowed");
			}
		},
	};
})();
