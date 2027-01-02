// One chat, everything inside it: the conversation with each run's work log,
// what waits on the person (approvals, questions, plans), sub-agents,
// mockups, the composer and the thread bar with its ⋯ menu. HitchQuill
// Code's chat, rebuilt for the app on its markup and stylesheet. Workspace
// mounts it beside the chat list; `onChange` tells the list to refresh.

import {
	formatDuration,
	formatRelativeTime,
	INIT_PROMPT,
	REVIEW_PROMPT,
	renderMarkdown,
	transcriptMatches,
} from "@media/chat-ui.mjs";
import { icon } from "@media/icons.mjs";
import { inBrowserTab, policyFor } from "../../../here.js";
import { pageHosts } from "../../../host.js";
import { moveChat } from "../../../hosts.js";
import { shown } from "../../../shown.js";
import { Approvals } from "./approvals.js";
import { Composer } from "./composer.js";
import { canResume, endedOutcome } from "./ended.js";
import { FollowUps } from "./followups.js";
import { chatMarkup } from "./markup.js";
import { Mockups } from "./mockups.js";
import { Plans } from "./plans.js";
import {
	keepSnapshot,
	sameHistory,
	snapshotKey,
	snapshotOf,
} from "./snapshots.js";
import { activitySentence } from "./steps.js";
import { chatStyles } from "./styles.js";
import { Tasks } from "./tasks.js";
import { btn, el, Transcript } from "./transcript.js";

/** @typedef {import("../../../context.js").ScreenContext} ScreenContext */

const MAC = /Mac/.test(navigator.platform);
/** Events kept per run, so a chat opened again redraws a run it missed. */
const MAX_BUFFERED_EVENTS = 4000;
/** Events that still count after their run ended. */
const AFTER_END = new Set([
	"approval",
	"plan_decision",
	"clarification_answer",
	"task",
	"side_answer",
	"context_usage",
]);

/** @param {unknown} error */
const messageOf = (error) =>
	String(/** @type {any} */ (error)?.message ?? error);

export class ChatView {
	/**
	 * @param {HTMLElement} root The chat's column.
	 * @param {ScreenContext} context
	 * @param {{ onChange: () => void }} hooks
	 */
	constructor(root, context, hooks) {
		this.context = context;
		this.hooks = hooks;
		this.host = root;
		this.mac = MAC;
		this.business = false;
		this.grantMinutes = 30;
		/** @type {string | undefined} */
		this.folder = undefined;
		/** @type {string | undefined} */
		this.sessionId = undefined;
		/** @type {string | undefined} */
		this.activeRunId = undefined;
		this.running = false;
		/** @type {number | undefined} */
		this.runStartedAt = undefined;
		/** @type {"done" | "failed" | "stopped" | undefined} */
		this.lastOutcome = undefined;
		/** @type {any} */
		this.older = undefined;
		/** Events of every run seen, by run, so switching back redraws it. */
		this.buffers = new Map();
		/** The run each chat has going. */
		this.active = new Map();
		/** Runs this view has seen end. */
		this.finished = new Set();
		this.drafts = new Map();
		this.generation = 0;
		this.searchIndex = 0;
		root.classList.add("hq-chat-host");
		root.setAttribute("aria-label", "Chat");
		this.root = root.shadowRoot ?? root.attachShadow({ mode: "open" });
		this.root.adoptedStyleSheets = [chatStyles()];
		this.title = /** @type {HTMLElement} */ (el("h1", undefined, "New chat"));
		this.title.id = "thread-title";
		this.build();
		const offRun = context.on("run", (message) => this.onRun(message));
		// A turn taken in another place was brought in: show it.
		const offSynced = context.on("chat.synced", (message) => {
			if (
				message?.sessionId === this.sessionId &&
				!this.running &&
				!this.opening
			)
				void this.openChat({ sessionId: this.sessionId, folder: this.folder });
		});
		this.off = () => {
			offRun();
			offSynced();
		};
		this.timer = setInterval(() => {
			if (shown(this.host)) this.tick();
		}, 1000);
		this.ready = this.loadSettings();
	}

	/** Draws the markup for the edition and wires its parts. */
	build() {
		this.host.dataset.edition = this.business ? "business" : "developer";
		this.tasks?.dispose();
		this.mockups?.dispose();
		this.root.innerHTML = chatMarkup({ business: this.business, mac: MAC });
		this.$("thread-title").replaceWith(this.title);
		this.transcript = new Transcript(this);
		this.transcript.reset();
		this.approvals = new Approvals(this);
		this.plans = new Plans(this);
		this.tasks = new Tasks(this);
		this.mockups = new Mockups(this);
		this.followUps = new FollowUps(this);
		/** A copy from a computer that is off: read, not written. */
		this.readOnly = false;
		this.composer = new Composer(this);
		this.defaultPermission = this.business ? "acceptEdits" : "review";
		this.composer.setPermission(this.defaultPermission);
		this.composer.setModel("auto");
		this.lightbox = this.makeLightbox();
		this.wire();
		this.composer.refresh();
	}

	async loadSettings() {
		try {
			const settings = await this.context.request("chat.settings", {});
			this.grantMinutes = Number(settings.grantMinutes) || 30;
			this.defaults =
				settings.defaults && typeof settings.defaults === "object"
					? settings.defaults
					: {};
			if (!this.sessionId) this.composer.applyPreferences({});
			const business = settings.edition === "business";
			if (business !== this.business) {
				this.business = business;
				this.build();
			}
		} catch {
			// The defaults stand.
		}
		void this.loadSkills();
	}

	async loadSkills() {
		try {
			const result = await this.context.request("chat.skills", {
				folder: this.folder,
			});
			this.composer.skills = Array.isArray(result?.skills) ? result.skills : [];
		} catch {
			this.composer.skills = [];
		}
	}

	dispose() {
		this.off();
		clearInterval(this.timer);
		this.tasks.dispose();
		this.mockups.dispose();
	}

	/** @param {string} id */
	$(id) {
		return /** @type {HTMLElement} */ (this.root.getElementById(id));
	}

	/** The current chat, for Workspace. */
	get current() {
		return { sessionId: this.sessionId, folder: this.folder };
	}

	/**
	 * A request about this chat.
	 * @param {string} kind @param {Record<string, unknown>} [fields] @param {boolean} [withSession]
	 * @returns {Promise<any>}
	 */
	call(kind, fields = {}, withSession = true) {
		return this.context.request(kind, {
			folder: this.folder,
			...(withSession ? { sessionId: this.sessionId } : {}),
			...fields,
		});
	}

	// ---------- wiring ----------

