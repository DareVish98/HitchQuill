// The Workspace screen: the chat list, one chat's transcript, and the
// composer. Everything goes through window.hq (see src/preload.ts).

const bridge = /** @type {any} */ (window).hq;
const hq = {
	onEvent: bridge.onEvent,
	/** Electron wraps a refused request as "Error invoking remote method
	 * 'hq:request': Error: …"; the person sees only the reason. */
	request: (request) =>
		bridge.request(request).catch((error) => {
			throw new Error(
				String(error?.message ?? error).replace(
					/^Error invoking remote method '[^']+': (?:Error: )?/,
					"",
				),
			);
		}),
};
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const state = {
	sessionId: /** @type {string | undefined} */ (undefined),
	runId: /** @type {string | undefined} */ (undefined),
	streaming: /** @type {HTMLElement | undefined} */ (undefined),
	/** The run each chat has going, so coming back to a chat shows Stop. */
	active: new Map(),
	/** Approvals still waiting, by chat, so they survive switching chats. */
	waiting: new Map(),
};

function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function status(text) {
	$("status").textContent = text;
}

function running(runId) {
	state.runId = runId;
	if (state.sessionId) {
		if (runId) state.active.set(state.sessionId, runId);
		else state.active.delete(state.sessionId);
	}
	$("stop").hidden = !runId;
	$("send").disabled = Boolean(runId);
	if (!runId) status("");
}

function add(node) {
	const list = $("transcript");
	const nearBottom =
		list.scrollHeight - list.scrollTop - list.clientHeight < 80;
	list.append(node);
	if (nearBottom) list.scrollTop = list.scrollHeight;
	return node;
}

function say(role, text) {
	return add(element("li", `message ${role}`, text));
}

function toolLine(request) {
	const name = request.description || request.tool || "a tool";
	return say("tool", `• ${name}`);
}

async function loadChats() {
	const chats = await hq.request({ kind: "chats" });
	const current = chats.find((chat) => chat.id === state.sessionId);
	if (current) $("chat-title").textContent = current.title || "New chat";
	const list = $("chat-list");
	list.replaceChildren(
		...chats
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.map((chat) => {
				const item = element("li");
				const button = element("button");
				button.type = "button";
				button.setAttribute(
					"aria-current",
					String(chat.id === state.sessionId),
				);
				button.append(element("span", "name", chat.title || "New chat"));
				if (chat.isRunning) {
					const dot = element("span", "running");
					dot.setAttribute("aria-label", "Running");
					button.append(dot);
				}
				button.addEventListener("click", () => openChat(chat.id));
				item.append(button);
				return item;
			}),
	);
}

async function openChat(sessionId) {
	state.sessionId = sessionId;
	state.streaming = undefined;
	running(state.active.get(sessionId));
	const chat = await hq.request({ kind: "chat", sessionId });
	$("chat-title").textContent = chat?.title || "New chat";
	$("transcript").replaceChildren();
	for (const message of chat?.messages ?? []) {
		if (message.role === "user") say("user", message.content);
		else if (message.role === "assistant") {
			if (message.content.trim()) say("assistant", message.content);
			if (message.toolRequest) toolLine(message.toolRequest);
		}
	}
	for (const [key, event] of state.waiting.get(sessionId) ?? [])
		approval(sessionId, key.slice(0, key.lastIndexOf(":")), event);
	if (state.runId && !state.waiting.get(sessionId)?.size) status("Working");
	$("transcript").scrollTop = $("transcript").scrollHeight;
	await loadChats();
	$("prompt").focus();
}

