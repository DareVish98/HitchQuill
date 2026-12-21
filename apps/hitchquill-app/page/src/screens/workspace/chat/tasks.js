// Sub-agents a run starts: a card each in the work log (model, live steps,
// elapsed time, View output, Cancel, Retry) and the "2 sub-agents running"
// chip by the composer with its list.
import {
	condenseSubagentSteps,
	isFailedStep,
	modelDisplayName,
	shortenPaths,
	subagentStepCounts,
} from "@media/chat-ui.mjs";
import { btn, el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

const CARD_PREVIEW_LIMIT = 240;

/** @param {string} text */
const preview = (text) =>
	text.length > CARD_PREVIEW_LIMIT
		? `${text.slice(0, CARD_PREVIEW_LIMIT)}…`
		: text;

/** "Ran git" for "run: git status". @param {string} description @param {boolean} inProgress */
export function verbPhraseForStep(description, inProgress) {
	const run = description.match(/^run: (\S+)/);
	if (run) return `${inProgress ? "Running" : "Ran"} ${run[1]}`;
	const read = description.match(/^readFile: ([\s\S]+)$/);
	if (read) return `${inProgress ? "Reading" : "Read"} ${read[1]}`;
	const write = description.match(/^writeFile: ([\s\S]+)$/);
	if (write) return `${inProgress ? "Writing" : "Wrote"} ${write[1]}`;
	const edit = description.match(/^(?:applyPatch|searchReplace): ([\s\S]+)$/);
	if (edit) return `${inProgress ? "Editing" : "Edited"} ${edit[1]}`;
	const task = description.match(/^task \([^)]*\): ([\s\S]+)$/);
	if (task) return `${inProgress ? "Delegating" : "Delegated"}: ${task[1]}`;
	return description;
}

/** One line of a sub-agent's feed. @param {any} item */
function feedItem(item) {
	const entry = el("li");
	if (item.thinking) {
		entry.className = "task-thinking";
		entry.textContent = `Thinking · ${item.message.replace(/\s+/g, " ").slice(0, 240)}`;
		entry.title = item.message;
		return entry;
	}
	const separator = item.message.indexOf("::");
	const head =
		separator === -1 ? item.message : item.message.slice(0, separator);
	const running = head.match(/^Running ([\s\S]+)$/);
	const finished = head.match(/^Finished ([\s\S]+)$/);
	entry.textContent = shortenPaths(
		running
			? verbPhraseForStep(running[1], true)
			: finished
				? verbPhraseForStep(finished[1], false)
				: head,
	);
	if (entry.textContent !== item.message) entry.title = item.message;
	if (isFailedStep(item)) entry.className = "task-failed";
	return entry;
}

