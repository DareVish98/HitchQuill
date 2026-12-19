// Mini HQ: the tower in a small window of its own. It shows only the name,
// how much is running and how many decisions wait; a click goes back to the
// full Headquarters, where decisions are made. Counts arrive from the
// extension's own refresh: this page keeps no timers.
import { campus, icon } from "./art.js";
import { WINDOWS } from "./map.js";

const vscode = acquireVsCodeApi();
const root = document.getElementById("mini");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let key = "";

/** The art's inline styles go onto the CSS object model (the policy refuses
 * style attributes). */
function setArt(container, markup) {
	const parsed = new DOMParser().parseFromString(
		`<!doctype html><body>${markup}`,
		"text/html",
	);
	const styled = [...parsed.body.querySelectorAll("[style]")].map((element) => {
		const css = element.getAttribute("style");
		element.removeAttribute("style");
		return [element, css];
	});
	container.replaceChildren(
		...[...parsed.body.childNodes].map((node) => document.adoptNode(node)),
	);
	for (const [element, css] of styled) element.style.cssText = css;
}

function render(state) {
	if (!root.querySelector("#house")) {
		root.innerHTML = `<header><strong id="name"></strong><span id="running"></span><button type="button" id="pin" hidden></button></header>
		<button type="button" id="house" aria-label="Open Headquarters"></button>
		<button type="button" id="count" hidden></button>
		<footer><button type="button" id="decisions"></button><button type="button" id="expand">Expand ${icon("arrow")}</button></footer>`;
	}
	root.querySelector("#name").textContent = state.title;
	root.querySelector("#running").textContent = `${state.running} running`;
	const decisions = root.querySelector("#decisions");
	decisions.textContent = state.waiting
		? `${state.waiting} waiting`
		: "Nothing waiting";
	decisions.disabled = !state.waiting;
	const count = root.querySelector("#count");
	count.hidden = !state.waiting;
	count.textContent = String(state.waiting);
	count.setAttribute(
		"aria-label",
		`${state.waiting} decision${state.waiting === 1 ? "" : "s"} waiting: open the list`,
	);
	const pin = root.querySelector("#pin");
	pin.hidden = !state.canPin;
	pin.innerHTML = icon("pin");
	pin.classList.toggle("on", state.pinned);
	pin.title = state.pinned ? "Stop keeping on top" : "Keep on top";
	pin.setAttribute("aria-label", pin.title);
	const mood = state.waiting ? "alert" : state.running ? "working" : "ready";
	const still = state.still || reducedMotion.matches;
	const floors = Math.max(1, state.floors);
	const next = `${mood}|${floors}|${still}`;
	if (next !== key) {
		key = next;
		const rise = 20 * (floors - 3);
		let art = campus(3, mood, false, "core", floors).replace(
			"107 -26 390 275",
			`102 ${-45 - rise} 400 ${300 + rise}`,
		);
		if (state.running || state.waiting)
			art = art.replace("><defs>", `><style>${WINDOWS}</style><defs>`);
		if (still) art = art.replace(/<animate .*?[/]>/g, "");
		setArt(root.querySelector("#house"), art);
	}
	root.classList.toggle("still", still);
	// A quiet skyline when idle: nothing moves unless work is running.
	const svg = root.querySelector("#house svg");
	if (still || !(state.running || state.waiting)) svg?.pauseAnimations?.();
	else svg?.unpauseAnimations?.();
}

root.addEventListener("click", (event) => {
	const target = event.target.closest("button");
	if (!target) return;
	if (target.id === "pin") vscode.postMessage({ type: "pin" });
	else if (target.id === "count" || target.id === "decisions")
		vscode.postMessage({ type: "decisions" });
	else vscode.postMessage({ type: "expand" });
});
window.addEventListener("message", ({ data }) => {
	if (data?.type === "mini") render(data);
});
vscode.postMessage({ type: "ready" });