	wire() {
		const messages = this.$("messages");
		// Links in replies: web links open in the browser, files and canvases
		// in their own app (chat-ui.mjs marks each kind with a data attribute).
		messages.addEventListener("click", (event) => {
			const target = /** @type {HTMLElement} */ (event.target);
			const link = /** @type {HTMLElement | null} */ (
				target.closest?.(
					"a[data-external-link], a[data-open-canvas], a[data-open-file]",
				)
			);
			if (!link) return;
			event.preventDefault();
			event.stopPropagation();
			const url = link.dataset.externalLink;
			const request = url
				? /^https:\/\//.test(url)
					? this.context.request("app.openLink", { url })
					: Promise.reject(new Error("Only https links open"))
				: this.call("review.openLinked", {
						path: link.dataset.openCanvas ?? link.dataset.openFile ?? "",
					});
			void request.catch((error) =>
				this.context.toast(String(error?.message ?? error)),
			);
		});
		const jump = this.$("jump-to-latest");
		messages.addEventListener("scroll", () => {
			const near = this.transcript.nearBottom();
			this.transcript.stick = near;
			jump.hidden = near;
			if (messages.scrollTop < 40 && this.older) void this.loadOlder();
		});
		jump.addEventListener("click", () => this.transcript.scrollToLatest(true));
		for (const starter of this.root.querySelectorAll(".starter"))
			starter.addEventListener("click", () =>
				this.composer.fill(
					/** @type {HTMLElement} */ (starter).dataset.prompt || "",
				),
			);
		this.$("thread-actions").addEventListener(
			"click",
			() => void this.threadMenu(),
		);
		this.title.ondblclick = () => void this.rename();
		const query = /** @type {HTMLInputElement} */ (this.$("thread-query"));
		query.addEventListener("input", () => {
			this.searchIndex = 0;
			this.search(query.value);
		});
		query.addEventListener("keydown", (event) => {
			if (event.key === "Escape") this.closeSearch();
			else if (event.key === "Enter")
				this.search(query.value, event.shiftKey ? -1 : 1);
		});
		this.$("thread-search-close").addEventListener("click", () =>
			this.closeSearch(),
		);
		this.root.addEventListener("keydown", (event) => {
			const key = /** @type {KeyboardEvent} */ (event);
			if ((key.metaKey || key.ctrlKey) && key.key.toLowerCase() === "f") {
				key.preventDefault();
				this.openSearch();
			}
		});
	}

	makeLightbox() {
		const box = this.$("image-lightbox");
		const img = /** @type {HTMLImageElement} */ (this.$("image-lightbox-img"));
		const name = this.$("image-lightbox-name");
		const close = () => {
			box.hidden = true;
			img.removeAttribute("src");
		};
		this.$("image-lightbox-close").addEventListener("click", close);
		this.$("image-lightbox-backdrop").addEventListener("click", close);
		box.addEventListener("keydown", (event) => {
			if (event.key === "Escape") close();
		});
		this.$("image-lightbox-copy").addEventListener("click", async () => {
			try {
				const png = await toPng(img);
				await navigator.clipboard.write([
					new ClipboardItem({ "image/png": png }),
				]);
				this.toast("Image copied");
			} catch {
				this.toast("Couldn't copy the image");
			}
		});
		this.$("image-lightbox-save").addEventListener("click", async () => {
			const blob = await (await fetch(img.src)).blob();
			this.download(name.textContent || "image", blob, blob.type);
		});
		return {
			/** @param {string} src @param {string} alt */
			open: (src, alt) => {
				img.src = src;
				img.alt = alt;
				name.textContent = alt;
				box.hidden = false;
				this.$("image-lightbox-close").focus();
			},
		};
	}

	// ---------- opening ----------

	/** A new, empty chat in a folder. @param {{ folder?: string }} [options] */
	async newChat({ folder } = {}) {
		await this.ready;
		this.saveDraft(this.composer.prompt.value);
		this.generation += 1;
		this.folder = folder;
		this.sessionId = undefined;
		this.reset();
		this.setReadOnly(undefined);
		this.title.textContent = "New chat";
		this.$("thread-meta").textContent = "";
		this.setFolder(folder);
		this.composer.applyPreferences({});
		this.composer.prompt.value = this.drafts.get("") || "";
		this.composer.grow();
		this.composer.refresh();
		this.composer.focus();
		void this.loadSkills();
	}

	/** An existing chat. @param {{ sessionId: string, folder?: string }} target */
	async open(target) {
		const opening = this.openChat(target);
		this.opening = opening;
		try {
			await opening;
		} finally {
			if (this.opening === opening) this.opening = undefined;
		}
	}

	/** A chat opened before draws at once from what it was last time, and the
	 * fresh answer follows; a run going, approvals and the cost come only from
	 * the fresh answer. @param {{ sessionId: string, folder?: string }} target */
	async openChat({ sessionId, folder }) {
		await this.ready;
		if (this.sessionId) this.saveDraft(this.composer.prompt.value);
		const generation = ++this.generation;
		const draft = this.drafts.get(sessionId) || "";
		this.folder = folder;
		this.sessionId = sessionId;
		this.reset();
		this.setReadOnly(undefined);
		this.setFolder(folder);
		const key = snapshotKey(folder, sessionId);
		const snapshot = snapshotOf(key);
		if (snapshot) this.drawSnapshot(snapshot, draft);
		else this.setStatus("Loading…");
		/** @type {any} */
		let chat;
		try {
			chat = await this.call("chat.open");
		} catch (error) {
			if (generation !== this.generation) return;
			if (snapshot) this.setStatus("Ready");
			this.setBanner(`Couldn't open this chat: ${messageOf(error)}`, "error");
			return;
		}
		if (generation !== this.generation) return;
		keepSnapshot(key, chat);
		if (!chat) {
			if (snapshot) this.reset();
			this.setBanner("This chat no longer exists.", "warning");
			return;
		}
		// What was typed while the fresh answer came stays.
		const typed = snapshot ? this.composer.prompt.value : draft;
		const redraw = !sameHistory(snapshot, chat);
		if (snapshot && redraw) {
			this.reset();
			this.setFolder(folder);
		}
		this.setReadOnly(chat);
		this.title.textContent = chat.title || "New chat";
		this.$("thread-meta").textContent = chat.updatedAt
			? formatRelativeTime(Date.parse(chat.updatedAt))
			: "";
		this.composer.applyPreferences({
			permissionMode: chat.preferences?.permissionMode,
			model: chat.preferences?.model,
			effort: chat.preferences?.effort,
		});
		const active = chat.activeRunId;
		const buffered = active ? this.buffers.get(active) : undefined;
		// A run still going is drawn from its events: those kept here, or the
		// whole stream again from the daemon.
		const fromEvents = Boolean(active && (buffered?.length || !chat.streaming));
		if (redraw) {
			this.transcript.replay(
				this.historyItems(chat, fromEvents ? active : undefined),
			);
			this.older = chat.hasOlder ? { cursor: undefined } : undefined;
			if (this.older) this.transcript.olderButton(() => void this.loadOlder());
		}
		const last = chat.runs?.at(-1);
		this.lastOutcome =
			last?.status === "completed"
				? "done"
				: last?.status === "failed"
					? "failed"
					: endedOutcome(last)
						? "stopped"
						: undefined;
		this.followUps.setQueue(chat.queue);
		if (active) {
			this.activeRunId = active;
			this.running = true;
			this.runStartedAt =
				Date.parse(
					chat.runs?.find((/** @type {any} */ run) => run.id === active)
						?.startedAt || "",
				) || Date.now();
			this.active.set(sessionId, active);
			this.transcript.turnFor(active);
			this.transcript.ensureIndicator(active);
			this.setActivity("Working…");
			if (buffered?.length)
				for (const event of [...buffered]) this.handle(event, active, true);
			else if (!chat.streaming) {
				this.buffers.set(active, []);
				await this.call("chat.follow", { runId: active }).catch(
					() => undefined,
				);
			}
		}
		// What waits on the person that no stream brings again.
		if (!fromEvents)
			for (const item of chat.pending ?? [])
				if (item?.event) this.handle(item.event, item.runId, true);
		for (const item of chat.approvals ?? [])
			if (
				item?.requestId &&
				!this.transcript.approvalCards.has(item.requestId) &&
				!this.transcript.diffCards.has(item.requestId)
			)
				this.approvals.approval(
					{ type: "approval_request", ...item, ...(item.event ?? {}) },
					item.runId,
				);
		this.setStatus("Ready");
		this.composer.prompt.value = typed;
		this.composer.grow();
		this.composer.refresh();
		this.updateThreadState();
		if (redraw) this.transcript.scrollToLatest(true);
		void this.refreshUsage();
	}

