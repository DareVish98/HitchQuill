// Headquarters: draws the model the extension sends (src/headquartersLogic.ts).
// Every action goes back to the extension, which checks it before it runs.
import { avatar, campus, icon } from "./art.js";
import { interior } from "./interior.js";

const vscode = acquireVsCodeApi();
const app = document.getElementById("app");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const LAMP = {
	ready: "#78dbab",
	alert: "#ff5a2e",
	working: "#ff9f45",
	thinking: "#bc9aff",
	happy: "#ffc550",
	resting: "#8b9af4",
};

let state;
let pending = new Set();

const esc = (value) =>
	String(value ?? "").replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			],
	);

/** The art carries inline styles (animation delays, room colours). The page's
 * policy refuses style attributes, so they are moved onto the CSS object
 * model, which the policy allows. */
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

function line(item, actions) {
	return `<div class="line" role="listitem">
		<button type="button" class="grow open" data-open="${esc(item.sessionId)}">
			<b class="clip">${esc(item.chat ?? item.text)}</b>
			<small>${esc(item.reason ?? item.age)}</small>
			${item.command ? `<code class="clip">${esc(item.command)}</code>` : ""}
		</button>
		${actions ?? icon("chevron-right")}
	</div>`;
}

/** A decision waiting on you, as a card: which chat, why, and exactly what. */
function card(item) {
	const busy = pending.has(item.requestId) ? " disabled" : "";
	return `<article class="need" role="listitem">
		<header class="row spread">
			<span class="needChat clip">${icon("chat")}${esc(item.chat)}</span>
			<small>${esc(item.age)}</small>
		</header>
		<p>${esc(item.reason)}</p>
		${item.command ? `<code class="clip" title="${esc(item.command)}">${esc(item.command)}</code>` : ""}
		<footer class="row spread">
			<button type="button" class="sub" data-open="${esc(item.sessionId)}">Open chat ${icon("chevron-right")}</button>
			<span class="decide">
				<button type="button" class="btn" data-deny="${esc(item.requestId)}"${busy}>Deny</button>
				<button type="button" class="btn primary" data-approve="${esc(item.requestId)}"${busy}>Approve</button>
			</span>
		</footer>
	</article>`;
}

/** Every level side by side: where the building has been and where it goes next. */
function evolution(model) {
	const current = model.level.number;
	return `<ol class="levels" aria-label="How the building grows">${model.levels
		.map((item, index) => {
			const number = index + 1;
			const stage =
				number < current ? "past" : number === current ? "now" : "next";
			const note =
				stage === "now"
					? "You are here"
					: stage === "past"
						? "Unlocked"
						: `At ${item.at} finished ${item.at === 1 ? "chat" : "chats"}`;
			return `<li class="stage ${stage}"${stage === "now" ? ' aria-current="step"' : ""}>
				<div class="mini" data-level="${number}" aria-hidden="true"></div>
				<b>${number} · ${esc(item.name)}</b>
				<small class="note">${esc(note)}</small>
				<small>${esc(item.about)}</small>
			</li>`;
		})
		.join("")}</ol>`;
}