function approval(sessionId, runId, event) {
	const card = element("li", "approval");
	card.append(element("strong", undefined, event.reason));
	const command = event.command
		? [event.command, ...(event.args ?? [])].join(" ")
		: undefined;
	if (command) card.append(element("code", undefined, command));
	const actions = element("div", "actions");
	const key = `${runId}:${event.requestId}`;
	const waiting = state.waiting.get(sessionId) ?? new Map();
	waiting.set(key, event);
	state.waiting.set(sessionId, waiting);
	const decide = async (decision) => {
		waiting.delete(key);
		actions.replaceChildren(
			element("span", "status", decision === "approve" ? "Allowed" : "Denied"),
		);
		await hq.request({
			kind: "decide",
			sessionId,
			runId,
			requestId: event.requestId,
			decision,
		});
	};
	const allow = element("button", "allow", "Allow once");
	allow.type = "button";
	allow.addEventListener("click", () => decide("approve"));
	const deny = element("button", undefined, "Deny");
	deny.type = "button";
	deny.addEventListener("click", () => decide("deny"));
	actions.append(allow, deny);
	card.append(actions);
	add(card);
	status("Waiting for you");
}

function settle(sessionId, runId) {
	if (state.active.get(sessionId) === runId) state.active.delete(sessionId);
	const waiting = state.waiting.get(sessionId);
	for (const key of waiting?.keys() ?? [])
		if (key.startsWith(`${runId}:`)) waiting?.delete(key);
}

hq.onEvent((message) => {
	if (message.end) settle(message.sessionId, message.runId);
	else if (!state.active.has(message.sessionId))
		state.active.set(message.sessionId, message.runId);
	if (message.sessionId !== state.sessionId) {
		if (message.end) void loadChats();
		else if (message.event?.type === "approval_request") {
			const waiting = state.waiting.get(message.sessionId) ?? new Map();
			waiting.set(`${message.runId}:${message.event.requestId}`, message.event);
			state.waiting.set(message.sessionId, waiting);
		}
		return;
	}
	if (message.end) {
		state.streaming = undefined;
		if (message.error) say("error", message.error);
		if (!state.active.has(message.sessionId)) running(undefined);
		void loadChats();
		return;
	}
	if (!state.runId) running(message.runId);
	const event = message.event;
	switch (event.type) {
		case "text":
			if (!state.streaming) {
				state.streaming = say("assistant", event.text.replace(/^\n+/, ""));
			} else state.streaming.textContent += event.text;
			status("Writing");
			return;
		case "reasoning":
			status("Thinking");
			return;
		case "tool_request":
			state.streaming = undefined;
			toolLine(event.request);
			status("Working");
			return;
		case "approval_request":
			state.streaming = undefined;
			approval(message.sessionId, message.runId, event);
			return;
		case "error":
			if (event.cancelled) say("tool", "Stopped");
			else say("error", event.message || "Something went wrong");
			return;
	}
});

$("composer").addEventListener("submit", async (event) => {
	event.preventDefault();
	const input = /** @type {HTMLTextAreaElement} */ ($("prompt"));
	const prompt = input.value.trim();
	if (!prompt || state.runId) return;
	try {
		if (!state.sessionId) {
			const chat = await hq.request({ kind: "newChat" });
			state.sessionId = chat.id;
			$("chat-title").textContent = "New chat";
			$("transcript").replaceChildren();
		}
		input.value = "";
		say("user", prompt);
		state.streaming = undefined;
		const { runId } = await hq.request({
			kind: "send",
			sessionId: state.sessionId,
			prompt,
		});
		running(runId);
		status("Starting");
		await loadChats();
	} catch (error) {
		say("error", error.message);
	}
});

$("prompt").addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		$("composer").requestSubmit();
	}
});

$("stop").addEventListener("click", async () => {
	if (!state.sessionId || !state.runId) return;
	status("Stopping");
	await hq.request({
		kind: "stop",
		sessionId: state.sessionId,
		runId: state.runId,
	});
});

$("new-chat").addEventListener("click", () => {
	state.sessionId = undefined;
	running(undefined);
	$("chat-title").textContent = "New chat";
	$("transcript").replaceChildren();
	void loadChats();
	$("prompt").focus();
});

const where = await hq.request({ kind: "folder" });
$("folder").textContent = where.home ? "Personal" : where.folder;
await loadChats();
