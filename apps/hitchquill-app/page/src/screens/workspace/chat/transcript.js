// The conversation: messages, and each run as a turn with its work log
// (steps folded into "Worked for 2m · 3 commands"), its answer, the cards
// that wait on the person and its meta line. The same structure and classes
// as HitchQuill Code's chat (media/chat.js), drawn by its stylesheet.
import {
	activityBucket,
	activitySummary,
	commandResultSummary,
	compactionLabel,
	formatDuration,
	formatRelativeTime,
	formatTokenUsage,
	modelDisplayName,
	plainActivitySummary,
	renderMarkdown,
	renderMcpResponse,
	stableMarkdownBoundary,
	worklogTally,
	worklogTitle,
	worktreeStepTitle,
} from "@media/chat-ui.mjs";
import { icon, iconSvg } from "@media/icons.mjs";
import { endedText } from "./ended.js";
import {
	activitySentence,
	commandLine,
	describeStep,
	field,
	presentTense,
	STEP_ICONS,
	STEP_KIND_FOR_CARD,
	waitHint,
	waitLimitText,
	waitSubject,
} from "./steps.js";

/** @typedef {import("./view.js").ChatView} ChatView */

const CHECKIN_PROMPT = /^Automatic check-in on your child chats\./;
const ORCHESTRATION_DONE_PROMPT =
	/^The orchestration you started has finished\./;
const RESUME_PROMPT =
	/^(Resume the stopped turn:|Try my previous request again, keeping what the stopped attempt)/;
const GROUPABLE = new Set(["tool", "mcp"]);
const MIN_THOUGHT_CHARS = 40;
const SHORTENED_RESULT_MARK = "[Shortened to keep this chat cheap:";

/** @param {string} tag @param {string} [className] @param {string} [text] */
export function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** @param {string} label @param {() => void} onClick @param {string} [className] */
export function btn(label, onClick, className = "t-btn") {
	const node = /** @type {HTMLButtonElement} */ (el("button", className));
	node.type = "button";
	node.textContent = label;
	node.addEventListener("click", onClick);
	return node;
}

/** What the daemon gives the model for an action the person denied
 * (agent-daemon userDenialResult). */
const DENIED_RESULT = /^(?:Tool failed: )?User denied this action\b/;

