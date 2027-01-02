// What waits on the person, answered in place: approvals (this time, always
// with a scoped pattern, in the sandbox, deny with a note; a message to post
// they can rewrite; how long an app stays allowed), questions (one or
// several, picked or typed) and proposed edits with their diff.

import {
	approvalChoiceLabels,
	clarificationChoiceLabel,
	clarificationQuestions,
	diffCreatesFile,
	grantChoices,
	highlightCode,
	numberedDiffLines,
	summarizeClarificationAnswers,
} from "@media/chat-ui.mjs";
import { icon } from "@media/icons.mjs";
import { policyFor } from "../../../here.js";
import { btn, el } from "./transcript.js";

/** @typedef {import("./view.js").ChatView} ChatView */

export const APPROVAL_QUESTIONS = {
	execute: "Run this command?",
	write: "Apply this edit?",
	network: "Allow network access?",
	git: "Allow this Git operation?",
	secret: "Allow access to a secret?",
	mcp: "Allow this connector call?",
	browser: "Allow this browser action?",
	integration: "Allow this integration?",
	budget: "Spend limit reached. Continue?",
};
export const BUSINESS_APPROVAL_QUESTIONS = {
	execute: "HitchQuill would like to run a step on your computer. Allow it?",
	write: "HitchQuill would like to change a file. Allow it?",
	network: "HitchQuill would like to use the internet. Allow it?",
	git: "HitchQuill would like to save or share your work. Allow it?",
	secret: "HitchQuill needs to use a saved password or key. Allow it?",
	mcp: "HitchQuill would like to use one of your connected tools. Allow it?",
	browser: "HitchQuill would like to use the browser. Allow it?",
	integration: "HitchQuill would like to use a connected service. Allow it?",
	budget: "This chat reached its spend limit. Keep going?",
};
const SUBJECT_QUESTIONS = {
	"app-view": "Allow screenshots of an app?",
	"app-control": "Allow HitchQuill to control an app?",
	"browser-tabs": "Allow HitchQuill to see your browser tabs?",
};
const BUSINESS_SUBJECT_QUESTIONS = {
	"app-view":
		"HitchQuill would like to look at an app on your computer. Allow it?",
	"app-control":
		"HitchQuill would like to use an app on your computer for you. Allow it?",
	"browser-tabs":
		"HitchQuill would like to see which web pages you have open. Allow it?",
};
const GRANT_EFFECTS = {
	execute: ["execute"],
	write: ["write"],
	network: ["network"],
	git: ["git"],
	secret: ["secret"],
};
export const GRANT_MINUTE_CHOICES = [15, 30, 60, 120, 240, 480];
const INSTRUCTIONS_DIFF_HEADING = "What changes in its instructions:";

/** "30 minutes", "2 hours". @param {number} minutes */
export function grantTimeLabel(minutes) {
	if (minutes < 60) return `${minutes} minutes`;
	const hours = minutes / 60;
	return Number.isInteger(hours)
		? `${hours} hour${hours === 1 ? "" : "s"}`
		: `${minutes} minutes`;
}

/** The question an approval asks. @param {any} event @param {boolean} business */
export function approvalQuestion(event, business) {
	/** @type {Record<string, string>} */
	const subjects = business ? BUSINESS_SUBJECT_QUESTIONS : SUBJECT_QUESTIONS;
	/** @type {Record<string, string>} */
	const effects = business ? BUSINESS_APPROVAL_QUESTIONS : APPROVAL_QUESTIONS;
	return (
		(event.post ? "Post this message?" : undefined) ||
		subjects[event.subject] ||
		effects[event.effect] ||
		event.reason ||
		"HitchQuill needs permission to continue."
	);
}

/** @param {KeyboardEvent} event */
export const composing = (event) => event.isComposing || event.keyCode === 229;

export class Approvals {
	/** @param {ChatView} view */
	constructor(view) {
		this.view = view;
	}

	get t() {
		return this.view.transcript;
	}

