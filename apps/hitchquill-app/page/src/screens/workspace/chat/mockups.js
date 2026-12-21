// Mockups the agent draws (show_mockup): an HTML or SVG design in a
// sandboxed frame with no same-origin grant, a live preview while it is
// written, Copy source and Save. Canvases and artifacts a run makes show as
// a card with Open.

import { icon } from "@media/icons.mjs";
import {
	clampMockupHeight,
	mockupDocument,
	mockupFileName,
} from "@media/mockup.mjs";
import { btn, el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

const DRAFT_RENDER_MS = 300;
const FIXED_HEIGHT = 360;

/** Whether the page lets a frame load a blob: document. */
function blobFramesAllowed() {
	const policy =
		document
			.querySelector('meta[http-equiv="Content-Security-Policy"]')
			?.getAttribute("content") ?? "";
	if (!policy) return true;
	const frame = policy.match(/frame-src([^;]*)/)?.[1];
	return Boolean(frame?.includes("blob:"));
}

export class Mockups {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		/** @type {Map<string, any>} */
		this.drafts = new Map();
		this.blob = blobFramesAllowed();
		/** @type {(event: MessageEvent) => void} */
		this.onMessage = (event) => {
			for (const frame of this.view.root.querySelectorAll(
				"iframe.mockup-frame",
			)) {
				const node = /** @type {any} */ (frame);
				if (event.source !== node.contentWindow) continue;
				if (event.data?.hitchquillMockup !== node.dataset.token) return;
				const height = clampMockupHeight(event.data.height);
				if (height) node.style.height = `${height}px`;
			}
		};
		window.addEventListener("message", this.onMessage);
	}

	dispose() {
		window.removeEventListener("message", this.onMessage);
	}

	get t() {
		return this.view.transcript;
	}

	theme() {
		const style = getComputedStyle(this.view.host);
		const read = (/** @type {string} */ name) =>
			style.getPropertyValue(name).trim();
		return {
			bg: read("--t-surface-0"),
			fg: read("--t-fg"),
			muted: read("--t-muted"),
			border: read("--t-line"),
			accent: read("--t-accent"),
			font: read("--t-font"),
			scheme:
				document.documentElement.dataset.theme === "light" ? "light" : "dark",
		};
	}

	/** @param {any} record @param {any} request */
	attach(record, request) {
		const args = request.arguments || {};
		const source = String(request.html ?? args.html ?? "");
		const id = String(request.id || "");
		if (!source || (id && this.t.mockups.has(id))) return;
		const turn = record.details?.closest(".turn")?.turnRecord;
		if (!turn) return;
		const title = String(request.title ?? args.title ?? "").trim();
		const element = this.card(source, title);
		if (id) this.t.mockups.set(id, element);
		const draft = this.takeDraft(id);
		if (draft?.element.isConnected) draft.element.replaceWith(element);
		else turn.footer.append(element);
		this.t.touch(turn);
		this.t.scrollToLatest();
	}

	/** @param {string} id */
	takeDraft(id) {
		const draft = this.drafts.get(id) ?? [...this.drafts.values()].pop();
		if (!draft) return undefined;
		for (const [key, value] of this.drafts)
			if (value === draft) this.drafts.delete(key);
		clearTimeout(draft.timer);
		return draft;
	}

	dropDrafts() {
		for (const draft of this.drafts.values()) {
			clearTimeout(draft.timer);
			draft.element.remove();
		}
		this.drafts.clear();
	}

	/** A piece of a mockup still being written. @param {any} event */
	draftPiece(event) {
		const id = String(event.id || "");
		if (!id || typeof event.append !== "string") return;
		let draft = this.drafts.get(id);
		if (!draft) {
			const element = this.card("", event.title || "", true);
			draft = { element, source: "", title: event.title || "", timer: 0 };
			this.drafts.set(id, draft);
			this.t.turnFor().footer.append(element);
		}
		draft.source += event.append;
		if (event.title && event.title !== draft.title) {
			draft.title = event.title;
			draft.element.querySelector(".mockup-title").textContent =
				`${event.title} · drawing…`;
		}
		if (draft.timer) return;
		draft.timer = setTimeout(() => {
			draft.timer = 0;
			draft.element.mockup.show(draft.source);
			this.t.scrollToLatest();
		}, DRAFT_RENDER_MS);
	}

	/** @param {string} source @param {string} title @param {boolean} [draft] */
	card(source, title, draft = false) {
		const element = /** @type {any} */ (el("figure", "mockup-card"));
		element.setAttribute("aria-label", `Mockup${title ? `: ${title}` : ""}`);
		const header = el("figcaption", "mockup-header");
		const name = el(
			"span",
			"mockup-title",
			draft ? `${title || "Mockup"} · drawing…` : title || "Mockup",
		);
		const actions = el("div", "mockup-actions");
		actions.hidden = draft;
		const copy = el("button", "t-btn t-ghost");
		copy.setAttribute("type", "button");
		const copyLabel = el("span", undefined, "Copy source");
		copy.append(icon("copy", { size: "sm" }), copyLabel);
		const save = el("button", "t-btn t-ghost");
		save.setAttribute("type", "button");
		save.append(icon("canvas", { size: "sm" }), "Save as file");
		actions.append(copy, save);
		header.append(name, actions);
		const body = el("div", "mockup-body");
		/** @type {any} */
		let frame;
		const show = (/** @type {string} */ html) => {
			const token = `m${Math.random().toString(36).slice(2)}`;
			const next = /** @type {any} */ (el("iframe", "mockup-frame"));
			next.title = title ? `Mockup: ${title}` : "Mockup";
			next.setAttribute("sandbox", "allow-scripts");
			next.referrerPolicy = "no-referrer";
			next.dataset.token = token;
			next.style.height = `${frame?.style.height ? Number.parseInt(frame.style.height, 10) : this.blob ? 160 : FIXED_HEIGHT}px`;
			const documentText = mockupDocument(html, {
				theme: this.theme(),
				token,
				draft,
			});
			const previous = frame;
			frame = next;
			if (previous) next.classList.add("mockup-frame-loading");
			let url = "";
			if (this.blob) {
				url = URL.createObjectURL(
					new Blob([documentText], { type: "text/html" }),
				);
				next.src = url;
			} else next.srcdoc = documentText;
			next.addEventListener(
				"load",
				() => {
					if (url) URL.revokeObjectURL(url);
					next.classList.remove("mockup-frame-loading");
					previous?.remove();
				},
				{ once: true },
			);
			body.append(next);
		};
		element.mockup = { show };
		if (source) show(source);
		copy.addEventListener("click", async () => {
			await this.view.copy(source, false);
			copyLabel.textContent = "Copied";
			this.view.announce("Mockup source copied");
			setTimeout(() => {
				copyLabel.textContent = "Copy source";
			}, 1500);
		});
		save.addEventListener("click", () =>
			this.view.download(
				mockupFileName(title, source),
				source,
				/\.svg$/.test(mockupFileName(title, source))
					? "image/svg+xml"
					: "text/html",
			),
		);
		element.append(header, body);
		return element;
	}

	/** A canvas or artifact the run made. @param {any} event */
	artifact(event) {
		const turn = this.t.turnFor();
		const card = el("article", "artifact-card canvas-made-card");
		const text = el("div", "artifact-card-text");
		const kind = event.type === "canvas" ? "Canvas" : "Artifact";
		const name = String(event.title || event.path || event.name || kind);
		text.append(
			el("strong", undefined, name),
			el("span", "artifact-card-detail", kind),
		);
		card.append(icon("canvas", { size: "sm" }), text);
		const url = typeof event.url === "string" ? event.url : "";
		if (/^https:\/\//.test(url))
			card.append(
				btn(
					"Open",
					() => void this.view.context.request("app.openLink", { url }),
				),
			);
		turn.footer.append(card);
		this.t.touch(turn);
	}
}