	/** The conversation as it was last time, while the fresh answer is read:
	 * its messages only, so nothing that waits on the person shows from it.
	 * @param {any} chat @param {string} draft */
	drawSnapshot(chat, draft) {
		this.title.textContent = chat.title || "New chat";
		this.$("thread-meta").textContent = chat.updatedAt
			? formatRelativeTime(Date.parse(chat.updatedAt))
			: "";
		this.transcript.replay(this.historyItems(chat, chat.activeRunId));
		this.older = chat.hasOlder ? { cursor: undefined } : undefined;
		if (this.older) this.transcript.olderButton(() => void this.loadOlder());
		this.composer.prompt.value = draft;
		this.composer.grow();
		this.setStatus("Updating…");
		this.transcript.scrollToLatest(true);
	}

	/**
	 * Messages, sub-agents and compactions in the order they happened.
	 * @param {any} chat @param {string} [skipRun] the run redrawn from its events
	 */
	historyItems(chat, skipRun) {
		const at = (/** @type {any} */ item) =>
			Date.parse(item.createdAt || "") || 0;
		const items = (chat.messages ?? []).filter(
			(/** @type {any} */ message) =>
				!skipRun || message.runId !== skipRun || message.role === "user",
		);
		const extra = [
			...(chat.tasks ?? []).map((/** @type {any} */ task) => ({
				kind: "task",
				...task,
			})),
			...(chat.compactions ?? []).map((/** @type {any} */ item) => ({
				kind: "compaction",
				...item,
			})),
		].sort((a, b) => at(a) - at(b));
		// How a turn that did not finish ended, after the last of its messages
		// (a turn on an earlier page is left out).
		for (const run of chat.runs ?? []) {
			const outcome = endedOutcome(run);
			if (run.id === skipRun || !outcome) continue;
			const index = items.findLastIndex(
				(/** @type {any} */ message) => message.runId === run.id,
			);
			if (index === -1) continue;
			items.splice(index + 1, 0, {
				kind: "ended",
				runId: run.id,
				outcome,
				error: run.error,
				createdAt: run.completedAt ?? items[index].createdAt,
				actions: !chat.readOnly && canResume(run),
			});
		}
		for (const item of extra) {
			const index = items.findIndex(
				(/** @type {any} */ message) => at(message) > at(item),
			);
			if (index === -1) items.push(item);
			else items.splice(index, 0, item);
		}
		return items;
	}

	async loadOlder() {
		if (!this.older || this.older.loading) return;
		this.older.loading = true;
		try {
			const page = await this.call(
				"chat.older",
				this.older.cursor ? { cursor: this.older.cursor } : {},
			);
			this.transcript.prependOlder(page?.messages ?? []);
			if (page?.nextCursor) this.older = { cursor: page.nextCursor };
			else {
				this.older = undefined;
				this.transcript.olderMarker?.remove();
				this.transcript.olderMarker = undefined;
			}
		} catch (error) {
			if (this.older) this.older.loading = false;
			this.setBanner(
				`Couldn't load earlier messages: ${messageOf(error)}`,
				"error",
			);
		}
	}

	reset() {
		this.transcript.reset();
		this.transcript.messages.replaceChildren(this.transcript.empty);
		this.transcript.empty.hidden = false;
		this.plans.reset();
		this.tasks.reset();
		this.mockups.dropDrafts();
		this.followUps.reset();
		this.composer.clear();
		this.composer.setNextPrompt("");
		this.composer.ring.hidden = true;
		this.composer.usage = undefined;
		this.composer.setPopover(false);
		this.activeRunId = undefined;
		this.running = false;
		this.runStartedAt = undefined;
		this.lastOutcome = undefined;
		this.older = undefined;
		this.setBanner("");
		this.hideActionBanner();
		this.closeSearch();
		this.updateThreadState();
		this.composer.refresh();
	}

	/** @param {string | undefined} folder */
	setFolder(folder) {
		const name = folder
			? folder.split(/[\\/]/).filter(Boolean).pop() || folder
			: "Workspace";
		this.composer.setFolderName(name);
		this.composer.limitPermissions(
			policyFor({
				...(folder ? { folder } : {}),
				...(this.sessionId ? { sessionId: this.sessionId } : {}),
			}) === "computer",
		);
		const crumb = this.$("thread-folder");
		crumb.textContent = folder ? name : "";
		crumb.hidden = !folder;
		this.$("thread-folder-sep").hidden = !folder;
	}

	/** @param {string} text */
	saveDraft(text) {
		this.drafts.set(this.sessionId || "", text);
	}

	// ---------- sending ----------

