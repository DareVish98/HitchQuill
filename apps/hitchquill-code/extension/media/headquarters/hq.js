// Headquarters: the city of the person's work, drawn from the model the
// extension sends (src/headquartersLogic.ts). History shapes the skyline; live
// work lights it. Every action goes back to the extension, which checks it.
import { campus, icon } from "./art.js";
import { interior } from "./interior.js";
import { active, createMap, TYPE, WINDOWS } from "./map.js";

const vscode = acquireVsCodeApi();
const app = document.getElementById("app");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let state;
let pending = new Set();
// What the person is looking at. Turn and lighting are kept across reloads.
const saved = vscode.getState() ?? {};
const ui = {
	mode: "Outside",
	/** The site, room or step picked: "site:<id>", "room:<n>", "step:<id>". */
	chosen: "",
	/** "" for the rail's overview, or "directory". */
	view: "",
	campus: "",
	zoom: 1,
	pan: [0, 0],
	rotation: saved.rotation ?? 0,
	hover: "",
	query: "",
	prefs: {
		light: "Local",
		weather: "Clear",
		reduce: false,
		low: false,
		...(saved.prefs ?? {}),
	},
};
const keep = () => vscode.setState({ rotation: ui.rotation, prefs: ui.prefs });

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

const STATE_CLASS = {
	Working: "working",
	Waiting: "waiting",
	Failed: "failed",
	Complete: "complete",
	Paused: "paused",
	Idle: "idle",
	Blocked: "blocked",
};
const chip = (text) =>
	`<em class="state ${STATE_CLASS[text] ?? "idle"}">${esc(text)}</em>`;
const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const KIND_ICON = {
	schedule: "clock",
	agent: "agent",
	crew: "orchestration",
	cloud: "cloud",
};
const B = (act, text = "", glyph = "", cls = "", title = text || act) =>
	`<button type="button" class="${cls}" data-a="${esc(act)}" title="${esc(title)}" aria-label="${esc(title)}">${glyph ? icon(glyph) : ""}${esc(text)}</button>`;
const item = (act, glyph, name, sub, trail = "") =>
	`<button type="button" class="item" data-a="${esc(act)}">${icon(glyph)}<span>${esc(name)}${sub ? `<span class="sub">${esc(sub)}</span>` : ""}</span>${trail}</button>`;
const section = (title, html, empty = "Nothing here right now.") =>
	`<article><h3>${esc(title)}</h3>${html || `<p>${esc(empty)}</p>`}</article>`;

/* ---------- the scene's objects ---------- */

// Stable objects, so a picked or hovered building stays itself across models.
const root = {
	id: "tower",
	name: "Headquarters",
	type: TYPE.tower,
	state: "Idle",
};
const objects = new Map();
let sites = [];
let campusSites = [];
let campusRoot;
/** Successful runs last seen per site: a rise is a completion to celebrate. */
const lastSuccesses = new Map();
const waves = new Map();

function syncScene() {
	const { model } = state;
	root.state = model.working.length
		? "Working"
		: model.needs.length
			? "Waiting"
			: "Idle";
	const now = Date.now();
	sites = model.sites.map((site) => {
		const known = objects.get(site.id) ?? { id: site.id };
		const before = lastSuccesses.get(site.id);
		if (before !== undefined && site.successes > before)
			waves.set(site.id, now + 3000);
		lastSuccesses.set(site.id, site.successes);
		for (const key of Object.keys(known)) if (key !== "id") delete known[key];
		Object.assign(known, site, { type: TYPE[site.kind] ?? TYPE.agent });
		objects.set(site.id, known);
		return known;
	});
	campusRoot = sites.find((site) => `site:${site.id}` === ui.campus);
	if (ui.mode === "Campus" && !campusRoot) {
		ui.mode = "Outside";
		ui.campus = "";
	}
	campusSites = (campusRoot?.children ?? []).map((child, i) => {
		const key = `step:${child.id}`;
		const known = objects.get(key) ?? { id: key };
		Object.assign(known, child, {
			name: child.title,
			sessionId: child.id,
			type: TYPE.agent,
			plot: i,
			floors: child.state === "Complete" ? 2 : 1,
		});
		objects.set(key, known);
		return known;
	});
}