	/** An approval the run waits on. @param {any} event @param {string} runId */
	approval(event, runId) {
		const t = this.t;
		const key = event.requestId;
		if (t.approvalCards.has(key)) return;
		const diff = event.effect === "write" ? t.diffCards.get(key) : undefined;
		if (diff && !diff.applied) {
			// The diff card is the approval for a write.
			t.setStepState(diff, "waiting");
			diff.meta.textContent = "Needs approval";
			this.titleDiff(diff, false);
			this.promote(diff);
			this.view.setActivity(
				`Waiting for approval: edit ${diff.paths?.[0] || "files"}`,
				"waiting",
			);
			this.view.updateThreadState();
			return;
		}
		t.finishReasoning();
		t.finishStream();
		const business = this.view.business;
		const existing = t.toolCards.get(key);
		const turn =
			existing?.details.closest(".turn")?.turnRecord ?? t.turnFor(runId);
		if (existing) {
			existing.details.classList.add("needs-approval");
			existing.meta.textContent = "Needs approval";
			t.setStepState(existing, "waiting");
		}
		const commandText = event.command
			? [event.command, ...(event.args || [])].join(" ")
			: "";
		const block = el("section", "approval-block");
		block.setAttribute("role", "group");
		block.setAttribute("aria-label", "Approval request");
		block.tabIndex = -1;
		const question = el(
			"h3",
			"approval-question",
			approvalQuestion(event, business),
		);
		block.append(question);
		/** @type {HTMLElement | undefined} */
		let reasonNote;
		if (event.reason && event.reason !== question.textContent) {
			const [summary, diffText] = String(event.reason).split(
				`\n\n${INSTRUCTIONS_DIFF_HEADING}\n`,
			);
			reasonNote = el("p", "approval-note", summary);
			block.append(reasonNote);
			if (diffText) {
				const pre = el("pre", "approval-command approval-prompt-diff");
				for (const line of diffText.split("\n"))
					pre.append(
						el(
							"span",
							line.startsWith("+ ")
								? "diff-added"
								: line.startsWith("- ")
									? "diff-deleted"
									: "",
							`${line}\n`,
						),
					);
				block.append(
					el(
						"p",
						"approval-note approval-prompt-diff-label",
						INSTRUCTIONS_DIFF_HEADING,
					),
					pre,
				);
			}
		}
		if (commandText) {
			const command = el("pre", "approval-command", commandText);
			if (business) {
				const more = el("details", "approval-more");
				more.append(el("summary", undefined, "Show the exact step"), command);
				block.append(more);
			} else block.append(command);
		}
		/** @type {HTMLTextAreaElement | undefined} */
		let postBox;
		if (event.post && typeof event.post.message === "string") {
			const fieldBox = el("div", "approval-post");
			const label = /** @type {HTMLLabelElement} */ (
				el(
					"label",
					"approval-post-label",
					event.post.where
						? `Message to ${event.post.where} (you can edit it)`
						: "Message (you can edit it)",
				)
			);
			postBox = /** @type {HTMLTextAreaElement} */ (
				el("textarea", "approval-post-text")
			);
			postBox.id = `approval-post-${event.requestId}`;
			label.htmlFor = postBox.id;
			postBox.rows = Math.min(
				16,
				Math.max(5, event.post.message.split("\n").length + 1),
			);
			postBox.maxLength = 40000;
			postBox.value = event.post.message;
			fieldBox.append(label, postBox);
			block.append(fieldBox);
		}
		const diffSlot = el("div", "approval-diff");
		diffSlot.hidden = true;
		block.append(diffSlot);
		/** @type {HTMLSelectElement | undefined} */
		let grantSelect;
		// A chat on a computer reached from a browser tab: standing approvals
		// (a time to keep allowing, "always") are given at the computer, so
		// only "this time" is offered here (remote.ts).
		const atComputer =
			policyFor({
				...(this.view.folder ? { folder: this.view.folder } : {}),
				...(this.view.sessionId ? { sessionId: this.view.sessionId } : {}),
			}) === "computer";
		if (
			!atComputer &&
			["app-control", "app-view", "browser-tabs"].includes(event.subject)
		) {
			const row = el("div", "approval-grant-time");
			const label = /** @type {HTMLLabelElement} */ (
				el("label", undefined, "Keep allowed for")
			);
			const select = /** @type {HTMLSelectElement} */ (
				el("select", "approval-grant-time-select")
			);
			select.id = `approval-grant-time-${event.requestId}`;
			label.htmlFor = select.id;
			const current = Number.isInteger(event.grantMinutes)
				? event.grantMinutes
				: this.view.grantMinutes;
			for (const minutes of [
				...new Set([...GRANT_MINUTE_CHOICES, current]),
			].sort((a, b) => a - b)) {
				const option = /** @type {HTMLOptionElement} */ (
					el("option", undefined, grantTimeLabel(minutes))
				);
				option.value = String(minutes);
				select.append(option);
			}
			select.value = String(current);
			select.addEventListener("change", () => {
				const minutes = Number(select.value);
				if (reasonNote)
					reasonNote.textContent = (reasonNote.textContent ?? "").replace(
						/\b\d+ (quiet )?minutes\b/g,
						(_, quiet) => `${minutes} ${quiet || ""}minutes`,
					);
			});
			grantSelect = select;
			row.append(
				label,
				select,
				el("span", "approval-note", "in this chat, after you last use it"),
			);
			block.append(row);
		}
		const actions = el("div", "card-actions approval-actions");
		const decide = (/** @type {Record<string, unknown>} */ choice) => {
			if (actions.dataset.decided) return;
			actions.dataset.decided = "true";
			/** @type {HTMLButtonElement} */ for (const control of block.querySelectorAll(
				"button, textarea, select",
			))
				control.disabled = true;
			this.view.setStatus("Sending decision…");
			const minutes = grantSelect ? Number(grantSelect.value) : Number.NaN;
			void this.view
				.call("chat.decide", {
					runId,
					requestId: event.requestId,
					...choice,
					...(Number.isInteger(minutes) ? { grantMinutes: minutes } : {}),
				})
				.catch((error) => {
					delete actions.dataset.decided;
					/** @type {HTMLButtonElement} */ for (const control of block.querySelectorAll(
						"button, textarea, select",
					))
						control.disabled = false;
					this.view.setBanner(String(error.message || error), "error");
				});
		};
		const button = (
			/** @type {string} */ label,
			/** @type {() => void} */ run,
			primary = false,
		) => {
			const node = btn(label, run, primary ? "t-btn t-primary" : "t-btn");
			actions.append(node);
			return node;
		};
		const labels = approvalChoiceLabels(event);
		/** @type {HTMLButtonElement} */
		let allow;
		if (event.command) {
			allow = button(
				labels.allow,
				() => decide({ decision: "approve", choice: "this-time" }),
				true,
			);
			const grants = grantChoices(event.grantOptions);
			if (atComputer) {
				if (event.choices?.includes("always"))
					actions.append(
						el(
							"span",
							"approval-note",
							"Always allowing is set in HitchQuill on the computer",
						),
					);
			} else if (grants.length && event.choices?.includes("always")) {
				const wrap = el("span", "approval-grant");
				const trigger = el("button", "t-btn");
				trigger.setAttribute("type", "button");
				trigger.setAttribute("aria-haspopup", "menu");
				trigger.setAttribute("aria-expanded", "false");
				trigger.append("Always allow", icon("chevron-down", { size: "sm" }));
				const menu = el("div", "t-menu approval-grant-menu");
				menu.setAttribute("role", "menu");
				menu.setAttribute("aria-label", "Always allow");
				menu.hidden = true;
				const setOpen = (/** @type {boolean} */ open) => {
					menu.hidden = !open;
					trigger.setAttribute("aria-expanded", String(open));
					if (open)
						/** @type {HTMLElement} */ (menu.querySelector("button"))?.focus();
				};
				for (const grant of grants) {
					const item = el("button");
					item.setAttribute("type", "button");
					item.setAttribute("role", "menuitem");
					item.append(
						el("span", undefined, grant.label),
						el("code", undefined, grant.commandPattern),
					);
					item.addEventListener("click", () => {
						setOpen(false);
						decide({
							decision: "approve",
							choice: "always",
							grant: {
								commandPattern: grant.commandPattern,
								effects: GRANT_EFFECTS[
									/** @type {keyof typeof GRANT_EFFECTS} */ (event.effect)
								] || ["execute"],
							},
						});
					});
					menu.append(item);
				}
				trigger.addEventListener("click", () => setOpen(menu.hidden));
				menu.addEventListener("keydown", (keyEvent) => {
					const items = /** @type {HTMLElement[]} */ ([
						...menu.querySelectorAll("button"),
					]);
					const index = items.indexOf(
						/** @type {HTMLElement} */ (this.view.root.activeElement),
					);
					if (keyEvent.key === "Escape") {
						keyEvent.preventDefault();
						keyEvent.stopPropagation();
						setOpen(false);
						trigger.focus();
					} else if (
						keyEvent.key === "ArrowDown" ||
						keyEvent.key === "ArrowUp"
					) {
						keyEvent.preventDefault();
						const step = keyEvent.key === "ArrowDown" ? 1 : -1;
						items[(index + step + items.length) % items.length]?.focus();
					}
				});
				block.addEventListener("focusout", (focusEvent) => {
					if (!wrap.contains(/** @type {Node} */ (focusEvent.relatedTarget)))
						setOpen(false);
				});
				wrap.append(trigger, menu);
				actions.append(wrap);
			} else if (event.choices?.includes("always"))
				button(labels.always, () =>
					decide({ decision: "approve", choice: "always" }),
				);
			if (event.choices?.includes("sandbox"))
				button(labels.sandbox, () =>
					decide({ decision: "approve", choice: "sandbox" }),
				);
		} else {
			allow = button(
				labels.allow,
				() => {
					const textValue = postBox ? postBox.value : undefined;
					decide({
						decision: "approve",
						...(textValue !== undefined && textValue !== event.post.message
							? { editedMessage: textValue }
							: {}),
					});
				},
				true,
			);
			if (postBox)
				postBox.addEventListener("input", () => {
					allow.disabled = !postBox?.value.trim();
				});
		}
		const denyPlain = () => decide({ decision: "deny", choice: "deny" });
		const feedback = el("form", "approval-feedback");
		feedback.hidden = true;
		const reason = /** @type {HTMLTextAreaElement} */ (el("textarea"));
		reason.rows = 2;
		reason.maxLength = 2000;
		reason.placeholder = "Tell HitchQuill what to do instead…";
		reason.setAttribute("aria-label", "Tell HitchQuill what to do instead");
		const feedbackActions = el("div", "card-actions");
		const sendDeny = el("button", "t-btn t-primary", "Deny and send");
		sendDeny.setAttribute("type", "submit");
		feedbackActions.append(
			sendDeny,
			btn("Just deny", denyPlain, "t-btn t-ghost"),
			el("span", "approval-keys", "↵ deny with note · Esc deny"),
		);
		feedback.append(reason, feedbackActions);
		feedback.addEventListener("submit", (submitEvent) => {
			submitEvent.preventDefault();
			const note = reason.value.trim();
			decide({
				decision: "deny",
				choice: "deny",
				...(note ? { reason: note } : {}),
			});
		});
		reason.addEventListener("keydown", (keyEvent) => {
			if (composing(keyEvent)) return;
			if (keyEvent.key === "Enter" && !keyEvent.shiftKey) {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				/** @type {HTMLFormElement} */ (feedback).requestSubmit();
			} else if (keyEvent.key === "Escape") {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				denyPlain();
			}
		});
		const deny = button(labels.deny, () => {
			if (actions.dataset.decided) return;
			feedback.hidden = false;
			deny.setAttribute("aria-expanded", "true");
			reason.focus();
		});
		deny.classList.add("t-ghost");
		deny.setAttribute("aria-expanded", "false");
		actions.append(
			el(
				"span",
				"approval-keys",
				`${this.view.mac ? "⌘↵" : "Ctrl+Enter"} allow once · Esc deny`,
			),
		);
		block.append(actions, feedback);
		block.addEventListener("keydown", (keyEvent) => {
			if (actions.dataset.decided) return;
			if (keyEvent.key === "Enter" && (keyEvent.metaKey || keyEvent.ctrlKey)) {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				allow.click();
			} else if (keyEvent.key === "Escape") {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				denyPlain();
			}
		});
		turn.attention.append(block);
		const record = {
			block,
			details: block,
			toolRecord: existing,
			turn,
			diffSlot,
			reason: event.reason,
		};
		t.approvalCards.set(key, record);
		if (diff) this.embedDiff(diff, record);
		if (turn.state === "live") turn.state = "waiting";
		t.updateWorklog(turn);
		this.view.setActivity(
			commandText
				? `Waiting for approval: ${commandText}`
				: `Waiting for approval: ${question.textContent}`,
			"waiting",
		);
		this.view.announce(
			`Approval needed. ${question.textContent} ${commandText}`.trim(),
		);
		this.view.updateThreadState();
		t.scrollToLatest();
	}