function render() {
	if (!state) return;
	const { model, plain, still, view, offline } = state;
	const level = model.level;
	const toNext =
		level.next === undefined ? 0 : Math.max(0, level.next - level.steps);
	const progress =
		level.next === undefined
			? 100
			: Math.round((100 * level.steps) / Math.max(1, level.next));
	const needs = model.needs.map(card).join("");
	const views = [
		["outside", "Outside"],
		["inside", "Inside"],
		["evolution", "Evolution"],
	];
	const date = new Date()
		.toLocaleDateString(undefined, {
			weekday: "long",
			day: "numeric",
			month: "long",
		})
		.toUpperCase();
	app.removeAttribute("aria-busy");
	app.className = `hq${plain ? " plain" : ""}${still || reducedMotion.matches ? " still" : ""}`;
	app.innerHTML = `
	<div class="greet row spread">
		<div>
			<div class="eyebrow"><em></em>${esc(date)}</div>
			<h1>${esc(model.greeting)}</h1>
			<p class="muted">${esc(offline ? "HitchQuill is starting. Your work appears here in a moment." : model.summary)}</p>
		</div>
		<div class="row">
			<button type="button" class="btn ghost" data-plain>${plain ? "Show the building" : "Plain view"}</button>
			<button type="button" class="btn primary" data-new>${icon("plus")}New chat</button>
		</div>
	</div>
	<div class="campus">
		${
			plain
				? ""
				: `<div class="map ${esc(view)} mood-${esc(model.mood)}">
			<div class="toolbar row spread">
				<div class="segment" role="group" aria-label="View">
${views
	.map(
		([id, label]) =>
			`<button type="button" data-view="${id}" aria-pressed="${view === id}" class="${view === id ? "picked" : ""}">${label}</button>`,
	)
	.join("")}</div>
				<button type="button" class="ib float" data-still aria-label="${still ? "Resume motion" : "Pause motion"}" title="${still ? "Resume motion" : "Pause motion"}">${icon(still ? "play" : "pause")}</button>
			</div>
			${
				view === "evolution"
					? evolution(model)
					: `<div class="art ${view === "inside" ? "interior" : ""}" aria-hidden="true"></div>`
			}
			<div class="bottomHud row spread">
				<span class="statusMood">${avatar(model.mood, "mark")}<span class="cap">${esc(model.mood)}</span></span>
				${
					view === "outside"
						? `<button type="button" class="btn go" data-view="inside">${icon("door")}Go inside</button>`
						: view === "inside"
							? `<button type="button" class="btn go" data-view="outside">${icon("chevron-left")}Step outside</button>`
							: ""
				}
				<span class="lvBtn">Level ${level.number} · ${esc(level.name)}</span>
			</div>
		</div>`
		}
		<aside class="rightHQ">
			<div class="row spread"><h2>Needs you <span class="count">${model.needs.length}</span></h2>
				<button type="button" class="ib" data-activity aria-label="All approvals and activity" title="All approvals and activity">${icon("external")}</button></div>
			<div role="list" class="needs" aria-label="Waiting on you">${needs || `<div class="allclear">${avatar("happy", "mark")}<h3>All clear</h3><small>Nothing is waiting on you.</small></div>`}</div>
			<div class="row spread mt"><h2>In progress</h2><button type="button" class="sub" data-workspace>Workspace ${icon("chevron-right")}</button></div>
			<div role="list" aria-label="In progress">${model.working.map((item) => line(item)).join("") || "<p class='muted'>Nothing is running.</p>"}</div>
		</aside>
	</div>
	<div class="levelbar row" role="group" aria-label="Your building">
		<span class="num">${level.number}</span>
		<b>Level ${level.number} · ${esc(level.name)}</b>
		<span class="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}" aria-label="Progress to the next level"><i></i></span>
		<small>${level.next === undefined ? "Every upgrade unlocked" : `${toNext} finished ${toNext === 1 ? "chat" : "chats"} to ${esc(level.nextName?.toLowerCase())}`}</small>
	</div>
	<div class="below">
		<section><div class="row spread"><h2>Recent chats</h2><button type="button" class="sub" data-workspace>Workspace ${icon("chevron-right")}</button></div>
			<div role="list" aria-label="Recent chats">${model.recent.map((item) => line(item)).join("") || "<p class='muted'>No chats yet.</p>"}</div></section>
		<section><div class="row spread"><h2>Recent activity</h2></div>
			<div role="list" aria-label="Recent activity">${model.activity.map((item) => line(item)).join("") || "<p class='muted'>Finished work shows up here.</p>"}</div></section>
	</div>`;
	const bar = app.querySelector(".track i");
	if (bar) bar.style.width = `${progress}%`;
	const map = app.querySelector(".map");
	if (map) map.style.setProperty("--lamp", LAMP[model.mood] ?? LAMP.ready);
	for (const mini of app.querySelectorAll(".mini"))
		setArt(mini, campus(Number(mini.dataset.level), "ready", true));
	const art = app.querySelector(".art");
	if (art)
		setArt(
			art,
			view === "inside"
				? interior(
						-1,
						[],
						[],
						level.number,
						model.needs.length === 0,
						[],
						"day",
						model.working.length > 0,
					)
				: campus(level.number, model.mood, model.needs.length === 0),
		);
}

app.addEventListener("click", (event) => {
	const target = event.target.closest("button");
	if (!target) return;
	const { dataset } = target;
	if (dataset.approve || dataset.deny) {
		const requestId = dataset.approve || dataset.deny;
		pending.add(requestId);
		render();
		vscode.postMessage({
			type: "decide",
			requestId,
			approve: Boolean(dataset.approve),
		});
	} else if (dataset.open)
		vscode.postMessage({ type: "open", sessionId: dataset.open });
	else if ("new" in dataset) vscode.postMessage({ type: "newChat" });
	else if ("workspace" in dataset) vscode.postMessage({ type: "workspace" });
	else if ("activity" in dataset) vscode.postMessage({ type: "activity" });
	else if ("plain" in dataset)
		vscode.postMessage({ type: "plain", value: !state?.plain });
	else if ("still" in dataset)
		vscode.postMessage({ type: "still", value: !state?.still });
	else if (dataset.view)
		vscode.postMessage({ type: "view", value: dataset.view });
});

window.addEventListener("message", ({ data }) => {
	if (data?.type !== "model") return;
	state = data;
	// The extension sends a fresh model after every decision, done or not.
	pending = new Set();
	render();
});
reducedMotion.addEventListener("change", render);
vscode.postMessage({ type: "ready" });