const find = (key) =>
	key === "tower"
		? root
		: key.startsWith("site:")
			? objects.get(key.slice(5))
			: key.startsWith("step:")
				? objects.get(key)
				: undefined;

/* ---------- the page ---------- */

const still = () =>
	Boolean(state?.still || ui.prefs.reduce || reducedMotion.matches);

function render() {
	if (!state) return;
	const { model, offline } = state;
	app.removeAttribute("aria-busy");
	app.className = `hq-city${still() ? " still" : ""}`;
	if (!app.querySelector("#board")) {
		app.innerHTML = `<div class="head row wrap"><div><small><b>///</b>&nbsp; <span id="eyebrow"></span></small><h1>Your headquarters</h1><div id="stats"></div></div><div id="actions" class="row"></div></div>
		<div id="away" class="row"></div>
		<section id="board"><div id="map"><canvas tabindex="0" aria-label="Headquarters map. Use the Directory for keyboard access to every building"></canvas><div id="hero" hidden></div><div id="cut" hidden></div><div id="tabs" class="bar"></div><div id="controls" class="bar"></div><div id="legend"></div><div id="camera" class="bar"></div><div id="tip" hidden></div></div><aside></aside></section>
		<div id="pop" hidden></div>`;
		bindCanvas();
	}
	app.querySelector("#eyebrow").textContent = (
		state.workspace || "Your workspace"
	).toUpperCase();
	// Text only: the line is set as text, never markup.
	app.querySelector("#stats").textContent = offline
		? "HitchQuill is starting. Your work appears here in a moment."
		: model.line;
	app.querySelector("#actions").innerHTML = B(
		"create",
		"Create",
		"plus",
		"primary",
	);
	app.querySelector("#away").innerHTML = awayBar(model);
	app.querySelector("aside").innerHTML = panel(model);
	toolbar();
}

function awayBar(model) {
	const away = model.away;
	if (!away || (!away.finished && !away.failed && !away.waiting)) return "";
	return `<strong>While you were away</strong>${
		away.finished
			? B("activity", `${plural(away.finished, "run")} finished`, "check")
			: ""
	}${away.failed ? B("activity", `${away.failed} failed`, "warning") : ""}${
		away.waiting ? B("needs", `${away.waiting} waiting`, "bell") : ""
	}${B("dismissAway", "", "close", "", "Dismiss")}`;
}

function toolbar() {
	const tabs = [
		"Outside",
		"HQ detail",
		"Inside",
		...(campusRoot && ui.mode === "Campus" ? ["Campus"] : []),
	];
	const glyph = {
		Outside: "grid",
		"HQ detail": "tower",
		Inside: "door",
		Campus: "orchestration",
	};
	app.querySelector("#tabs").innerHTML = tabs
		.map((name) =>
			B(`mode:${name}`, name, glyph[name], name === ui.mode ? "on" : ""),
		)
		.join("");
	app.querySelector("#controls").innerHTML =
		B("light", "", "sun", "", "Lighting and motion") +
		B(
			"still",
			"",
			state.still ? "play" : "pause",
			"",
			state.still ? "Play animation" : "Pause animation",
		) +
		(document.fullscreenEnabled
			? B("full", "", "maximize", "", "Fullscreen")
			: "");
	const onMap = ui.mode === "Outside" || ui.mode === "Campus";
	app.querySelector("#camera").innerHTML =
		B("focus", "", "pulse", "", "Focus on activity") +
		(onMap ? B("rotate", "", "refresh", "", "Rotate 90°") : "") +
		B("minus", "−", "", "", "Zoom out") +
		B("reset", `${Math.round(ui.zoom * 100)}%`, "", "", "Reset camera") +
		B("plus", "+", "", "", "Zoom in");
	app.querySelector("#legend").textContent =
		ui.mode === "HQ detail"
			? "Click headquarters to go inside"
			: ui.mode === "Inside"
				? state.model.floors > 6
					? `${state.model.floors} floors · the busiest offices are shown · select one to see its chats`
					: "Select an office to see its chats"
				: "Drag to pan · Scroll to zoom · Right-click for actions";
}

/* ---------- the right rail ---------- */