	/** @param {any} diff @param {any} approval */
	embedDiff(diff, approval) {
		if (!approval?.diffSlot || !diff.files?.length) return;
		approval.diffSlot.replaceChildren(buildDiffView(diff.files));
		approval.diffSlot.hidden = false;
		diff.content.querySelector(".card-actions")?.remove();
		diff.meta.textContent = "Needs approval";
		this.titleDiff(diff, false);
		this.t.setStepState(diff, "waiting");
	}

	/** The daemon's word on an approval. @param {any} event */
	result(event) {
		const t = this.t;
		const approved = event.decision === "approved";
		const record = t.approvalCards.get(event.requestId);
		if (record) {
			record.block.dataset.resolved = approved ? "approved" : "denied";
			for (const part of [
				".approval-actions",
				".approval-feedback",
				".approval-diff",
			])
				record.block.querySelector(part)?.remove();
			record.block.removeAttribute("tabindex");
			const outcome = el("p", "approval-outcome");
			outcome.append(
				icon(approved ? "check" : "close", { size: "sm" }),
				approved
					? "Allowed"
					: // Without feedback the daemon repeats why it asked.
						event.reason && event.reason !== record.reason
						? `Denied · “${event.reason}”`
						: "Denied",
			);
			record.block.append(outcome);
			record.block.dataset.stepKind = "approval";
			record.block.dataset.requestId = event.requestId;
			record.block.dataset.state = approved ? "done" : "failed";
			t.addStep(record.block, record.turn);
			if (record.toolRecord) {
				record.toolRecord.meta.textContent = approved ? "Running" : "Rejected";
				record.toolRecord.details.classList.remove("needs-approval");
				if (approved) record.toolRecord.startedAt = Date.now();
				t.setStepState(record.toolRecord, approved ? "running" : "failed");
			}
			if (record.turn.state === "waiting" && !this.pendingIn(record.turn))
				record.turn.state = "live";
			t.updateWorklog(record.turn);
			t.approvalCards.delete(event.requestId);
			if (this.view.running && !this.view.attentionCount())
				this.view.setActivity(approved ? "Continuing…" : "Approval denied");
		}
		const diff = t.diffCards.get(event.requestId);
		if (diff) {
			diff.applied = approved;
			diff.meta.textContent = approved ? "Applied" : "Rejected";
			this.titleDiff(diff, approved);
			t.setStepState(diff, approved ? "done" : "failed");
			diff.content.querySelector(".card-actions")?.remove();
			if (diff.details.closest(".turn-attention")) {
				diff.details.open = false;
				this.demote(diff);
			}
		}
		this.view.updateThreadState();
	}

