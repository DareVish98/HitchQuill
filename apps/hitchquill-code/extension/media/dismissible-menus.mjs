/** Close action menus when attention moves elsewhere, including another webview.
 * Menus are looked up when each event happens, so menus rendered later (Board
 * card overflow menus) are covered as well as the ones present at install. */
export function installDismissibleMenus(
	selector,
	doc = document,
	view = window,
) {
	const menus = () => [...doc.querySelectorAll(selector)];
	const close = (except) => {
		for (const menu of menus()) {
			if (menu !== except) menu.open = false;
		}
	};
	const opened = (menu) => {
		if (menu.open) close(menu);
	};

	doc.addEventListener(
		"pointerdown",
		(event) => {
			for (const menu of menus()) {
				if (menu.open && !menu.contains(event.target)) menu.open = false;
			}
		},
		true,
	);
	doc.addEventListener("click", (event) => {
		const button = event.target.closest?.("button");
		if (!button) return;
		// A button that changes a setting inside the menu (a model in the
		// picker) leaves the menu open so the next setting can be changed too.
		if (button.hasAttribute?.("data-keep-open")) return;
		for (const menu of menus()) {
			if (menu.open && menu.contains(event.target)) menu.open = false;
		}
	});
	doc.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		const openMenu = menus().find((menu) => menu.open);
		if (!openMenu) return;
		close();
		openMenu.querySelector("summary")?.focus();
	});
	// "toggle" does not bubble; listen in the capture phase for menus created
	// after install, and directly on the ones that already exist.
	doc.addEventListener(
		"toggle",
		(event) => {
			if (menus().includes(event.target)) opened(event.target);
		},
		true,
	);
	view.addEventListener("blur", () => close());
	for (const menu of menus())
		menu.addEventListener("toggle", () => opened(menu));
	return { close };
}