function overview(model) {
	const needs = model.needs
		.map((need) => {
			const busy = pending.has(need.requestId) ? " disabled" : "";
			return `<div class="card">${item(
				`open:${need.sessionId}`,
				"bell",
				need.reason,
				`${need.chat}${need.command ? ` · ${need.command}` : ""} · ${need.age}`,
				chip("Waiting"),
			)}<div class="row"><button type="button" class="approve" data-a="approve:${esc(need.requestId)}"${busy}>Approve</button><button type="button" class="outline" data-a="deny:${esc(need.requestId)}"${busy}>Deny</button></div></div>`;
		})
		.join("");
	return `<div class="row wrap" id="needs" tabindex="-1"><h2>Needs you　<span class="count">${model.needs.length}</span></h2>${B("directory", "Directory", "grid")}</div>${needs || "<p>All decisions cleared.</p>"}
	${section(
		`Currently running · ${model.working.length}`,
		model.working
			.map((run) =>
				item(
					`open:${run.sessionId}`,
					run.step ? "orchestration" : "chat",
					run.chat,
					`${run.detail} · ${run.age}`,
					chip("Working"),
				),
			)
			.join(""),
	)}
	${section(
		"Up next",
		model.upNext
			.map((next) =>
				item(`site:${next.id}`, "clock", next.name, `Next run ${next.next}`),
			)
			.join(""),
		"No runs scheduled",
	)}
	${section(
		`Recently completed · ${model.activity.length}`,
		model.activity
			.map((done) =>
				item(
					`open:${done.sessionId}`,
					"check",
					done.text,
					done.age,
					chip("Complete"),
				),
			)
			.join(""),
		"Finished work shows up here.",
	)}`;
}

function liveLine(site) {
	return (
		{
			Working: "Working now",
			Waiting: "Waiting for your decision",
			Failed: "The last run failed",
			Complete: "The last run finished",
			Paused: "Paused",
			Blocked: "Waiting for the steps it starts after",
			Idle: site.next ? "Waiting for its next run" : "Nothing running",
		}[site.state] ?? site.state
	);
}

function siteFacts(site) {
	const actions = [
		site.kind === "crew"
			? B(`campus:${site.id}`, "Enter campus", "orchestration", "approve")
			: "",
		site.sessionId
			? B(
					`open:${site.sessionId}`,
					site.kind === "crew" ? "Coordination chat" : "Open chat",
					"chat",
				)
			: "",
		B(
			`building:${site.id}`,
			site.kind === "schedule"
				? "Schedule details"
				: site.kind === "crew"
					? "Open on Board"
					: "Open",
			"arrow",
		),
	].join("");
	return `${B("back", "Back", "undo")}<div class="row wrap"><small>${esc(site.label.toUpperCase())}</small>${chip(site.state)}</div><h2>${esc(site.name)}</h2><p>${esc(site.job)}</p><div class="row wrap">${actions}</div>
	${section("Live activity", `<p>${esc(liveLine(site))}</p>`)}
	${section("History", `<p>${esc(site.successes ? plural(site.successes, "successful run") : "No finished runs yet")}</p>`)}
	${
		site.kind === "crew" && site.children?.length
			? section(
					`Steps · ${site.children.length}`,
					site.children
						.map((child) =>
							item(
								`open:${child.id}`,
								"agent",
								child.title,
								child.job,
								chip(child.state),
							),
						)
						.join(""),
				)
			: ""
	}`;
}

function campusPanel(crew) {
	const order = (crew.children ?? []).map((child) => child.title).join(" → ");
	return `${B("back", "Back", "undo")}<small>ORCHESTRATION</small><h2>${esc(crew.name)}</h2><p>${esc(crew.job)}</p>${order ? `<p class="sub">${esc(order)}</p>` : ""}
	${section(
		`Child chats · ${crew.children?.length ?? 0}`,
		(crew.children ?? [])
			.map((child) =>
				item(
					`step:${child.id}`,
					"agent",
					child.title,
					child.job,
					chip(child.state),
				),
			)
			.join(""),
		"No steps yet. The coordination chat is planning them.",
	)}
	<div class="row wrap">${crew.sessionId ? B(`open:${crew.sessionId}`, "Coordination chat", "chat") : ""}${B(`building:${crew.id}`, "Open on Board", "arrow")}</div>`;
}