	/**
	 * @param {string} text
	 * @param {{ images?: any[], files?: any[], plan?: boolean, delivery?: string }} [options]
	 */
	async sendText(text, options = {}) {
		const { images = [], files = [], plan = false, delivery } = options;
		// Drawn from the last visit: whether a run is going is known once the
		// fresh answer is in.
		if (this.opening) await this.opening;
		const fresh = !this.sessionId;
		if (!this.sessionId) {
			try {
				const session = await this.context.request("chat.create", {
					folder: this.folder,
				});
				this.sessionId = session.id;
				this.title.textContent = session.title || "New chat";
				this.hooks.onChange();
				const id = session.id;
				void this.call("chat.autoTitle", { prompt: text || "Attached files" })
					.then((result) => {
						if (result?.title && this.sessionId === id)
							this.title.textContent = result.title;
						this.hooks.onChange();
					})
					.catch(() => undefined);
			} catch (error) {
				this.setBanner(`Couldn't start the chat: ${messageOf(error)}`, "error");
				return false;
			}
		}
		const sessionId = this.sessionId;
		const clientMessageId = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const during = this.running;
		if (during) {
			this.followUps.pending.set(clientMessageId, {
				text,
				images,
				delivery: delivery ?? "auto",
			});
			this.followUps.renderQueue();
		} else {
			this.transcript.dismissErrorActions();
			this.transcript.addMessage(text, "user", {
				id: clientMessageId,
				images,
				files: files.map((file) => file.name),
			});
		}
		this.setStatus(during ? "Sending…" : "Working…");
		try {
			const result = await this.call("chat.send", {
				prompt: text,
				clientMessageId,
				images,
				files,
				plan,
				...this.composer.values(),
				...(delivery ? { delivery } : {}),
			});
			if (result.route === "subagent" || result.route === "side_question")
				this.followUps.routed({
					messageId: clientMessageId,
					route: result.route,
					reason: result.routeReason,
					subagentId: result.subagentId,
					taskTitle: result.taskTitle,
					prompt: text,
					runId: this.activeRunId,
				});
			else if (!during && result.runId && !result.queued)
				this.startRun(result.runId);
			else void this.refreshQueue();
			this.hooks.onChange();
			return true;
		} catch (error) {
			this.followUps.pending.delete(clientMessageId);
			this.followUps.renderQueue();
			if (!during)
				this.transcript.messages
					.querySelector(`.message.user[data-message-id="${clientMessageId}"]`)
					?.remove();
			this.setBanner(`Couldn't send: ${messageOf(error)}`, "error");
			this.setStatus("Ready");
			if (fresh && sessionId) await this.dropEmpty(sessionId);
			return false;
		}
	}

	/** A chat made for a first message that could not be sent is taken away
	 * again, so the list keeps no empty chat; the words stay in the box. One
	 * that did take the message (the answer was lost) is kept.
	 * @param {string} sessionId */
	async dropEmpty(sessionId) {
		if (this.sessionId !== sessionId || this.running) return;
		try {
			const chat = await this.call("chat.open");
			if (chat?.messages?.length || chat?.runs?.length || chat?.pending?.length)
				return;
			// The host has the last word: the message may still be on its way in.
			if (chat) {
				const result = await this.call("chat.delete", { ifEmpty: true });
				if (!result?.deleted) return;
			}
		} catch {
			return;
		}
		if (this.sessionId !== sessionId) return;
		this.sessionId = undefined;
		this.title.textContent = "New chat";
		this.transcript.empty.hidden = false;
		this.updateThreadState();
		this.hooks.onChange();
	}

	/** @param {string} runId */
	startRun(runId) {
		if (this.finished.has(runId)) return;
		if (this.activeRunId === runId && this.running) return;
		this.activeRunId = runId;
		this.running = true;
		this.runStartedAt = Date.now();
		this.lastOutcome = undefined;
		if (this.sessionId) this.active.set(this.sessionId, runId);
		this.transcript.turnFor(runId);
		this.transcript.ensureIndicator(runId);
		this.setActivity("Thinking…");
		this.composer.setNextPrompt("");
		this.composer.refresh();
		this.updateThreadState();
	}

	async refreshQueue() {
		if (!this.sessionId) return;
		try {
			const result = await this.call("chat.queue");
			this.followUps.setQueue(
				Array.isArray(result) ? result : (result?.items ?? []),
			);
		} catch {
			// The queue shows what it had.
		}
	}

	async stop() {
		if (!this.activeRunId) return;
		const cancel = this.composer.cancel;
		const force = cancel.dataset.stopping === "true";
		cancel.dataset.stopping = "true";
		cancel.title = "Stopping… press again to force";
		this.setActivity("Stopping…", "waiting");
		try {
			await this.call("chat.stop", {
				runId: this.activeRunId,
				...(force ? { force: true } : {}),
			});
		} catch (error) {
			this.setBanner(`Couldn't stop: ${messageOf(error)}`, "error");
		}
	}

	async endWait() {
		await this.call("chat.endWait").catch((error) =>
			this.setBanner(messageOf(error), "error"),
		);
	}

	/** Resume or retry a stopped turn. @param {HTMLElement} element @param {"resume" | "retry"} intent */
	async resume(element, intent) {
		element.querySelector(".error-actions")?.remove();
		try {
			const result = await this.call("chat.resume", {
				intent,
				permissionMode: this.composer.permission.value,
			});
			this.transcript.addMessage(
				intent === "retry"
					? "Retrying, keeping what was already done."
					: "Resuming from where it stopped.",
				"resume",
				{ actions: false },
			);
			if (result?.runId) this.startRun(result.runId);
		} catch (error) {
			this.setBanner(messageOf(error), "error");
		}
	}

	/** After a failure: keep what was done, or start the turn over. @param {HTMLElement} element */
	async retryChoices(element) {
		const picked = await this.context.menu({
			title: "Retry",
			items: [
				{
					label: "Retry with what was done",
					description: "Keeps the steps it already took",
					icon: "refresh",
				},
				{
					label: "Start this turn over",
					description: "Sends your last message again from the start",
					icon: "discard",
				},
			],
		});
		if (picked === 0) void this.resume(element, "retry");
		else if (picked === 1) void this.retryTurn(element);
	}

	/** Asks again: rewinds to the prompt before this answer and sends it. @param {HTMLElement} element */
	async retryTurn(element) {
		let node = /** @type {Element | null} */ (
			element.closest(".turn") || element
		);
		while (node && !node.classList.contains("user"))
			node = node.previousElementSibling;
		const prompt = node?.querySelector(":scope > div")?.textContent ?? "";
		const messageId = /** @type {HTMLElement | null} */ (node)?.dataset
			.messageId;
		if (!prompt) return;
		if (messageId && !messageId.startsWith("m-"))
			await this.rewind(messageId, false, prompt);
		else void this.sendText(prompt);
	}

	/**
	 * Back to before a message, then send new words.
	 * @param {string} messageId @param {boolean} restoreCode @param {string} text
	 */
	async rewind(messageId, restoreCode, text) {
		if (this.running) {
			this.setBanner(
				"Stop the current run before editing an earlier message.",
				"warning",
			);
			return;
		}
		try {
			await this.call("chat.rewind", { toMessageId: messageId, restoreCode });
			const element = this.transcript.messages.querySelector(
				`.message.user[data-message-id="${CSS.escape(messageId)}"]`,
			);
			if (element) {
				while (element.nextElementSibling) element.nextElementSibling.remove();
				element.remove();
			}
			await this.sendText(text);
		} catch (error) {
			this.setBanner(`Couldn't rewind: ${messageOf(error)}`, "error");
		}
	}

