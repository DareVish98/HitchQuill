// Chats side by side, as Claude does: drag a chat from the list onto the
// chat area and an "Open here" box shows where it lands. The middle of a pane
// opens it there; an edge splits that pane. Panes split again as often as
// there is room, each with Split right, Split down and Close, and the layout
// is kept for the next visit. Every pane is its own ChatView; the one last
// clicked is the one the list, the review pane and New chat act on.
import { iconSvg } from "@media/icons.mjs";
import { element } from "../../dom.js";
import { ChatView } from "./chat/view.js";

/** @typedef {import("../../context.js").ScreenContext} ScreenContext */
/** @typedef {"left" | "right" | "top" | "bottom" | "center"} Zone */
/**
 * @typedef {{ kind: "leaf", id: number, el: HTMLElement, host: HTMLElement, view: ChatView, parent?: Split }} Leaf
 * @typedef {{ kind: "split", dir: "row" | "column", ratio: number, a: Node, b: Node, el: HTMLElement, parent?: Split }} Split
 * @typedef {Leaf | Split} Node
 * @typedef {{ sessionId?: string, folder?: string } | { dir: "row" | "column", ratio: number, a: Saved, b: Saved }} Saved
 */

export const CHAT_TYPE = "application/x-hitchquill-chat";
const LAYOUT_KEY = "hq.workspace.panes";
/** Below this a pane is too narrow (or short) to split. */
const MIN_WIDTH = 340;
const MIN_HEIGHT = 260;
const MAX_PANES = 6;
const EDGE = 0.28;

export class ChatPanes {
	/**
	 * @param {HTMLElement} root The chat area.
	 * @param {ScreenContext} context
	 * @param {{
	 *   changed: (view: ChatView) => void,
	 *   focused: (view: ChatView) => void,
	 *   pickProject: (anchor: HTMLElement, view: ChatView) => void,
	 *   chatFolder: (sessionId: string) => string | undefined,
	 * }} hooks
	 */
	constructor(root, context, hooks) {
		this.root = root;
		this.context = context;
		this.hooks = hooks;
		this.nextId = 1;
		root.classList.add("ws-panes");
		this.drop = element("div", "ws-drop");
		this.drop.append(element("span", "ws-drop-label", "Open here"));
		this.drop.hidden = true;
		/** @type {Node} */
		this.tree = this.leaf();
		/** @type {Leaf} */
		this.focusedLeaf = this.tree;
		this.render();
		this.wireDrop();
	}

	/** The chat the list and review pane follow. */
	get view() {
		return this.focusedLeaf.view;
	}

	/** @returns {Leaf[]} */
	leaves(node = this.tree) {
		return node.kind === "leaf"
			? [node]
			: [...this.leaves(node.a), ...this.leaves(node.b)];
	}

	get split() {
		return this.tree.kind === "split";
	}

	/** @returns {Leaf} */
	leaf() {
		const id = this.nextId++;
		const el = element("div", "ws-pane");
		const host = element("section", "ws-chat-column");
		const bar = element("div", "ws-pane-bar");
		/** @type {Leaf} */
		const leaf = /** @type {any} */ ({ kind: "leaf", id, el, host });
		const button = (
			/** @type {string} */ icon,
			/** @type {string} */ label,
			/** @type {() => void} */ run,
		) => {
			const node = element("button", "ws-pane-btn");
			node.type = "button";
			node.title = label;
			node.setAttribute("aria-label", label);
			node.innerHTML = iconSvg(icon, { size: "sm" });
			node.addEventListener("click", (event) => {
				event.stopPropagation();
				run();
			});
			return node;
		};
		const down = button("split", "Split down", () =>
			this.splitNew(leaf, "bottom"),
		);
		down.classList.add("ws-pane-down");
		bar.append(
			button("split", "Split right", () => this.splitNew(leaf, "right")),
			down,
			button("close", "Close pane", () => this.close(leaf)),
		);
		el.append(host, bar);
		leaf.view = new ChatView(host, this.context, {
			onChange: () => this.hooks.changed(leaf.view),
			pickProject: (/** @type {HTMLElement} */ anchor) => {
				this.focus(leaf);
				this.hooks.pickProject(anchor, leaf.view);
			},
		});
		// The pane clicked into is the one everything else acts on.
		el.addEventListener("pointerdown", () => this.focus(leaf), true);
		el.addEventListener("focusin", () => this.focus(leaf));
		return leaf;
	}

