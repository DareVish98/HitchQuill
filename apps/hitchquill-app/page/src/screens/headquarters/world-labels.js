// The world map's island labels at a readable size: the shell's art
// (media/headquarters/world.js) draws each city's name and status in map
// units, so they grow with the map. Here, after each draw, they are set to a
// fixed size on screen: the name about 13px in a light pill at most 180px
// wide (cut with an ellipsis), the status about 11px, and only while
// something runs or waits there.

/** On-screen sizes, in CSS pixels. */
export const LABEL = {
	name: 13.5,
	status: 11,
	maxWidth: 180,
	padX: 9,
	height: 22,
	statusHeight: 16,
	gap: 3,
};

/**
 * The longest start of `text` that fits `max`, with an ellipsis when cut.
 * @param {string} text @param {number} max @param {(text: string) => number} width
 */
export function fitText(text, max, width) {
	if (width(text) <= max) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (width(`${text.slice(0, mid).trimEnd()}…`) <= max) low = mid;
		else high = mid - 1;
	}
	return `${text.slice(0, low).trimEnd()}…`;
}

/**
 * Re-sizes every island's labels in the drawn world SVG.
 * @param {SVGSVGElement} svg
 */
export function tidyWorldLabels(svg) {
	for (const island of svg.querySelectorAll(".island")) {
		const holder = island.firstElementChild;
		const name = island.querySelector(".name");
		if (!(holder instanceof SVGGraphicsElement) || !name) continue;
		const matrix = holder.getScreenCTM?.();
		const k = matrix ? Math.hypot(matrix.a, matrix.b) : 0;
		if (!k) continue;
		const rect = name.querySelector("rect");
		const text = name.querySelector("text");
		if (!rect || !text) continue;
		const full = island.dataset.fullName ?? text.textContent ?? "";
		island.dataset.fullName = full;
		const unit = 1 / k;
		text.style.fontSize = `${LABEL.name * unit}px`;
		const measure = (value) => {
			text.textContent = value;
			return text.getComputedTextLength() * k;
		};
		const shown = fitText(full, LABEL.maxWidth - LABEL.padX * 2, measure);
		text.textContent = shown;
		if (shown !== full && !name.querySelector("title")) {
			const title = document.createElementNS(
				"http://www.w3.org/2000/svg",
				"title",
			);
			title.textContent = full;
			name.prepend(title);
		}
		const width = Math.min(
			LABEL.maxWidth,
			text.getComputedTextLength() * k + LABEL.padX * 2,
		);
		// The pill stays centred where the art put the name.
		const top = Number(rect.getAttribute("y")) || 44;
		const h = LABEL.height * unit;
		rect.setAttribute("x", String((-width / 2) * unit));
		rect.setAttribute("width", String(width * unit));
		rect.setAttribute("y", String(top));
		rect.setAttribute("height", String(h));
		rect.setAttribute("rx", String(h / 2));
		if (!island.classList.contains("on")) {
			rect.setAttribute("fill", "#2a3a48");
			rect.setAttribute("fill-opacity", "0.82");
		}
		text.setAttribute("y", String(top + h / 2 + LABEL.name * unit * 0.35));
		// Status: only while something runs or waits, small, right under it.
		const status = island.querySelector(".status");
		if (!status) continue;
		if (!status.classList.contains("busy")) {
			status.remove();
			continue;
		}
		const chipRect = status.querySelector("rect");
		const chipText = status.querySelector("text");
		if (!chipRect || !chipText) continue;
		chipText.style.fontSize = `${LABEL.status * unit}px`;
		const chipWidth = chipText.getComputedTextLength() * k + 12;
		const sh = LABEL.statusHeight * unit;
		const chipTop = top + h + LABEL.gap * unit;
		chipRect.setAttribute("x", String((-chipWidth / 2) * unit));
		chipRect.setAttribute("width", String(chipWidth * unit));
		chipRect.setAttribute("y", String(chipTop));
		chipRect.setAttribute("height", String(sh));
		chipRect.setAttribute("rx", String(sh / 2));
		chipText.setAttribute(
			"y",
			String(chipTop + sh / 2 + LABEL.status * unit * 0.35),
		);
	}
}