	/** Runs a slash command. @param {string} command */
	async command(command) {
		if (command === "/new" || command === "/clear")
			return void (await this.newChat({ folder: this.folder }));
		if (command === "/compact") {
			if (!this.sessionId) return;
			this.setStatus("Compacting earlier turns…");
			try {
				const result = await this.call("chat.compact");
				this.transcript.compaction({
					afterTokens: result?.estimatedTokens ?? result?.afterTokens,
				});
				this.toast("Earlier turns compacted");
				void this.refreshUsage();
			} catch (error) {
				this.setBanner(messageOf(error), "error");
			}
			this.setStatus(this.running ? "Working…" : "Ready");
			return;
		}
		if (command === "/review") return void (await this.sendText(REVIEW_PROMPT));
		if (command === "/init")
			return void (await this.sendText(INIT_PROMPT, {
				delivery: this.running ? "after_run" : undefined,
			}));
		if (command === "/todo") return this.plans.show();
		if (command === "/export") return void (await this.exportChat());
		if (command === "/fork") return void (await this.fork({}));
		if (command === "/cancel") return void (await this.stop());
		if (command === "/undo") return this.undo();
		if (command === "/rewind") return void (await this.rewindPicker());
	}

	/** /undo: restore the files from the latest checkpoint. */
	undo() {
		const checkpoint = [...this.transcript.diffCards.values()]
			.reverse()
			.find((card) => card.checkpointId);
		if (!checkpoint) {
			this.setBanner("No file changes to undo yet.", "info");
			return;
		}
		void this.call(
			"chat.restore",
			{ checkpointId: checkpoint.checkpointId },
			false,
		)
			.then(() => this.toast("The last turn's file changes were undone"))
			.catch((error) => this.setBanner(messageOf(error), "error"));
	}

	/** /rewind: pick a message to go back to, then edit it. */
	async rewindPicker() {
		const users = /** @type {HTMLElement[]} */ ([
			...this.transcript.messages.querySelectorAll(
				".message.user[data-message-id]",
			),
		]).filter((node) => node.dataset.messageId);
		if (!users.length) {
			this.setBanner("Nothing to rewind to yet.", "info");
			return;
		}
		const recent = users.slice(-20).reverse();
		const picked = await this.context.menu({
			title: "Rewind to before…",
			items: recent.map((node) => ({
				label: (node.querySelector(":scope > div")?.textContent ?? "").slice(
					0,
					80,
				),
				description: node.querySelector(".message-time")?.textContent ?? "",
			})),
		});
		if (typeof picked !== "number") return;
		const node = recent[picked];
		node.scrollIntoView({ block: "center" });
		this.transcript.beginEdit(node, node.dataset.messageId);
	}

	/** @param {string} mode */
	async setPermission(mode) {
		if (!this.sessionId) return;
		await this.call("chat.permission", { permissionMode: mode }).catch(
			(error) => this.setBanner(messageOf(error), "error"),
		);
	}

	async savePreferences() {
		if (!this.sessionId) return;
		await this.call("chat.preferences", this.composer.values()).catch(
			() => undefined,
		);
	}

	async refreshUsage() {
		if (!this.sessionId) return;
		try {
			this.composer.setUsage(
				await this.call("chat.usage", { model: this.composer.model }),
			);
		} catch {
			// The ring stays as it was.
		}
	}

	async revealFolder() {
		// From a browser tab nothing opens on the computer: the folder's path
		// goes on this tab's clipboard instead.
		if (inBrowserTab()) {
			if (!this.folder) return;
			await navigator.clipboard.writeText(this.folder).then(
				() => this.context.toast("Copied the folder's path"),
				() => this.context.toast(this.folder),
			);
			return;
		}
		await this.context
			.request("chat.revealFolder", { folder: this.folder })
			.catch((error) => this.setBanner(messageOf(error), "error"));
	}

	// ---------- run events ----------

	/** @param {any} message */
	onRun(message) {
		if (!message?.runId) return;
		const runId = message.runId;
		if (message.end) {
			if (
				message.error &&
				message.sessionId === this.sessionId &&
				!this.finished.has(runId)
			)
				this.handle({ type: "error", message: message.error }, runId);
			return;
		}
		const event = message.event;
		if (!event) return;
		if (!message.late && !message.child) {
			const buffer = this.buffers.get(runId) ?? [];
			buffer.push(event);
			if (buffer.length > MAX_BUFFERED_EVENTS) buffer.shift();
			this.buffers.set(runId, buffer);
		}
		if (event.type === "run_started" && message.sessionId)
			this.active.set(message.sessionId, runId);
		if (
			(event.type === "done" || event.type === "error") &&
			message.sessionId
		) {
			this.active.delete(message.sessionId);
			this.buffers.delete(runId);
			if (message.sessionId !== this.sessionId) this.hooks.onChange();
		}
		if (message.sessionId !== this.sessionId) {
			if (message.child && event.type === "approval_request")
				this.toast("A sub-chat needs your approval");
			return;
		}
		this.handle(event, runId);
	}

