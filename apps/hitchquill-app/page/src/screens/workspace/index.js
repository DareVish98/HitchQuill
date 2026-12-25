// Workspace: the chat list of every project (list/sidebar.js), the chat
// (chat/view.js) and the review pane (review/pane.js) beside it. With no chat
// to show, the chat's column says so and offers New chat, as HitchQuill
// Code's empty Workspace does.
import "./workspace.css";
import { iconSvg } from "@media/icons.mjs";
import { element } from "../../dom.js";
import { ChatView } from "./chat/view.js";
import { ChatList } from "./list/sidebar.js";
import { ReviewPane } from "./review/pane.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

const LAST_KEY = "hq.workspace.lastChat";

export default {
	/** @param {HTMLElement} root @param {ScreenContext} context @param {any} arg */
	mount(root, context, arg) {
		const view = new Workspace(root, context);
		this.view = view;
		void view.start(arg);
		return () => {
			view.dispose();
			if (this.view === view) this.view = undefined;
		};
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
		this.chatColumn = element("section", "ws-chat-column");
		this.empty = this.emptyPane();
		const review = element("aside", "ws-review");
		root.append(side, this.chatColumn, this.empty, review);
		this.sashes(root);
		/** A new chat to file into a folder once it has an id. @type {{ city: string, folderId: string } | undefined} */
		this.fileNext = undefined;
		this.showingEmpty = false;
		this.list = new ChatList(side, context, {
			open: (chat) =>
				context.navigate("workspace", {
					sessionId: chat.id,
					folder: chat.folder,
				}),
			newChat: ({ city, folderId }) => {
				this.fileNext = folderId ? { city: city.key, folderId } : undefined;
				context.navigate("workspace", {
					newChat: true,
					...(city.folder ? { folder: city.folder } : {}),
					...(folderId ? { filing: true } : {}),
				});
			},
			current: () => (this.showingEmpty ? {} : this.openChat()),
			renamed: (chat, title) => {
				if (this.openChat().sessionId === chat.id)
					this.chat.title.textContent = title;
			},
			deleting: (chat) => {
				if (this.openChat().sessionId === chat.id) this.showEmpty(true);
				if (localStorage.getItem(LAST_KEY) === chat.id)
					localStorage.removeItem(LAST_KEY);
			},
			loaded: () => this.syncTitle(),
		});
		this.chat = new ChatView(this.chatColumn, context, {
			onChange: () => void this.chatChanged(),
			pickProject: (/** @type {HTMLElement} */ anchor) =>
				this.list.showProjectMenu(anchor, this.chat.folder),
		});
		this.review = new ReviewPane(review, context);
	}

	/** Drag handles on the chat list's and the review pane's inner edges: the
	 * widths are kept for next time; a double-click puts one back. */
	sashes(/** @type {HTMLElement} */ root) {
		const columns = [
			{
				key: "list",
				name: "--ws-list",
				fallback: 300,
				min: 220,
				max: 520,
				edge: 1,
			},
			{
				key: "review",
				name: "--ws-review",
				fallback: 380,
				min: 280,
				max: 720,
				edge: -1,
			},
		];
		for (const column of columns) {
			const saved = Number(
				localStorage.getItem(`hq.workspace.${column.key}Width`),
			);
			const set = (/** @type {number} */ width) => {
				const room = root.clientWidth - 360 - (column.key === "list" ? 0 : 220);
				const clamped = Math.round(
					Math.max(
						column.min,
						Math.min(
							column.max,
							room > column.min ? Math.min(width, room) : width,
						),
					),
				);
				root.style.setProperty(column.name, `${clamped}px`);
				return clamped;
			};
			if (saved) set(saved);
			const sash = element("div", `ws-sash ws-sash-${column.key}`);
			sash.setAttribute("role", "separator");
			sash.setAttribute("aria-orientation", "vertical");
			sash.title = "Drag to resize. Double-click to reset.";
			sash.addEventListener("dblclick", () => {
				root.style.removeProperty(column.name);
				localStorage.removeItem(`hq.workspace.${column.key}Width`);
			});
			sash.addEventListener("pointerdown", (event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				sash.setPointerCapture(event.pointerId);
				const startX = event.clientX;
				const start =
					Number.parseFloat(
						getComputedStyle(root).getPropertyValue(column.name),
					) || column.fallback;
				root.classList.add("ws-resizing");
				let width = start;
				const move = (/** @type {PointerEvent} */ next) => {
					width = set(start + (next.clientX - startX) * column.edge);
				};
				const end = () => {
					sash.removeEventListener("pointermove", move);
					root.classList.remove("ws-resizing");
					localStorage.setItem(
						`hq.workspace.${column.key}Width`,
						String(width),
					);
				};
				sash.addEventListener("pointermove", move);
				sash.addEventListener("pointerup", end, { once: true });
				sash.addEventListener("pointercancel", end, { once: true });
			});
			root.append(sash);
		}
	}

	/** The chat on show; empty before a new chat has an id. @returns {{ sessionId?: string, folder?: string }} */
	openChat() {
		return this.chat?.current ?? {};
	}

	dispose() {
		this.list.dispose();
		this.chat.dispose();
		this.review.dispose();
	}

	/** "Open a chat": the Workspace with nothing to show. */
	emptyPane() {
		const pane = element("section", "ws-empty-pane");
		pane.setAttribute("aria-label", "Workspace");
		pane.hidden = true;
		const start = element("button", "ws-empty-new");
		start.type = "button";
		start.innerHTML = iconSvg("plus", { size: "sm" });
		start.append("New chat");
		start.addEventListener("click", () => this.list.newChat());
		pane.append(
			element("h1", "", "Open a chat"),
			element("p", "", "Choose a conversation or start a new one."),
			start,
		);
		return pane;
	}

	/** @param {boolean} empty */
	showEmpty(empty) {
		this.showingEmpty = empty;
		this.empty.hidden = !empty;
		this.chatColumn.hidden = empty;
		if (empty) this.review.show({});
		this.list.refresh();
	}

	/** @param {any} arg */
	async start(arg) {
		// With the list from the last visit, the screen and the chat open at
		// once and the fresh list follows; only a first visit waits for it.
		if (this.list.data) {
			this.list.render();
			void this.list.load();
		} else await this.list.load();
		if (arg?.newChat || arg?.sessionId) await this.apply(arg);
		else {
			// Coming back to Workspace shows the chat that was open last.
			const last = localStorage.getItem(LAST_KEY);
			const chat = last ? this.list.find(last) : undefined;
			if (chat) await this.apply({ sessionId: chat.id, folder: chat.folder });
			else this.showEmpty(true);
		}
	}

	/** @param {any} arg */
	async apply(arg) {
		if (arg?.newChat) {
			// New chat from elsewhere (search, a command) files into no folder.
			if (!arg.filing) this.fileNext = undefined;
			this.showEmpty(false);
			this.chat.newChat(arg.folder ? { folder: arg.folder } : {});
		} else if (arg?.sessionId) {
			// A chat named elsewhere (search, Headquarters) opens in its own folder.
			const folder = arg.folder ?? this.list.find(arg.sessionId)?.folder;
			this.fileNext = undefined;
			this.showEmpty(false);
			await this.chat.open({
				sessionId: arg.sessionId,
				...(folder ? { folder } : {}),
			});
			localStorage.setItem(LAST_KEY, arg.sessionId);
		}
		if (!this.showingEmpty) this.review.show(this.openChat());
		this.list.refresh();
		this.syncTitle();
	}

	/** The chat was created, renamed or finished. */
	async chatChanged() {
		const { sessionId } = this.openChat();
		if (sessionId) localStorage.setItem(LAST_KEY, sessionId);
		const filing = this.fileNext;
		if (sessionId && filing) {
			this.fileNext = undefined;
			await this.context
				.request("workspace.moveChats", {
					city: filing.city,
					sessionIds: [sessionId],
					folderId: filing.folderId,
				})
				.catch((error) =>
					this.context.toast(`Could not file the new chat: ${error.message}`),
				);
		}
		await this.list.load();
		this.review.show(this.openChat());
	}

	/** The chat's heading follows a rename made in the list. */
	syncTitle() {
		const { sessionId } = this.openChat();
		const title = sessionId ? this.list.find(sessionId)?.title : undefined;
		if (title && this.chat.title && this.chat.title.textContent !== title)
			this.chat.title.textContent = title;
	}
}