function stepPanel(step) {
	return `${B("back", "Back", "undo")}<div class="row wrap"><small>STEP</small>${chip(step.state)}</div><h2>${esc(step.name)}</h2><p>${esc(step.job)}</p>${
		step.state === "Blocked" && step.after?.length
			? `<p class="sub">${esc(`Waits for ${step.after.join(", ")} to finish.`)}</p>`
			: ""
	}<div class="row wrap">${B(`open:${step.sessionId}`, "Open child chat", "chat", "approve")}</div>`;
}

function roomPanel(model, index) {
	const room = model.rooms[index];
	if (!room)
		return `${B("back", "Back", "undo")}<small>RECEPTION</small><h2>Reception</h2><p>Start a chat here. It gets a desk in the office of its folder.</p>${B("create:chat", "New chat", "plus", "primary")}`;
	const tone = room.waiting ? "Waiting" : room.working ? "Working" : "Idle";
	return `${B("back", "Back", "undo")}<div class="row wrap"><small>OFFICE</small>${chip(tone)}</div><h2>${esc(room.name)}</h2><p>${esc(`${plural(room.total, "chat")} in this ${room.id ? "folder" : "space"}.`)}</p>
	${section(
		`Desks · ${room.desks.length}`,
		room.desks
			.map((desk) =>
				item(
					`open:${desk.sessionId}`,
					"chat",
					desk.title,
					desk.age,
					chip(desk.state),
				),
			)
			.join(""),
		"No chat at a desk right now. Its history is in the Workspace.",
	)}
	<div class="row wrap">${B("workspace", "All chats in the Workspace", "arrow")}</div>`;
}

function directory(model) {
	const query = ui.query.trim().toLowerCase();
	const match = (...texts) =>
		!query ||
		texts.some((text) =>
			String(text ?? "")
				.toLowerCase()
				.includes(query),
		);
	const buildings = model.sites
		.filter((site) => match(site.name, site.label, site.job))
		.map((site) =>
			item(
				`site:${site.id}`,
				KIND_ICON[site.kind] ?? "cloud",
				site.name,
				`${site.label} · ${site.job}`,
				chip(site.state),
			),
		)
		.join("");
	const rooms = model.rooms
		.map((room, i) => [room, i])
		.filter(([room]) =>
			match(room.name, ...room.desks.map((desk) => desk.title)),
		)
		.map(([room, i]) =>
			item(
				`room:${i}`,
				"door",
				room.name,
				plural(room.total, "chat"),
				room.waiting ? chip("Waiting") : room.working ? chip("Working") : "",
			),
		)
		.join("");
	return `${B("back", "Back", "undo")}<h2>Directory</h2><input id="find" type="search" placeholder="Find a building or office" value="${esc(ui.query)}" aria-label="Find a building or office">
	${section("Buildings", buildings, model.sites.length ? "No matches." : "Set up a scheduled task, an agent or an orchestration and it gets a building.")}
	${section("Offices", rooms, "No matches.")}`;
}

function panel(model) {
	if (ui.view === "directory") return directory(model);
	if (ui.mode === "Campus" && campusRoot) {
		const step = find(ui.chosen);
		return step && step !== campusRoot
			? stepPanel(step)
			: campusPanel(campusRoot);
	}
	if (ui.chosen.startsWith("room:"))
		return roomPanel(model, Number(ui.chosen.slice(5)));
	const site = find(ui.chosen);
	if (site && site !== root) return siteFacts(site);
	return overview(model);
}

/* ---------- the views: map, close-up, cutaway ---------- */

let map;
let time = 0;
let last = 0;
let heroKey = "";
let cutKey = "";

const live = {
	fresh: (site) => Boolean(site.born) && Date.now() - site.born < 10_000,
	wave: (site) => (waves.get(site.id) ?? 0) > Date.now(),
};

/** The tower's top floors, named apart from any chat folder. */
const UPPER = ["Cloud jobs", "Archive", "Command centre"];

/** Offices for the cutaway: the busiest folders, then Reception. */
function offices(model) {
	const rooms = model.rooms.slice(0, 6);
	const names = rooms.map((room) => room.name);
	if (names.length < 6) names.push("Reception");
	// Spare offices are waiting for the next folder.
	const storeys = [1, 2, 3, 4, 6][model.inside - 1] ?? 1;
	while (names.length < Math.min(3, storeys) * 2) names.push("Free office");
	const assignments = rooms.map((room) =>
		room.working
			? room.waiting
				? "active alert"
				: "active"
			: room.waiting
				? "alert"
				: "idle",
	);
	return { names, assignments };
}

