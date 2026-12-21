// Plans: the to-do list a run keeps (pinned above the composer while it
// works, folded into the turn when it ends) and a proposed plan waiting for
// approval (approve, edit, keep planning, split into steps, preview).
import {
	planHeadline,
	planOutline,
	planProgress,
	planStepCount,
	planSummary,
	renderMarkdown,
} from "@media/chat-ui.mjs";
import { icon } from "@media/icons.mjs";
import { btn, el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

const PLAN_STATUS_WORDS = {
	pending: "to do",
	in_progress: "in progress",
	completed: "done",
};

/** @param {any[]} items */
export function renderPlanList(items) {
	const list = el("ol", "plan-list");
	for (const item of items) {
		const row = el("li", "plan-item");
		row.dataset.status = item.status;
		const mark = el("span", "plan-mark");
		mark.setAttribute("aria-hidden", "true");
		if (item.status === "in_progress") {
			const dot = el("span", "t-dot");
			dot.dataset.state = "running";
			mark.append(dot);
			row.setAttribute("aria-current", "step");
		} else
			mark.append(
				icon(item.status === "completed" ? "check" : "circle", { size: "sm" }),
			);
		row.append(
			mark,
			el("span", "plan-text", item.text),
			el(
				"span",
				"t-visually-hidden",
				` (${PLAN_STATUS_WORDS[/** @type {keyof typeof PLAN_STATUS_WORDS} */ (item.status)] || item.status})`,
			),
		);
		list.append(row);
	}
	return list;
}

/** @param {{ done: number, total: number }} progress */
function planMeter(progress) {
	const meter = el("span", "plan-meter");
	meter.setAttribute("aria-hidden", "true");
	const fill = el("span", "plan-meter-fill");
	fill.style.transform = `scaleX(${progress.total ? progress.done / progress.total : 0})`;
	meter.append(fill);
	return meter;
}

/** Two or more named stages make an orchestration offer. @param {any} value */
export function orchestrationOffer(value) {
	const stages = Array.isArray(value?.stages)
		? value.stages
				.filter(
					(/** @type {any} */ stage) =>
						typeof stage?.title === "string" && stage.title.trim(),
				)
				.map((/** @type {any} */ stage) => ({
					...stage,
					title: stage.title.trim(),
				}))
		: [];
	if (stages.length < 2) return undefined;
	return {
		reason: typeof value.reason === "string" ? value.reason : undefined,
		stages,
	};
}

export class Plans {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		this.panel = view.$("plan-panel");
		/** @type {any} */
		this.live = undefined;
		this.expanded = localStorage.getItem("hq.chat.planExpanded") !== "false";
		this.key = "";
	}

	get t() {
		return this.view.transcript;
	}

	reset() {
		this.live = undefined;
		this.key = "";
		this.render();
	}

	visible() {
		const live = this.live;
		if (!live?.items.length) return false;
		if (live.pinned) return true;
		const turn = live.runId ? this.t.turns.get(live.runId) : undefined;
		return (
			this.view.running &&
			(!turn || turn.state === "live" || turn.state === "waiting")
		);
	}

	render() {
		const show = this.visible();
		const live = this.live;
		const key = show
			? JSON.stringify([
					live.items,
					live.explanation,
					this.expanded,
					Boolean(live.pinned),
				])
			: "";
		if (key === this.key) return;
		this.key = key;
		this.panel.hidden = !show;
		this.panel.replaceChildren();
		if (!show) return;
		const progress = planProgress(live.items);
		this.panel.dataset.expanded = String(this.expanded);
		const header = el("div", "plan-panel-header");
		const toggle = el("button", "plan-panel-toggle");
		toggle.setAttribute("type", "button");
		toggle.setAttribute("aria-expanded", String(this.expanded));
		toggle.setAttribute("aria-controls", "plan-panel-list");
		toggle.append(
			icon(this.expanded ? "chevron-down" : "chevron-right", { size: "sm" }),
			icon("checklist", { size: "sm" }),
			el("strong", undefined, "Plan"),
			el("span", "plan-count", progress.label),
		);
		if (!this.expanded && progress.current)
			toggle.append(el("span", "plan-now", progress.current.text));
		toggle.addEventListener("click", () => {
			this.expanded = !this.expanded;
			localStorage.setItem("hq.chat.planExpanded", String(this.expanded));
			this.render();
			/** @type {HTMLElement | null} */ (
				this.panel.querySelector(".plan-panel-toggle")
			)?.focus();
		});
		header.append(toggle, planMeter(progress));
		if (live.pinned) {
			const close = el("button", "t-icon-btn plan-panel-close");
			close.setAttribute("type", "button");
			close.setAttribute("aria-label", "Hide plan");
			close.title = "Hide plan";
			close.append(icon("close", { size: "sm" }));
			close.addEventListener("click", () => {
				live.pinned = false;
				this.render();
				this.view.composer.focus();
			});
			header.append(close);
		}
		this.panel.append(header);
		if (this.expanded) {
			const list = renderPlanList(progress.items);
			list.id = "plan-panel-list";
			this.panel.append(list);
			if (live.explanation)
				this.panel.append(el("p", "plan-explanation", live.explanation));
		}
	}

	/** The plan as it stood when a turn ended, at the head of its log. @param {any} turn */
	renderTurnPlan(turn) {
		if (!turn?.plan?.items?.length) return;
		const progress = planProgress(turn.plan.items);
		if (!turn.planSlot?.isConnected) {
			turn.planSlot = el("details", "turn-plan");
			turn.toggle.after(turn.planSlot);
		}
		const summary = el("summary");
		summary.append(
			icon("checklist", { size: "sm" }),
			el("span", undefined, "Plan"),
			el("span", "plan-count", progress.label),
		);
		const body = [summary, renderPlanList(progress.items)];
		if (turn.plan.explanation)
			body.push(el("p", "plan-explanation", turn.plan.explanation));
		const open = turn.planSlot.open;
		turn.planSlot.replaceChildren(...body);
		turn.planSlot.open = open;
		turn.planSlot.dataset.searchText = progress.items
			.map((/** @type {any} */ item) => item.text)
			.join(" ");
		turn.planSlot.hidden = turn.state === "live" || turn.state === "waiting";
		this.t.updateWorklog(turn);
	}

	/** @param {any} event @param {string} runId */
	receive(event, runId) {
		const progress = planProgress(event.items || []);
		const previous = this.live?.runId === runId ? this.live : undefined;
		this.live = {
			runId,
			items: progress.items,
			explanation: event.explanation || "",
			pinned: previous?.pinned,
		};
		const turn = this.t.turnFor(runId);
		turn.plan = { items: progress.items, explanation: event.explanation || "" };
		this.renderTurnPlan(turn);
		this.render();
		if (progress.current) this.view.setActivity(`${progress.current.text}…`);
		this.view.announce(`Plan updated: ${progress.label}`);
	}

	/** /todo: the latest plan, even when nothing runs. */
	show() {
		const latest =
			this.live ||
			[...this.t.turns.values()]
				.filter((turn) => turn.plan?.items?.length)
				.map((turn) => ({ runId: turn.runId, ...turn.plan }))
				.at(-1);
		if (!latest?.items?.length) {
			this.view.setBanner(
				"No plan yet. HitchQuill keeps a to-do list for tasks with three or more steps.",
				"info",
			);
			return;
		}
		this.live = { ...latest, pinned: true };
		this.expanded = true;
		this.render();
		/** @type {HTMLElement | null} */ (
			this.panel.querySelector(".plan-panel-toggle")
		)?.focus();
	}

	// ---------- proposals ----------

	/** @param {any} event @param {string} runId */
	proposal(event, runId) {
		const t = this.t;
		if (t.planCards.has(event.requestId)) return;
		t.finishReasoning();
		t.finishStream();
		const business = this.view.business;
		const turn = t.turnFor(runId);
		const block = el("section", "approval-block plan-proposal");
		block.setAttribute("role", "group");
		block.setAttribute("aria-label", "Proposed plan");
		block.tabIndex = -1;
		const steps = planStepCount(event.plan);
		const eyebrow = el(
			"p",
			"plan-proposal-eyebrow",
			`Proposed plan${steps ? ` · ${steps} ${steps === 1 ? "step" : "steps"}` : ""}`,
		);
		const question = el("h3", "approval-question", planHeadline(event.plan));
		const summaryText = planSummary(event.plan);
		const lead = summaryText
			? el("p", "plan-proposal-lead", summaryText)
			: undefined;
		const outlineItems = planOutline(event.plan);
		const outline = outlineItems.length
			? el("ol", "plan-proposal-outline")
			: undefined;
		for (const text of outlineItems) outline?.append(el("li", undefined, text));
		const note = el(
			"p",
			"approval-note",
			"Nothing has changed yet. Approve to start implementing it.",
		);
		const offer = orchestrationOffer(event.orchestration);
		/** @type {HTMLElement | undefined} */
		let stagesNote;
		if (offer) {
			stagesNote = el("div", "approval-note plan-orchestration-note");
			const chain = el("ol", "plan-stages");
			offer.stages.forEach(
				(/** @type {any} */ stage, /** @type {number} */ index) => {
					if (index) {
						const arrow = el("li", "plan-stage-arrow");
						arrow.setAttribute("aria-hidden", "true");
						arrow.append(icon("chevron-right", { size: "sm" }));
						chain.append(arrow);
					}
					const chip = el("li", "plan-stage", stage.title);
					if (stage.model && !business)
						chip.append(el("span", "plan-stage-model", stage.model));
					if (stage.goal) chip.title = stage.goal;
					chain.append(chip);
				},
			);
			stagesNote.append(
				el(
					"span",
					"plan-stages-label",
					business
						? "Could be split into steps"
						: "Could run as an orchestration",
				),
				chain,
			);
			if (offer.reason) stagesNote.title = offer.reason;
		}
		const preview = /** @type {HTMLDetailsElement} */ (
			el("details", "plan-proposal-preview")
		);
		const body = el("div", "plan-proposal-body markdown");
		body.innerHTML = renderMarkdown(event.plan || "");
		preview.append(el("summary", undefined, "Preview here"), body);
		const editor = /** @type {HTMLTextAreaElement} */ (
			el("textarea", "plan-proposal-editor")
		);
		editor.value = event.plan || "";
		editor.hidden = true;
		editor.setAttribute("aria-label", "Edit the plan");
		const feedback = /** @type {HTMLTextAreaElement} */ (
			el("textarea", "plan-proposal-feedback")
		);
		feedback.rows = 2;
		feedback.hidden = true;
		feedback.placeholder =
			"What should change? HitchQuill keeps planning with this.";
		feedback.setAttribute("aria-label", "What should change in the plan");
		const actions = el("div", "card-actions approval-actions");
		const decide = (
			/** @type {string} */ decision,
			/** @type {Record<string, unknown>} */ extra = {},
		) => {
			if (actions.dataset.decided) return;
			actions.dataset.decided = "true";
			/** @type {HTMLButtonElement} */ for (const control of block.querySelectorAll(
				"button, textarea",
			))
				control.disabled = true;
			this.view.setStatus("Sending decision…");
			void this.view
				.call("chat.plan", { requestId: event.requestId, decision, ...extra })
				.catch((error) => {
					delete actions.dataset.decided;
					/** @type {HTMLButtonElement} */ for (const control of block.querySelectorAll(
						"button, textarea",
					))
						control.disabled = false;
					this.view.setBanner(String(error.message), "error");
				});
		};
		const keys = el(
			"span",
			"approval-keys",
			`${this.view.mac ? "⌘↵" : "Ctrl+Enter"} approve`,
		);
		let mode = "review";
		const showActions = () => {
			actions.replaceChildren();
			preview.hidden = mode === "edit";
			editor.hidden = mode !== "edit";
			feedback.hidden = mode !== "feedback";
			const back = () => {
				mode = "review";
				showActions();
			};
			if (mode === "edit") {
				actions.append(
					btn(
						"Approve edited plan",
						() => {
							const edited = editor.value.trim();
							if (!edited) return;
							decide(
								"approve",
								edited === (event.plan || "").trim() ? {} : { plan: edited },
							);
						},
						"t-btn t-primary",
					),
					btn("Cancel edit", back),
				);
				editor.focus();
			} else if (mode === "feedback") {
				actions.append(
					btn(
						"Send feedback",
						() => {
							const text = feedback.value.trim();
							decide("reject", text ? { feedback: text } : {});
						},
						"t-btn t-primary",
					),
					btn("Cancel", back),
				);
				feedback.focus();
			} else {
				const approve = btn(
					"Approve & implement",
					() => decide("approve"),
					"t-btn t-primary",
				);
				approve.dataset.role = "approve";
				actions.append(approve);
				if (offer) {
					const label = business ? "Split into steps" : "Run as orchestration";
					const orchestrate = btn(label, () => {
						record.orchestrated = true;
						decide("approve", {
							feedback: `Run this as an orchestration with these stages: ${offer.stages
								.map((/** @type {any} */ stage) => stage.title)
								.join(" → ")}.`,
						});
					});
					orchestrate.dataset.role = "orchestrate";
					orchestrate.title =
						offer.reason ||
						(business
							? "HitchQuill splits this into steps and keeps track of them"
							: "Start an orchestration: a parent chat runs each stage as its own chat");
					actions.append(orchestrate);
				}
				actions.append(
					btn("Open plan", () => {
						preview.open = true;
						preview.scrollIntoView({ block: "nearest" });
					}),
					btn("Edit", () => {
						mode = "edit";
						showActions();
					}),
					btn("Keep planning", () => {
						mode = "feedback";
						showActions();
					}),
				);
			}
			actions.append(keys);
		};
		showActions();
		block.addEventListener("keydown", (keyEvent) => {
			if (actions.dataset.decided) return;
			if (keyEvent.key === "Enter" && (keyEvent.metaKey || keyEvent.ctrlKey)) {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				/** @type {HTMLElement | null} */ (
					actions.querySelector(".t-primary")
				)?.click();
			} else if (keyEvent.key === "Escape" && mode !== "review") {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				mode = "review";
				showActions();
			}
		});
		block.append(
			eyebrow,
			question,
			...(lead ? [lead] : []),
			...(outline ? [outline] : []),
			note,
			...(stagesNote ? [stagesNote] : []),
			preview,
			editor,
			feedback,
			actions,
		);
		turn.attention.append(block);
		/** @type {any} */
		const record = {
			block,
			body,
			preview,
			turn,
			plan: event.plan || "",
			/** @param {string} text */
			sendReply: (text) => {
				if (actions.dataset.decided) return false;
				decide("reply", { feedback: text });
				return true;
			},
		};
		t.planCards.set(event.requestId, record);
		if (turn.state === "live") turn.state = "waiting";
		t.updateWorklog(turn);
		this.view.setActivity("Waiting for you to review the plan", "waiting");
		this.view.announce("HitchQuill proposed a plan. Review it to continue.");
		this.view.updateThreadState();
		t.scrollToLatest();
	}

	/** A message typed while a plan waits answers the plan. @param {string} text */
	reply(text) {
		for (const record of this.t.planCards.values())
			if (record.sendReply(text)) {
				record.feedbackMessage = this.t.addMessage(text, "user", {
					actions: false,
				}).element;
				return true;
			}
		return false;
	}

	/** @param {any} record @param {string} text @param {string} iconName @param {string} resolved */
	settle(record, text, iconName, resolved) {
		record.block.dataset.resolved = resolved;
		record.block.removeAttribute("tabindex");
		for (const part of record.block.querySelectorAll(
			".approval-actions, .plan-proposal-editor, .plan-proposal-feedback, .approval-note, .plan-orchestration-note, .plan-proposal-lead, .plan-proposal-outline",
		))
			part.remove();
		record.preview?.remove();
		const plan = el("details", "plan-proposal-settled");
		record.body.hidden = false;
		plan.append(el("summary", undefined, "Show plan"), record.body);
		const outcome = el("p", "approval-outcome");
		outcome.append(icon(iconName, { size: "sm" }), text);
		record.block.append(outcome, plan);
		record.block.dataset.stepKind = "approval";
		record.block.dataset.state = "done";
		this.t.addStep(record.block, record.turn);
		if (record.feedbackMessage?.isConnected) {
			record.feedbackMessage.classList.add("side-exchange");
			this.t.addStep(record.feedbackMessage, record.turn);
		}
		if (
			record.turn.state === "waiting" &&
			!this.view.approvals.pendingIn(record.turn)
		)
			record.turn.state = "live";
		this.t.updateWorklog(record.turn);
		this.view.updateThreadState();
	}

	/** @param {any} event */
	decided(event) {
		const record = this.t.planCards.get(event.requestId);
		if (!record) return;
		this.t.planCards.delete(event.requestId);
		const approved = event.decision === "approve";
		const replied = event.decision === "reply";
		if (record.orchestrated && approved) {
			this.settle(
				record,
				"Split into steps · implementing",
				"check",
				"orchestrated",
			);
			return;
		}
		this.settle(
			record,
			approved
				? "Plan approved · implementing"
				: replied
					? "You sent a message"
					: "Sent back to keep planning",
			approved ? "check" : "refresh",
			approved ? "approved" : "revised",
		);
		if (this.view.running && !this.view.attentionCount())
			this.view.setActivity(
				approved
					? "Implementing the plan…"
					: replied
						? "Reading your message…"
						: "Revising the plan…",
			);
	}

	/** @param {string} [runId] */
	expire(runId) {
		for (const [key, record] of this.t.planCards) {
			if (runId && record.turn.runId !== runId) continue;
			this.t.planCards.delete(key);
			this.settle(record, "No longer pending", "clock", "expired");
		}
	}
}
