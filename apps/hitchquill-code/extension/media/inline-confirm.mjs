// A yes/no question asked inside the page that raised it, instead of in a
// window of its own. The host (src/inlineConfirm.ts) posts
// { type: "inlineConfirm", id, title, detail, buttons, tone }; the answer goes
// back as { type: "inlineConfirmResult", id, index }, with no index for Cancel.
// All text is set with textContent.

/** @param {{ postMessage(message: unknown): void }} vscode */
export function mountInlineConfirm(vscode) {
	/** @type {{ id: string, scrim: HTMLElement, back: HTMLElement | null } | undefined} */
	let open;

	function close(index) {
		if (!open) return;
		const { id, scrim, back } = open;
		open = undefined;
		scrim.remove();
		vscode.postMessage({
			type: "inlineConfirmResult",
			id,
			...(index === undefined ? {} : { index }),
		});
		// The page goes on where the person was.
		if (back?.isConnected) back.focus();
	}

	function show(data) {
		// A second question replaces the first, which is answered with Cancel.
		close(undefined);
		const scrim = document.createElement("div");
		scrim.className = "ic-scrim";
		const card = document.createElement("div");
		card.className = "ic-card";
		card.setAttribute("role", "alertdialog");
		card.setAttribute("aria-modal", "true");
		card.dataset.tone = data.tone ?? "info";
		const title = document.createElement("h2");
		title.id = `ic-title-${data.id}`;
		title.className = "ic-title";
		title.textContent = data.title;
		card.setAttribute("aria-labelledby", title.id);
		card.append(title);
		if (data.detail) {
			const detail = document.createElement("p");
			detail.id = `ic-detail-${data.id}`;
			detail.className = "ic-detail";
			detail.textContent = data.detail;
			card.setAttribute("aria-describedby", detail.id);
			card.append(detail);
		}
		const actions = document.createElement("div");
		actions.className = "ic-actions";
		const cancel = document.createElement("button");
		cancel.type = "button";
		cancel.className = "t-btn t-ghost";
		cancel.textContent = "Cancel";
		cancel.addEventListener("click", () => close(undefined));
		const buttons = (data.buttons ?? []).map((text, index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = index === 0 ? "t-btn t-primary" : "t-btn";
			button.textContent = text;
			button.addEventListener("click", () => close(index));
			return button;
		});
		actions.append(cancel, ...buttons);
		card.append(actions);
		scrim.append(card);
		scrim.addEventListener("pointerdown", (event) => {
			if (event.target === scrim) close(undefined);
		});
		scrim.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close(undefined);
			}
			// Tab stays inside the question.
			if (event.key === "Tab") {
				const all = [...actions.querySelectorAll("button")];
				const first = all[0];
				const last = all[all.length - 1];
				if (event.shiftKey && document.activeElement === first) {
					event.preventDefault();
					last?.focus();
				} else if (!event.shiftKey && document.activeElement === last) {
					event.preventDefault();
					first?.focus();
				}
			}
		});
		const back =
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		open = { id: data.id, scrim, back };
		document.body.append(scrim);
		(buttons[0] ?? cancel).focus();
	}

	window.addEventListener("message", (event) => {
		const data = event.data;
		if (data?.type === "inlineConfirm" && typeof data.id === "string")
			show(data);
	});
}
