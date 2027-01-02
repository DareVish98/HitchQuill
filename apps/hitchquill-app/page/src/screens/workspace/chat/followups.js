// Messages sent while a run works: where each went (steer the run, a
// sub-agent, answered on the side, queued for after) with a Change menu,
// side answers under the question, and the queue above the composer
// (Steer now, edit, remove, drag to reorder, combine).
import { followUpRouteLine, renderMarkdown } from "@media/chat-ui.mjs";
import { icon, iconSvg } from "@media/icons.mjs";
import { btn, el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

export const REROUTES = [
	{
		route: "steer",
		label: "Steer this run instead",
		hint: "It reads this before its next step",
	},
	{
		route: "subagent",
		label: "Start a sub-agent instead",
		hint: "A separate agent does it alongside this run",
	},
	{
		route: "side_question",
		label: "Answer it on the side instead",
		hint: "Just answer, without changing this run",
	},
	{
		route: "queue",
		label: "Queue it for after the run",
		hint: "Starts when this run ends",
	},
];

export class FollowUps {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		this.queueBox = view.$("steering-queue");
		this.reset();
	}

	get t() {
		return this.view.transcript;
	}

	reset() {
		/** @type {Map<string, any>} */
		this.routes = new Map();
		/** @type {any[]} the daemon's queue */
		this.queue = [];
		/** @type {Map<string, any>} sent, not yet confirmed */
		this.pending = new Map();
		this.renderQueue();
	}

	/** @param {string} id */
	messageFor(id) {
		return /** @type {HTMLElement | null} */ (
			this.t.messages.querySelector(
				`.message.user[data-message-id="${CSS.escape(id)}"], .message.steer[data-message-id="${CSS.escape(id)}"]`,
			)
		);
	}

	/** A message the run did not start with sits in its log. @param {string} id @param {string} [runId] */
	placeSide(id, runId) {
		const turn = runId ? this.t.turns.get(runId) : undefined;
		if (!turn?.element.isConnected || this.t.answerLocked(turn)) return;
		const element = this.messageFor(id);
		if (!element || element.closest(".turn") === turn.element) return;
		element.classList.add("side-exchange");
		this.t.addStep(element, turn);
	}

	/** A message that waited now starts a turn of its own: it leaves the log of
	 * the run it was sent during and stands as any message of the person's.
	 * @param {string} id */
	startedOwnTurn(id) {
		this.routes.delete(id);
		const element = id ? this.messageFor(id) : null;
		if (!element) return;
		element.classList.remove("side-exchange", "waiting-steer");
		for (const part of [".followup-actions", ".followup-route"])
			element.querySelector(`:scope > ${part}`)?.remove();
		const turn = /** @type {any} */ (element.closest(".turn"))?.turnRecord;
		if (!turn) return;
		delete element.dataset.stepKind;
		this.t.messages.append(element);
		this.t.restoreAnswer(turn);
	}

	/** @param {any} event @param {boolean} [replay] */
	routed(event, replay = false) {
		const id = event.messageId;
		const previous = this.routes.get(id) || {};
		this.routes.set(id, {
			...previous,
			route: event.route,
			reason: event.reason || "",
			subagentId: event.subagentId,
			taskTitle: event.taskTitle,
			...(event.route === "side_question" ? {} : { side: undefined }),
			...(event.delivered ? { delivered: true } : {}),
		});
		if (replay) {
			this.renderLine(id);
			return;
		}
		if (event.route === "subagent" || event.route === "side_question") {
			this.queue = this.queue.filter((item) => item.id !== id);
			const queued = this.pending.get(id);
			this.pending.delete(id);
			if (!this.messageFor(id) && (event.prompt || queued?.text))
				this.t.addMessage(event.prompt || queued.text, "user", {
					id,
					images: queued?.images,
				});
			this.placeSide(id, event.runId);
		} else {
			const delivery = event.route === "steer" ? "next_step" : "after_run";
			const queued = this.pending.get(id);
			if (queued) queued.delivery = delivery;
			this.queue = this.queue.map((item) =>
				item.id === id ? { ...item, delivery } : item,
			);
			const element = this.messageFor(id);
			if (event.route === "queue") element?.remove();
			else if (element) this.placeSide(id, event.runId);
		}
		this.renderQueue();
		this.renderLine(id);
		const line = followUpRouteLine(this.routes.get(id));
		this.view.announce(line.title ? `${line.text}: ${line.title}` : line.text);
	}

	/** @param {any} event */
	sideAnswer(event) {
		const id = event.messageId;
		const state = this.routes.get(id) || { route: "side_question" };
		state.side = { status: event.status, text: event.text, error: event.error };
		if (event.subagentId) state.subagentId = event.subagentId;
		this.routes.set(id, state);
		this.renderLine(id);
		if (event.status === "done")
			this.view.announce("HitchQuill answered your side question");
	}

	/** A note reached the run. @param {any} event @param {string} runId */
	delivered(event, runId) {
		const id = event.steeringId;
		const durable = this.queue.find((item) => item.id === id);
		const pending = this.pending.get(id);
		const text = durable?.prompt ?? pending?.text ?? "";
		const routed = this.routes.get(id) || {};
		this.routes.set(id, {
			...routed,
			route: routed.route || "steer",
			delivered: true,
		});
		this.queue = this.queue.filter((item) => item.id !== id);
		this.pending.delete(id);
		this.renderQueue();
		let element = this.messageFor(id);
		if (!element && text) {
			this.t.turnFor(runId);
			element = this.t.addMessage(text, "user", {
				id,
				actions: false,
				label: "Your note to this run",
			}).element;
			this.placeSide(id, runId);
		}
		if (!element) return;
		element.classList.remove("waiting-steer");
		element.querySelector(":scope > .followup-actions")?.remove();
		this.renderLine(id);
		this.view.setActivity("Taking your note into account…");
		this.view.announce("Your note reached HitchQuill at its next step");
	}

	/** @param {string} id */
	renderLine(id) {
		const state = this.routes.get(id);
		const element = state && this.messageFor(id);
		if (!element) return;
		element.querySelector(":scope > .followup-route")?.remove();
		element.querySelector(":scope > .side-answer")?.remove();
		const line = followUpRouteLine(state);
		const row = el("div", "followup-route");
		row.dataset.tone = line.tone;
		row.setAttribute("aria-live", "polite");
		const label = el(
			"span",
			undefined,
			line.title ? `${line.text}: ` : line.text,
		);
		label.title = state.reason || "";
		row.append(label);
		if (line.title) {
			const link = btn(
				line.title,
				() => {
					const record = this.t.taskCards.get(state.subagentId);
					if (record) this.view.tasks.focus(record);
				},
				"followup-task-link",
			);
			link.title = "Show the sub-agent's card";
			row.append(link);
		}
		if (this.view.running && !(state.route === "steer" && state.delivered))
			row.append(this.rerouteMenu(id, state.route));
		const before = element.querySelector(".message-actions, .message-time");
		element.insertBefore(
			row,
			element.querySelector(":scope > .followup-actions") || before,
		);
		if (state.side?.status === "done" && state.side.text) {
			const reply = el("div", "side-answer markdown");
			reply.setAttribute("role", "note");
			reply.setAttribute("aria-label", "Answer on the side");
			reply.innerHTML = renderMarkdown(state.side.text);
			element.insertBefore(reply, before);
		}
	}

	/** "Change ▾". @param {string} id @param {string} current */
	rerouteMenu(id, current) {
		const trigger = el("button", "followup-change");
		trigger.setAttribute("type", "button");
		trigger.append(
			el("span", undefined, "Change"),
			icon("chevron-down", { size: "sm" }),
		);
		trigger.title = "Send this somewhere else";
		trigger.addEventListener("click", async () => {
			const choices = REROUTES.filter((choice) => choice.route !== current);
			const picked = await this.view.context.menu({
				title: "Send this somewhere else",
				items: choices.map((choice) => ({
					label: choice.label,
					description: choice.hint,
				})),
			});
			if (typeof picked === "number")
				void this.reroute(id, choices[picked].route);
		});
		return trigger;
	}

	/** @param {string} id @param {string} route */
	async reroute(id, route) {
		try {
			await this.view.call("chat.reroute", { messageId: id, route });
			await this.view.refreshQueue();
		} catch (error) {
			this.view.setBanner(String(/** @type {any} */ (error).message), "error");
		}
	}

	/** @param {any[]} items */
	setQueue(items) {
		this.queue = Array.isArray(items) ? items : [];
		for (const item of this.queue) this.pending.delete(item.id);
		this.renderQueue();
	}

	renderQueue() {
		const visible = [...this.queue];
		for (const [id, queued] of this.pending)
			if (!visible.some((item) => item.id === id))
				visible.push({
					id,
					prompt: queued.text,
					images: queued.images,
					delivery: queued.delivery,
					sending: true,
				});
		const after = visible.filter(
			(item) => item.delivery !== "next_step" && item.delivery !== "auto",
		);
		this.renderWaiting(visible.filter((item) => !after.includes(item)));
		this.queueBox.replaceChildren();
		this.queueBox.hidden = after.length === 0;
		if (!after.length) return;
		after.forEach((item, index) => {
			const row = el("div", "steering-row");
			row.dataset.messageId = item.id;
			const when = el(
				"span",
				"steering-when",
				item.sending
					? "Sending…"
					: this.routes.has(item.id)
						? followUpRouteLine({ route: "queue" }).text
						: "Starts after this run",
			);
			const label =
				item.prompt ||
				(item.images?.length === 1
					? "Attached image"
					: `${item.images?.length || 0} attached images`);
			const place = el("span", "steering-place", String(index + 1));
			place.setAttribute("aria-hidden", "true");
			const text = el("span", "steering-text", label);
			text.title = label;
			const actions = el("span", "steering-actions");
			if (!item.sending && after.length > 1) {
				row.draggable = true;
				row.title = "Drag to change the order";
				row.addEventListener("dragstart", (event) => {
					event.dataTransfer?.setData("text/x-hitchquill-queued", item.id);
					if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
					row.classList.add("dragging");
				});
				row.addEventListener("dragend", () => row.classList.remove("dragging"));
				row.addEventListener("dragover", (event) => {
					if (!event.dataTransfer?.types.includes("text/x-hitchquill-queued"))
						return;
					event.preventDefault();
					event.dataTransfer.dropEffect = "move";
				});
				row.addEventListener("drop", (event) => {
					const moved = event.dataTransfer?.getData("text/x-hitchquill-queued");
					if (!moved || moved === item.id) return;
					event.preventDefault();
					void this.move(moved, index);
				});
			}
			if (!item.sending) {
				const steer = btn(
					"Steer now",
					() => void this.reroute(item.id, "steer"),
					"t-btn t-ghost steering-steer-now",
				);
				steer.title = "Send it to this run at its next step instead";
				actions.append(steer);
			}
			const iconButton = (
				/** @type {string} */ name,
				/** @type {string} */ title,
				/** @type {() => void} */ run,
			) => {
				const node = /** @type {HTMLButtonElement} */ (
					el("button", "t-icon-btn")
				);
				node.type = "button";
				node.innerHTML = iconSvg(name, { size: "sm" });
				node.title = title;
				node.setAttribute("aria-label", title);
				node.addEventListener("click", run);
				actions.append(node);
				return node;
			};
			const edit = iconButton(
				"edit",
				"Edit in the message box",
				() => void this.toComposer(item),
			);
			edit.disabled =
				Boolean(item.sending) || (!item.prompt && !item.images?.length);
			if (item.images?.length) {
				const count = el(
					"span",
					"steering-image-count",
					`🖼 ${item.images.length}`,
				);
				count.title =
					item.images.length === 1
						? "1 image attached"
						: `${item.images.length} images attached`;
				text.after(count);
			}
			const remove = iconButton(
				"trash",
				"Remove message",
				() => void this.remove(item.id),
			);
			remove.disabled = Boolean(item.sending);
			row.append(place, text, when, actions);
			this.queueBox.append(row);
		});
		const ready = after.filter(
			(item) => !item.sending && (item.prompt || item.images?.length),
		);
		if (ready.length > 1) {
			const footer = el("div", "steering-footer");
			const combine = btn(
				"Combine into one",
				() => void this.combine(ready),
				"t-btn t-ghost",
			);
			combine.title = "Send them together as one message when this run ends";
			footer.append(
				el(
					"span",
					undefined,
					`${ready.length} queued · each starts on its own when the one before ends`,
				),
				combine,
			);
			this.queueBox.append(footer);
		}
	}

	/** Notes for the next step wait in the conversation. @param {any[]} items */
	renderWaiting(items) {
		for (const item of items) {
			let element = this.messageFor(item.id);
			if (!element && item.prompt) {
				element = this.t.addMessage(item.prompt, "user", {
					id: item.id,
					actions: false,
					images: item.images,
				}).element;
				this.placeSide(item.id, this.view.activeRunId);
			}
			if (!element || element.querySelector(":scope > .followup-actions"))
				continue;
			element.classList.add("waiting-steer");
			if (item.sending) continue;
			const actions = el("div", "followup-actions");
			actions.append(
				btn(
					"Interrupt and send now",
					() =>
						void this.view
							.call("chat.interrupt", { messageId: item.id })
							.catch((error) =>
								this.view.setBanner(String(error.message), "error"),
							),
					"t-btn t-ghost",
				),
				btn(
					"Remove",
					() => {
						element?.remove();
						void this.remove(item.id);
					},
					"t-btn t-ghost",
				),
			);
			element.append(actions);
		}
	}

	/** @param {string} id @param {number} position */
	async move(id, position) {
		const moving = this.queue.find((item) => item.id === id);
		if (!moving) return;
		const rest = this.queue.filter((item) => item.id !== id);
		rest.splice(position, 0, moving);
		this.queue = rest;
		this.renderQueue();
		await this.view
			.call("chat.queueMove", { messageId: id, position })
			.catch((error) => this.view.setBanner(String(error.message), "error"));
	}

	/** @param {string} id */
	async remove(id) {
		this.pending.delete(id);
		this.queue = this.queue.filter((item) => item.id !== id);
		this.renderQueue();
		await this.view
			.call("chat.queueRemove", { messageId: id })
			.catch((error) => this.view.setBanner(String(error.message), "error"));
	}

	/** @param {any} item */
	async toComposer(item) {
		await this.remove(item.id);
		this.view.composer.fill(item.prompt || "", item.images || []);
	}

	/** @param {any[]} items */
	async combine(items) {
		const [first, ...rest] = items;
		const prompt = items
			.map((item) => item.prompt)
			.filter(Boolean)
			.join("\n\n");
		try {
			await this.view.call("chat.queueEdit", { messageId: first.id, prompt });
			for (const item of rest)
				await this.view.call("chat.queueRemove", { messageId: item.id });
			await this.view.refreshQueue();
		} catch (error) {
			this.view.setBanner(String(/** @type {any} */ (error).message), "error");
		}
	}
}
