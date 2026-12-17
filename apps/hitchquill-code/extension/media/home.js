// HitchQuill Home (business view): search, a New chat row, and grouped actions.
// The host owns the list and the commands; this page draws it, filters it and
// sends back the id of what was picked.

import { filterHome, visibleCount } from "./home-filter.mjs";
import { iconSvg } from "./icons.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const app = document.getElementById("app");
let model;
let query = "";

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function actionButton(item, className) {
	const button = el("button", className);
	button.type = "button";
	button.dataset.id = item.id;
	button.setAttribute(
		"aria-label",
		`${item.label}${item.badge ? `, ${item.badge} waiting` : ""}. ${item.description}`,
	);
	button.insertAdjacentHTML("afterbegin", iconSvg(item.icon));
	const text = el("span", "home-text");
	const label = el("span", "home-label", item.label);
	if (item.badge) label.append(el("span", "home-badge", String(item.badge)));
	text.append(label);
	if (className !== "home-link")
		text.append(el("span", "home-desc", item.description));
	button.append(text);
	button.classList.add("home-item");
	return button;
}

function introAction(action) {
	vscode.postMessage({ type: "intro", action });
}

function renderIntro() {
	const slot = document.getElementById("intro");
	if (!model?.intro) {
		slot.replaceChildren();
		return;
	}
	const card = el("section", "home-intro");
	card.setAttribute("aria-label", "Welcome to HitchQuill");
	card.append(el("h2", "home-intro-title", "Welcome to HitchQuill"));
	for (const text of model.intro.paragraphs)
		card.append(el("p", "home-intro-text", text));
	const actions = el("div", "home-intro-actions");
	const add = (label, action, primary) => {
		const button = el(
			"button",
			primary ? "home-intro-primary" : "home-intro-btn",
			label,
		);
		button.type = "button";
		button.addEventListener("click", () => introAction(action));
		actions.append(button);
	};
	if (model.intro.connectors) add("Choose connectors", "connectors", true);
	add("Try a sample prompt", "sample", !model.intro.connectors);
	add("Got it", "dismiss", false);
	card.append(actions);
	slot.replaceChildren(card);
}

function render() {
	if (!model) return;
	renderIntro();
	const shown = filterHome(model, query);
	const list = el("div", "home-list");
	if (shown.primary) list.append(actionButton(shown.primary, "home-primary"));
	for (const section of shown.sections) {
		const block = el("section", "home-section");
		block.setAttribute("aria-label", section.title);
		block.append(el("h2", "home-heading", section.title));
		const group = el(
			"div",
			section.style === "tiles" ? "home-tiles" : "home-links",
		);
		for (const item of section.items)
			group.append(
				actionButton(
					item,
					section.style === "tiles" ? "home-tile" : "home-link",
				),
			);
		block.append(group);
		list.append(block);
	}
	if (shown.switchView) {
		const footer = el("div", "home-footer");
		footer.append(el("span", "home-brand", "HitchQuill"));
		footer.append(actionButton(shown.switchView, "home-link"));
		list.append(footer);
	}
	if (visibleCount(shown) === 0) {
		const empty = el(
			"p",
			"home-empty",
			"Nothing matches that. Try another word.",
		);
		empty.setAttribute("role", "status");
		list.append(empty);
	}
	const results = document.getElementById("results");
	results.replaceChildren(list);
	const status = document.getElementById("status");
	status.textContent = query
		? `${visibleCount(shown)} ${visibleCount(shown) === 1 ? "match" : "matches"}`
		: "";
}

function items() {
	return [...document.querySelectorAll("#results .home-item")];
}

function run(id) {
	vscode.postMessage({ type: "run", id });
}

function build() {
	app.replaceChildren();
	app.setAttribute("aria-busy", "false");
	const search = el("input", "home-search");
	search.id = "search";
	search.type = "search";
	search.placeholder = "Search for an action";
	search.autocomplete = "off";
	search.spellcheck = false;
	search.setAttribute("aria-label", "Search for an action");
	search.setAttribute("aria-controls", "results");
	const status = el("div", "sr-only");
	status.id = "status";
	status.setAttribute("role", "status");
	status.setAttribute("aria-live", "polite");
	const intro = el("div", "home-intro-slot");
	intro.id = "intro";
	const results = el("div", "home-results");
	results.id = "results";
	app.append(intro, search, status, results);
	search.addEventListener("input", () => {
		query = search.value;
		render();
	});
	search.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			if (search.value) {
				search.value = "";
				query = "";
				render();
			}
			event.preventDefault();
		} else if (event.key === "ArrowDown") {
			items()[0]?.focus();
			event.preventDefault();
		} else if (event.key === "Enter") {
			const first = items()[0];
			if (first) run(first.dataset.id);
		}
	});
	results.addEventListener("click", (event) => {
		const button = event.target.closest?.(".home-item");
		if (button) run(button.dataset.id);
	});
	results.addEventListener("keydown", (event) => {
		const list = items();
		const index = list.indexOf(document.activeElement);
		if (index < 0) return;
		const next =
			event.key === "ArrowDown" || event.key === "ArrowRight"
				? list[index + 1]
				: event.key === "ArrowUp" || event.key === "ArrowLeft"
					? list[index - 1]
					: undefined;
		if (event.key === "Escape") {
			search.focus();
			event.preventDefault();
		} else if (
			event.key === "ArrowUp" ||
			event.key === "ArrowLeft" ||
			event.key === "ArrowDown" ||
			event.key === "ArrowRight"
		) {
			(next ?? (index === 0 ? search : list[index]))?.focus();
			event.preventDefault();
		}
	});
	search.focus();
}

window.addEventListener("message", (event) => {
	const message = event.data;
	if (message?.type !== "model") return;
	const first = !model;
	model = message.model;
	if (first) build();
	render();
});
window.addEventListener("focus", () =>
	document.getElementById("search")?.focus(),
);
vscode.postMessage({ type: "ready" });
