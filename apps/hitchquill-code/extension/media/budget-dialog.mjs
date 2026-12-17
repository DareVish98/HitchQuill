// The "Request more usage" dialog, shared by the chat and the Library. It shows
// the amounts the admin allows for this person's edition, takes a reason, and
// shows the answer. The wording and rules come from budget-ui.mjs and the
// status the control plane sent; nothing here decides what is approved.
import { dialogModel, resultMessage } from "./budget-ui.mjs";

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function newKey() {
	return (
		globalThis.crypto?.randomUUID?.() ??
		`${Date.now()}-${Math.random().toString(16).slice(2)}`
	);
}

/**
 * Opens the dialog over the page and returns `{ close }`.
 *
 * - `status`: the control plane's status (limits on, with `amounts`).
 * - `reason`: what the reason box starts with.
 * - `send({ amountMicros, reason, idempotencyKey })`: resolves to the HTTP
 *   answer `{ status, body }`. The same key is reused if the person retries,
 *   so a double click cannot file two requests.
 * - `onResult(result, message)`: called once a request was accepted.
 * - `onClose()`: called when the dialog goes away.
 */
export function openBudgetDialog({
	status,
	reason = "",
	send,
	onResult,
	onClose,
}) {
	const previouslyFocused = document.activeElement;
	const idempotencyKey = newKey();
	let selected = Math.min(1, Math.max(0, (status.amounts?.length ?? 1) - 1));
	let text = reason;
	let phase = "form"; // form | sending | done
	let message;

	const backdrop = el("div", "budget-backdrop");
	const dialog = el("div", "budget-dialog");
	dialog.setAttribute("role", "dialog");
	dialog.setAttribute("aria-modal", "true");
	dialog.setAttribute("aria-labelledby", "budget-dialog-title");
	backdrop.append(dialog);

	function close() {
		backdrop.remove();
		document.removeEventListener("keydown", onKey, true);
		if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
		onClose?.();
	}

	async function submit() {
		const model = dialogModel(status, selected, text);
		if (phase !== "form" || !model.canSubmit) return;
		phase = "sending";
		render();
		let result;
		try {
			result = await send({
				amountMicros: model.rows[model.selectedIndex].amountMicros,
				reason: text.trim(),
				idempotencyKey,
			});
		} catch {
			result = { status: 0, body: {} };
		}
		message = resultMessage(result, status);
		const accepted = message.kind === "approved" || message.kind === "pending";
		// A refusal or an error lets the person try again; an answer ends the form.
		phase = accepted || message.kind === "refused" ? "done" : "form";
		render();
		if (accepted) onResult?.(result, message);
	}

	function render() {
		const model = dialogModel(status, selected, text);
		const title = el("h2", undefined, model.title);
		title.id = "budget-dialog-title";
		const head = el("div");
		head.append(title, el("p", "sub", model.sub));
		const parts = [head];

		if (phase === "done") {
			const note = el("div", `budget-note budget-${message.kind}`);
			note.setAttribute(
				"role",
				message.kind === "refused" ? "alert" : "status",
			);
			note.textContent = message.text;
			parts.push(note);
		} else {
			const fieldset = el("fieldset", "budget-field");
			fieldset.disabled = phase === "sending";
			const legend = el("legend", undefined, "Add");
			const rows = el("div", "budget-opts");
			for (const row of model.rows) {
				const label = el("label", "budget-opt");
				label.dataset.selected = String(row.selected);
				const input = el("input");
				input.type = "radio";
				input.name = "budget-amount";
				input.checked = row.selected;
				input.addEventListener("change", () => {
					selected = row.index;
					render();
					dialog
						.querySelectorAll('input[name="budget-amount"]')
						[row.index]?.focus();
				});
				const main = el("span", "budget-opt-main");
				main.append(
					el("b", undefined, row.label),
					el("small", undefined, row.detail),
				);
				const tag = el("span", "budget-tag", row.tag);
				tag.dataset.kind = row.instant ? "ok" : "wait";
				label.append(input, main, tag);
				rows.append(label);
			}
			fieldset.append(legend, rows);

			const reasonLabel = el("label", "budget-field");
			reasonLabel.append(el("span", undefined, "Why do you need it"));
			const area = el("textarea");
			area.id = "budget-reason";
			area.rows = 3;
			area.value = text;
			area.disabled = phase === "sending";
			area.addEventListener("input", () => {
				text = area.value;
				primary.disabled = !dialogModel(status, selected, text).canSubmit;
			});
			reasonLabel.append(area);

			parts.push(
				fieldset,
				reasonLabel,
				el(
					"div",
					"budget-note",
					message?.kind === "error" ? message.text : model.note,
				),
			);
			if (message?.kind === "error")
				parts[parts.length - 1].classList.add("budget-bad");
		}

		const foot = el("div", "budget-foot");
		const cancel = el("button", "t-btn", phase === "done" ? "Close" : "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", close);
		foot.append(cancel);
		let primary = { disabled: true };
		if (phase !== "done") {
			primary = el(
				"button",
				"t-btn t-primary",
				phase === "sending" ? "Sending…" : model.primaryLabel,
			);
			primary.type = "button";
			primary.disabled = phase === "sending" || !model.canSubmit;
			primary.addEventListener("click", () => void submit());
			foot.append(primary);
		}
		parts.push(foot);
		dialog.replaceChildren(...parts);
		// A new render drops focus; put it back on the first useful control.
		if (!dialog.contains(document.activeElement))
			(
				dialog.querySelector("textarea:not(:disabled)") ??
				dialog.querySelector("button")
			)?.focus();
	}

	function onKey(event) {
		if (event.key === "Escape") {
			event.stopPropagation();
			event.preventDefault();
			close();
			return;
		}
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void submit();
			return;
		}
		if (event.key !== "Tab") return;
		const focusable = [
			...dialog.querySelectorAll(
				"input:not(:disabled), textarea:not(:disabled), button:not(:disabled)",
			),
		];
		if (focusable.length === 0) return;
		const first = focusable[0];
		const last = focusable[focusable.length - 1];
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	}

	backdrop.addEventListener("mousedown", (event) => {
		if (event.target === backdrop && phase !== "sending") close();
	});
	document.addEventListener("keydown", onKey, true);
	document.body.append(backdrop);
	render();
	return { close };
}