function closeup(box) {
	const { model } = state;
	const count = model.needs.length;
	const mood = count ? "alert" : model.working.length ? "working" : "ready";
	// The same tower as in the city: every floor it has earned, lit the same.
	const stories = Math.max(1, model.floors);
	const rise = 20 * (stories - 3);
	const busy = Boolean(count || model.working.length);
	const key = `${mood}${count}${stories}${ui.prefs.reduce}`;
	const hero = app.querySelector("#hero");
	if (key !== heroKey) {
		heroKey = key;
		let art = campus(3, mood, false, "", stories)
			.replace("39 -69 526 351", `-45 ${-51 - rise} 694 ${356 + rise}`)
			.replace(
				"</svg>",
				`${count ? `<g transform="translate(297 ${6 - rise})"><circle r="10" fill="#ea3f47"/><text text-anchor="middle" font-size="12" y="4" font-weight="700" fill="white">${Number(count)}</text></g>` : ""}</svg>`,
			);
		if (busy) art = art.replace("><defs>", `><style>${WINDOWS}</style><defs>`);
		if (ui.prefs.reduce) art = art.replace(/<animate .*?[/]>/g, "");
		setArt(hero, art);
	}
	const height = 356 + rise;
	const k = Math.min((box[1] - 87) / height, box[0] / 694) * ui.zoom;
	const x = box[0] / 2 + ui.pan[0];
	const y = box[1] / 2 + ui.pan[1];
	hero.style.transform = `translate(${x - 347 * k}px,${y - (height / 2) * k}px) scale(${k})`;
}

function cutaway(box) {
	const { model } = state;
	const { names, assignments } = offices(model);
	const chosen = ui.chosen.startsWith("room:")
		? Number(ui.chosen.slice(5))
		: -1;
	const key = `${model.inside}|${names.join("|")}|${assignments.join()}|${chosen}|${ui.prefs.reduce}`;
	const cut = app.querySelector("#cut");
	if (key !== cutKey) {
		cutKey = key;
		setArt(
			cut,
			interior(
				chosen,
				[],
				[],
				model.inside,
				false,
				[],
				ui.prefs.reduce ? "" : "day",
				true,
				assignments,
				names,
				UPPER,
			),
		);
	}
	const svg = cut.firstElementChild;
	const view = svg?.viewBox?.baseVal;
	if (!view?.width) return;
	const k =
		Math.min((box[1] - 105) / view.height, (box[0] - 22) / view.width) *
		ui.zoom;
	const x = box[0] / 2 + ui.pan[0] - (k * view.width) / 2;
	const y = box[1] / 2 + ui.pan[1] - (k * view.height) / 2;
	cut.style.width = `${view.width}px`;
	cut.style.transform = `translate(${x}px,${y}px) scale(${k})`;
	if (still()) svg.pauseAnimations?.();
	else svg.unpauseAnimations?.();
}

function frame(now) {
	requestAnimationFrame(frame);
	// Nothing moves while the screen is hidden.
	if (!state || !map || document.hidden) return;
	const slow = ui.prefs.low || ui.prefs.reduce;
	if (now - last < (slow ? 100 : 32)) return;
	const dt = Math.min(0.2, (now - last) / 1000);
	last = now;
	if (!state.still && !ui.prefs.reduce && !reducedMotion.matches) time += dt;
	paint();
}

/** Draws one frame now: also called when a model arrives, so the city shows even before the next animation frame. */
function paint() {
	if (!state || !map) return;
	const reduce = Boolean(ui.prefs.reduce || reducedMotion.matches);
	const campusView = ui.mode === "Campus" && campusRoot;
	map.draw({
		root: campusView ? campusRoot : root,
		sites: campusView ? campusSites : sites,
		floors: campusView ? 2 : state.model.floors,
		waiting: state.model.needs.length,
		chosen: find(ui.chosen),
		hover: find(ui.hover),
		zoom: ui.zoom,
		pan: ui.pan,
		rotation: ui.rotation,
		time,
		reduce,
		low: ui.prefs.low,
		campus: Boolean(campusView),
		light: ui.prefs.light,
		weather: ui.prefs.weather,
		map: ui.mode === "Outside" || Boolean(campusView),
	});
	const box = map.size();
	const hero = app.querySelector("#hero");
	const cut = app.querySelector("#cut");
	hero.hidden = ui.mode !== "HQ detail";
	cut.hidden = ui.mode !== "Inside";
	if (ui.mode === "HQ detail") closeup(box);
	else if (ui.mode === "Inside") cutaway(box);
}