	/** @param {any} turn */
	pendingIn(turn) {
		return (
			turn.attention.querySelector(":scope > :not([data-resolved])") !== null
		);
	}

	/** A card that waits on the person leaves the folded log. @param {any} record */
	promote(record) {
		const turn = record.details.closest(".turn")?.turnRecord;
		if (!turn || record.details.parentElement === turn.attention) return;
		record.home = record.details.parentElement;
		record.homeNext = record.details.nextSibling;
		turn.attention.append(record.details);
		record.details.open = true;
		if (turn.state === "live") turn.state = "waiting";
	}

	/** @param {any} record */
	demote(record) {
		const turn = record.details.closest(".turn")?.turnRecord;
		if (!turn) return;
		if (record.home?.isConnected)
			record.home.insertBefore(record.details, record.homeNext ?? null);
		else this.t.addStep(record.details, turn);
		if (turn.state === "waiting" && !this.pendingIn(turn)) turn.state = "live";
		this.t.updateWorklog(turn);
	}

	// ---------- proposed edits ----------

	/** @param {any} event @param {string} runId */
	diffCard(event, runId) {
		const t = this.t;
		t.finishReasoning();
		t.finishStream();
		const preview = event.preview || {};
		const files = Array.isArray(preview.files) ? preview.files : [];
		const paths = files
			.map((/** @type {any} */ file) => file.path)
			.filter(Boolean);
		const primary = paths[0] || preview.path || "Proposed changes";
		const record = /** @type {any} */ (t.card("Edit", "", "diff-card", false));
		record.meta.textContent = preview.checkpointId ? "Checkpointed" : "Pending";
		record.creates = files.length > 0 && files.every(diffCreatesFile);
		record.target = files.length > 1 ? `${files.length} files` : primary;
		this.titleDiff(record, true);
		const heading = el("div", "diff-heading");
		heading.append(
			el(
				"span",
				"diff-path",
				files.length > 1
					? `${files.length} files changed · expand a file to review`
					: primary,
			),
		);
		const stats = diffStats(files);
		const summary = el("span", "diff-summary");
		summary.append(
			el("span", "diff-added", `+${stats.added}`),
			" ",
			el("span", "diff-deleted", `−${stats.deleted}`),
		);
		heading.append(summary);
		record.content.append(heading);
		record.result.replaceChildren(
			el("span", "diff-added", `+${stats.added}`),
			" ",
			el("span", "diff-deleted", `−${stats.deleted}`),
		);
		if (files.length) record.content.append(buildDiffView(files));
		const actions = el("div", "card-actions");
		const decide = (/** @type {"approve" | "deny"} */ decision) => {
			/** @type {HTMLButtonElement} */ for (const control of actions.querySelectorAll(
				"button",
			))
				control.disabled = true;
			void this.view
				.call("chat.decide", {
					runId,
					requestId: preview.requestId,
					decision,
				})
				.catch((error) => this.view.setBanner(String(error.message), "error"));
		};
		actions.append(
			btn("Apply", () => decide("approve"), "t-btn t-primary"),
			btn("Reject", () => decide("deny")),
		);
		record.content.append(actions);
		Object.assign(record.details.dataset, {
			requestId: preview.requestId || "",
			added: String(stats.added),
			deleted: String(stats.deleted),
			files: String(Math.max(1, files.length)),
			created: String(files.filter(diffCreatesFile).length),
		});
		record.files = files;
		record.paths = paths.length ? paths : [primary];
		record.applied = Boolean(preview.applied);
		t.diffCards.set(preview.requestId, record);
		t.setStepState(record, "done");
		if (preview.checkpointId)
			this.checkpoint({ id: preview.checkpointId }, record);
		const waiting = t.approvalCards.get(preview.requestId);
		if (waiting && !record.applied) this.embedDiff(record, waiting);
	}

