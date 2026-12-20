/** A small right-click menu at the pointer, for webviews that have no native
 * one. `items` is [{ label, run }]. It closes on a choice, a click elsewhere,
 * Escape, scrolling or the window losing focus; only one is open at a time. */
export function showContextMenu(event, items, doc = document) {
	event.preventDefault();
	closeContextMenu(doc);
	const menu = doc.createElement("div");
	menu.className = "t-menu t-context-menu";
	menu.setAttribute("role", "menu");
	const close = () => closeContextMenu(doc);
	for (const item of items) {
		// A line between groups.
		if (item.separator) {
			const line = doc.createElement("div");
			line.className = "t-context-menu-sep";
			line.setAttribute("role", "separator");
			menu.append(line);
			continue;
		}
		const button = doc.createElement("button");
		button.type = "button";
		button.className = "t-context-menu-item";
		button.setAttribute("role", "menuitem");
		button.textContent = item.label;
		if (item.danger) button.classList.add("danger");
		button.addEventListener("click", () => {
			close();
			item.run();
		});
		menu.append(button);
	}
	doc.body.append(menu);
	// Keep it on screen: open up and to the left when near an edge.
	const view = doc.defaultView;
	const width = menu.offsetWidth || 160;
	const height = menu.offsetHeight || items.length * 28;
	const x = Math.max(
		4,
		Math.min(event.clientX, (view?.innerWidth ?? 9999) - width - 4),
	);
	const y = Math.max(
		4,
		Math.min(event.clientY, (view?.innerHeight ?? 9999) - height - 4),
	);
	menu.style.left = `${x}px`;
	menu.style.top = `${y}px`;
	menu.querySelector("button")?.focus();
	const away = (next) => {
		if (!menu.contains(next.target)) close();
	};
	const key = (next) => {
		if (next.key === "Escape") close();
		else if (next.key === "ArrowDown" || next.key === "ArrowUp") {
			const rows = [...menu.querySelectorAll("button")];
			const at = rows.indexOf(doc.activeElement);
			const step = next.key === "ArrowDown" ? 1 : -1;
			rows[(at + step + rows.length) % rows.length]?.focus();
			next.preventDefault();
		}
	};
	doc.addEventListener("pointerdown", away, true);
	doc.addEventListener("keydown", key, true);
	view?.addEventListener("blur", close, { once: true });
	view?.addEventListener("scroll", close, { once: true, capture: true });
	menu.cleanup = () => {
		doc.removeEventListener("pointerdown", away, true);
		doc.removeEventListener("keydown", key, true);
		view?.removeEventListener("blur", close);
		view?.removeEventListener("scroll", close, true);
	};
}

export function closeContextMenu(doc = document) {
	for (const menu of doc.querySelectorAll(".t-context-menu")) {
		menu.cleanup?.();
		menu.remove();
	}
}
