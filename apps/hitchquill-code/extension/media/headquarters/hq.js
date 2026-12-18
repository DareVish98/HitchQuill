// Headquarters: draws the model the extension sends (src/headquartersLogic.ts).
// Every action goes back to the extension, which checks it before it runs.
import { icon } from "./art.js";
import { cityGrowth } from "./city.js";
import { interior } from "./interior.js";

const vscode = acquireVsCodeApi();
const app = document.getElementById("app");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let state;
let pending = new Set();
// Inside: the room picked in the art or the list (-1: all rooms).
let room = -1;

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

const TONE = {
	Active: "ok",
	Complete: "ok",
	Ready: "ok",
	Running: "blue",
	"Needs you": "warm",
	Waiting: "warm",
	Paused: "muted",
};
const chip = (text, tone = "") =>
	`<span class="chip ${tone || TONE[text] || "muted"}">${esc(text)}</span>`;
const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** A row: icon, name, a line under it, and what trails it. `data` is the
 * attribute the click carries (data-open, data-building, data-room…). */
function record(glyph, name, copy, trailing = "", data = "") {
	const tag = data ? "button" : "div";
	return `<div class="record"><${tag}${data ? ` type="button" ${data}` : ""} class="record-main"><span class="record-icon">${icon(glyph)}</span><span class="record-text"><strong>${esc(name)}</strong>${copy ? `<small>${esc(copy)}</small>` : ""}</span></${tag}><span class="record-tail">${trailing}</span></div>`;
}

function button(label, data, { cls = "", glyph = "", iconOnly = false } = {}) {
	return `<button type="button" class="btn ${cls}" ${data}${iconOnly ? ` title="${esc(label)}" aria-label="${esc(label)}"` : ""}>${glyph ? icon(glyph) : ""}${iconOnly ? "" : esc(label)}</button>`;
}

function statuses(model, index) {
	return {
		active: model.working.filter((item) => item.room === index),
		waiting: model.needs.filter((item) => item.room === index),
	};
}

function chips(model) {
	return `<div class="hq-status-cluster" aria-live="polite">
		${model.working.length ? `<span class="chip ok"><i class="hq-signal working"></i> Working · ${count(model.working.length, "run")}</span>` : ""}
		${model.needs.length ? `<span class="chip warm"><i class="hq-signal attention"></i> Needs you · ${count(model.needs.length, "approval")}</span>` : ""}
		${!model.working.length && !model.needs.length ? '<span class="chip muted">Ready</span>' : ""}
	</div>`;
}

function roomsPanel(model) {
	if (room < 0)
		return `<section class="hq-room-list"><h2>Rooms</h2>${model.rooms
			.map(({ name, about }, i) => {
				const { active, waiting } = statuses(model, i);
				return record(
					"door",
					name,
					about,
					[
						active.length ? chip(`${active.length} active`, "blue") : "",
						waiting.length ? chip(`${waiting.length} waiting`, "warm") : "",
					].join(""),
					`data-room="${i}"`,
				);
			})
			.join("")}</section>`;
	const { active, waiting } = statuses(model, room);
	const items =
		active
			.map((item) =>
				record(
					"pulse",
					item.chat,
					item.detail,
					chip("Running"),
					`data-open="${esc(item.sessionId)}"`,
				),
			)
			.join("") +
		waiting
			.map((item) =>
				record(
					"bell",
					item.chat,
					item.reason,
					chip("Needs you"),
					`data-open="${esc(item.sessionId)}"`,
				),
			)
			.join("");
	const upcoming =
		room === 4
			? model.sites
					.filter(
						(site) => site.kind === "schedule" && site.status === "Active",
					)
					.slice(0, 3)
					.map((site) =>
						record(
							"clock",
							site.name,
							site.label,
							"",
							`data-building="${esc(site.id)}"`,
						),
					)
					.join("")
			: "";
	return `<section><div class="section-title"><h2>${esc(model.rooms[room]?.name)}</h2>${button("All rooms", 'data-room="-1"', { cls: "ghost" })}</div><p>${esc(model.rooms[room]?.about)}</p>
		${items || '<p class="muted">No active work in this room.</p>'}
		${upcoming ? `<h3 class="top-space">Upcoming schedules</h3>${upcoming}` : ""}</section>`;
}

function approvals(model) {
	return `<section id="hq-approvals" tabindex="-1"><h2>Needs you ${chip(model.needs.length, "warm")}</h2>
		${
			model.needs
				.map((item) => {
					const busy = pending.has(item.requestId) ? " disabled" : "";
					return `<article class="approval">${button(item.reason, `data-open="${esc(item.sessionId)}"`, { cls: "ghost" })}<small>${esc(item.chat)}${item.command ? ` · ${esc(item.command)}` : ""}</small><div class="actions"><button type="button" class="btn subtle-primary" data-approve="${esc(item.requestId)}"${busy}>Approve</button><button type="button" class="btn" data-deny="${esc(item.requestId)}"${busy}>Deny</button></div></article>`;
				})
				.join("") || '<p class="muted">No approvals waiting.</p>'
		}</section>`;
}

const SITE_ICON = {
	schedule: "clock",
	agent: "agent",
	crew: "orchestration",
	cloud: "cloud",
};

