// The small pieces the Scheduled screen is built of, as HitchQuill Code's
// Library page draws them (media/library.js): the same tags, classes and
// keys, so the shell's stylesheets fit them as they are.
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
	for (const child of children.flat(Number.POSITIVE_INFINITY)) {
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
	{ kind = "", iconName, key, title, disabled, attrs } = {},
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
			...(attrs ?? {}),
		},
		iconName ? icon(iconName, { size: "sm" }) : null,
		h("span", { text: label }),
	);
}

export function iconButton(
	iconName,
	label,
	onClick,
	{ key, kind = "", disabled, title } = {},
) {
	return h(
		"button",
		{
			type: "button",
			class: `t-icon-btn ${kind}`.trim(),
			"aria-label": label,
			title: title ?? label,
			onclick: onClick,
			"data-key": key,
			disabled,
		},
		icon(iconName, { size: "sm" }),
	);
}

/** A status chip: green when done, blue while running, amber when it needs
 * the person, red when it failed. */
export function chip(label, tone = "") {
	return h("span", {
		class: `lib-chip${tone ? ` is-${tone}` : ""}`,
		text: label,
	});
}

export function dot(stateName, label) {
	return h("span", {
		class: "t-dot",
		"data-state": stateName,
		role: label ? "img" : undefined,
		"aria-label": label,
		"aria-hidden": label ? undefined : "true",
	});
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

/** A row of a list: a lead icon, a title (a link when it opens something),
 * lines under it, chips beside it and its buttons. */
export function row({
	key,
	lead,
	title,
	titleAction,
	titleHint,
	sub,
	meta,
	actions,
	tone,
	extra,
	attrs,
}) {
	const titleTip = titleHint ? `${title}\n${titleHint}` : title;
	const titleNode = titleAction
		? h("button", {
				type: "button",
				class: "lib-row-title lib-link",
				text: title,
				onclick: titleAction,
				"data-key": key ? `${key}:title` : undefined,
				title: titleTip,
			})
		: h("div", { class: "lib-row-title", text: title, title: titleTip });
	// A row with a title that opens something opens from anywhere on it;
	// buttons and links inside it keep their own click.
	const opens = titleAction
		? {
				"data-opens": "true",
				onclick: (/** @type {MouseEvent} */ event) => {
					const target = /** @type {HTMLElement} */ (event.target);
					if (target.closest("button, a, select, input, textarea, label"))
						return;
					if (getSelection()?.toString()) return;
					titleAction(event);
				},
			}
		: {};
	return h(
		"div",
		{
			class: `lib-row${tone ? ` is-${tone}` : ""}`,
			...opens,
			...(attrs ?? {}),
		},
		lead ? h("div", { class: "lib-row-lead" }, lead) : null,
		h(
			"div",
			{ class: "lib-row-main" },
			titleNode,
			sub
				? (Array.isArray(sub) ? sub : [sub]).map((line) =>
						typeof line === "string"
							? h("div", { class: "lib-row-sub", text: line, title: line })
							: line,
					)
				: null,
			extra,
		),
		meta ? h("div", { class: "lib-row-meta" }, meta) : null,
		actions?.length ? h("div", { class: "lib-row-actions" }, actions) : null,
	);
}

export { icon };
