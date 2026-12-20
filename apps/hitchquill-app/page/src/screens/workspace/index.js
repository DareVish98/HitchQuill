// Workspace: the chat list and one chat. The chat list and the full chat view
// grow here (see docs/design/hitchquill-app.md).
import "./workspace.css";
import { button, element } from "../../dom.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

export default {
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		const view = new Workspace(root, context);
		this.view = view;
		void view.start(arg);
		return () => view.dispose();
	},
	/** @param {any} arg */
	update(arg) {
		void this.view?.apply(arg);
	},
};

class Workspace {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.context = context;
		/** @type {string | undefined} */
		this.folder = undefined;
		/** @type {string | undefined} */
		this.sessionId = undefined;
		/** @type {string | undefined} */
		this.runId = undefined;
		/** @type {HTMLElement | undefined} */
		this.streaming = undefined;
		/** The run each chat has going, so coming back to a chat shows Stop. */
		this.active = new Map();
		/** Approvals still waiting, by chat, so they survive switching chats. */
		this.waiting = new Map();

		root.classList.add("workspace");
		const side = element("aside", "ws-chats");
		side.setAttribute("aria-label", "Chats");
		side.append(button("New chat", () => this.newChat(), "ws-new"));
		this.list = element("ul", "ws-list");
		side.append(this.list);
		const chat = element("section", "ws-chat");
		chat.setAttribute("aria-label", "Chat");
		this.title = element("h1", "ws-title", "Start a chat");
		this.transcript = element("ol", "ws-transcript");
		this.transcript.setAttribute("aria-live", "polite");
		const composer = element("form", "ws-composer");
		this.input = /** @type {HTMLTextAreaElement} */ (element("textarea"));
		this.input.rows = 3;
		this.input.placeholder = "Ask HitchQuill to do something";
		this.input.setAttribute("aria-label", "Message");
		const actions = element("div", "ws-actions");
		this.status = element("span", "ws-status");
		this.status.setAttribute("role", "status");
		this.stopButton = button("Stop", () => this.stop(), "ws-stop");
		this.stopButton.hidden = true;
		this.sendButton = element("button", "ws-send", "Send");
		this.sendButton.type = "submit";
		actions.append(this.status, this.stopButton, this.sendButton);
		composer.append(this.input, actions);
		composer.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.send();
		});
		this.input.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				composer.requestSubmit();
			}
		});
		this.composer = composer;
		chat.append(this.title, this.transcript, composer);
		root.append(side, chat);
		this.off = context.on("run", (message) => this.onRun(message));
	}

	dispose() {
		this.off();
	}

	/** @param {any} arg */
	async start(arg) {
		await this.loadChats();
		await this.apply(arg);
	}

	/** @param {any} arg */
	async apply(arg) {
		if (arg?.newChat) this.newChat();
		else if (arg?.sessionId) await this.openChat(arg.sessionId, arg.folder);
	}

	/** @param {string} text */
	setStatus(text) {
		this.status.textContent = text;
	}

	/** @param {string | undefined} runId */
	running(runId) {
		this.runId = runId;
		if (this.sessionId) {
			if (runId) this.active.set(this.sessionId, runId);
			else this.active.delete(this.sessionId);
		}
		this.stopButton.hidden = !runId;
		this.sendButton.disabled = Boolean(runId);
		if (!runId) this.setStatus("");
	}

	/** @param {HTMLElement} node */
	add(node) {
		const list = this.transcript;
		const nearBottom =
			list.scrollHeight - list.scrollTop - list.clientHeight < 80;
		list.append(node);
		if (nearBottom) list.scrollTop = list.scrollHeight;
		return node;
	}

	/** @param {string} role @param {string} text */
	say(role, text) {
		return this.add(element("li", `ws-message ${role}`, text));
	}

	/** @param {{ description?: string, tool?: string }} request */
	toolLine(request) {
		return this.say(
			"tool",
			`• ${request.description || request.tool || "a tool"}`,
		);
	}

	async loadChats() {
		const chats = await this.context.request(
			"chat.list",
			this.folder ? { folder: this.folder } : {},
		);
		const current = chats.find((chat) => chat.id === this.sessionId);
		if (current) this.title.textContent = current.title || "New chat";
		this.list.replaceChildren(
			...chats
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
				.map((chat) => {
					const item = element("li");
					const open = button("", () =>
						this.context.navigate("workspace", { sessionId: chat.id }),
					);
					open.setAttribute("aria-current", String(chat.id === this.sessionId));
					open.append(element("span", "ws-name", chat.title || "New chat"));
					if (chat.isRunning) {
						const dot = element("span", "ws-running");
						dot.setAttribute("aria-label", "Running");
						open.append(dot);
					}
					item.append(open);
					return item;
				}),
		);
	}

	newChat() {
		this.sessionId = undefined;
		this.running(undefined);
		this.title.textContent = "New chat";
		this.transcript.replaceChildren();
		void this.loadChats();
		this.input.focus();
	}

	/** @param {string} sessionId @param {string} [folder] */
	async openChat(sessionId, folder) {
		this.folder = folder;
		this.sessionId = sessionId;
		this.streaming = undefined;
		this.running(this.active.get(sessionId));
		const chat = await this.context.request("chat.get", {
			sessionId,
			...(folder ? { folder } : {}),
		});
		this.title.textContent = chat?.title || "New chat";
		this.transcript.replaceChildren();
		for (const message of chat?.messages ?? []) {
			if (message.role === "user") this.say("user", message.content);
			else if (message.role === "assistant") {
				if (message.content.trim()) this.say("assistant", message.content);
				if (message.toolRequest) this.toolLine(message.toolRequest);
			}
		}
		for (const [key, event] of this.waiting.get(sessionId) ?? [])
			this.approval(sessionId, key.slice(0, key.lastIndexOf(":")), event);
		if (this.runId && !this.waiting.get(sessionId)?.size)
			this.setStatus("Working");
		this.transcript.scrollTop = this.transcript.scrollHeight;
		await this.loadChats();
		this.input.focus();
	}

	/** @param {string} sessionId @param {string} runId @param {any} event */
	approval(sessionId, runId, event) {
		const key = `${runId}:${event.requestId}`;
		const waiting = this.waiting.get(sessionId) ?? new Map();
		waiting.set(key, event);
		this.waiting.set(sessionId, waiting);
		const card = element("li", "ws-approval");
		card.append(element("strong", undefined, event.reason));
		const command = event.command
			? [event.command, ...(event.args ?? [])].join(" ")
			: undefined;
		if (command) card.append(element("code", undefined, command));
		const actions = element("div", "ws-approval-actions");
		const decide = async (decision) => {
			waiting.delete(key);
			actions.replaceChildren(
				element(
					"span",
					"ws-status",
					decision === "approve" ? "Allowed" : "Denied",
				),
			);
			await this.context.request("chat.decide", {
				sessionId,
				runId,
				requestId: event.requestId,
				decision,
				...(this.folder ? { folder: this.folder } : {}),
			});
		};
		actions.append(
			button("Allow once", () => decide("approve"), "ws-allow"),
			button("Deny", () => decide("deny")),
		);
		card.append(actions);
		this.add(card);
		this.setStatus("Waiting for you");
	}

	/** @param {string} sessionId @param {string} runId */
	settle(sessionId, runId) {
		if (this.active.get(sessionId) === runId) this.active.delete(sessionId);
		const waiting = this.waiting.get(sessionId);
		for (const key of waiting?.keys() ?? [])
			if (key.startsWith(`${runId}:`)) waiting?.delete(key);
	}

	/** @param {any} message */
	onRun(message) {
		if (message.end) this.settle(message.sessionId, message.runId);
		else if (!this.active.has(message.sessionId))
			this.active.set(message.sessionId, message.runId);
		if (message.sessionId !== this.sessionId) {
			if (message.end) void this.loadChats();
			else if (message.event?.type === "approval_request") {
				const waiting = this.waiting.get(message.sessionId) ?? new Map();
				waiting.set(
					`${message.runId}:${message.event.requestId}`,
					message.event,
				);
				this.waiting.set(message.sessionId, waiting);
			}
			return;
		}
		if (message.end) {
			this.streaming = undefined;
			if (message.error) this.say("error", message.error);
			if (!this.active.has(message.sessionId)) this.running(undefined);
			void this.loadChats();
			return;
		}
		if (!this.runId) this.running(message.runId);
		const event = message.event;
		switch (event.type) {
			case "text":
				if (!this.streaming)
					this.streaming = this.say(
						"assistant",
						event.text.replace(/^\n+/, ""),
					);
				else this.streaming.textContent += event.text;
				this.setStatus("Writing");
				return;
			case "reasoning":
				this.setStatus("Thinking");
				return;
			case "tool_request":
				this.streaming = undefined;
				this.toolLine(event.request);
				this.setStatus("Working");
				return;
			case "approval_request":
				this.streaming = undefined;
				this.approval(message.sessionId, message.runId, event);
				return;
			case "error":
				if (event.cancelled) this.say("tool", "Stopped");
				else this.say("error", event.message || "Something went wrong");
				return;
		}
	}

	async send() {
		const prompt = this.input.value.trim();
		if (!prompt || this.runId) return;
		const where = this.folder ? { folder: this.folder } : {};
		try {
			if (!this.sessionId) {
				const chat = await this.context.request("chat.create", where);
				this.sessionId = chat.id;
				this.title.textContent = "New chat";
				this.transcript.replaceChildren();
			}
			this.input.value = "";
			this.say("user", prompt);
			this.streaming = undefined;
			const { runId } = await this.context.request("chat.send", {
				...where,
				sessionId: this.sessionId,
				prompt,
			});
			this.running(runId);
			this.setStatus("Starting");
			await this.loadChats();
		} catch (error) {
			this.say("error", /** @type {Error} */ (error).message);
		}
	}

	async stop() {
		if (!this.runId) return;
		this.setStatus("Stopping");
		await this.context.request("chat.stop", { runId: this.runId });
	}
}