	/** "Create notes.md" while it waits or once denied, "Created notes.md" when
	 * it is done. @param {any} record @param {boolean} done */
	titleDiff(record, done) {
		const verb = record.creates ? "Create" : "Edit";
		this.t.stepTitle(
			record.title,
			done ? `${verb}${record.creates ? "d" : "ed"}` : verb,
			record.target,
		);
	}

	/** "Checkpoint saved · Restore". @param {any} checkpoint @param {any} [record] */
	checkpoint(checkpoint, record) {
		const target =
			record ??
			[...this.t.diffCards.values()].find(
				(card) =>
					!card.checkpointId &&
					card.paths?.some((/** @type {string} */ path) =>
						checkpoint.paths?.some(
							(/** @type {string} */ saved) =>
								saved === path || saved.endsWith(`/${path}`),
						),
					),
			);
		if (!target || target.checkpointId) return;
		target.checkpointId = checkpoint.id;
		const footer = el("div", "diff-checkpoint");
		footer.append(
			el(
				"span",
				undefined,
				checkpoint.createdAt
					? `Checkpoint saved · ${new Date(checkpoint.createdAt).toLocaleTimeString()}`
					: "Checkpoint saved",
			),
		);
		const restore = btn("Restore", () => {
			restore.disabled = true;
			void this.view
				.call("chat.restore", { checkpointId: checkpoint.id }, false)
				.then(() => this.view.toast("Files restored to before this edit"))
				.catch((error) => {
					restore.disabled = false;
					this.view.setBanner(String(error.message), "error");
				});
		});
		footer.append(restore);
		target.content.append(footer);
	}

