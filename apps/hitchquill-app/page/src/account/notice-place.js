// Where the corner notices sit: bottom right, and above a chat's message box
// when they would cover it (its Send button is in that corner).

/** From the window's bottom edge, over the footer. */
export const NOTICE_BOTTOM = 44;
const GAP = 8;

/**
 * How far from the bottom the stack goes.
 * @param {{ height: number, stack: { left: number, right: number, height: number }, boxes: { left: number, right: number, top: number, bottom: number }[] }} input
 */
export function noticeBottom({ height, stack, boxes }) {
	let bottom = NOTICE_BOTTOM;
	// The lowest first: over one message box may be onto the next one up.
	for (const box of [...boxes].sort((a, b) => b.bottom - a.bottom)) {
		if (box.right <= stack.left || box.left >= stack.right) continue;
		const low = height - bottom;
		if (box.top < low && box.bottom > low - stack.height)
			bottom = height - box.top + GAP;
	}
	// Never off the top of a short window.
	return Math.max(NOTICE_BOTTOM, Math.min(bottom, height - stack.height - GAP));
}

/** Puts the stack in its place now. @param {HTMLElement} stack */
export function placeNotices(stack) {
	const boxes = [...document.querySelectorAll(".hq-chat-host")]
		.map((host) =>
			host.shadowRoot
				?.querySelector("#composer .composer-inner")
				?.getBoundingClientRect(),
		)
		.filter((box) => box !== undefined && box.height > 0);
	const { left, right, height } = stack.getBoundingClientRect();
	stack.style.bottom = `${noticeBottom({
		height: window.innerHeight,
		stack: { left, right, height },
		boxes: /** @type {DOMRect[]} */ (boxes),
	})}px`;
}
