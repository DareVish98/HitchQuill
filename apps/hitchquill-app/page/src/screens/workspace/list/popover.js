// A small menu at the pointer or under a button, drawn as HitchQuill Code's
// chat list draws its own (.folder-context-menu): a real dropdown, never a
// picker list. ↑/↓ move, Home/End jump, Enter picks, Esc closes.

/**
 * @typedef {{ label: string, run: () => void, danger?: boolean, checked?: boolean,
 *   disabled?: boolean, shortcut?: string, description?: string, swatch?: string } | { separator: true }} PopoverItem
 */

let open;

export function closePopover() {
	open?.close(false);
}

/**
 * @param {HTMLElement} host Where the menu is put (inside the list, for its styles).
 * @param {{ x: number, y: number, up?: boolean }} at (up: the menu ends at y)
 * @param {PopoverItem[]} items
 * @param {{ label?: string, returnFocus?: HTMLElement | null }} [options]
 */
export function showPopover(host, at, items, options = {}) {
	closePopover();
	const doc = host.ownerDocument;
	const view = doc.defaultView;
	const menu = doc.createElement("div");
	menu.className = "folder-context-menu t-menu menu ws-popover";
	menu.setAttribute("role", "menu");
	if (options.label) menu.setAttribute("aria-label", options.label);
	const rows = [];
	let lastWasLine = true;
	for (const item of items) {
		if ("separator" in item) {
			if (lastWasLine) continue;
			const line = doc.createElement("div");
			line.className = "menu-sep";
			line.setAttribute("role", "separator");
			menu.append(line);
			lastWasLine = true;
			continue;
		}
		const button = doc.createElement("button");
		button.type = "button";
		button.setAttribute(
			"role",
			item.checked === undefined ? "menuitem" : "menuitemradio",
		);
		if (item.checked !== undefined) {
			button.classList.add("radio");
			button.setAttribute("aria-checked", String(item.checked));
		}
		if (item.danger) button.classList.add("danger");
		if (item.swatch) {
			const dot = doc.createElement("span");
			dot.className = "ws-swatch";
			dot.style.setProperty("--city", item.swatch);
			dot.setAttribute("aria-hidden", "true");
			button.append(dot);
		}
		button.append(item.label);
		if (item.description) button.title = item.description;
		if (item.shortcut) {
			const key = doc.createElement("kbd");
			key.textContent = item.shortcut;
			key.setAttribute("aria-hidden", "true");
			button.append(key);
		}
		if (item.disabled) button.disabled = true;
		button.addEventListener("click", () => {
			close(false);
			item.run();
		});
		menu.append(button);
		rows.push(button);
		lastWasLine = false;
	}
	while (menu.lastElementChild?.classList.contains("menu-sep"))
		menu.lastElementChild.remove();
	if (!rows.length) return;
	menu.style.position = "fixed";
	menu.style.zIndex = "60";
	host.append(menu);
	const bounds = menu.getBoundingClientRect();
	const width = view?.innerWidth ?? 9999;
	const height = view?.innerHeight ?? 9999;
	menu.style.left = `${Math.max(4, Math.min(at.x, width - bounds.width - 4))}px`;
	const top = at.up ? at.y - bounds.height : at.y;
	menu.style.top = `${Math.max(4, Math.min(top, height - bounds.height - 4))}px`;
	const enabled = () => rows.filter((row) => !row.disabled);
	(
		rows.find((row) => row.getAttribute("aria-checked") === "true") ||
		enabled()[0]
	)?.focus();

	const away = (event) => {
		if (!menu.contains(event.target)) close(false);
	};
	const keys = (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close(true);
			return;
		}
		if (event.key === "Tab") {
			close(false);
			return;
		}
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
		event.preventDefault();
		const list = enabled();
		const index = list.indexOf(doc.activeElement);
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? list.length - 1
					: (index + (event.key === "ArrowDown" ? 1 : -1) + list.length) %
						list.length;
		list[next]?.focus();
	};
	const blur = () => close(false);
	doc.addEventListener("pointerdown", away, true);
	menu.addEventListener("keydown", keys);
	view?.addEventListener("blur", blur);
	view?.addEventListener("resize", blur);

	function close(refocus) {
		if (open?.menu !== menu) return;
		open = undefined;
		doc.removeEventListener("pointerdown", away, true);
		view?.removeEventListener("blur", blur);
		view?.removeEventListener("resize", blur);
		menu.remove();
		if (refocus) options.returnFocus?.focus?.();
	}
	open = { menu, close };
}

/** Under a button, lined up with its left edge. @param {HTMLElement} anchor */
export function below(anchor) {
	const bounds = anchor.getBoundingClientRect();
	return { x: bounds.left, y: bounds.bottom + 2 };
}

/** Over a button (one near the bottom, like the composer's), lined up with
 * its left edge. @param {HTMLElement} anchor */
export function above(anchor) {
	const bounds = anchor.getBoundingClientRect();
	return { x: bounds.left, y: bounds.top - 4, up: true };
}