	// ---------- questions ----------

	/** @param {any} event @param {string} runId */
	clarification(event, runId) {
		const t = this.t;
		t.suppressed.add(event.requestId);
		if (t.clarificationCards.has(event.requestId)) return;
		t.finishReasoning();
		t.finishStream();
		t.eventRunId = runId;
		const questions = clarificationQuestions(event);
		const multiple =
			Array.isArray(event.questions) && event.questions.length > 0;
		const record = /** @type {any} */ (
			t.card(
				multiple && questions.length > 1
					? `HitchQuill has ${questions.length} questions`
					: "HitchQuill needs your input",
				"",
				"clarification-card",
				true,
			)
		);
		record.meta.textContent = "Waiting for answer";
		/** @type {Record<string, string | string[]>} */
		const answers = {};
		const submit = /** @type {HTMLButtonElement} */ (
			el(
				"button",
				"clarification-submit",
				multiple ? "Send answers" : "Send answer",
			)
		);
		submit.type = "button";
		submit.disabled = true;
		const send = (
			/** @type {string} */ answer,
			/** @type {any} */ perQuestion,
		) => {
			if (record.details.dataset.submitted) return;
			const value = String(answer || "").trim();
			if (!value) return;
			record.details.dataset.submitted = "true";
			for (const control of record.content.querySelectorAll(
				"button, textarea, input",
			))
				control.disabled = true;
			record.meta.textContent = "Sending…";
			void this.view
				.call("chat.answer", {
					runId,
					requestId: event.requestId,
					answer: value,
					...(perQuestion ? { answers: perQuestion } : {}),
				})
				.catch((error) => {
					delete record.details.dataset.submitted;
					for (const control of record.content.querySelectorAll(
						"button, textarea, input",
					))
						control.disabled = false;
					record.meta.textContent = "Waiting for answer";
					this.view.setBanner(String(error.message), "error");
				});
		};
		const complete = () =>
			questions.every((/** @type {any} */ item) => {
				const value = answers[item.id];
				return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim());
			});
		const sendAll = () => {
			if (!complete()) return;
			send(summarizeClarificationAnswers(questions, answers), { ...answers });
		};
		const stepped = multiple && questions.length > 1;
		/** @type {HTMLElement[]} */
		const groups = [];
		let current = 0;
		const counter = el("span", "clarification-counter");
		counter.setAttribute("aria-live", "polite");
		const stepButton = (
			/** @type {string} */ name,
			/** @type {string} */ label,
			/** @type {number} */ offset,
		) => {
			const node = /** @type {HTMLButtonElement} */ (
				el("button", "t-icon-btn clarification-step")
			);
			node.type = "button";
			node.setAttribute("aria-label", label);
			node.append(icon(name, { size: "sm" }));
			node.addEventListener("click", () => show(current + offset));
			return node;
		};
		const previous = stepButton("chevron-left", "Previous question", -1);
		const next = stepButton("chevron-right", "Next question", 1);
		const show = (/** @type {number} */ index) => {
			current = Math.max(0, Math.min(questions.length - 1, index));
			for (const [position, group] of groups.entries())
				group.hidden = position !== current;
			counter.textContent = `${current + 1}/${questions.length}`;
			previous.disabled = current === 0;
			next.disabled = current === questions.length - 1;
		};
		if (stepped) {
			const nav = el("div", "clarification-nav");
			nav.append(previous, counter, next);
			record.content.append(nav);
		}
		for (const [questionIndex, item] of questions.entries()) {
			const group = el("fieldset", "clarification-group");
			group.dataset.questionId = item.id;
			groups.push(group);
			const legend = el("legend", "clarification-question");
			if (item.header && multiple)
				legend.append(
					el("span", "t-tag clarification-header", item.header),
					" ",
				);
			legend.append(item.question);
			group.append(legend);
			const options = el("div", "card-actions clarification-options");
			if (item.multiSelect) options.setAttribute("aria-label", "Choose any");
			const other = /** @type {HTMLInputElement} */ (
				el(
					multiple ? "input" : "textarea",
					multiple ? "clarification-other" : "clarification-input",
				)
			);
			if (!multiple) /** @type {any} */ (other).rows = 2;
			other.maxLength = 4000;
			other.placeholder = multiple ? "Other…" : "Or type your own answer…";
			other.setAttribute(
				"aria-label",
				multiple ? `Other answer to: ${item.question}` : "Your answer",
			);
			const refresh = () => {
				for (const option of /** @type {NodeListOf<HTMLElement>} */ (
					options.querySelectorAll("button")
				)) {
					const value = answers[item.id];
					const chosen = Array.isArray(value)
						? value.includes(option.dataset.answer ?? "")
						: value === option.dataset.answer;
					option.setAttribute("aria-pressed", String(chosen));
					option.classList.toggle("clarification-chosen", chosen);
				}
				submit.disabled = multiple ? !complete() : !other.value.trim();
			};
			for (const [index, option] of item.options.entries()) {
				const choice = el("button", "t-btn");
				choice.setAttribute("type", "button");
				choice.dataset.answer = option.label;
				choice.append(
					el(
						"span",
						"clarification-option-label",
						clarificationChoiceLabel(
							option.label,
							multiple && item.recommended && option.label === item.recommended
								? 0
								: index,
							item.recommended,
						),
					),
				);
				if (option.description)
					choice.append(
						el("span", "clarification-option-description", option.description),
					);
				choice.addEventListener("click", () => {
					if (!multiple) return send(option.label);
					if (item.multiSelect) {
						const picked = Array.isArray(answers[item.id])
							? /** @type {string[]} */ (answers[item.id])
							: [];
						answers[item.id] = picked.includes(option.label)
							? picked.filter((value) => value !== option.label)
							: [...picked, option.label];
					} else answers[item.id] = option.label;
					other.value = "";
					refresh();
					if (questions.length === 1 && !item.multiSelect) sendAll();
					else if (stepped && !item.multiSelect) {
						if (questionIndex < questions.length - 1)
							setTimeout(() => {
								if (current === questionIndex) show(questionIndex + 1);
							}, 160);
						else if (complete()) submit.focus();
					}
				});
				options.append(choice);
			}
			other.addEventListener("input", () => {
				if (multiple) {
					const value = other.value.trim();
					if (value) answers[item.id] = item.multiSelect ? [value] : value;
					else delete answers[item.id];
				}
				refresh();
			});
			other.addEventListener("keydown", (keyEvent) => {
				if (composing(keyEvent)) return;
				if (keyEvent.key !== "Enter" || keyEvent.shiftKey) return;
				keyEvent.preventDefault();
				if (multiple) {
					if (complete()) sendAll();
					else if (questionIndex < questions.length - 1)
						show(questionIndex + 1);
				} else send(other.value, undefined);
			});
			group.append(options, other);
			record.content.append(group);
		}
		if (stepped) show(0);
		submit.addEventListener("click", () => {
			if (multiple) sendAll();
			else
				send(
					/** @type {HTMLTextAreaElement} */ (
						record.content.querySelector(".clarification-input")
					)?.value,
					undefined,
				);
		});
		record.content.append(submit);
		record.runId = runId;
		t.clarificationCards.set(event.requestId, record);
		const turn = record.details.closest(".turn")?.turnRecord;
		if (turn?.state === "live") turn.state = "waiting";
		t.updateWorklog(turn);
		this.view.setActivity(
			questions.length > 1
				? `Waiting for your answers (${questions.length} questions)…`
				: "Waiting for your answer…",
			"waiting",
		);
		this.view.announce(
			`HitchQuill asked: ${questions.map((/** @type {any} */ item) => item.question).join(" ")}`,
		);
		this.view.updateThreadState();
		t.scrollToLatest();
	}

	/** @param {any} record */
	settleClarification(record) {
		record.content.querySelector(".clarification-nav")?.remove();
		for (const group of record.content.querySelectorAll(".clarification-group"))
			group.hidden = false;
		record.details.dataset.resolved = "true";
		record.details.dataset.stepKind = "approval";
		const turn = record.details.closest(".turn")?.turnRecord;
		if (turn) {
			this.t.addStep(record.details, turn);
			if (turn.state === "waiting" && !this.pendingIn(turn))
				turn.state = "live";
			this.t.updateWorklog(turn);
		}
		this.t.setStepState(record, "done");
		this.view.updateThreadState();
	}

	/** @param {any} event */
	answered(event) {
		const record = this.t.clarificationCards.get(event.requestId);
		if (!record) return;
		record.meta.textContent = "Answered";
		const groups = [...record.content.querySelectorAll(".clarification-group")];
		const perQuestion =
			event.answers && typeof event.answers === "object" ? event.answers : null;
		for (const group of groups) {
			const raw = perQuestion
				? perQuestion[group.dataset.questionId]
				: groups.length === 1
					? event.answer
					: undefined;
			const values = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
			const matched = new Set();
			for (const button of group.querySelectorAll(
				".clarification-options button",
			)) {
				button.disabled = true;
				button.classList.remove("clarification-chosen");
				button.removeAttribute("aria-pressed");
				if (values.includes(button.dataset.answer)) {
					button.classList.add("clarification-selected");
					button.setAttribute("aria-label", `Selected: ${button.textContent}`);
					matched.add(button.dataset.answer);
				}
			}
			group
				.querySelector(".clarification-input, .clarification-other")
				?.remove();
			const custom = values.filter((value) => !matched.has(value));
			if (custom.length) {
				const answer = el("p", "clarification-custom-answer");
				answer.append(
					el("strong", undefined, "Your answer: "),
					custom.join(", "),
				);
				group.append(answer);
			}
		}
		record.content.querySelector(".clarification-submit")?.remove();
		record.details.open = true;
		this.t.clarificationCards.delete(event.requestId);
		this.settleClarification(record);
	}

	/** A run that ended leaves its questions unanswered. @param {string} [runId] */
	expire(runId) {
		for (const [key, record] of this.t.clarificationCards) {
			if (runId && record.runId !== runId) continue;
			record.meta.textContent = "No longer pending";
			for (const actions of record.content.querySelectorAll(".card-actions"))
				actions.remove();
			for (const control of record.content.querySelectorAll(
				"textarea, input, button",
			))
				control.disabled = true;
			this.t.clarificationCards.delete(key);
			this.settleClarification(record);
		}
	}
}