function render() {
	if (!state) return;
	const { model, still, offline } = state;
	const inside = state.view === "inside";
	const view = inside ? "inside" : "outside";
	const activity = `${model.working.length ? " has-work" : ""}${model.needs.length ? " has-alert" : ""}`;
	const eyebrow = (state.workspace || "Your workspace").toUpperCase();
	app.removeAttribute("aria-busy");
	app.className = `page dashboard${still || reducedMotion.matches ? " still" : ""}`;
	app.innerHTML = `
	<header class="page-head"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>Your headquarters</h1><p>${esc(offline ? "HitchQuill is starting. Your work appears here in a moment." : model.line)}</p></div>
		<div class="actions">${button("New chat", "data-new", { cls: "primary", glyph: "plus" })}</div></header>
	<section class="hq-board"><div class="scene ${still ? "paused" : ""} ${view}${activity}"><div class="scene-art"></div>
		<div class="scene-toolbar"><div class="seg">${["outside", "inside"]
			.map((name, i) =>
				button(name[0].toUpperCase() + name.slice(1), `data-view="${name}"`, {
					cls: view === name ? "selected" : "ghost",
					glyph: ["tower", "door"][i],
				}),
			)
			.join("")}</div>
		${button(still ? "Play animation" : "Pause animation", "data-still", { cls: "ghost icon-button", glyph: still ? "play" : "pause", iconOnly: true })}</div>
		<div class="scene-bottom">${chips(model)}${button(inside ? "Go outside" : "Go inside", `data-view="${inside ? "outside" : "inside"}"`, { glyph: "door" })}</div></div>
	<aside class="hq-side">${inside ? roomsPanel(model) : ""}${approvals(model)}
		${
			inside
				? ""
				: `<section><div class="section-title"><h2>In progress</h2>${button("All runs", "data-orchestrations", { cls: "ghost", glyph: "arrow" })}</div>${
						model.working
							.map((item) =>
								record(
									item.room === 2 ? "orchestration" : "chat",
									item.chat,
									item.detail,
									chip("Running"),
									`data-open="${esc(item.sessionId)}"`,
								),
							)
							.join("") || '<p class="muted">No active runs.</p>'
					}</section>`
		}</aside></section>
	${
		inside
			? ""
			: `<details class="hq-buildings panel pad"><summary>Buildings</summary><div class="hq-building-list">${
					model.sites
						.map((site) =>
							record(
								SITE_ICON[site.kind] ?? "cloud",
								site.name,
								site.label,
								chip(site.status),
								`data-building="${esc(site.id)}"`,
							),
						)
						.join("") ||
					'<p class="muted">Set up a scheduled task, an agent, or an orchestration to add a building.</p>'
				}</div></details>`
	}
	<div class="dashboard-bottom"><section><div class="section-title"><h2>Recent chats</h2>${button("Workspace", "data-workspace", { cls: "ghost", glyph: "arrow" })}</div>${
		model.recent
			.map((item) =>
				record(
					"chat",
					item.chat,
					item.age,
					"",
					`data-open="${esc(item.sessionId)}"`,
				),
			)
			.join("") || '<p class="muted">No chats yet.</p>'
	}</section>
	<section><div class="section-title"><h2>Recent activity</h2>${button("All activity", "data-activity", { cls: "ghost", glyph: "arrow" })}</div>${
		model.activity
			.map((item) =>
				record(
					"pulse",
					item.text,
					item.age,
					"",
					`data-open="${esc(item.sessionId)}"`,
				),
			)
			.join("") || '<p class="muted">Finished work shows up here.</p>'
	}</section></div>`;
	const art = app.querySelector(".scene-art");
	if (inside) {
		const assignments = model.rooms.map((_, i) => {
			const { active, waiting } = statuses(model, i);
			return active.length
				? waiting.length
					? "active-alert"
					: "active"
				: waiting.length
					? "alert"
					: "";
		});
		setArt(art, interior(room, [], [], 3, false, [], null, true, assignments));
	} else
		setArt(
			art,
			cityGrowth(model.growth, {
				sites: model.sites.map((site) => ({
					...site,
					action: `site:${site.id}`,
				})),
				alertCount: model.needs.length,
			}),
		);
}

function send(view) {
	vscode.postMessage({ type: "view", value: view });
}

/** A building, the tower or the antenna in the district. */
function cityAction(action) {
	if (action === "hq:inside") send("inside");
	else if (action === "hq-alerts") {
		const section = document.getElementById("hq-approvals");
		section?.scrollIntoView({ block: "nearest" });
		section?.focus({ preventScroll: true });
	} else if (action.startsWith("site:"))
		vscode.postMessage({ type: "building", id: action.slice(5) });
}

app.addEventListener("click", (event) => {
	const building = event.target.closest("[data-city-action]");
	if (building) {
		cityAction(building.dataset.cityAction);
		return;
	}
	const office = event.target.closest("[data-agent]");
	if (office?.closest(".inside")) {
		const index = Number(office.dataset.agent);
		if (index >= 0 && index < (state?.model.rooms.length ?? 0)) {
			room = index;
			render();
		}
		return;
	}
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
	} else if (dataset.room !== undefined) {
		room = Number(dataset.room);
		render();
	} else if (dataset.open)
		vscode.postMessage({ type: "open", sessionId: dataset.open });
	else if (dataset.building)
		vscode.postMessage({ type: "building", id: dataset.building });
	else if ("new" in dataset) vscode.postMessage({ type: "newChat" });
	else if ("workspace" in dataset) vscode.postMessage({ type: "workspace" });
	else if ("orchestrations" in dataset)
		vscode.postMessage({ type: "orchestrations" });
	else if ("activity" in dataset) vscode.postMessage({ type: "activity" });
	else if ("still" in dataset)
		vscode.postMessage({ type: "still", value: !state?.still });
	else if (dataset.view) send(dataset.view);
});

// Buildings and rooms are reachable from the keyboard too.
app.addEventListener("keydown", (event) => {
	if (!["Enter", " "].includes(event.key)) return;
	const target = event.target.closest?.("[data-city-action],[data-agent]");
	if (!target) return;
	event.preventDefault();
	target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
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