	/**
	 * One event of a run in this chat.
	 * @param {any} event @param {string} runId @param {boolean} [replaying]
	 */
	handle(event, runId, replaying = false) {
		const t = this.transcript;
		if (this.finished.has(runId) && !AFTER_END.has(event.type)) return;
		t.eventRunId = runId;
		switch (event.type) {
			case "run_started":
				t.dismissErrorActions();
				this.startRun(runId);
				this.setStatus(
					event.queued ? "Starting queued follow-up…" : "Working…",
				);
				break;
			case "message_queued":
				this.setStatus(`Queued · position ${event.position ?? 1}`);
				void this.refreshQueue();
				break;
			case "message_started": {
				t.finishReasoning();
				t.finishStream();
				const queued =
					this.followUps.pending.get(event.messageId) ??
					this.followUps.queue.find((item) => item.id === event.messageId);
				if (
					queued &&
					!t.messages.querySelector(
						`[data-message-id="${CSS.escape(event.messageId || "")}"]`,
					)
				)
					t.addMessage(queued.text ?? queued.prompt ?? "", "user", {
						id: event.messageId,
						images: queued.images,
					});
				this.followUps.pending.delete(event.messageId);
				this.followUps.startedOwnTurn(event.messageId);
				this.followUps.setQueue(
					this.followUps.queue.filter((item) => item.id !== event.messageId),
				);
				this.running = false;
				this.startRun(runId);
				break;
			}
			case "message_removed":
			case "queue_reordered":
				void this.refreshQueue();
				break;
			case "task_report":
				if (
					!t.messages.querySelector(
						`[data-message-id="${CSS.escape(event.messageId || "")}"]`,
					)
				)
					t.addMessage(event.text, "task-report", {
						id: event.messageId,
						label: "Sub-agent result",
						actions: false,
					});
				break;
			case "text":
				t.text(event.text || "");
				break;
			case "reasoning":
				t.reason(event.text || "");
				break;
			case "mockup_draft":
				this.mockups.draftPiece(event);
				this.setActivity(`Drawing ${event.title || "a mockup"}`);
				break;
			case "tool_request":
				t.finishReasoning();
				t.finishStream();
				t.requestTool(event);
				this.setActivity(
					event.request?.tool === "askUser"
						? "Waiting for your answer…"
						: activitySentence(event.request || {}, this.business),
					"running",
					event.request?.tool === "waitFor",
				);
				break;
			case "tool_result":
				t.updateTool(event);
				if (!this.attentionCount()) this.setActivity("Thinking…");
				break;
			case "tool_output":
				t.toolOutput(event);
				break;
			case "approval_request":
				this.approvals.approval(event, runId);
				if (!replaying) this.context.setAttention?.(this.attentionCount());
				break;
			case "approval":
				this.approvals.result(event);
				this.context.setAttention?.(this.attentionCount());
				break;
			case "clarification_request":
				this.approvals.clarification(event, runId);
				break;
			case "clarification_answer":
				this.approvals.answered(event);
				break;
			case "edit_preview":
				this.approvals.diffCard(event, runId);
				break;
			case "checkpoint":
				this.approvals.checkpoint(event.checkpoint ?? event);
				break;
			case "plan":
				this.plans.receive(event, runId);
				break;
			case "plan_proposal":
				this.plans.proposal(event, runId);
				break;
			case "plan_decision":
				this.plans.decided(event);
				break;
			case "cloud_task_proposal":
			case "scheduled_task_proposal": {
				t.finishStream();
				const record = t.card(
					event.type === "cloud_task_proposal"
						? "Suggested a cloud task"
						: "Suggested a scheduled task",
					String(event.objective || event.prompt || event.task?.prompt || ""),
					"tool-card",
				);
				record.meta.textContent =
					event.type === "cloud_task_proposal"
						? "Start it from Review → Cloud"
						: "Set it up in Scheduled";
				break;
			}
			case "task":
				t.finishReasoning();
				if (!t.taskCards.has(event.event?.taskId)) t.finishStream();
				this.tasks.update(event.event || {});
				if (event.event?.type === "completed" || event.event?.type === "failed")
					this.setActivity("Thinking…");
				else if (event.event?.title) this.setActivity(event.event.title);
				break;
			case "followup_routed":
				this.followUps.routed({ ...event, runId });
				break;
			case "side_answer":
				this.followUps.sideAnswer(event);
				break;
			case "steering_delivered":
				t.finishReasoning();
				t.finishStream();
				this.followUps.delivered(event, runId);
				break;
			case "artifact":
			case "canvas":
				t.finishStream();
				this.mockups.artifact(event);
				break;
			case "evidence": {
				t.finishStream();
				const record = t.card(
					`Evidence · ${event.criterion}`,
					event.artifact || "",
					"evidence-card",
				);
				record.meta.textContent = "Recorded";
				break;
			}
			case "context_usage":
				this.composer.setUsage(event.usage);
				break;
			case "notice":
				this.notice(event);
				break;
			case "error":
				this.endRun(runId, event.cancelled ? "stopped" : "failed", event);
				break;
			case "done":
				this.endRun(runId, "done", event);
				break;
			default:
				break;
		}
		t.scrollToLatest();
		t.eventRunId = undefined;
	}

	/** @param {any} event */
	notice(event) {
		const message = event.message || "";
		if (event.kind === "compacted") this.transcript.compaction(event);
		else if (
			event.kind === "app_control" ||
			(event.kind === "screen_recording" && event.level === "warning")
		)
			this.setBanner(
				message || "HitchQuill is controlling another app.",
				"warning",
				{ label: "Stop", onClick: () => void this.stop() },
			);
		else if (event.kind === "screen_recording") this.setBanner("");
		else if (event.kind === "long_chat")
			this.setBanner(message, event.level || "info", {
				label: "Start new chat",
				onClick: () => {
					this.setBanner("");
					void this.newChat({ folder: this.folder });
				},
			});
		else if (event.kind === "provider_retry") {
			this.setActivity(message || "Retrying the model provider…", "waiting");
			this.setBanner(message, "warning");
		} else if (event.kind === "provider_recovered") {
			this.setBanner("");
			this.setActivity("Continuing…");
		} else if (event.kind === "run_budget" || event.kind === "chat_budget")
			this.showActionBanner(message, [
				{ label: "OK", run: () => this.hideActionBanner() },
			]);
		else if (
			message ===
			"Waiting for sub-agents to finish before completing this chat turn."
		)
			this.setActivity("Waiting for sub-agents…");
		else if (message) this.setBanner(message, event.level || "info");
	}

	/**
	 * @param {string} runId @param {"done" | "failed" | "stopped"} outcome @param {any} event
	 */
	endRun(runId, outcome, event) {
		if (this.finished.has(runId)) return;
		this.finished.add(runId);
		const t = this.transcript;
		this.mockups.dropDrafts();
		this.approvals.expire(runId);
		this.plans.expire(runId);
		const turn = t.turns.get(runId);
		t.finishReasoning();
		const stream = t.finishStream();
		if (turn) turn.answerLocked = true;
		if (outcome !== "done") t.ended(outcome, event.message);
		for (const [key, record] of t.approvalCards)
			if (record.turn?.runId === runId) {
				record.block.remove();
				t.approvalCards.delete(key);
			}
		t.settleTurn(runId, outcome, event.usage);
		t.removeIndicator();
		if (!this.activeRunId || runId === this.activeRunId) {
			this.running = false;
			this.activeRunId = undefined;
			this.runStartedAt = undefined;
			delete this.composer.cancel.dataset.stopping;
		}
		this.lastOutcome = outcome;
		this.setStatus(
			outcome === "done"
				? "Complete"
				: outcome === "stopped"
					? "Interrupted"
					: "Failed",
		);
		this.composer.refresh();
		this.updateThreadState();
		this.followUps.renderQueue();
		this.context.setAttention?.(this.attentionCount());
		if (outcome === "done") {
			void this.refreshUsage();
			const answer = (turn?.body.textContent || stream?.text || "").trim();
			const asked =
				[...t.messages.querySelectorAll(".message.user")]
					.pop()
					?.querySelector(":scope > div")
					?.textContent?.trim() || "";
			if (answer)
				void this.call("chat.nextPrompt", {
					runId,
					request: asked.slice(0, 4000),
					answer: answer.slice(-12_000),
				})
					.then((result) => {
						if (!this.running && !this.composer.prompt.value && result?.text)
							this.composer.setNextPrompt(String(result.text));
					})
					.catch(() => undefined);
		}
		this.hooks.onChange();
	}