export class Transcript {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		this.messages = view.$("messages");
		this.empty = view.$("empty");
		this.reset();
	}

	reset() {
		/** @type {Map<string, any>} */
		this.turns = new Map();
		/** @type {Map<string, any>} */
		this.toolCards = new Map();
		/** Saved calls by id, waiting for their result. */
		this.savedCalls = new Map();
		/** @type {Set<string>} */
		this.suppressed = new Set();
		/** @type {Map<string, any>} */
		this.approvalCards = new Map();
		/** @type {Map<string, any>} */
		this.clarificationCards = new Map();
		/** @type {Map<string, any>} */
		this.planCards = new Map();
		/** @type {Map<string, any>} */
		this.diffCards = new Map();
		/** @type {Map<string, any>} */
		this.taskCards = new Map();
		/** @type {Map<string, any>} */
		this.mockups = new Map();
		/** @type {Map<string, any>} */
		this.followUps = new Map();
		this.stick = true;
		this.stream = undefined;
		this.reasoning = undefined;
		this.reasoningPending = "";
		this.indicator = undefined;
		this.eventRunId = undefined;
		this.frame = 0;
		this.historyAt = undefined;
		this.historyModel = undefined;
		this.olderMarker = undefined;
		this.messages.replaceChildren(this.empty);
		this.empty.hidden = false;
	}

	clearEmpty() {
		this.empty.hidden = true;
	}

	// ---------- scrolling ----------

	nearBottom() {
		const list = this.messages;
		return list.scrollHeight - list.scrollTop - list.clientHeight < 120;
	}

	scrollToLatest(force = false) {
		if (!force && !this.stick) return;
		this.messages.scrollTop = this.messages.scrollHeight;
	}

	// ---------- messages ----------

	/**
	 * @param {string} text
	 * @param {string} kind user | assistant | error | notice | task-report | resume | checkin | steer
	 * @param {any} [options]
	 */
	addMessage(text, kind = "assistant", options = {}) {
		if (kind === "user" && ORCHESTRATION_DONE_PROMPT.test(String(text)))
			return this.addMessage("The orchestration finished.", "checkin", {
				...options,
				actions: false,
			});
		if (kind === "user" && CHECKIN_PROMPT.test(String(text)))
			return this.addMessage("Checked on the children.", "checkin", {
				...options,
				actions: false,
			});
		if (kind === "user" && RESUME_PROMPT.test(String(text)))
			return this.addMessage(
				String(text).startsWith("Try my previous request")
					? "Retrying, keeping what was already done."
					: "Resuming from where it stopped.",
				"resume",
				{ ...options, actions: false },
			);
		this.clearEmpty();
		const element = el("article", `message ${kind}`);
		element.dataset.messageId = options.id || "";
		element.dataset.searchText = text;
		element.dataset.createdAt = String(options.createdAt || Date.now());
		element.setAttribute("aria-label", options.label || `${kind} message`);
		const content = el("div");
		if (kind === "assistant" || kind === "task-report") {
			content.className = "markdown";
			content.innerHTML = renderMarkdown(text);
		} else content.textContent = text;
		element.append(content);
		if (options.images?.length) {
			const gallery = el("div", "message-images");
			for (const image of options.images) {
				const thumb = /** @type {HTMLImageElement} */ (
					el("img", "message-image-thumb")
				);
				thumb.alt = image.name || "Attached image";
				thumb.title = "Click to view full size";
				thumb.src = `data:${image.mimeType};base64,${image.dataBase64}`;
				thumb.addEventListener("click", () =>
					this.view.lightbox.open(thumb.src, thumb.alt),
				);
				gallery.append(thumb);
			}
			element.append(gallery);
		}
		if (options.files?.length) {
			const chips = el("div", "message-context");
			for (const name of options.files) {
				const chip = el("span", "t-chip message-context-chip");
				chip.append(icon("file", { size: "sm" }), name);
				chips.append(chip);
			}
			element.append(chips);
		}
		if (options.actions !== false)
			this.messageActions(element, text, kind === "user", options.id);
		if (kind === "error") this.errorActions(element);
		this.dismissErrorActions(element);
		if (kind === "user" || kind === "assistant") this.messageTime(element);
		this.place(element, kind);
		this.scrollToLatest(kind === "user");
		return { element, content, text };
	}

	/** @param {HTMLElement} element */
	messageTime(element) {
		const at = Number(element.dataset.createdAt);
		const time = el("span", "message-time", formatRelativeTime(at));
		time.dataset.createdAt = String(at);
		time.title = new Date(at).toLocaleString();
		element.append(time);
	}

	refreshTimes() {
		for (const time of this.messages.querySelectorAll(
			".rel-time, .message-time",
		)) {
			const at = Number(/** @type {HTMLElement} */ (time).dataset.createdAt);
			if (Number.isFinite(at)) time.textContent = formatRelativeTime(at);
		}
	}

	/** @param {HTMLElement} element @param {string} kind */
	place(element, kind) {
		if (kind === "user" || kind === "resume" || kind === "checkin") {
			this.messages.append(element);
			return;
		}
		const turn = this.turnFor();
		if (kind === "assistant") {
			this.settleNarration(turn);
			turn.body.append(element);
			this.touch(turn);
		} else if (kind === "task-report" || kind === "steer") {
			element.dataset.stepKind = kind === "steer" ? "steer" : "note";
			this.addStep(element, turn);
		} else {
			turn.footer.append(element);
			this.touch(turn);
		}
	}

	/** Copy, Edit (yours) and Retry (its), and Fork from here.
	 * @param {HTMLElement} element @param {string} text @param {boolean} user @param {string} [messageId] */
	messageActions(element, text, user, messageId) {
		const actions = el("div", "message-actions");
		const add = (
			/** @type {string} */ label,
			/** @type {string} */ name,
			/** @type {() => void} */ run,
		) => {
			const button = el("button", "t-icon-btn");
			button.setAttribute("type", "button");
			button.innerHTML = iconSvg(name, { size: "sm" });
			button.title = label;
			button.setAttribute("aria-label", label);
			button.addEventListener("click", run);
			actions.append(button);
		};
		if (user) add("Edit", "edit", () => this.beginEdit(element, messageId));
		else add("Retry", "refresh", () => this.view.retryTurn(element));
		add("Copy", "copy", () => this.view.copy(text));
		if (messageId && !this.view.business)
			add("Fork from here", "fork", () =>
				this.view.fork({ throughMessageId: messageId }),
			);
		element.append(actions);
	}

	/** Editing a past prompt rewinds the chat to just before it and sends the
	 * new words. @param {HTMLElement} element @param {string} [messageId] */
	beginEdit(element, messageId) {
		const content = element.querySelector(":scope > div");
		if (!content || element.dataset.editing) return;
		element.dataset.editing = "true";
		const original = content.textContent ?? "";
		const actionsRow = /** @type {HTMLElement | null} */ (
			element.querySelector(".message-actions")
		);
		const textarea = /** @type {HTMLTextAreaElement} */ (
			el("textarea", "edit-textarea")
		);
		textarea.value = original;
		textarea.setAttribute("aria-label", "Edit this message");
		const controls = el("div", "edit-controls");
		const latest = !element.nextElementSibling?.nextElementSibling;
		const restore = () => {
			textarea.replaceWith(content);
			controls.remove();
			delete element.dataset.editing;
			if (actionsRow) actionsRow.hidden = false;
		};
		const submit = (/** @type {boolean} */ restoreCode) => {
			const edited = textarea.value.trim();
			if (!edited || (edited === original && !messageId)) return restore();
			content.textContent = edited;
			restore();
			if (messageId) void this.view.rewind(messageId, restoreCode, edited);
			else void this.view.sendText(edited);
		};
		const save = btn(
			messageId
				? latest
					? "Send edit"
					: "Rewind conversation & send"
				: "Save & submit",
			() => submit(false),
			"t-btn t-primary",
		);
		save.title =
			"Removes this message and everything after it from the chat, then sends the edited text";
		const withCode = btn("Rewind conversation and code & send", () =>
			submit(true),
		);
		withCode.hidden = !messageId || !this.changedAfter(element);
		controls.append(save, withCode, btn("Cancel", restore, "t-btn t-ghost"));
		content.replaceWith(textarea);
		if (actionsRow) actionsRow.hidden = true;
		textarea.after(controls);
		textarea.focus();
		textarea.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				restore();
			} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				save.click();
			}
		});
	}

	/** Whether turns after this message changed files. @param {Element} element */
	changedAfter(element) {
		for (
			let next = element.nextElementSibling;
			next;
			next = next.nextElementSibling
		)
			if (next.querySelector?.('[data-step-kind="edit"]')) return true;
		return false;
	}

	/** Resume and Retry under a failure. @param {HTMLElement} element */
	errorActions(element) {
		const actions = el("div", "error-actions");
		const resume = el("button", "t-btn t-primary");
		resume.setAttribute("type", "button");
		resume.append(
			icon("play", { size: "sm" }),
			this.view.business ? "Continue" : "Resume",
		);
		resume.title = "Pick up this reply where it stopped";
		resume.addEventListener("click", () => this.view.resume(element, "resume"));
		const retry = el("button", "t-btn");
		retry.setAttribute("type", "button");
		retry.append(icon("refresh", { size: "sm" }), "Retry");
		retry.addEventListener("click", () => this.view.retryChoices(element));
		actions.append(resume, retry);
		element.append(actions);
	}

	/** Resume alone, under a stop. @param {HTMLElement} element */
	resumeAction(element) {
		const actions = el("div", "error-actions");
		const resume = el("button", "t-btn t-primary");
		resume.setAttribute("type", "button");
		resume.append(
			icon("play", { size: "sm" }),
			this.view.business ? "Continue" : "Resume",
		);
		resume.addEventListener("click", () => this.view.resume(element, "resume"));
		actions.append(resume);
		element.append(actions);
	}

	/** How a turn that did not finish ended, with what the person can do.
	 * @param {"failed" | "stopped" | "interrupted"} outcome @param {string} [message] @param {boolean} [actions] */
	ended(outcome, message, actions = true) {
		const stopped = outcome !== "failed";
		const { element } = this.addMessage(
			endedText(outcome, message),
			stopped ? "notice" : "error",
			{ actions: false },
		);
		if (stopped && actions) this.resumeAction(element);
		if (!actions) element.querySelector(".error-actions")?.remove();
	}

	/** Only the newest failure keeps its buttons. @param {Element} [keep] */
	dismissErrorActions(keep) {
		for (const actions of this.messages.querySelectorAll(".error-actions"))
			if (actions.closest(".message") !== keep) actions.remove();
	}

	// ---------- turns ----------

	/** @param {string} [runId] */
	turnFor(runId = this.eventRunId) {
		if (runId) {
			const existing = this.turns.get(runId);
			if (existing?.element.isConnected) return existing;
			const turn = this.createTurn(runId);
			this.turns.set(runId, turn);
			return turn;
		}
		const last = /** @type {any} */ (this.messages.lastElementChild);
		if (last?.turnRecord) return last.turnRecord;
		return this.createTurn();
	}

	/** @param {string} [runId] */
	createTurn(runId) {
		this.clearEmpty();
		this.sequence = (this.sequence ?? 0) + 1;
		const id = `turn-${this.sequence}`;
		const element = el("section", "turn");
		element.dataset.runId = runId || "";
		element.setAttribute("aria-label", "Assistant turn");
		const log = el("div", "worklog");
		log.hidden = true;
		log.dataset.expanded = runId ? "true" : "false";
		const toggle = el("button", "worklog-toggle");
		toggle.setAttribute("type", "button");
		toggle.setAttribute("aria-expanded", runId ? "true" : "false");
		toggle.setAttribute("aria-controls", `${id}-steps`);
		const chevron = icon("chevron-right", { size: "sm" });
		chevron.classList.add("worklog-chevron");
		const title = el("span", "worklog-title");
		const tally = el("span", "worklog-tally");
		toggle.append(chevron, title, tally);
		const steps = el("div", "worklog-steps");
		steps.id = `${id}-steps`;
		steps.setAttribute("aria-label", "Work log");
		log.append(toggle, steps);
		const body = el("div", "turn-body");
		const live = el("div", "turn-live");
		const attention = el("div", "turn-attention");
		const footer = el("div", "turn-footer");
		const meta = el("div", "turn-meta");
		meta.hidden = true;
		element.append(log, body, live, attention, footer, meta);
		const previous = /** @type {HTMLElement | null} */ (
			this.messages.lastElementChild
		);
		const promptAt = previous?.classList.contains("user")
			? Number(previous.dataset.createdAt)
			: undefined;
		this.messages.append(element);
		const turn = {
			id,
			runId,
			element,
			log,
			toggle,
			title,
			tally,
			steps,
			body,
			live,
			attention,
			footer,
			meta,
			state: runId && !this.replaying ? "live" : "history",
			startedAt: runId && !this.replaying ? Date.now() : undefined,
			firstAt: Number.isFinite(promptAt) ? promptAt : undefined,
			lastAt: undefined,
			endedAt: undefined,
			userExpanded: undefined,
			model: runId && !this.replaying ? this.view.modelName() : "",
			liveGroup: undefined,
		};
		if (turn.state === "history") log.dataset.expanded = "false";
		/** @type {any} */ (element).turnRecord = turn;
		toggle.addEventListener("click", () =>
			this.setExpanded(turn, log.dataset.expanded !== "true", true),
		);
		return turn;
	}

	/** @param {any} turn @param {boolean} expanded @param {boolean} [byUser] */
	setExpanded(turn, expanded, byUser = false) {
		turn.log.dataset.expanded = String(expanded);
		turn.toggle.setAttribute("aria-expanded", String(expanded));
		if (byUser) turn.userExpanded = expanded;
	}

	/** @param {any} turn */
	touch(turn) {
		const at = this.historyAt ?? Date.now();
		turn.firstAt ??= at;
		turn.lastAt = at;
		if (turn.state === "history" && !turn.model && this.historyModel)
			turn.model = modelDisplayName(this.historyModel);
		if (turn.state === "history") this.renderMeta(turn);
	}

	/** Narration (text before more work) joins the log as the run goes on.
	 * @param {any} turn */
	absorbNarration(turn) {
		const live = turn.state === "live" || turn.state === "waiting";
		for (const child of [...turn.body.children]) {
			if (child.narrationSlot) continue;
			if (live && turn.log.dataset.expanded !== "true") {
				const slot = el("span", "narration-slot");
				slot.hidden = true;
				child.narrationSlot = slot;
				turn.steps.append(slot);
				continue;
			}
			child.classList.add("narration");
			turn.steps.append(child);
		}
	}

	/** @param {any} turn */
	settleNarration(turn) {
		for (const child of [...turn.body.children]) {
			const slot = child.narrationSlot;
			if (!slot) continue;
			child.narrationSlot = undefined;
			child.classList.add("narration");
			if (slot.isConnected) slot.replaceWith(child);
			else turn.steps.append(child);
		}
	}

	/** What a finished turn wrote after its last step is its answer, not
	 * narration: it comes back out of the log (a message that was waiting
	 * there, and is gone, had put it in). @param {any} turn */
	restoreAnswer(turn) {
		const answer = [];
		for (
			let last = turn.steps.lastElementChild;
			last?.classList.contains("narration");
			last = last.previousElementSibling
		)
			answer.unshift(last);
		for (const part of answer) part.classList.remove("narration");
		turn.body.prepend(...answer);
		this.updateWorklog(turn);
	}

	/** @param {any} turn */
	answerLocked(turn) {
		return (
			Boolean(turn?.answerLocked) ||
			["done", "failed", "stopped"].includes(turn?.state)
		);
	}

	/** @param {HTMLElement} node @param {any} [turn] */
	addStep(node, turn = this.turnFor()) {
		if (this.answerLocked(turn)) {
			if (!turn.late?.isConnected) {
				turn.late = el("div", "turn-late");
				turn.late.setAttribute("aria-label", "After this turn");
				turn.footer.append(turn.late);
			}
			turn.late.append(node);
			this.touch(turn);
			return turn;
		}
		if (turn.body.children.length) turn.liveGroup = undefined;
		this.absorbNarration(turn);
		const live = turn.state === "live" || turn.state === "waiting";
		if (live && GROUPABLE.has(node.dataset?.stepKind ?? "")) {
			this.liveGroupFor(turn).body.append(node);
		} else {
			turn.liveGroup = undefined;
			turn.steps.append(node);
		}
		this.touch(turn);
		this.queueWorklog(turn);
		return turn;
	}

	/** @param {any} turn */
	queueWorklog(turn) {
		this.worklogQueue ??= new Set();
		this.worklogQueue.add(turn);
		if (this.worklogFrame) return;
		this.worklogFrame = requestAnimationFrame(() => {
			this.worklogFrame = 0;
			for (const queued of this.worklogQueue) this.updateWorklog(queued);
			this.worklogQueue.clear();
		});
	}

	/** Consecutive tool calls fold into one row while a run works.
	 * @param {any} turn */
	liveGroupFor(turn) {
		if (turn.liveGroup?.element.isConnected) return turn.liveGroup;
		const element = /** @type {HTMLDetailsElement} */ (
			el("details", "card step-group")
		);
		element.dataset.stepKind = "group";
		const summary = el("summary");
		const glyph = el("span", "step-icon");
		glyph.setAttribute("aria-hidden", "true");
		const title = el("span", "card-title");
		summary.append(glyph, title);
		const body = el("div", "step-group-body");
		element.append(summary, body);
		turn.steps.append(element);
		turn.liveGroup = { element, glyph, title, body };
		/** @type {any} */ (element).liveGroup = turn.liveGroup;
		return turn.liveGroup;
	}

	/** @param {Element | null | undefined} element */
	updateLiveGroup(element) {
		const group = /** @type {any} */ (element)?.liveGroup;
		if (!group) return;
		const { failed, activity, order, diff, names } = this.stepCounts(
			group.body,
			true,
		);
		const running = group.body.querySelector(
			'[data-state="running"], [data-state="waiting"]',
		);
		const business = this.view.business;
		const summary = business
			? plainActivitySummary(activity, order, failed)
			: activitySummary(activity, order, failed, names);
		group.title.replaceChildren(
			summary || "Working",
			...(business ? [] : diffStatNodes(diff)),
		);
		element.dataset.state = running ? "running" : failed ? "failed" : "done";
		element.dataset.settled = String(Boolean(summary));
		const dot = el("span", "t-dot");
		dot.dataset.state = "running";
		group.glyph.replaceChildren(
			running ? dot : icon(failed ? "error" : "check", { size: "sm" }),
		);
	}

	/** @param {any} turn */
	dissolveGroups(turn) {
		for (const element of turn.steps.querySelectorAll(":scope > .step-group")) {
			const body = element.querySelector(":scope > .step-group-body");
			element.replaceWith(...(body ? [...body.children] : []));
		}
		turn.liveGroup = undefined;
	}

	/** @param {Element} root @param {boolean} [settledOnly] */
	stepCounts(root, settledOnly = false) {
		const counts = {
			commands: 0,
			edits: 0,
			commits: 0,
			mcp: 0,
			skills: 0,
			reads: 0,
			subagents: 0,
			other: 0,
		};
		/** @type {Record<string, number>} */
		const activity = {};
		/** @type {Record<string, any>} */
		const names = {};
		const seen = new Map();
		const diff = { added: 0, deleted: 0 };
		const edits = new Set();
		let index = 0;
		for (const step of /** @type {NodeListOf<HTMLElement>} */ (
			root.querySelectorAll("[data-step-kind]")
		)) {
			if (step.hidden) continue;
			const state = step.dataset.state;
			if (settledOnly && (state === "running" || state === "waiting")) continue;
			const kind = step.dataset.stepKind ?? "";
			if (kind === "group") continue;
			index++;
			if (kind === "edit") {
				edits.add(step.dataset.requestId || step);
				const created = Number(step.dataset.created) || 0;
				const files = Math.max(1, Number(step.dataset.files) || 1);
				// An edit that was denied or failed changed no lines.
				if (state !== "failed") {
					diff.added += Number(step.dataset.added) || 0;
					diff.deleted += Number(step.dataset.deleted) || 0;
				}
				const isNew =
					step.dataset.added === undefined && step.dataset.tool === "writeFile"
						? 1
						: Math.min(created, files);
				if (isNew) {
					activity.created = (activity.created || 0) + isNew;
					if (!seen.has("created")) seen.set("created", index);
				}
				if (files - isNew > 0) {
					activity.edited = (activity.edited || 0) + files - isNew;
					if (!seen.has("edited")) seen.set("edited", index);
				}
			} else {
				const bucket = activityBucket(kind, step.dataset.tool || "");
				if (bucket) {
					activity[bucket] = (activity[bucket] || 0) + 1;
					if (!seen.has(bucket)) seen.set(bucket, index);
					if (bucket === "commands" && activity[bucket] === 1) {
						names.commands = step.dataset.command || "";
						names.commandsSaid =
							step.querySelector(":scope > summary .step-verb")?.textContent ||
							"";
						names.commandsFailed = state === "failed";
					}
				}
			}
			if (kind === "command") {
				counts.commands++;
				if (/^git\s+commit\b/.test(step.dataset.command || ""))
					counts.commits++;
			} else if (kind === "mcp") counts.mcp++;
			else if (kind === "skill") counts.skills++;
			else if (kind === "read") counts.reads++;
			else if (kind === "subagent") counts.subagents++;
			else if (kind === "tool" || kind === "canvas" || kind === "artifact")
				counts.other++;
		}
		counts.edits = edits.size;
		const order = [...seen.entries()]
			.sort((a, b) => a[1] - b[1])
			.map(([bucket]) => bucket);
		// A denied step is there twice, as the step and as its approval.
		const failed = new Set(
			[
				.../** @type {NodeListOf<HTMLElement>} */ (
					root.querySelectorAll('[data-step-kind][data-state="failed"]')
				),
			].map((step) => step.dataset.requestId || step),
		).size;
		return { counts, failed, activity, order, diff, names };
	}

	/** @param {any} turn */
	updateWorklog(turn) {
		if (!turn) return;
		const count = turn.steps.children.length;
		turn.log.hidden = count === 0 && !turn.planSlot;
		turn.log.dataset.state = turn.state;
		turn.log.dataset.live = String(
			turn.state === "live" || turn.state === "waiting",
		);
		if (!count) return;
		const { counts, failed, diff, activity, order } = this.stepCounts(
			turn.steps,
		);
		const business = this.view.business;
		const tag = (/** @type {string} */ text, /** @type {string} */ state) => {
			const node = el("span", "t-tag", text);
			if (state) node.dataset.state = state;
			return node;
		};
		const plain = business ? plainActivitySummary(activity, order, 0) : "";
		const tags = business
			? plain
				? [tag(plain, "")]
				: []
			: worklogTally(counts).map((text) => tag(text, ""));
		if (failed)
			tags.push(
				tag(business ? `${failed} didn't work` : `${failed} failed`, "failed"),
			);
		if (!business && (diff.added || diff.deleted)) {
			const stats = tag("", "");
			stats.replaceChildren(...diffStatNodes(diff));
			tags.push(stats);
		}
		turn.tally.replaceChildren(...tags);
		const elapsed = turn.startedAt
			? (turn.endedAt ?? Date.now()) - turn.startedAt
			: turn.firstAt && turn.lastAt
				? turn.lastAt - turn.firstAt
				: undefined;
		turn.title.textContent = worklogTitle(
			turn.state === "history" ? (turn.outcome ?? "done") : turn.state,
			elapsed,
		);
	}

	/** Close a run's turn: fold its log and write its meta line.
	 * @param {string | undefined} runId @param {string} [outcome] @param {any} [usage] */
	settleTurn(runId, outcome = "done", usage) {
		const turn = runId ? this.turns.get(runId) : undefined;
		if (!turn) return;
		if (turn.state === "live" || turn.state === "waiting")
			turn.endedAt = Date.now();
		this.settleNarration(turn);
		turn.state = outcome;
		this.dissolveGroups(turn);
		for (const details of turn.openedWhileLive ?? []) details.open = false;
		turn.openedWhileLive = undefined;
		turn.live.replaceChildren();
		if (this.indicator?.turn === turn) this.indicator = undefined;
		if (turn.userExpanded === undefined) this.setExpanded(turn, false);
		this.view.plans.renderTurnPlan(turn);
		this.updateWorklog(turn);
		this.renderMeta(turn, usage);
	}

	/** @param {any} turn @param {any} [usage] */
	renderMeta(turn, usage) {
		const at = turn.endedAt ?? turn.lastAt;
		if (!at) return;
		const parts = [];
		const time = /** @type {HTMLTimeElement} */ (el("time", "rel-time"));
		time.dataset.createdAt = String(at);
		time.dateTime = new Date(at).toISOString();
		time.title = new Date(at).toLocaleString();
		time.textContent = formatRelativeTime(at);
		parts.push(time);
		if (turn.model && !this.view.business)
			parts.push(el("span", undefined, turn.model));
		const usageText = formatTokenUsage(usage) || turn.usageText || "";
		if (usageText) {
			turn.usageText = usageText;
			const button = el("button", "turn-usage");
			button.setAttribute("type", "button");
			button.setAttribute("aria-expanded", "false");
			button.title = usageText;
			button.append(icon("chart", { size: "sm" }), "Usage");
			const detail = el("span", "turn-usage-detail usage", usageText);
			detail.hidden = true;
			button.addEventListener("click", () => {
				detail.hidden = !detail.hidden;
				button.setAttribute("aria-expanded", String(!detail.hidden));
			});
			parts.push(button, detail);
		}
		turn.meta.replaceChildren(...parts);
		turn.meta.hidden = false;
	}

	// ---------- step cards ----------

	/**
	 * One line in the work log: a status glyph, a title and a result.
	 * @param {string} title @param {string} [body] @param {string} [className] @param {boolean} [open]
	 */
	card(title, body = "", className = "", open = false) {
		this.clearEmpty();
		const details = /** @type {HTMLDetailsElement} */ (
			el("details", `card ${className}`)
		);
		details.open = open;
		const summary = el("summary");
		const stepIcon = el("span", "step-icon");
		stepIcon.setAttribute("aria-hidden", "true");
		const titleElement = el("span", "card-title", title);
		const result = el("span", "step-result");
		const meta = el("span", "card-meta");
		summary.append(stepIcon, titleElement, result, meta);
		const content = el("div", "card-body", body);
		details.append(summary, content);
		const record = {
			details,
			summary,
			title: titleElement,
			meta,
			content,
			icon: stepIcon,
			result,
		};
		if (className === "clarification-card") {
			this.turnFor().attention.append(details);
			this.view.updateThreadState();
		} else {
			details.dataset.stepKind =
				STEP_KIND_FOR_CARD[
					/** @type {keyof typeof STEP_KIND_FOR_CARD} */ (className)
				] || "tool";
			this.addStep(details);
			this.setStepState(record, "done");
		}
		this.scrollToLatest();
		return record;
	}

	/** @param {any} record @param {string} state */
	setStepState(record, state) {
		const details = record?.details;
		if (!details) return;
		details.dataset.state = state;
		queueMicrotask(() =>
			this.updateLiveGroup(details.closest?.(".step-group")),
		);
		if (state === "running" && !details.dataset.startedAt)
			details.dataset.startedAt = String(record.startedAt || Date.now());
		if (
			record.icon &&
			record.iconState !== `${state}:${details.dataset.stepKind}`
		) {
			record.iconState = `${state}:${details.dataset.stepKind}`;
			if (state === "running" || state === "waiting") {
				const dot = el("span", "t-dot");
				dot.dataset.state = state;
				record.icon.replaceChildren(dot);
			} else {
				const kind = /** @type {keyof typeof STEP_ICONS} */ (
					details.dataset.stepKind
				);
				record.icon.replaceChildren(
					icon(
						state === "failed"
							? "error"
							: kind === "command"
								? "check"
								: STEP_ICONS[kind] || "info",
						{ size: "sm" },
					),
				);
			}
		}
		this.queueWorklog(details.closest(".turn")?.turnRecord);
	}

	/** @param {HTMLElement} element @param {string} verb @param {string} code */
	stepTitle(element, verb, code) {
		element.replaceChildren();
		if (verb) element.append(el("span", "step-verb", verb));
		if (code) element.append(el("code", "step-code", code));
		element.title = [verb, code].filter(Boolean).join(" ");
	}

	/** @param {any} record @param {any} request @param {string} [target] */
	describe(record, request, target = "") {
		const step = describeStep(request, target);
		const details = record.details;
		details.dataset.stepKind = step.kind;
		if (request.tool) details.dataset.tool = request.tool;
		if (request.id) details.dataset.requestId = request.id;
		if (step.kind === "command")
			details.dataset.command = target || commandLine(request);
		record.pastTitle = step.pastTitle;
		this.stepTitle(record.title, step.verb, step.code);
		if (step.described)
			record.title.title = `${step.described}\n${target || commandLine(request)}`;
	}

	/** The card's body: the command and what it printed, a connector call's
	 * arguments and response, or the result. @param {any} record @param {string} output */
	renderOutput(record, output) {
		record.content.replaceChildren();
		if (record.waitRequest) record.content.append(waitSpec(record.waitRequest));
		if (record.mcpArguments) {
			const block = el("pre", "mcp-arguments");
			block.textContent = JSON.stringify(record.mcpArguments, null, 2);
			record.content.append(block);
		}
		if (record.commandLine) {
			const terminal = el("div", "chat-process-terminal");
			const status = record.meta.textContent || "Complete";
			terminal.dataset.state = status.toLowerCase();
			const header = el("div", "chat-process-terminal-header");
			const controls = el("div", "chat-process-terminal-controls");
			controls.append(
				el(
					"span",
					`chat-process-terminal-state ${status.toLowerCase()}`,
					status,
				),
			);
			header.append(
				el("span", "chat-process-terminal-label", "Terminal"),
				controls,
			);
			const line = el("div", "tool-command-line");
			const promptMark = el("span", "terminal-prompt", "$");
			promptMark.setAttribute("aria-hidden", "true");
			line.append(promptMark, el("code", undefined, record.commandLine));
			const pre = el("pre", "chat-process-output", output);
			record.liveOutput = pre;
			terminal.append(header, line, pre);
			record.content.append(terminal);
			return;
		}
		if (!output) return;
		const result = el("div");
		if (record.details.classList.contains("mcp-tool-card")) {
			result.className = "mcp-result";
			result.innerHTML = renderMcpResponse(output, record.mcpArguments);
		} else result.textContent = output;
		record.content.append(result);
	}

	/** A tool call the run makes. @param {any} event */
	requestTool(event) {
		const request = event.request || {};
		if (
			String(request.tool).toLowerCase() === "task" ||
			request.tool === "askUser"
		) {
			this.suppressed.add(request.id);
			return;
		}
		const target = request.path || commandLine(request);
		const record = this.card(
			"Working",
			event.reason || "",
			request.tool === "mcpTool" ? "mcp-tool-card" : "tool-card",
		);
		record.meta.textContent = "Running";
		record.startedAt = Date.now();
		if (request.tool === "waitFor") {
			record.waitRequest = request;
			record.result.textContent = waitHint(request);
			this.renderOutput(record, "");
			this.liveWait = record;
		}
		if (request.tool === "mcpTool") {
			record.mcpArguments =
				field(request, "arguments") || request.arguments || {};
			this.renderOutput(record, "");
		}
		if (request.tool === "run" && target) {
			record.commandLine = target;
			this.renderOutput(record, "");
		}
		this.toolCards.set(request.id, record);
		this.describe(record, request, record.commandLine || target);
		this.setStepState(record, "running");
		if (request.tool === "showMockup")
			this.view.mockups.attach(record, request);
	}

	/** Live output of a running command. @param {any} event */
	toolOutput(event) {
		const record = this.toolCards.get(event.requestId);
		if (!record?.liveOutput) return;
		// Added to the end: setting the whole text again for each piece made a
		// long build's output slower and slower.
		record.liveOutput.append(event.data);
		record.streamed = (record.streamed ?? "") + event.data;
	}

	/** A tool call's result. @param {any} event */
	updateTool(event) {
		if (this.suppressed.has(event.requestId)) return;
		const record =
			this.toolCards.get(event.requestId) ||
			this.savedCalls.get(event.requestId);
		const result = String(event.result || "");
		if (!record) {
			const orphan = this.card("Tool result", result, "tool-card");
			orphan.meta.textContent = "Complete";
			this.finishStep(orphan, result);
			return;
		}
		if (result.startsWith("Started in the background")) {
			record.meta.textContent = "Running in background";
			record.result.textContent = "running in background";
			record.details.dataset.state = "background";
			return;
		}
		record.meta.textContent = result.startsWith("Tool failed:")
			? "Failed"
			: "Complete";
		record.completed = true;
		const streamed = record.streamed ?? "";
		const rest = result.startsWith(streamed)
			? result.slice(streamed.length)
			: result;
		this.renderOutput(
			record,
			streamed ? `${streamed.trimEnd()}${rest ? `\n${rest}` : ""}` : result,
		);
		record.details.classList.remove("needs-approval");
		this.finishStep(record, result, Date.now(), event.durationMs);
		if (this.liveWait === record) this.liveWait = undefined;
	}

	/** @param {any} record @param {string} [result] @param {number} [endedAt] @param {number} [durationMs] */
	finishStep(record, result = "", endedAt = Date.now(), durationMs) {
		if (!record?.details) return;
		const denied = DENIED_RESULT.test(String(result));
		const failed = denied || String(result).startsWith("Tool failed:");
		const startedAt =
			record.startedAt ??
			Number(record.details.dataset.startedAt || Number.NaN);
		const duration =
			durationMs ??
			(Number.isFinite(startedAt) ? endedAt - startedAt : undefined);
		const kind = record.details.dataset.stepKind;
		if (record.details.dataset.tool === "prepareWorktree" && !failed) {
			const title = worktreeStepTitle(result);
			if (title) this.stepTitle(record.title, title.verb, title.code);
		}
		let summary = "";
		if (denied) {
			summary = "denied";
			record.meta.textContent = "Rejected";
		} else if (kind === "command")
			summary = commandResultSummary(result, duration);
		else if (failed)
			summary = [
				"failed",
				duration === undefined ? "" : formatDuration(duration),
			]
				.filter(Boolean)
				.join(" · ");
		else if (kind === "read") {
			const lines = String(result).split("\n").filter(Boolean).length;
			summary = lines ? `${lines.toLocaleString("en-US")} lines` : "";
		} else if (duration !== undefined) summary = formatDuration(duration);
		if (String(result).includes(SHORTENED_RESULT_MARK))
			summary = [summary, "shortened"].filter(Boolean).join(" · ");
		if (record.result) record.result.textContent = summary;
		const verb = record.pastTitle && record.title?.querySelector(".step-verb");
		if (verb) verb.textContent = record.pastTitle;
		this.setStepState(record, failed ? "failed" : "done");
	}

	// ---------- streamed text and thinking ----------

	/** @param {string} piece */
	text(piece) {
		this.finishReasoning();
		if (!this.stream) {
			this.stream = this.addMessage("", "assistant", { actions: false });
			this.view.setActivity("Writing response…");
		}
		this.stream.text += piece;
		this.scheduleRender();
	}

	scheduleRender() {
		if (this.frame) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = 0;
			this.flushRender();
		});
	}

	flushRender() {
		const stream = this.stream;
		if (!stream) return;
		if (stream.kind === "reasoning") stream.content.textContent = stream.text;
		else {
			streamMarkdown(stream, stream.text.replace(/^\n+/, ""));
		}
		this.scrollToLatest();
	}

	/** Ends the text being written; it gets its Copy and Retry. */
	finishStream() {
		if (this.frame) cancelAnimationFrame(this.frame);
		this.frame = 0;
		const stream = this.stream;
		if (stream && stream.kind !== "reasoning") {
			// Once more in one piece, exactly as a reopened chat shows it.
			stream.content.innerHTML = renderMarkdown(
				stream.text.replace(/^\n+/, ""),
			);
			stream.element.dataset.searchText = stream.text;
			this.scrollToLatest();
		} else this.flushRender();
		this.stream = undefined;
		if (stream && stream.kind !== "reasoning" && stream.text.trim())
			this.messageActions(stream.element, stream.text, false);
		if (stream && stream.kind !== "reasoning" && !stream.text.trim())
			stream.element.remove();
		return stream;
	}

	/** @param {string} piece */
	reason(piece) {
		this.view.setActivity("Thinking…");
		if (this.reasoning) {
			this.stream.text += piece;
			this.scheduleRender();
			return;
		}
		this.reasoningPending += piece;
		if (this.reasoningPending.trim().length < MIN_THOUGHT_CHARS) return;
		this.finishStream();
		this.reasoningAt = Date.now();
		this.reasoning = this.card("Thinking…", "", "reasoning-card", false);
		this.setStepState(this.reasoning, "running");
		this.stream = {
			kind: "reasoning",
			content: this.reasoning.content,
			text: this.reasoningPending,
		};
		this.reasoningPending = "";
		this.scheduleRender();
	}

	finishReasoning() {
		this.reasoningPending = "";
		if (!this.reasoning) return;
		this.flushRender();
		this.stream = undefined;
		const seconds = Math.max(
			1,
			Math.round((Date.now() - (this.reasoningAt ?? Date.now())) / 1000),
		);
		this.reasoning.title.textContent = `Thought for ${seconds}s`;
		this.setStepState(this.reasoning, "done");
		this.reasoning = undefined;
	}

	// ---------- the live line ----------

	/** @param {string} [runId] */
	ensureIndicator(runId) {
		const turn = this.turnFor(runId);
		if (this.indicator?.element.isConnected && this.indicator.turn === turn)
			return this.indicator;
		this.indicator?.element.remove();
		this.clearEmpty();
		const element = el("div", "running-indicator");
		const dot = el("span", "t-dot");
		dot.dataset.state = "running";
		dot.setAttribute("aria-hidden", "true");
		const label = el("span", "running-indicator-label");
		label.setAttribute("aria-live", "polite");
		const stopWait = btn(
			"Stop waiting",
			() => {
				stopWait.disabled = true;
				stopWait.textContent = "Stopping…";
				void this.view.endWait();
			},
			"running-indicator-stop-wait",
		);
		stopWait.title =
			"Stop this wait. The chat keeps going without what it was waiting on.";
		stopWait.hidden = true;
		const meta = el("span", "running-indicator-meta");
		meta.setAttribute("aria-hidden", "true");
		element.append(dot, label, stopWait, meta);
		turn.live.append(element);
		this.indicator = { element, dot, label, meta, stopWait, turn };
		this.scrollToLatest();
		return this.indicator;
	}

	removeIndicator() {
		this.indicator?.element.remove();
		this.indicator = undefined;
	}

	/** @param {string} text @param {string} state @param {boolean} waiting */
	setIndicator(text, state, waiting) {
		const indicator = this.indicator;
		if (!indicator) return;
		indicator.label.textContent = text;
		indicator.dot.dataset.state = state;
		indicator.element.dataset.state = state;
		if (!waiting || indicator.stopWait.hidden) {
			indicator.stopWait.disabled = false;
			indicator.stopWait.textContent = "Stop waiting";
		}
		indicator.stopWait.hidden = !waiting;
	}

	/** @param {number} startedAt */
	tickIndicator(startedAt) {
		if (!this.indicator) return;
		this.indicator.meta.textContent = formatDuration(
			Math.max(0, Date.now() - startedAt),
		);
	}

	// ---------- notes in the conversation ----------

	/** "Compacted earlier turns". @param {any} event */
	compaction(event) {
		const divider = el("div", "compaction-divider");
		divider.setAttribute("role", "separator");
		divider.append(el("span", undefined, compactionLabel(event)));
		this.clearEmpty();
		this.messages.append(divider);
	}

	// ---------- a reopened chat ----------

	/**
	 * Draws a chat's saved messages: prompts, answers, each tool call with its
	 * result, sub-agent cards and compaction dividers, in the order they were.
	 * @param {any[]} items
	 */
	replay(items) {
		this.replaying = true;
		/** @type {Set<string>} */
		this.replayedRuns = new Set();
		try {
			for (const item of items) {
				if (item.kind === "compaction") {
					this.compaction({ afterTokens: item.afterTokens });
					continue;
				}
				if (item.kind === "task") {
					this.view.tasks.update(
						{
							type: item.status,
							taskId: item.taskId,
							title: item.title,
							result: item.result,
							error: item.error,
							interrupted: item.interrupted,
							model: item.model,
						},
						true,
					);
					continue;
				}
				if (item.kind === "ended") {
					const at = Date.parse(item.createdAt || "");
					this.historyAt = Number.isFinite(at) ? at : undefined;
					this.eventRunId = item.runId;
					this.ended(item.outcome, item.error, item.actions);
					// The work log knows done, failed and stopped.
					this.turnFor(item.runId).outcome =
						item.outcome === "failed" ? "failed" : "stopped";
					continue;
				}
				this.replayMessage(item);
			}
		} finally {
			this.replaying = false;
			this.historyAt = undefined;
			this.historyModel = undefined;
			this.eventRunId = undefined;
		}
		for (const turn of this.turns.values()) this.updateWorklog(turn);
	}

	/** @param {any} message */
	replayMessage(message) {
		const at = Date.parse(message.createdAt || "");
		this.historyAt = Number.isFinite(at) ? at : undefined;
		this.historyModel = message.model;
		this.eventRunId = message.role === "user" ? undefined : message.runId;
		this.stream = undefined;
		const meta = message.metadata ?? {};
		if (message.role === "tool") return this.savedResult(message);
		if (message.role === "assistant" && message.toolRequest)
			return this.savedCall(message);
		if (message.role === "assistant" && meta.reasoning) {
			const card = this.card("Thought", "", "reasoning-card");
			card.content.textContent = message.content || "";
			return;
		}
		if (message.role === "assistant" && meta.taskReport)
			return this.addMessage(message.content, "task-report", {
				id: message.id,
				actions: false,
			});
		if (message.role === "assistant" && meta.sideAnswer) {
			this.view.followUps.sideAnswer({
				messageId: String(meta.replyToMessageId || ""),
				status: "done",
				text: message.content,
			});
			return;
		}
		if (message.role === "assistant" && meta.backgroundTask) return;
		if (message.role === "user" && meta.resumeIntent)
			return this.addMessage(
				meta.resumeIntent === "retry"
					? "Retried, keeping what was already done."
					: "Resumed from where it stopped.",
				"resume",
				{ id: message.id, actions: false, createdAt: this.historyAt },
			);
		if (message.role === "system") return;
		const kind =
			message.role === "user"
				? "user"
				: message.role === "assistant"
					? "assistant"
					: "notice";
		if (kind === "assistant" && !String(message.content || "").trim()) return;
		this.addMessage(message.content, kind, {
			id: message.id,
			createdAt: this.historyAt,
			images: message.images,
			files: Array.isArray(meta.attachments)
				? meta.attachments.filter((name) => typeof name === "string")
				: undefined,
		});
		// Where it went, for a message sent while a run worked. One that is the
		// first of its run started a turn of its own in the end.
		const route = message.role === "user" && meta.followUpRoute;
		const own = !this.replayedRuns.has(message.runId);
		if (message.runId) this.replayedRuns.add(message.runId);
		if (route && !(own && (route === "steer" || route === "queue")))
			this.view.followUps.routed(
				{
					messageId: message.id,
					route,
					reason: String(meta.followUpReason || ""),
					delivered: route === "steer",
				},
				true,
			);
	}

	/** @param {any} message */
	savedCall(message) {
		const request = message.toolRequest;
		if (String(message.content || "").trim())
			this.addMessage(message.content, "assistant", {
				actions: false,
				createdAt: this.historyAt,
			});
		if (
			String(request.tool).toLowerCase() === "task" ||
			request.tool === "askUser"
		) {
			if (request.id) this.suppressed.add(request.id);
			return;
		}
		const record = this.card(
			"Step",
			"",
			request.tool === "mcpTool" ? "mcp-tool-card" : "tool-card",
		);
		record.meta.textContent = "Complete";
		if (this.historyAt) record.startedAt = this.historyAt;
		if (request.tool === "mcpTool")
			record.mcpArguments = request.arguments || {};
		if (request.tool === "waitFor") record.waitRequest = request;
		if (request.tool === "run") record.commandLine = commandLine(request);
		this.renderOutput(record, "");
		this.describe(record, request, record.commandLine || "");
		this.setStepState(record, "done");
		if (request.id) this.savedCalls.set(request.id, record);
		if (request.tool === "showMockup")
			this.view.mockups.attach(record, request);
	}

	/** @param {any} message */
	savedResult(message) {
		if (message.toolCallId && this.suppressed.has(message.toolCallId)) return;
		const record = message.toolCallId
			? this.savedCalls.get(message.toolCallId)
			: undefined;
		const text = String(message.content || "");
		if (!record) {
			const orphan = this.card("Tool result", text, "tool-card");
			orphan.meta.textContent = "Saved";
			this.setStepState(
				orphan,
				text.startsWith("Tool failed:") ? "failed" : "done",
			);
			return;
		}
		this.renderOutput(record, text);
		this.finishStep(record, text, this.historyAt ?? Date.now());
		record.details.dataset.searchText = text;
	}

	/** "Load earlier messages", at the top. @param {() => void} load */
	olderButton(load) {
		this.olderMarker?.remove();
		const marker = el(
			"div",
			"history-archive-marker",
			"Scroll up or click to load earlier messages",
		);
		marker.setAttribute("role", "button");
		marker.tabIndex = 0;
		marker.addEventListener("click", load);
		marker.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") load();
		});
		this.olderMarker = marker;
		this.messages.prepend(marker);
	}

	/** Earlier messages go above what is shown, keeping the reader's place.
	 * @param {any[]} items */
	prependOlder(items) {
		const before = this.messages.scrollHeight;
		const fragment = document.createDocumentFragment();
		const holder = this.messages;
		const tail = [...holder.childNodes];
		holder.replaceChildren();
		this.replay(items.map((message) => ({ ...message })));
		fragment.append(...holder.childNodes);
		holder.replaceChildren(fragment, ...tail);
		if (this.olderMarker) holder.prepend(this.olderMarker);
		this.messages.scrollTop += this.messages.scrollHeight - before;
	}
}