/* ---------- input ---------- */

function reset() {
	ui.pan = [0, 0];
	ui.zoom = 1;
	ui.hover = "";
	app.querySelector("#tip")?.setAttribute("hidden", "");
}
function home() {
	ui.mode = "Outside";
	ui.chosen = "";
	ui.view = "";
	ui.campus = "";
	campusRoot = undefined;
	reset();
}
function arrive() {
	if (still()) return;
	app.querySelector("#map")?.animate(
		[
			{ opacity: 0.14, filter: "blur(3px)" },
			{ opacity: 1, filter: "blur(0)" },
		],
		{ duration: 390, easing: "ease-out" },
	);
}
const keyOf = (s) =>
	!s
		? ""
		: s === root
			? "tower"
			: String(s.id).startsWith("step:")
				? s.id
				: `site:${s.id}`;

function select(s) {
	if (!s) return;
	if (s === root) {
		ui.mode = "Inside";
		ui.chosen = "";
		reset();
		arrive();
	} else ui.chosen = s === campusRoot ? "" : keyOf(s);
	ui.view = "";
	render();
}

function popup(x, y, html) {
	const pop = app.querySelector("#pop");
	pop.innerHTML = html;
	pop.hidden = false;
	pop.style.left = `${Math.max(3, Math.min(x, innerWidth - pop.offsetWidth - 6))}px`;
	pop.style.top = `${Math.max(3, Math.min(y, innerHeight - pop.offsetHeight - 6))}px`;
}

function siteMenu(s) {
	if (String(s.id).startsWith("step:"))
		return B(`open:${s.sessionId}`, "Open child chat", "chat");
	return (
		(s.kind === "crew"
			? B(`campus:${s.id}`, "Enter campus", "orchestration")
			: "") +
		(s.sessionId ? B(`open:${s.sessionId}`, "Open chat", "chat") : "") +
		B(`building:${s.id}`, "Open", "arrow") +
		B(`site:${s.id}`, "Show details", "info")
	);
}

function focusActivity() {
	if (ui.mode === "HQ detail" || ui.mode === "Inside") home();
	const list = ui.mode === "Campus" ? campusSites : sites;
	const target =
		list.find((s) => s.state === "Waiting") ??
		list.find(active) ??
		list.find((s) => s.state === "Failed");
	const hit = target && map.where(target);
	if (!hit) return render();
	const [W, H] = map.size();
	const zoom = 1.45;
	// Keep the building's spot on the map under the middle of the view.
	ui.pan = [
		-((hit.x + hit.w / 2 - W / 2 - ui.pan[0]) * zoom) / ui.zoom,
		-((hit.y + hit.h / 2 - H / 2 - ui.pan[1]) * zoom) / ui.zoom,
	];
	ui.zoom = zoom;
	select(target);
}