	// ---------- status ----------

	attentionCount() {
		return this.transcript.messages.querySelectorAll(
			".turn-attention > :not([data-resolved])",
		).length;
	}

	/** @param {string} text @param {string} [state] @param {boolean} [waiting] */
	setActivity(text, state = "running", waiting = false) {
		if (!this.running) return;
		this.transcript.ensureIndicator(this.activeRunId);
		this.transcript.setIndicator(text, state, waiting);
		this.setStatus(text);
	}

	/** @param {string} text */
	setStatus(text) {
		const status = this.$("status");
		if (status) status.textContent = text;
	}

	/** @param {string} text */
	announce(text) {
		this.$("announcer").textContent = text;
	}

	tick() {
		if (this.running && this.runStartedAt)
			this.transcript.tickIndicator(this.runStartedAt);
		this.updateThreadState();
		this.ticks = ((this.ticks ?? 0) + 1) % 30;
		if (!this.ticks) this.transcript.refreshTimes();
	}

	updateThreadState() {
		const pill = this.$("thread-state");
		const label = this.$("thread-state-label");
		if (!pill || !label) return;
		let state = "idle";
		let text = "Idle";
		if (this.attentionCount() > 0) {
			state = "waiting";
			text = "Waiting for you";
		} else if (this.running) {
			state = "running";
			const elapsed = this.runStartedAt
				? Date.now() - this.runStartedAt
				: Number.NaN;
			text = Number.isFinite(elapsed)
				? `Running ${elapsed >= 60_000 ? formatDuration(elapsed).replace(/ \d+s$/, "") : formatDuration(Math.max(0, elapsed))}`
				: "Running";
		} else if (this.lastOutcome === "done") {
			state = "done";
			text = "Done";
		} else if (this.lastOutcome === "failed") {
			state = "failed";
			text = "Failed";
		} else if (this.lastOutcome === "stopped") text = "Stopped";
		if (pill.dataset.state !== state) {
			pill.dataset.state = state;
			const dot = /** @type {HTMLElement | null} */ (
				pill.querySelector(".t-dot")
			);
			if (dot) dot.dataset.state = state;
		}
		if (label.textContent !== text) label.textContent = text;
	}

	/**
	 * The line at the top; nothing clears itself.
	 * @param {string} text @param {string} [kind] @param {{ label: string, onClick: () => void }} [action]
	 */
	setBanner(text, kind = "warning", action) {
		const banner = this.$("banner");
		banner.replaceChildren();
		banner.className = text ? `visible ${kind}` : "";
		banner.setAttribute("role", kind === "error" ? "alert" : "status");
		if (!text) return;
		banner.append(el("span", undefined, text));
		if (action) banner.append(btn(action.label, action.onClick));
		banner.append(
			btn("Dismiss", () => this.setBanner(""), "t-btn banner-dismiss"),
		);
	}

	/**
	 * A chat copied from a computer that is off (hosts.js) reads but takes no
	 * message: no composer, and a bar that says so with Continue in Cloud.
	 * @param {any} chat the open payload, or undefined for a chat here
	 */
	setReadOnly(chat) {
		const offline = chat?.readOnly ? chat.offline : undefined;
		const was = this.readOnly;
		this.readOnly = Boolean(chat?.readOnly);
		this.$("composer").hidden = this.readOnly;
		if (!this.readOnly) {
			if (was) this.hideActionBanner();
			return;
		}
		const name = offline?.name || "That computer";
		const when = chat.updatedAt
			? ` saved ${formatRelativeTime(Date.parse(chat.updatedAt))}`
			: "";
		const moved = chat.movedTo;
		const cloud = pageHosts()
			?.list()
			.find((host) => host.environment === "cloud");
		this.showActionBanner(
			moved
				? `${name} is off. This chat continues in ${moved.name}.`
				: `${name} is off. This is the copy${when}.`,
			cloud && !moved
				? [
						{
							label: "Continue in Cloud",
							primary: true,
							run: () => void this.continueCopyIn(cloud.id),
						},
					]
				: [],
		);
	}

	/** Carries this copied chat on in the cloud and opens it there.
	 * @param {string} hostId */
	async continueCopyIn(hostId) {
		const hosts = pageHosts();
		const sessionId = this.sessionId;
		if (!hosts || !sessionId) return;
		this.context.toast("Moving the chat to the cloud…");
		try {
			const moved = await moveChat(
				hosts,
				{ folder: this.folder ?? "", sessionId },
				hostId,
			);
			for (const note of /** @type {any} */ (moved).notes ?? [])
				this.context.toast(String(note));
			this.context.navigate("workspace", {
				sessionId: moved.sessionId,
				folder: moved.folder,
			});
		} catch (error) {
			this.context.toast(`Could not move it: ${messageOf(error)}`);
		}
	}

	/** @param {string} text @param {{ label: string, run: () => void, primary?: boolean }[]} buttons */
	showActionBanner(text, buttons) {
		this.$("action-banner-text").textContent = text;
		this.$("action-banner-actions").replaceChildren(
			...buttons.map((entry) =>
				btn(
					entry.label,
					entry.run,
					entry.primary ? "t-btn t-primary" : "t-btn",
				),
			),
		);
		this.$("action-banner").hidden = false;
	}

	hideActionBanner() {
		this.$("action-banner").hidden = true;
	}

	/** @param {string} text */
	toast(text) {
		this.context.toast(text);
	}

	// ---------- the ⋯ menu ----------

	async threadMenu() {
		/** @type {Array<{ label: string, icon: string, run: () => unknown, always?: boolean }>} */
		const items = [
			{
				label: "Search in chat",
				icon: "search",
				run: () => this.openSearch(),
				always: true,
			},
			{
				label: inBrowserTab() ? "Copy folder path" : "Open folder…",
				icon: "folder-opened",
				run: () => this.revealFolder(),
				always: true,
			},
			{ label: "Rename chat", icon: "edit", run: () => this.rename() },
			{ label: "Export chat", icon: "export", run: () => this.exportChat() },
			{
				label: "Copy chat details for support",
				icon: "copy",
				run: () => this.copyDetails(),
			},
			{
				label: "Compact earlier turns",
				icon: "fold",
				run: () => this.command("/compact"),
			},
		];
		if (!this.business)
			items.push(
				{ label: "Fork chat", icon: "repo-forked", run: () => this.fork({}) },
				{
					label: "Ask on the side",
					icon: "comment-discussion",
					run: () => this.fork({ sideChat: true }),
				},
			);
		items.push({
			label: "Delete this chat",
			icon: "trash",
			run: () => this.deleteChat(),
		});
		const usable = this.sessionId ? items : items.filter((item) => item.always);
		const picked = await this.context.menu({
			title: "Chat",
			items: usable.map(({ label, icon: name }) => ({ label, icon: name })),
		});
		if (typeof picked === "number") await usable[picked].run();
	}