/**
 * Draws an answer that is still being written. Its finished blocks are drawn
 * once and only the open one again, so a frame costs the same at the end of a
 * long answer as at its start.
 * @param {any} stream @param {string} text
 */
export function streamMarkdown(stream, text) {
	if (!stream.live) {
		stream.stable = el("div", "md-stable");
		stream.live = el("div", "md-live");
		stream.drawn = 0;
		stream.content.replaceChildren(stream.stable, stream.live);
	}
	// `drawn` is the start of a block, so looking on from there finds the same
	// boundary as looking from the top.
	const boundary =
		stream.drawn + stableMarkdownBoundary(text.slice(stream.drawn));
	if (boundary > stream.drawn) {
		stream.stable.insertAdjacentHTML(
			"beforeend",
			renderMarkdown(text.slice(stream.drawn, boundary)),
		);
		stream.drawn = boundary;
	}
	stream.live.innerHTML = renderMarkdown(text.slice(boundary));
}

/** "+369 −3". @param {{ added: number, deleted: number }} diff */
export function diffStatNodes(diff) {
	if (!diff || (!diff.added && !diff.deleted)) return [];
	const stats = el("span", "step-group-diff");
	stats.append(
		el("span", "diff-added", `+${diff.added}`),
		" ",
		el("span", "diff-deleted", `−${diff.deleted}`),
	);
	return [stats];
}