	/** @param {Leaf} leaf */
	focus(leaf) {
		if (this.focusedLeaf === leaf) return;
		this.focusedLeaf = leaf;
		for (const other of this.leaves())
			other.el.classList.toggle("focused", other === leaf);
		this.save();
		this.hooks.focused(leaf.view);
	}

	/** Redraws the tree; chat views move, they aren't rebuilt. */
	render() {
		const draw = (/** @type {Node} */ node) => {
			if (node.kind === "leaf") return node.el;
			node.el.className = `ws-split ws-split-${node.dir}`;
			const sash = element("div", "ws-pane-sash");
			sash.setAttribute("role", "separator");
			sash.setAttribute(
				"aria-orientation",
				node.dir === "row" ? "vertical" : "horizontal",
			);
			sash.title = "Drag to resize. Double-click to even out.";
			this.wireSash(sash, node);
			const a = draw(node.a);
			const b = draw(node.b);
			a.style.flex = `${node.ratio} 1 0`;
			b.style.flex = `${1 - node.ratio} 1 0`;
			node.el.replaceChildren(a, sash, b);
			return node.el;
		};
		const top = draw(this.tree);
		top.style.flex = "1 1 0";
		this.root.replaceChildren(top, this.drop);
		const many = this.split;
		this.root.classList.toggle("ws-panes-split", many);
		for (const leaf of this.leaves())
			leaf.el.classList.toggle("focused", many && leaf === this.focusedLeaf);
	}