/** Coloured, numbered diff lines for each file. @param {any[]} files */
export function buildDiffView(files) {
	const wrapper = el(
		"div",
		`diff-view${files.length > 1 ? " diff-view-multiple" : ""}`,
	);
	for (const file of files) {
		const pre = el("pre", "diff-file");
		const language = String(file.path).split(".").pop() || "text";
		for (const line of numberedDiffLines(file.unified)) {
			const row = el("div", `diff-line diff-line-${line.kind}`);
			if (line.kind === "hunk" || line.kind === "meta")
				row.textContent = line.text;
			else {
				for (const [side, number] of [
					["old", line.oldLine],
					["new", line.newLine],
				])
					row.append(
						el(
							"span",
							`diff-line-number diff-line-number-${side}`,
							number === null ? "" : String(number),
						),
					);
				row.append(
					el(
						"span",
						"diff-marker",
						line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ",
					),
				);
				const code = el("span", "diff-code");
				code.innerHTML = highlightCode(line.text, language).html;
				row.append(code);
			}
			pre.append(row);
		}
		if (files.length === 1) {
			wrapper.append(pre);
			continue;
		}
		const section = el("details", "diff-file-section");
		const header = el("summary", "diff-file-header");
		const identity = el("span", "diff-file-identity");
		identity.append(
			el(
				"strong",
				"diff-file-name",
				String(file.path).split(/[\\/]/).pop() || file.path,
			),
			el("span", "diff-file-directory", file.path),
		);
		const stats = diffStats([file]);
		const fileStats = el("span", "diff-summary diff-file-stats");
		fileStats.append(
			el("span", "diff-added", `+${stats.added}`),
			" ",
			el("span", "diff-deleted", `−${stats.deleted}`),
		);
		header.append(identity, fileStats);
		section.append(header, pre);
		wrapper.append(section);
	}
	return wrapper;
}

/** @param {any[]} files */
export function diffStats(files) {
	let added = 0;
	let deleted = 0;
	for (const file of files)
		for (const line of String(file.unified || "").split("\n")) {
			if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
			else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
		}
	return { added, deleted };
}