function act(a, x = 0, y = 0) {
	const [verb, ...rest] = a.split(":");
	const arg = rest.join(":");
	const post = (message) => vscode.postMessage(message);
	switch (verb) {
		case "mode":
			if (arg === "Campus") return;
			home();
			ui.mode = arg;
			arrive();
			break;
		case "back":
			if (ui.view) ui.view = "";
			else if (ui.mode === "Campus" && ui.chosen) ui.chosen = "";
			else if (ui.mode === "Campus") home();
			else ui.chosen = "";
			break;
		case "site":
			if (ui.mode !== "Outside") home();
			return select(objects.get(arg));
		case "step":
			ui.chosen = `step:${arg}`;
			break;
		case "room":
			if (ui.mode !== "Inside") {
				home();
				ui.mode = "Inside";
			}
			ui.view = "";
			ui.chosen = `room:${arg}`;
			break;
		case "campus":
			ui.mode = "Campus";
			ui.campus = `site:${arg}`;
			ui.chosen = "";
			ui.view = "";
			reset();
			syncScene();
			arrive();
			break;
		case "directory":
			ui.view = "directory";
			render();
			app.querySelector("#find")?.focus();
			return;
		case "needs":
			home();
			render();
			app.querySelector("#needs")?.focus();
			return;
		case "approve":
		case "deny":
			pending.add(arg);
			post({ type: "decide", requestId: arg, approve: verb === "approve" });
			break;
		case "open":
			return post({ type: "open", sessionId: arg });
		case "building":
			return post({ type: "building", id: arg });
		case "workspace":
		case "activity":
		case "dismissAway":
			return post({ type: verb });
		case "create":
			if (arg) return post({ type: "create", kind: arg });
			return popup(
				x - 160,
				y,
				B("create:chat", "New chat", "chat") +
					B("create:schedule", "Scheduled task", "clock") +
					B("create:orchestration", "Orchestration", "orchestration") +
					B("create:agent", "Agent", "agent"),
			);
		case "still":
			return post({ type: "still", value: !state?.still });
		case "full":
			if (document.fullscreenElement) document.exitFullscreen?.();
			else
				app
					.querySelector("#board")
					?.requestFullscreen?.()
					.catch(() => undefined);
			return;
		case "rotate":
			ui.rotation = (ui.rotation + 1) % 4;
			keep();
			break;
		case "plus":
		case "minus":
			ui.zoom = Math.max(
				0.45,
				Math.min(4, ui.zoom * (verb === "plus" ? 1.2 : 1 / 1.2)),
			);
			break;
		case "reset":
			reset();
			break;
		case "focus":
			return focusActivity();
		case "light":
			return popup(
				x,
				y,
				`<label>Lighting<select data-pref="light">${[
					"Local",
					"Morning",
					"Noon",
					"Sunset",
					"Night",
				]
					.map(
						(n) =>
							`<option${ui.prefs.light === n ? " selected" : ""}>${n}</option>`,
					)
					.join(
						"",
					)}</select></label><label>Weather<select data-pref="weather">${[
					"Clear",
					"Rain",
					"Snow",
				]
					.map(
						(n) =>
							`<option${ui.prefs.weather === n ? " selected" : ""}>${n}</option>`,
					)
					.join("")}</select></label>${[
					["reduce", "Reduced motion"],
					["low", "Low power"],
				]
					.map(
						([key, name]) =>
							`<label class="check"><input type="checkbox" data-pref="${key}"${ui.prefs[key] ? " checked" : ""}>${name}</label>`,
					)
					.join("")}`,
			);
	}
	render();
}

