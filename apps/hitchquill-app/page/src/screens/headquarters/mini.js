// Mini HQ: HitchQuill Code's small tower (media/headquarters/mini.js) as a
// panel that floats over every screen of the app. It shows only the name,
// how much runs and how many decisions wait; a click goes back to the full
// Headquarters, where decisions are made. It keeps no timers of its own:
// Headquarters gives it the counts it reads.
import { campus, icon } from "@media/headquarters/art.js";
import { WINDOWS } from "@media/headquarters/map.js";
import miniCss from "@media/headquarters/mini.css" with { type: "text" };
import { adopt, scopedSheet } from "./scope.js";

/** @typedef {{ title: string, running: number, waiting: number, floors: number, still: boolean }} MiniState */

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const PLACE_KEY = "hitchquill.headquarters.miniPlace";

/** @type {{ panel: HTMLElement, root: HTMLElement, unadopt: () => void, state: MiniState, key: string } | undefined} */
let open;

/** The art's inline styles go onto the CSS object model. */
function setArt(container, markup) {
	const parsed = new DOMParser().parseFromString(
		`<!doctype html><body>${markup}`,
		"text/html",
	);
	const styled = [...parsed.body.querySelectorAll("[style]")].map((node) => {
		const css = node.getAttribute("style");
		node.removeAttribute("style");
		return [node, css];
	});
	container.replaceChildren(
		...[...parsed.body.childNodes].map((node) => document.adoptNode(node)),
	);
	for (const [node, css] of styled) {
		const element = /** @type {HTMLElement} */ (node);
		element.style.cssText = String(css);
	}
}

export const isMiniOpen = () => Boolean(open);

/** Opens Mini HQ (or keeps it open with new counts).
 * @param {import("../../context.js").ScreenContext} context
 * @param {Partial<MiniState>} [state] */
export function openMini(context, state) {
	if (open) {
		updateMini(state ?? {});
		open.panel.querySelector("#expand")?.focus();
		return;
	}
	const panel = document.createElement("section");
	panel.className = "hq-mini-float";
	panel.setAttribute("aria-label", "Mini HQ");
	const root = document.createElement("main");
	root.id = "mini";
	panel.append(root);
	document.body.append(panel);
	try {
		const place = JSON.parse(localStorage.getItem(PLACE_KEY) ?? "null");
		if (
			place &&
			Number.isFinite(place.right) &&
			Number.isFinite(place.bottom)
		) {
			panel.style.right = `${Math.max(0, place.right)}px`;
			panel.style.bottom = `${Math.max(0, place.bottom)}px`;
		}
	} catch {
		// The default corner.
	}
	open = {
		panel,
		root,
		unadopt: adopt(scopedSheet(miniCss, ".hq-mini-float")),
		state: {
			title: "Headquarters",
			running: 0,
			waiting: 0,
			floors: 1,
			still: false,
			...state,
		},
		key: "",
	};
	root.addEventListener("click", (event) => {
		const target = /** @type {HTMLElement} */ (event.target).closest("button");
		if (!target || dragged) return;
		if (target.id === "pin") closeMini();
		else if (target.id === "count" || target.id === "decisions")
			context.navigate("headquarters", { focus: "needs" });
		else context.navigate("headquarters");
	});
	let drag;
	let dragged = false;
	root.addEventListener("pointerdown", (event) => {
		if (!(/** @type {HTMLElement} */ (event.target).closest("header"))) return;
		if (/** @type {HTMLElement} */ (event.target).closest("button")) return;
		const box = panel.getBoundingClientRect();
		drag = {
			x: event.clientX,
			y: event.clientY,
			right: innerWidth - box.right,
			bottom: innerHeight - box.bottom,
		};
		dragged = false;
		root.setPointerCapture(event.pointerId);
	});
	root.addEventListener("pointermove", (event) => {
		if (!drag) return;
		const dx = event.clientX - drag.x;
		const dy = event.clientY - drag.y;
		if (Math.hypot(dx, dy) > 3) dragged = true;
		panel.style.right = `${Math.max(0, Math.min(innerWidth - 120, drag.right - dx))}px`;
		panel.style.bottom = `${Math.max(0, Math.min(innerHeight - 60, drag.bottom - dy))}px`;
	});
	root.addEventListener("pointerup", () => {
		if (!drag) return;
		drag = undefined;
		localStorage.setItem(
			PLACE_KEY,
			JSON.stringify({
				right: Number.parseFloat(panel.style.right) || 0,
				bottom: Number.parseFloat(panel.style.bottom) || 0,
			}),
		);
		setTimeout(() => {
			dragged = false;
		});
	});
	render();
}

export function closeMini() {
	if (!open) return;
	open.panel.remove();
	open.unadopt();
	open = undefined;
}

/** New counts from Headquarters. @param {Partial<MiniState>} [state] */
export function updateMini(state) {
	if (!open || !state) return;
	for (const [key, value] of Object.entries(state))
		if (value !== undefined) open.state[key] = value;
	render();
}

function render() {
	if (!open) return;
	const { root, state } = open;
	if (!root.querySelector("#house")) {
		root.innerHTML = `<header><strong id="name"></strong><span id="running"></span><button type="button" id="pin"></button></header>
		<button type="button" id="house" aria-label="Open Headquarters"></button>
		<button type="button" id="count" hidden></button>
		<footer><button type="button" id="decisions"></button><button type="button" id="expand">Expand ${icon("arrow")}</button></footer>`;
	}
	const $ = (id) => /** @type {HTMLButtonElement} */ (root.querySelector(id));
	$("#name").textContent = state.title;
	$("#running").textContent = `${state.running} running`;
	const decisions = $("#decisions");
	decisions.textContent = state.waiting
		? `${state.waiting} waiting`
		: "Nothing waiting";
	decisions.disabled = !state.waiting;
	const count = $("#count");
	count.hidden = !state.waiting;
	count.textContent = String(state.waiting);
	count.setAttribute(
		"aria-label",
		`${state.waiting} decision${state.waiting === 1 ? "" : "s"} waiting: open the list`,
	);
	// In the app Mini HQ floats over the screens; this button closes it.
	const pin = $("#pin");
	pin.innerHTML = icon("close");
	pin.title = "Close Mini HQ";
	pin.setAttribute("aria-label", pin.title);
	const mood = state.waiting ? "alert" : state.running ? "working" : "ready";
	const still = state.still || reducedMotion.matches;
	const floors = Math.max(1, state.floors);
	const next = `${mood}|${floors}|${still}`;
	if (next !== open.key) {
		open.key = next;
		const rise = 20 * (floors - 3);
		let art = campus(3, mood, false, "core", floors).replace(
			"107 -26 390 275",
			`102 ${-45 - rise} 400 ${300 + rise}`,
		);
		if (state.running || state.waiting)
			art = art.replace("><defs>", `><style>${WINDOWS}</style><defs>`);
		if (still) art = art.replace(/<animate .*?[/]>/g, "");
		setArt($("#house"), art);
	}
	root.classList.toggle("still", still);
	const svg = /** @type {SVGSVGElement | null} */ (
		root.querySelector("#house svg")
	);
	if (still || !(state.running || state.waiting)) svg?.pauseAnimations?.();
	else svg?.unpauseAnimations?.();
}
