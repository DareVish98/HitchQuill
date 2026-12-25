// Whether a part of the page is on show. Screens stay mounted while another
// one shows (main.js hides them), so their polls ask this first: a hidden
// screen reads nothing from the host and reads again when it comes back.

/** @param {Element | null | undefined} node an element in the page, or a
 * shadow root's host */
export function shown(node) {
	if (document.hidden || !node?.isConnected) return false;
	/** @type {Element | null} */
	let at = node;
	while (at) {
		if (at.hasAttribute("hidden")) return false;
		const root = at.getRootNode();
		at =
			at.parentElement ??
			(root instanceof ShadowRoot ? /** @type {Element} */ (root.host) : null);
	}
	return true;
}