function bindCanvas() {
	const cv = app.querySelector("canvas");
	map = createMap(cv, live);
	let drag;
	const tip = () => app.querySelector("#tip");
	const onMap = () => ui.mode === "Outside" || ui.mode === "Campus";
	const pickAt = (event) =>
		onMap() ? map.pick(event.offsetX, event.offsetY) : undefined;
	cv.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		drag = [event.clientX, event.clientY, ...ui.pan];
		cv.setPointerCapture(event.pointerId);
	});
	cv.addEventListener("pointermove", (event) => {
		tip().hidden = true;
		if (drag) {
			ui.pan = [
				drag[2] + event.clientX - drag[0],
				drag[3] + event.clientY - drag[1],
			];
			return;
		}
		const s = pickAt(event);
		ui.hover = keyOf(s);
		cv.style.cursor = s ? "pointer" : "grab";
		if (!s) return;
		const box = tip();
		box.hidden = false;
		box.innerHTML = `<strong>${esc(s.name)}</strong><br>${esc(`${s.state}${s.job ? ` · ${s.job}` : ""}`)}`;
		const [W] = map.size();
		box.style.left = `${Math.max(0, Math.min(W - box.offsetWidth, event.offsetX + 14))}px`;
		box.style.top = `${Math.max(0, event.offsetY - box.offsetHeight - 12)}px`;
	});
	cv.addEventListener("pointerleave", () => {
		ui.hover = "";
		tip().hidden = true;
	});
	cv.addEventListener("pointercancel", () => {
		drag = undefined;
	});
	cv.addEventListener("pointerup", (event) => {
		if (!drag) return;
		const moved = Math.hypot(event.clientX - drag[0], event.clientY - drag[1]);
		drag = undefined;
		if (moved > 4) return;
		tip().hidden = true;
		if (ui.mode === "HQ detail") {
			ui.mode = "Inside";
			reset();
			arrive();
			return render();
		}
		const s = pickAt(event);
		if (!s) {
			if (ui.mode !== "Inside") {
				ui.chosen = "";
				ui.view = "";
			}
			return render();
		}
		select(s);
	});
	cv.addEventListener("dblclick", (event) => {
		const s = pickAt(event);
		if (s?.kind === "crew") act(`campus:${s.id}`);
		else if (s?.sessionId) act(`open:${s.sessionId}`);
	});
	cv.addEventListener("contextmenu", (event) => {
		event.preventDefault();
		const s = pickAt(event);
		if (s && s !== root && s !== campusRoot) {
			ui.chosen = keyOf(s);
			ui.view = "";
			render();
			popup(event.clientX, event.clientY, siteMenu(s));
		} else
			popup(
				event.clientX,
				event.clientY,
				B("mode:Inside", "Go inside", "door") +
					B("reset", "Reset camera", "refresh"),
			);
	});
	cv.addEventListener(
		"wheel",
		(event) => {
			event.preventDefault();
			const [W, H] = map.size();
			const k =
				Math.max(
					0.45,
					Math.min(4, ui.zoom * Math.exp(-event.deltaY * 0.0015)),
				) / ui.zoom;
			ui.pan = [
				(event.offsetX - W / 2) * (1 - k) + ui.pan[0] * k,
				(event.offsetY - H / 2) * (1 - k) + ui.pan[1] * k,
			];
			ui.zoom *= k;
			toolbar();
		},
		{ passive: false },
	);
	// The map from the keyboard: arrows pan, + and − zoom, R turns, 0 resets.
	cv.addEventListener("keydown", (event) => {
		const step = 40;
		const moves = {
			ArrowLeft: [step, 0],
			ArrowRight: [-step, 0],
			ArrowUp: [0, step],
			ArrowDown: [0, -step],
		};
		const move = moves[event.key];
		if (move) {
			ui.pan = [ui.pan[0] + move[0], ui.pan[1] + move[1]];
			event.preventDefault();
		} else if (event.key === "+" || event.key === "=") act("plus");
		else if (event.key === "-") act("minus");
		else if (event.key === "0") act("reset");
		else if (event.key.toLowerCase() === "r") act("rotate");
	});
}

app.addEventListener("click", (event) => {
	const pop = app.querySelector("#pop");
	const target = event.target.closest("[data-a]");
	if (pop && (!event.target.closest("#pop") || target)) pop.hidden = true;
	const office = event.target.closest("#cut .office");
	if (office) {
		const index = Number(office.dataset.agent);
		const rooms = Math.min(state?.model.rooms.length ?? 0, 6);
		act(`room:${index < rooms ? index : -1}`);
		return;
	}
	if (!target) return;
	const box = target.getBoundingClientRect();
	act(target.dataset.a, box.left, box.bottom + 6);
});
app.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		const pop = app.querySelector("#pop");
		if (pop) pop.hidden = true;
	}
	const office = event.target.closest?.("#cut .office");
	if (office && ["Enter", " "].includes(event.key)) {
		event.preventDefault();
		office.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	}
});
app.addEventListener("change", (event) => {
	const key = event.target.dataset?.pref;
	if (!key) return;
	ui.prefs[key] =
		event.target.type === "checkbox"
			? event.target.checked
			: event.target.value;
	keep();
	heroKey = "";
	cutKey = "";
	render();
});
app.addEventListener("input", (event) => {
	if (event.target.id !== "find") return;
	ui.query = event.target.value;
	const caret = event.target.selectionStart;
	app.querySelector("aside").innerHTML = panel(state.model);
	const input = app.querySelector("#find");
	input?.focus();
	input?.setSelectionRange(caret, caret);
});

window.addEventListener("message", ({ data }) => {
	if (data?.type !== "model") return;
	state = data;
	// The extension sends a fresh model after every decision, done or not.
	pending = new Set();
	syncScene();
	render();
	paint();
});
reducedMotion.addEventListener("change", render);
requestAnimationFrame(frame);
vscode.postMessage({ type: "ready" });