	/** @param {HTMLElement} sash @param {Split} node */
	wireSash(sash, node) {
		sash.addEventListener("dblclick", () => {
			node.ratio = 0.5;
			this.render();
			this.save();
		});
		sash.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return;
			event.preventDefault();
			sash.setPointerCapture(event.pointerId);
			const box = node.el.getBoundingClientRect();
			const row = node.dir === "row";
			const size = row ? box.width : box.height;
			const min = (row ? MIN_WIDTH : MIN_HEIGHT) / 2;
			this.root.classList.add("ws-panes-resizing", `ws-resizing-${node.dir}`);
			const move = (/** @type {PointerEvent} */ next) => {
				const at = row ? next.clientX - box.left : next.clientY - box.top;
				node.ratio = Math.max(min / size, Math.min(1 - min / size, at / size));
				node.a.el.style.flex = `${node.ratio} 1 0`;
				node.b.el.style.flex = `${1 - node.ratio} 1 0`;
			};
			const end = () => {
				sash.removeEventListener("pointermove", move);
				this.root.classList.remove(
					"ws-panes-resizing",
					`ws-resizing-${node.dir}`,
				);
				this.save();
			};
			sash.addEventListener("pointermove", move);
			sash.addEventListener("pointerup", end, { once: true });
			sash.addEventListener("pointercancel", end, { once: true });
		});
	}

	/** Whether a pane has room to split toward a side. @param {Leaf} leaf @param {Zone} zone */
	roomFor(leaf, zone) {
		if (zone === "center") return true;
		if (this.leaves().length >= MAX_PANES) return false;
		const box = leaf.el.getBoundingClientRect();
		return zone === "left" || zone === "right"
			? box.width >= MIN_WIDTH * 2
			: box.height >= MIN_HEIGHT * 2;
	}

	/**
	 * Splits a pane, the new one on `zone`'s side, and focuses it.
	 * @param {Leaf} leaf @param {Exclude<Zone, "center">} zone
	 * @returns {Leaf | undefined}
	 */
	splitAt(leaf, zone) {
		if (!this.roomFor(leaf, zone)) {
			this.context.toast(
				this.leaves().length >= MAX_PANES
					? `Up to ${MAX_PANES} chats fit side by side.`
					: "Not enough room to split this pane.",
			);
			return undefined;
		}
		const fresh = this.leaf();
		const first = zone === "left" || zone === "top";
		/** @type {Split} */
		const split = {
			kind: "split",
			dir: zone === "left" || zone === "right" ? "row" : "column",
			ratio: 0.5,
			a: first ? fresh : leaf,
			b: first ? leaf : fresh,
			el: element("div", "ws-split"),
			parent: leaf.parent,
		};
		this.replace(leaf, split);
		leaf.parent = split;
		fresh.parent = split;
		this.focusedLeaf = fresh;
		this.render();
		this.hooks.focused(fresh.view);
		return fresh;
	}

	/** A new chat beside a pane, in that pane's folder. @param {Leaf} leaf @param {"right" | "bottom"} zone */
	splitNew(leaf, zone) {
		const folder = leaf.view.folder;
		const fresh = this.splitAt(leaf, zone);
		if (!fresh) return;
		void fresh.view.newChat(folder ? { folder } : {});
		this.save();
	}

	/** @param {Node} old @param {Node} next */
	replace(old, next) {
		const parent = old.parent;
		if (!parent) this.tree = next;
		else if (parent.a === old) parent.a = next;
		else parent.b = next;
		next.parent = parent;
	}

	/** Closes a pane; its neighbour takes the room. @param {Leaf} leaf */
	close(leaf) {
		const parent = leaf.parent;
		if (!parent) return;
		const other = parent.a === leaf ? parent.b : parent.a;
		this.replace(parent, other);
		leaf.view.dispose();
		if (this.focusedLeaf === leaf)
			this.focusedLeaf = this.leaves(other)[0] ?? this.leaves()[0];
		this.render();
		this.save();
		this.hooks.focused(this.focusedLeaf.view);
	}

	/** Closes every pane showing a chat, or empties the last one. @param {string} sessionId */
	closeChat(sessionId) {
		for (const leaf of this.leaves())
			if (leaf.view.sessionId === sessionId && this.split) this.close(leaf);
	}

	/** The pane already showing a chat. @param {string} sessionId */
	paneOf(sessionId) {
		return this.leaves().find((leaf) => leaf.view.sessionId === sessionId);
	}

	/** Every chat on show, for the list's highlight. */
	openIds() {
		return this.leaves()
			.map((leaf) => leaf.view.sessionId)
			.filter(Boolean);
	}

	/** @param {Leaf} leaf @param {string} sessionId */
	async openIn(leaf, sessionId) {
		const folder = this.hooks.chatFolder(sessionId);
		await leaf.view.open({ sessionId, ...(folder ? { folder } : {}) });
		this.save();
		if (leaf === this.focusedLeaf) this.hooks.focused(leaf.view);
	}

	// Dragging a chat in -----------------------------------------------------

	wireDrop() {
		/** @returns {{ leaf: Leaf, zone: Zone } | undefined} */
		const target = (/** @type {DragEvent} */ event) => {
			const leaf = this.leaves().find((item) =>
				item.el.contains(/** @type {any} */ (event.target)),
			);
			if (!leaf) return undefined;
			const box = leaf.el.getBoundingClientRect();
			const x = (event.clientX - box.left) / box.width;
			const y = (event.clientY - box.top) / box.height;
			const near = [
				/** @type {const} */ (["left", x]),
				/** @type {const} */ (["right", 1 - x]),
				/** @type {const} */ (["top", y]),
				/** @type {const} */ (["bottom", 1 - y]),
			]
				.filter(([, d]) => d < EDGE)
				.sort((p, q) => p[1] - q[1])[0];
			/** @type {Zone} */
			const zone = near && this.roomFor(leaf, near[0]) ? near[0] : "center";
			return { leaf, zone };
		};
		const isChat = (/** @type {DragEvent} */ event) =>
			[...(event.dataTransfer?.types ?? [])].includes(CHAT_TYPE);
		this.root.addEventListener("dragover", (event) => {
			if (!isChat(event)) return;
			const at = target(event);
			if (!at) return;
			event.preventDefault();
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
			this.showDrop(at.leaf, at.zone);
		});
		this.root.addEventListener("dragleave", (event) => {
			const into = /** @type {any} */ (event.relatedTarget);
			if (!into || !this.root.contains(into)) this.drop.hidden = true;
		});
		this.root.addEventListener("drop", (event) => {
			this.drop.hidden = true;
			if (!isChat(event)) return;
			const at = target(event);
			const sessionId = event.dataTransfer?.getData(CHAT_TYPE);
			if (!at || !sessionId) return;
			event.preventDefault();
			void this.dropChat(sessionId, at.leaf, at.zone);
		});
		this.endDrag = () => {
			this.drop.hidden = true;
		};
		document.addEventListener("dragend", this.endDrag);
	}

	/** The "Open here" box over where the chat would land. @param {Leaf} leaf @param {Zone} zone */
	showDrop(leaf, zone) {
		const area = this.root.getBoundingClientRect();
		const box = leaf.el.getBoundingClientRect();
		let { left, top, width, height } = box;
		if (zone === "left" || zone === "right") width /= 2;
		if (zone === "top" || zone === "bottom") height /= 2;
		if (zone === "right") left += width;
		if (zone === "bottom") top += height;
		Object.assign(this.drop.style, {
			left: `${left - area.left + 6}px`,
			top: `${top - area.top + 6}px`,
			width: `${width - 12}px`,
			height: `${height - 12}px`,
		});
		this.drop.hidden = false;
	}

	/** @param {string} sessionId @param {Leaf} leaf @param {Zone} zone */
	async dropChat(sessionId, leaf, zone) {
		const shown = this.paneOf(sessionId);
		if (zone === "center") {
			if (shown) return this.focus(shown);
			this.focus(leaf);
			return this.openIn(leaf, sessionId);
		}
		// A chat can be open once: moving it to the side closes its old pane.
		if (shown && shown !== leaf && this.split) this.close(shown);
		const into = shown === leaf ? undefined : leaf;
		const fresh = this.splitAt(into ?? leaf, zone);
		if (!fresh) return;
		if (shown === leaf) {
			// Its own pane split: the chat moves over, the old pane starts fresh.
			const folder = leaf.view.folder;
			await this.openIn(fresh, sessionId);
			void leaf.view.newChat(folder ? { folder } : {});
			return;
		}
		await this.openIn(fresh, sessionId);
	}

	/** A chat beside the focused one ("Open to the Side"). @param {string} sessionId */
	async openSide(sessionId) {
		const shown = this.paneOf(sessionId);
		if (shown) return this.focus(shown);
		const fresh = this.splitAt(this.focusedLeaf, "right");
		if (fresh) await this.openIn(fresh, sessionId);
	}

	// Keeping the layout --------------------------------------------------------

	save() {
		/** @returns {Saved} */
		const write = (/** @type {Node} */ node) =>
			node.kind === "leaf"
				? {
						...(node.view.sessionId ? { sessionId: node.view.sessionId } : {}),
						...(node.view.folder ? { folder: node.view.folder } : {}),
						...(node === this.focusedLeaf ? { focused: true } : {}),
					}
				: {
						dir: node.dir,
						ratio: Math.round(node.ratio * 1000) / 1000,
						a: write(node.a),
						b: write(node.b),
					};
		try {
			if (this.split)
				localStorage.setItem(LAYOUT_KEY, JSON.stringify(write(this.tree)));
			else localStorage.removeItem(LAYOUT_KEY);
		} catch {
			// The layout is a nicety.
		}
	}

	/**
	 * Puts back the last split layout, with the chats that still exist.
	 * @param {(sessionId: string) => boolean} exists
	 * @returns {Promise<boolean>} Whether there was one.
	 */
	async restore(exists) {
		/** @type {any} */
		let saved;
		try {
			saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
		} catch {
			return false;
		}
		if (!saved?.dir) return false;
		/** @type {Array<Promise<unknown>>} */
		const opening = [];
		/** @type {Leaf | undefined} */
		let focused;
		const first = this.leaves()[0];
		const build = (/** @type {any} */ item) => {
			/** @type {Node} */
			let node;
			if (item?.dir === "row" || item?.dir === "column") {
				const a = build(item.a);
				const b = build(item.b);
				node = {
					kind: "split",
					dir: item.dir,
					ratio: Math.max(0.15, Math.min(0.85, Number(item.ratio) || 0.5)),
					a,
					b,
					el: element("div", "ws-split"),
				};
				a.parent = node;
				b.parent = node;
				return node;
			}
			const leaf = opening.length ? this.leaf() : first;
			const id = typeof item?.sessionId === "string" ? item.sessionId : "";
			if (id && exists(id)) opening.push(this.openIn(leaf, id));
			else
				opening.push(
					leaf.view.newChat(item?.folder ? { folder: item.folder } : {}),
				);
			if (item?.focused) focused = leaf;
			return leaf;
		};
		this.tree = build(saved);
		this.tree.parent = undefined;
		this.focusedLeaf = focused ?? this.leaves()[0];
		this.render();
		await Promise.allSettled(opening);
		this.hooks.focused(this.focusedLeaf.view);
		return true;
	}

	dispose() {
		if (this.endDrag) document.removeEventListener("dragend", this.endDrag);
		for (const leaf of this.leaves()) leaf.view.dispose();
	}
}
