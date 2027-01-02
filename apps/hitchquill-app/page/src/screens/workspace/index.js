// Workspace: the chat list of every project (list/sidebar.js), the chats
// (chat/view.js, side by side in panes.js) and the review pane
// (review/pane.js) beside them. With no chat to show, the chat's column says
// so and offers New chat, as HitchQuill Code's empty Workspace does.
import "./workspace.css";
import { iconSvg } from "@media/icons.mjs";
import { element } from "../../dom.js";
import { ChatList } from "./list/sidebar.js";
import { CHAT_TYPE, ChatPanes } from "./panes.js";
import { ReviewPane } from "./review/pane.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */

const LAST_KEY = "hq.workspace.lastChat";

export default {
	/** Kept mounted while another screen shows (main.js): the list and the
	 * open chats are there at once on the way back. Their runs' events keep
	 * coming while hidden, so a run going and its approvals stay current. */
	keep: true,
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
	/** @param {any} arg */
	show(arg) {
		void this.view?.resume(arg);
	},
};

class Workspace {
	/** @param {HTMLElement} root @param {ScreenContext} context */
	constructor(root, context) {
		this.context = context;
		root.classList.add("workspace");
		const side = element("aside", "ws-chats");
		this.chatColumn = element("div", "ws-chat-area");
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
			openSide: (chat) => {
				this.showEmpty(false);
				void this.panes.openSide(chat.id);
			},
			current: () => (this.showingEmpty ? {} : this.openChat()),
			renamed: (chat, title) => {
				const pane = this.panes.paneOf(chat.id);
				if (pane) pane.view.title.textContent = title;
			},
			deleting: (chat) => {
				if (this.panes.split) this.panes.closeChat(chat.id);
				if (this.openChat().sessionId === chat.id) this.showEmpty(true);
				if (localStorage.getItem(LAST_KEY) === chat.id)
					localStorage.removeItem(LAST_KEY);
			},
			loaded: () => this.syncTitle(),
		});
		this.review = new ReviewPane(review, context);
		this.panes = new ChatPanes(this.chatColumn, context, {
			changed: (view) => void this.chatChanged(view),
			focused: (view) => {
				if (this.showingEmpty) return;
				const { sessionId } = view.current;
				if (sessionId) localStorage.setItem(LAST_KEY, sessionId);
				this.review.show(view.current);
				this.list.refresh();
			},
			pickProject: (anchor, view) =>
				this.list.showProjectMenu(anchor, view.folder),
			chatFolder: (sessionId) => this.list.find(sessionId)?.folder,
		});
	}

	/** The chat the list, review pane and New chat act on. */
	get chat() {
		return this.panes.view;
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
		this.panes.dispose();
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
		// A chat dragged from the list opens here.
		pane.addEventListener("dragover", (event) => {
			if (![...(event.dataTransfer?.types ?? [])].includes(CHAT_TYPE)) return;
			event.preventDefault();
			pane.classList.add("ws-empty-drop");
		});
		pane.addEventListener("dragleave", () =>
			pane.classList.remove("ws-empty-drop"),
		);
		pane.addEventListener("drop", (event) => {
			pane.classList.remove("ws-empty-drop");
			const id = event.dataTransfer?.getData(CHAT_TYPE);
			if (!id) return;
			event.preventDefault();
			const chat = this.list.find(id);
			if (chat) this.list.open(chat);
		});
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
		else if (await this.panes.restore((id) => Boolean(this.list.find(id)))) {
			this.showEmpty(false);
			this.review.show(this.openChat());
			this.list.refresh();
		} else {
			// Coming back to Workspace shows the chat that was open last.
			const last = localStorage.getItem(LAST_KEY);
			const chat = last ? this.list.find(last) : undefined;
			if (chat) await this.apply({ sessionId: chat.id, folder: chat.folder });
			else this.showEmpty(true);
		}
	}

	/** Back on show: what it asks for, and a fresh read of what can change
	 * behind it (the list, the review pane, each open chat's cost).
	 * @param {any} arg */
	async resume(arg) {
		void this.list.load();
		for (const view of this.panes.leaves().map((leaf) => leaf.view))
			void view.refreshUsage();
		if (arg?.newChat || arg?.sessionId) await this.apply(arg);
		else if (!this.showingEmpty) this.review.show(this.openChat());
	}

	/** @param {any} arg */
	async apply(arg) {
		if (arg?.newChat) {
			// New chat from elsewhere (search, a command) files into no folder.
			if (!arg.filing) this.fileNext = undefined;
			this.showEmpty(false);
			// Once it is the new chat: what follows reads the chat on show.
			await this.chat.newChat(arg.folder ? { folder: arg.folder } : {});
		} else if (arg?.sessionId) {
			// A chat named elsewhere (search, Headquarters) opens in its own folder.
			const folder = arg.folder ?? this.list.find(arg.sessionId)?.folder;
			this.fileNext = undefined;
			this.showEmpty(false);
			// Already open in a pane: that pane comes forward.
			const shown = this.panes.paneOf(arg.sessionId);
			if (shown) this.panes.focus(shown);
			else
				await this.chat.open({
					sessionId: arg.sessionId,
					...(folder ? { folder } : {}),
				});
			localStorage.setItem(LAST_KEY, arg.sessionId);
			this.panes.save();
		}
		if (!this.showingEmpty) this.review.show(this.openChat());
		this.list.refresh();
		this.syncTitle();
	}

	/** A chat was created, renamed or finished. @param {import("./chat/view.js").ChatView} [view] */
	async chatChanged(view = this.chat) {
		const { sessionId } = view.current;
		if (view === this.chat && sessionId)
			localStorage.setItem(LAST_KEY, sessionId);
		this.panes.save();
		const filing = view === this.chat ? this.fileNext : undefined;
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