export class Tasks {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
		this.indicator = view.$("multitask-indicator");
		this.popover = view.$("multitask-popover");
		/** @type {Set<string>} */
		this.running = new Set();
		this.indicator.addEventListener("click", () =>
			this.setOpen(this.popover.hidden),
		);
		this.clock = setInterval(() => {
			for (const record of this.t.taskCards.values())
				if (!record.finished) this.stats(record);
		}, 1000);
	}

	get t() {
		return this.view.transcript;
	}

	dispose() {
		clearInterval(this.clock);
	}

	reset() {
		this.running.clear();
		this.refresh();
	}

	/** @param {boolean} open */
	setOpen(open) {
		this.popover.hidden = !open;
		this.indicator.setAttribute("aria-expanded", String(open));
		if (open) this.renderPopover();
	}

	refresh() {
		const count = this.running.size;
		this.indicator.hidden = !count;
		if (!count) {
			this.setOpen(false);
			return;
		}
		this.indicator.textContent = `${count} sub-agent${count === 1 ? "" : "s"} running`;
		this.indicator.title = "Click to see what's running";
		if (!this.popover.hidden) this.renderPopover();
	}

	renderPopover() {
		this.popover.replaceChildren();
		if (!this.running.size) {
			this.popover.append(el("p", undefined, "No sub-agents running."));
			return;
		}
		this.popover.append(
			el(
				"strong",
				undefined,
				`${this.running.size} sub-agent${this.running.size === 1 ? "" : "s"} running`,
			),
		);
		const list = el("div", "multitask-popover-list");
		for (const taskId of this.running) {
			const record = this.t.taskCards.get(taskId);
			list.append(
				btn(
					record?.title.textContent || taskId,
					() => {
						this.setOpen(false);
						if (record) this.focus(record);
						else void this.viewOutput(taskId, taskId);
					},
					"multitask-popover-item",
				),
			);
		}
		this.popover.append(list);
	}

	/** @param {any} record */
	focus(record) {
		record.details.open = true;
		if (record.detailGroup) record.detailGroup.open = true;
		record.details.scrollIntoView({ block: "start" });
		record.details.classList.remove("just-jumped-to");
		void record.details.offsetWidth;
		record.details.classList.add("just-jumped-to");
		setTimeout(() => record.details.classList.remove("just-jumped-to"), 1400);
		record.summary.focus({ preventScroll: true });
	}

	/** @param {string} taskId @param {string} title */
	async viewOutput(taskId, title) {
		try {
			const detail = await this.view.call("chat.taskDetail", { taskId }, false);
			this.view.showDocument(
				title,
				detail.result ||
					detail.error ||
					(detail.status === "running"
						? "Still working. Nothing to show yet."
						: "No output was recorded."),
			);
		} catch (error) {
			this.view.setBanner(String(/** @type {any} */ (error).message), "error");
		}
	}

	/** @param {any} record */
	stats(record) {
		if (!record.stats) return;
		const merged = condenseSubagentSteps(record.feed ?? []);
		const steps = merged.filter(
			(/** @type {any} */ item) => !item.thinking,
		).length;
		const seconds = Math.max(
			0,
			Math.round(
				((record.endedAt ?? Date.now()) - (record.startedAt ?? Date.now())) /
					1000,
			),
		);
		const elapsed =
			seconds >= 60
				? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
				: `${seconds}s`;
		record.stats.textContent = [
			steps ? `${steps} step${steps === 1 ? "" : "s"}` : "",
			...subagentStepCounts(merged).slice(0, 2),
			elapsed,
		]
			.filter(Boolean)
			.join(" · ");
	}

	/** @param {any} record */
	renderFeed(record) {
		const near =
			record.log.scrollHeight - record.log.scrollTop - record.log.clientHeight <
			24;
		record.log.replaceChildren(
			...condenseSubagentSteps(record.feed ?? []).map(feedItem),
		);
		if (near) record.log.scrollTop = record.log.scrollHeight;
	}

	/** @param {any} task */
	create(task) {
		const record = /** @type {any} */ (
			this.t.card(task.title || task.taskId || "Task", "", "task-card", false)
		);
		record.taskId = task.taskId;
		record.startedAt = Date.now();
		if (task.model) {
			const badge = el(
				"span",
				"card-model-badge",
				modelDisplayName(task.model),
			);
			badge.title = task.model;
			record.title.after(badge);
		}
		record.stats = el("span", "card-task-stats");
		record.title.after(record.stats);
		const group = /** @type {HTMLDetailsElement} */ (
			el("details", "card tool-group")
		);
		group.addEventListener("toggle", () => {
			if (!group.open) record.stepsTouched = true;
		});
		const summary = el("summary");
		summary.append(el("span", "tool-group-title", "Subagent steps"));
		const log = el("ol", "task-log");
		log.setAttribute("aria-label", "Subagent activity");
		const detailBody = el("div", "card-body tool-group-body");
		group.append(summary, log, detailBody);
		record.content.before(group);
		record.detailGroup = group;
		record.detailBody = detailBody;
		record.log = log;
		record.details.addEventListener("toggle", () => {
			if (record.details.open) record.userOpened = true;
			if (record.details.open && !record.stepsTouched) group.open = true;
			if (record.details.open) this.renderFeed(record);
			if (record.details.open && !record.feed?.length) {
				detailBody.replaceChildren(
					el(
						"div",
						"card-meta",
						record.finished
							? "No steps were recorded for this run."
							: "Waiting for the subagent to report its first step…",
					),
				);
			} else detailBody.replaceChildren();
		});
		this.t.taskCards.set(task.taskId, record);
		return record;
	}

	/** @param {any} record */
	actions(record) {
		let actions = record.details.querySelector(".card-actions");
		if (actions) return actions;
		actions = el("div", "card-actions");
		record.detailGroup.before(actions);
		return actions;
	}

	/** @param {any} task @param {boolean} [replay] */
	update(task, replay = false) {
		if (!task?.taskId) return;
		let record = this.t.taskCards.get(task.taskId);
		if (record?.terminal && task.type === "started") {
			record.terminal = false;
			record.finished = false;
			record.endedAt = undefined;
			record.content.textContent = "";
			for (const button of record.details.querySelectorAll(
				".card-actions button",
			))
				if (button.textContent === "Retry") button.remove();
		}
		if (
			record?.terminal &&
			(task.type === "started" || task.type === "progress")
		)
			return;
		if (!record) record = this.create(task);
		if (task.title) record.title.textContent = task.title;
		if (replay) record.startedAt = undefined;
		if (task.type === "progress" && task.message) {
			record.feed ??= [];
			record.feed.push({
				message: task.message,
				thinking: task.kind === "thinking",
			});
			if (record.feed.length > 400) record.feed.shift();
			if (record.details.open) this.renderFeed(record);
		}
		const finished = task.type === "completed" || task.type === "failed";
		if (finished) {
			record.finished = true;
			record.endedAt = Date.now();
			if (task.type === "completed" && !record.userOpened)
				record.details.open = false;
		}
		this.stats(record);
		if (task.result) record.content.textContent = preview(String(task.result));
		if (task.error) record.content.textContent = preview(String(task.error));
		const echoesTitle =
			task.type === "progress" &&
			String(task.message ?? "")
				.trim()
				.toLowerCase() ===
				`${record.title.textContent ?? ""} running`.trim().toLowerCase();
		record.meta.textContent =
			task.type === "completed"
				? "Complete"
				: task.type === "failed"
					? task.interrupted
						? "Interrupted"
						: "Failed"
					: task.type === "progress" && echoesTitle
						? record.meta.textContent && record.meta.textContent !== "Queued"
							? record.meta.textContent
							: "Working…"
						: task.type === "progress" &&
								task.message &&
								task.kind !== "thinking"
							? shortenPaths(task.message)
							: task.type === "started"
								? "Queued"
								: record.meta.textContent || "Running";
		const title = () => record.title.textContent || task.taskId;
		if (
			!record.details.querySelector(".card-actions") &&
			(!finished || task.result || task.error)
		) {
			const actions = this.actions(record);
			actions.append(
				btn("View output", () => void this.viewOutput(task.taskId, title())),
			);
			if (!finished) {
				const cancel = btn("Cancel", () => {
					const minutes =
						(Date.now() - (record.startedAt ?? Date.now())) / 60_000;
					if (minutes >= 1 && !cancel.dataset.armed) {
						cancel.dataset.armed = "true";
						cancel.textContent = "Confirm cancel";
						setTimeout(() => {
							delete cancel.dataset.armed;
							cancel.textContent = "Cancel";
						}, 4000);
						return;
					}
					this.running.delete(task.taskId);
					this.refresh();
					record.meta.textContent = "Cancelling…";
					cancel.disabled = true;
					void this.view
						.call("chat.taskCancel", { taskId: task.taskId }, false)
						.catch((error) => {
							cancel.disabled = false;
							this.view.setBanner(String(error.message), "error");
						});
				});
				cancel.dataset.role = "cancel";
				actions.append(cancel);
			}
		}
		if (finished) {
			record.terminal = true;
			for (const button of record.details.querySelectorAll(
				'[data-role="cancel"]',
			))
				button.remove();
			if (task.type === "failed" && String(task.taskId).startsWith("task-")) {
				const actions = this.actions(record);
				actions.append(
					btn("Retry", () => {
						void this.view
							.call("chat.taskRetry", { taskId: task.taskId }, false)
							.catch((error) =>
								this.view.setBanner(String(error.message), "error"),
							);
					}),
				);
			}
			this.running.delete(task.taskId);
			this.t.setStepState(record, task.type === "failed" ? "failed" : "done");
		} else {
			if (!replay) this.running.add(task.taskId);
			this.t.setStepState(record, "running");
		}
		this.refresh();
	}
}
