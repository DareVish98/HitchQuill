// Small pieces every part of the review pane draws with: the same markup
// and classes as HitchQuill Code's Review panel (media/review.js), so its
// stylesheet draws them the same way.
import { icon } from "@media/icons.mjs";

export { icon };

export const SCOPES = ["last turn", "this chat", "working tree"];
export const count = new Intl.NumberFormat(undefined);
export const compact = new Intl.NumberFormat(undefined, {
	notation: "compact",
	maximumFractionDigits: 1,
});

/** @param {string} tag @param {string} [className] @param {string} [text] */
export function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** @param {string} label @param {() => void} onClick @param {string} [className] */
export function textButton(label, onClick, className = "t-btn") {
	const node = el("button", className, label);
	node.type = "button";
	node.addEventListener("click", onClick);
	return node;
}

/** @param {string} path */
export function basename(path) {
	return String(path).split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** "dir/" and "name" of a path (the folder ends with its slash). @param {string} path */
export function splitPath(path) {
	const text = String(path);
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return at < 0
		? { dir: "", name: text }
		: { dir: text.slice(0, at + 1), name: text.slice(at + 1) };
}

/** "+18 −9". @param {number} added @param {number} deleted */
export function totals(added, deleted) {
	const span = el("span", "rv-totals");
	span.append(
		el("span", "rv-add", `+${count.format(added || 0)}`),
		" ",
		el("span", "rv-del", `−${count.format(deleted || 0)}`),
	);
	span.setAttribute(
		"aria-label",
		`${count.format(added || 0)} added, ${count.format(deleted || 0)} removed`,
	);
	return span;
}

/** A few blocks showing how a file's change splits between added and removed. */
export function changeBar(
	/** @type {{added?: number, deleted?: number}} */ file,
) {
	const bar = el("span", "rv-bar");
	bar.setAttribute("aria-hidden", "true");
	const total = (file.added || 0) + (file.deleted || 0);
	const added = total ? Math.round(((file.added || 0) / total) * 5) : 0;
	for (let index = 0; index < 5; index++)
		bar.append(
			el("i", total === 0 ? "" : index < added ? "rv-bar-add" : "rv-bar-del"),
		);
	return bar;
}

const STATUS_WORD = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed" };

/** @param {string | undefined} status */
export function statusMark(status) {
	const letter = status || "M";
	const mark = el("span", `rv-status rv-status-${letter}`, letter);
	mark.title =
		STATUS_WORD[/** @type {keyof typeof STATUS_WORD} */ (letter)] ?? "Modified";
	return mark;
}

/** @param {string} name @param {string} label @param {() => void} onClick */
export function iconButton(name, label, onClick) {
	const button = el("button", "t-icon-btn rv-tool");
	button.type = "button";
	button.setAttribute("aria-label", label);
	button.title = label;
	button.append(icon(name, { size: "sm" }));
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		onClick();
	});
	return button;
}

/** A small round button with an icon (the remove, stop and edit buttons). */
export function rowButton(
	/** @type {string} */ name,
	/** @type {string} */ title,
	/** @type {() => void} */ onClick,
	label = title,
) {
	const button = el("button", "rv-tk-edit");
	button.type = "button";
	button.title = title;
	button.setAttribute("aria-label", label);
	button.append(icon(name, { size: "sm" }));
	button.addEventListener("click", onClick);
	return button;
}

/** "5 min ago", then the date. @param {number} at */
export function ago(at) {
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return new Date(at).toLocaleDateString();
}
