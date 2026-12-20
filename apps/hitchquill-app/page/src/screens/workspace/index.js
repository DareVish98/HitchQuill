// Workspace: the chat list, the chat (chat/view.js) and the review pane
// (review/pane.js) beside it.
import "./workspace.css";
import { button, element } from "../../dom.js";
import { ChatView } from "./chat/view.js";
import { ReviewPane } from "./review/pane.js";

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
		root.classList.add("workspace");
		const side = element("aside", "ws-chats");
		side.setAttribute("aria-label", "Chats");
		side.append(
			button(
				"New chat",
				() => context.navigate("workspace", { newChat: true }),
				"ws-new",
			),
		);
		this.list = element("ul", "ws-list");
		side.append(this.list);
		const chat = element("section");
		const review = element("aside", "ws-review");
		root.append(side, chat, review);
		this.chat = new ChatView(chat, context, {
			onChange: () => void this.loadChats(),
		});
		this.review = new ReviewPane(review, context);
	}

	dispose() {
		this.chat.dispose();
		this.review.dispose();
	}

	/** @param {any} arg */
	async start(arg) {
		await this.loadChats();
		await this.apply(arg);
	}

	/** @param {any} arg */
	async apply(arg) {
		if (arg?.newChat)
			this.chat.newChat(arg.folder ? { folder: arg.folder } : {});
		else if (arg?.sessionId)
			await this.chat.open({ sessionId: arg.sessionId, folder: arg.folder });
		this.review.show(this.chat.current);
		await this.loadChats();
	}

	async loadChats() {
		const current = this.chat.current;
		const chats = await this.context.request(
			"chat.list",
			current.folder ? { folder: current.folder } : {},
		);
		this.list.replaceChildren(
			...chats
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
				.map((chat) => {
					const item = element("li");
					const open = button("", () =>
						this.context.navigate("workspace", { sessionId: chat.id }),
					);
					open.setAttribute(
						"aria-current",
						String(chat.id === current.sessionId),
					);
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
		const title = chats.find((chat) => chat.id === current.sessionId)?.title;
		if (title) this.chat.title.textContent = title;
	}
}