	async rename() {
		if (!this.sessionId) return;
		const answer = await this.context.prompt({
			kind: "input",
			title: "Rename chat",
			value: this.title.textContent || "",
			accept: "Rename",
			placeholder: "Chat name",
		});
		const title = answer && "value" in answer ? answer.value.trim() : "";
		if (!title) return;
		try {
			await this.call("chat.rename", { title });
			this.title.textContent = title;
			this.hooks.onChange();
		} catch (error) {
			this.setBanner(messageOf(error), "error");
		}
	}

	async deleteChat() {
		if (!this.sessionId) return;
		const answer = await this.context.prompt({
			kind: "choice",
			title: "Delete this chat?",
			prompt: `“${this.title.textContent}” and its history are removed. This can't be undone.`,
			buttons: ["Delete chat"],
			tone: "warning",
		});
		if (!answer || !("index" in answer) || answer.index !== 0) return;
		try {
			await this.call("chat.delete");
			this.toast("Chat deleted");
			await this.newChat({ folder: this.folder });
			this.hooks.onChange();
		} catch (error) {
			this.setBanner(messageOf(error), "error");
		}
	}

	async exportChat() {
		if (!this.sessionId) return;
		try {
			const result = await this.call("chat.export");
			const name = `${(this.title.textContent || "chat").replace(/[^\w -]+/g, "").trim() || "chat"}.md`;
			this.download(name, result?.content ?? "", "text/markdown");
			this.toast(`Saved ${name}`);
		} catch (error) {
			this.setBanner(messageOf(error), "error");
		}
	}

	async copyDetails() {
		await this.copy(
			[
				`Chat: ${this.title.textContent}`,
				`Chat id: ${this.sessionId}`,
				`State: ${this.$("thread-state-label").textContent}`,
				`Last run: ${this.lastOutcome ?? "none"}`,
				`Permission: ${this.composer.permission.value}`,
				`Model: ${this.composer.model}`,
			].join("\n"),
		);
	}

	/** Fork the chat, or ask on the side. @param {{ throughMessageId?: string, sideChat?: boolean }} options */
	async fork({ throughMessageId, sideChat = false }) {
		if (!this.sessionId) return;
		try {
			const session = await this.call("chat.fork", {
				...(throughMessageId ? { throughMessageId } : {}),
				sideChat,
				title: `${sideChat ? "Side chat" : "Fork"}: ${this.title.textContent}`,
			});
			this.hooks.onChange();
			this.toast(sideChat ? "Side chat opened" : "Chat forked");
			if (session?.id)
				await this.open({ sessionId: session.id, folder: this.folder });
		} catch (error) {
			this.setBanner(messageOf(error), "error");
		}
	}

	// ---------- search ----------

	openSearch() {
		this.$("thread-search-box").hidden = false;
		/** @type {HTMLInputElement} */ (this.$("thread-query")).focus();
	}

	closeSearch() {
		const box = this.$("thread-search-box");
		if (!box) return;
		box.hidden = true;
		for (const node of this.transcript.messages.querySelectorAll(
			".search-hit, .search-current",
		))
			node.classList.remove("search-hit", "search-current");
		this.$("thread-results").textContent = "";
		this.searchIndex = 0;
	}

	/** @param {string} query @param {number} [step] */
	search(query, step = 0) {
		const nodes = /** @type {HTMLElement[]} */ ([
			...this.transcript.messages.querySelectorAll(
				".message, .card, .approval-block",
			),
		]);
		for (const node of nodes)
			node.classList.remove("search-hit", "search-current");
		const results = this.$("thread-results");
		if (!query.trim()) {
			results.textContent = "";
			return;
		}
		const hits = transcriptMatches(
			nodes.map((node) => ({
				text: node.dataset.searchText || node.textContent || "",
			})),
			query,
		).map((index) => nodes[index]);
		for (const node of hits) node.classList.add("search-hit");
		if (!hits.length) {
			results.textContent = "No matches";
			return;
		}
		this.searchIndex = (this.searchIndex + step + hits.length) % hits.length;
		const current = hits[this.searchIndex];
		current.classList.add("search-current");
		if (current instanceof HTMLDetailsElement) current.open = true;
		const turn = /** @type {any} */ (current.closest(".turn"))?.turnRecord;
		if (turn && current.closest(".worklog"))
			this.transcript.setExpanded(turn, true);
		current.scrollIntoView({ block: "center" });
		results.textContent = `${this.searchIndex + 1} of ${hits.length}`;
	}

	// ---------- small helpers ----------

	/** @param {string} text @param {boolean} [note] */
	async copy(text, note = true) {
		try {
			await navigator.clipboard.writeText(text);
			if (note) this.toast("Copied");
		} catch {
			this.toast("Couldn't copy");
		}
	}

	/** @param {string} name @param {string | Blob} content @param {string} type */
	download(name, content, type) {
		const blob =
			content instanceof Blob ? content : new Blob([content], { type });
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = name;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	/** A long text in a panel over the chat. @param {string} title @param {string} markdown */
	showDocument(title, markdown) {
		const scrim = el("div", "hq-chat-doc-scrim");
		const panel = el("div", "hq-chat-doc");
		panel.setAttribute("role", "dialog");
		panel.setAttribute("aria-modal", "true");
		panel.setAttribute("aria-label", title);
		const head = el("div", "hq-chat-doc-head");
		const close = el("button", "t-icon-btn");
		close.setAttribute("type", "button");
		close.setAttribute("aria-label", "Close");
		close.title = "Close (Escape)";
		close.append(icon("close", { size: "sm" }));
		head.append(el("strong", undefined, title), close);
		const body = el("div", "hq-chat-doc-body markdown");
		body.innerHTML = renderMarkdown(markdown);
		panel.append(head, body);
		scrim.append(panel);
		const done = () => scrim.remove();
		close.addEventListener("click", done);
		scrim.addEventListener("click", (event) => {
			if (event.target === scrim) done();
		});
		scrim.addEventListener("keydown", (event) => {
			if (event.key === "Escape") done();
		});
		this.root.append(scrim);
		close.focus();
	}

	/** The model in use, for a turn's meta line. */
	modelName() {
		return this.composer?.model && this.composer.model !== "auto"
			? this.composer.model
			: "";
	}
}

/** @param {HTMLImageElement} img @returns {Promise<Blob>} */
function toPng(img) {
	const canvas = document.createElement("canvas");
	canvas.width = img.naturalWidth;
	canvas.height = img.naturalHeight;
	canvas.getContext("2d")?.drawImage(img, 0, 0);
	return new Promise((resolve, reject) =>
		canvas.toBlob(
			(blob) => (blob ? resolve(blob) : reject(new Error("No image"))),
			"image/png",
		),
	);
}