/** What a wait polls and what ends it. @param {any} request */
function waitSpec(request) {
	const condition = field(request, "condition") || "command";
	const pattern = field(request, "successPattern");
	let subject = waitSubject(request);
	let done = "it exits 0";
	if (condition === "file")
		done = pattern ? `it contains /${pattern}/` : "it appears or changes";
	else if (condition === "process") done = "the command exits";
	else if (condition === "task") done = "the task finishes";
	else if (condition === "ci_job") done = "every job has finished";
	else {
		subject = commandLine(request);
		const until = field(request, "until") || "success";
		done =
			until === "stable"
				? "its output stops changing"
				: until === "change"
					? "its output changes"
					: pattern
						? `its output matches /${pattern}/`
						: "it exits 0";
	}
	const block = el("div", "wait-spec");
	block.append(
		el(
			"pre",
			"wait-spec-command",
			condition === "command" || condition === "process"
				? `$ ${subject}`
				: subject,
		),
		el(
			"div",
			"wait-spec-rules",
			[
				`Done when ${done}`,
				waitHint(request),
				waitLimitText(request)
					.replace(/^Gives up/, "gives up")
					.replace(/ if it never sees the result\.$/, ""),
			]
				.filter(Boolean)
				.join(" · "),
		),
	);
	return block;
}

export { activitySentence, presentTense };
