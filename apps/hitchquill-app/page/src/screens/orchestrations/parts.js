// The small builders the shell's Library pages draw with (library.js), so
// this screen's rows, chips and buttons are the same markup and pick up the
// same styles (library.css).
import { icon } from "@media/icons.mjs";

/** An element with attributes, listeners and children. */
export function h(tag, attrs = {}, ...children) {
	const element = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") element.className = value;
		else if (key === "text") element.textContent = value;
		else if (key === "dataset") Object.assign(element.dataset, value);
		else if (key === "style")
			for (const [name, styleValue] of Object.entries(value))
				element.style.setProperty(name, String(styleValue));
		else if (key.startsWith("on") && typeof value === "function")
			element.addEventListener(key.slice(2).toLowerCase(), value);
		else element.setAttribute(key, value === true ? "" : String(value));
	}
	for (const child of children.flat(Infinity)) {
		if (child === undefined || child === null || child === false) continue;
		element.append(
			typeof child === "string" || typeof child === "number"
				? document.createTextNode(String(child))
				: child,
		);
	}
	return element;
}

export function button(
	label,
	onClick,
	{ kind = "", iconName, key, title, disabled } = {},
) {
	return h(
		"button",
		{
			type: "button",
			class: `t-btn ${kind}`.trim(),
			onclick: onClick,
			"data-key": key,
			title,
			disabled,
		},
		iconName ? icon(iconName, { size: "sm" }) : null,
		h("span", { text: label }),
	);
}

export function iconButton(iconName, label, onClick, { key, kind = "" } = {}) {
	return h(
		"button",
		{
			type: "button",
			class: `t-icon-btn ${kind}`.trim(),
			"aria-label": label,
			title: label,
			onclick: onClick,
			"data-key": key,
		},
		icon(iconName, { size: "sm" }),
	);
}

/** A status chip: green when done, blue while running, amber when it needs
 * the person. */
export function chip(label, tone = "") {
	return h("span", {
		class: `lib-chip${tone ? ` is-${tone}` : ""}`,
		text: label,
	});
}

export const CHIP_TONE = {
	done: "ok",
	running: "blue",
	waiting: "warm",
	failed: "fail",
};

export function empty(text, ...actions) {
	return h(
		"div",
		{ class: "lib-empty" },
		h("p", { text }),
		actions.some(Boolean)
			? h("div", { class: "lib-empty-actions" }, actions.filter(Boolean))
			: null,
	);
}

export function errorBox(text, retry) {
	return h(
		"div",
		{ class: "lib-error", role: "alert" },
		icon("error", { size: "sm" }),
		h("span", { text }),
		retry ? button("Retry", retry, { kind: "t-ghost" }) : null,
	);
}

/** One row of a list panel. */
export function row({ key, lead, title, titleAction, sub, meta, actions }) {
	const titleNode = titleAction
		? h("button", {
				type: "button",
				class: "lib-row-title lib-link",
				text: title,
				onclick: titleAction,
				"data-key": key ? `${key}:title` : undefined,
				title,
			})
		: h("div", { class: "lib-row-title", text: title, title });
	return h(
		"div",
		{ class: "lib-row" },
		lead ? h("div", { class: "lib-row-lead" }, lead) : null,
		h(
			"div",
			{ class: "lib-row-main" },
			titleNode,
			sub ? h("div", { class: "lib-row-sub", text: sub, title: sub }) : null,
		),
		meta ? h("div", { class: "lib-row-meta" }, meta) : null,
		actions?.length ? h("div", { class: "lib-row-actions" }, actions) : null,
	);
}

/** Isometric art drawn as markup (the city art), as the Library does it. */
export function art(markup) {
	const holder = h("span", { class: "station-art" });
	const parsed = new DOMParser().parseFromString(
		`<!doctype html><body>${markup}`,
		"text/html",
	);
	const styled = [...parsed.body.querySelectorAll("[style]")].map((node) => {
		const css = node.getAttribute("style");
		node.removeAttribute("style");
		return [node, css];
	});
	holder.replaceChildren(
		...[...parsed.body.childNodes].map((node) => document.adoptNode(node)),
	);
	for (const [node, css] of styled) node.style.cssText = css;
	return holder;
}

export { icon };
