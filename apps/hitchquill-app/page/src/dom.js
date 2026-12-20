// Small DOM helpers shared by the screens.

/** @param {string} tag @param {string} [className] @param {string} [text] */
export function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** @param {string} label @param {() => void} onClick @param {string} [className] */
export function button(label, onClick, className) {
	const node = element("button", className, label);
	node.type = "button";
	node.addEventListener("click", onClick);
	return node;
}

let toastTimer = 0;
/** A short note at the bottom of the window. @param {string} text */
export function toast(text) {
	document.querySelector(".toast")?.remove();
	const note = element("div", "toast", text);
	note.setAttribute("role", "status");
	document.body.append(note);
	clearTimeout(toastTimer);
	toastTimer = window.setTimeout(() => note.remove(), 4000);
}

/** "5 min ago" style. @param {string | number | Date} when */
export function ago(when) {
	const seconds = Math.max(0, (Date.now() - new Date(when).getTime()) / 1000);
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
	return `${Math.floor(seconds / 86_400)} d ago`;
}
