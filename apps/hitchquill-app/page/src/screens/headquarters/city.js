// Headquarters' city: HitchQuill Code's Headquarters page
// (media/headquarters/hq.js) as a screen of the app. It draws the model the
// host sends (src/host/headquarters.ts, from @shell/headquartersLogic) with
// the shell's own art, map, world and interior modules. Every action goes
// back through `bridge.post`, which index.js turns into a request or a
// navigation; nothing here talks to the app directly.
import { campus, icon } from "@media/headquarters/art.js";
import { interior } from "@media/headquarters/interior.js";
import { active, createMap, TYPE, WINDOWS } from "@media/headquarters/map.js";
import {
	drawWorld,
	LANE_WORDS,
	project,
	unproject,
} from "@media/headquarters/world.js";
import {
	crewFloors,
	crewSteps,
	hoverCard,
	isOrchestration,
	siteLine,
	stackFloors,
	withoutOrchestrations,
} from "./floors.js";
import { tidyWorldLabels } from "./world-labels.js";

/**
 * Draws Headquarters into `app` and answers `bridge.post(message)` with the
 * same messages the shell's page sends its extension. `receive(message)`
 * takes what the shell's extension would post back: model, world, follow,
 * focus.
 * @param {HTMLElement} app
 * @param {{ postMessage: (message: any) => void, getState: () => any, setState: (state: any) => void }} bridge
 */
export function createCity(app, bridge) {
	let disposed = false;
	// Whether the city is on screen at all: another screen in front keeps this
	// one in the page, hidden, and it must not draw there.
	let onScreen = true;
	const seen =
		typeof IntersectionObserver === "function"
			? new IntersectionObserver((entries) => {
					onScreen = entries.at(-1)?.isIntersecting ?? true;
				})
			: undefined;
	seen?.observe(app);
	const vscode = bridge;
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

	let state;
	let pending = new Set();
	// What the person is looking at. Turn and lighting are kept across reloads.
	const saved = vscode.getState() ?? {};
	const ui = {
		/** The away banner's open list: "ok" (finished), "bad" (failed) or none. */
		awayList: "",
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
		/** A rail list opened from the strip or the command centre:
		 * agents, persona:<id>, incidents, memories, customise, running,
		 * schedules, cloud. */
		lens: "",
		/** Customise: the buildings picked for a swap. */
		swap: [],
		/** The world map: arranging islands, the island picked, its camera. */
		arrange: false,
		island: "",
		worldZoom: 1,
		worldPan: [0, 0],
		/** The bridge picked ("a|b"), the island pointed at, and whether only
		 * bridges with work moving are drawn. */
		bridge: "",
		focus: "",
		activeOnly: false,
	};
	/** Every repository as a city, from the extension (headquartersWorld.ts). */
	let world;
	/** The city on screen, and whether it is this window's own. */
	const city = () => world?.cities.find((item) => item.current);
	const away = () => Boolean(city() && !city().here);
	/** The companion experiences' data from the extension (incidents, history…). */
	const extras = () => state?.extras ?? {};
	/** A followed run, or the return flyover: { kind, … }. */
	let journey;
	/** The replay of the last month: { index, playing }. */
	let replay;
	const keep = () =>
		vscode.setState({ rotation: ui.rotation, prefs: ui.prefs });

	const esc = (value) =>
		String(value ?? "").replace(
			/[&<>"']/g,
			(c) =>
				({
					"&": "&amp;",
					"<": "&lt;",
					">": "&gt;",
					'"': "&quot;",
					"'": "&#39;",
				})[c],
		);

	/** The art carries inline styles (animation delays, room colours). The page's
	 * policy refuses style attributes, so they are moved onto the CSS object
	 * model, which the policy allows. */
	function setArt(container, markup) {
		const parsed = new DOMParser().parseFromString(
			`<!doctype html><body>${markup}`,
			"text/html",
		);
		const styled = [...parsed.body.querySelectorAll("[style]")].map(
			(element) => {
				const css = element.getAttribute("style");
				element.removeAttribute("style");
				return [element, css];
			},
		);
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
	const plural = (n, noun, many = `${noun}s`) =>
		`${n} ${n === 1 ? noun : many}`;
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
	/** Orchestrations: floors of headquarters, not buildings of their own. */
	let crews = [];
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
		const place = (site) => {
			const known = objects.get(site.id) ?? { id: site.id };
			const before = lastSuccesses.get(site.id);
			if (before !== undefined && site.successes > before)
				waves.set(site.id, now + 3000);
			lastSuccesses.set(site.id, site.successes);
			for (const key of Object.keys(known)) if (key !== "id") delete known[key];
			Object.assign(known, site, { type: TYPE[site.kind] ?? TYPE.agent });
			objects.set(site.id, known);
			return known;
		};
		sites = withoutOrchestrations(model.sites).map(place);
		// Every orchestration stays findable (the directory, its details); the
		// running and recent ones get a floor.
		crews = crewFloors(model.sites.filter(isOrchestration).map(place));
		campusRoot = model.sites
			.map((site) => objects.get(site.id))
			.find((site) => site && `site:${site.id}` === ui.campus);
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
			app.innerHTML = `<div class="head row wrap"><div><small><b>///</b>&nbsp; <span id="eyebrow"></span></small><h1 id="title">Your headquarters</h1><div id="stats"></div></div><div id="actions" class="row"></div></div>
			<div id="away" class="row"></div>
			<nav id="experiences" class="row" aria-label="Headquarters experiences"></nav>
			<section id="board"><div id="map"><canvas tabindex="0" aria-label="Headquarters map. Use the Directory for keyboard access to every building"></canvas><svg id="world" hidden role="group" aria-label="World map: every repository as a city. Use the list beside it for keyboard access"></svg><div id="hero" hidden></div><div id="cut" hidden></div><div id="command" hidden></div><div id="caption" aria-live="polite"></div><div id="timeline" class="bar" hidden></div><div id="tabs" class="bar"></div><div id="controls" class="bar"></div><div id="legend"></div><div id="camera" class="bar"></div><div id="tip" hidden></div></div><aside></aside></section>
			<div id="pop" hidden></div>`;
			bindCanvas();
			bindWorld();
		}
		const here = city();
		const inWorld = ui.mode === "World" && world;
		app.querySelector("#eyebrow").textContent = (
			inWorld
				? "Workspace atlas"
				: away()
					? here.label
					: state.workspace || "Your workspace"
		).toUpperCase();
		app.querySelector("#title").textContent = inWorld
			? "Your world"
			: away()
				? `${here.name} HQ`
				: extras().look?.title || "Your headquarters";
		root.name = extras().look?.title || "Headquarters";
		// Text only: the line is set as text, never markup.
		const day = replayDay();
		const repos =
			world?.cities.filter((item) => item.key !== "personal").length ?? 0;
		app.querySelector("#stats").textContent = inWorld
			? `${plural(world.cities.length, "city", "cities")} · ${plural(repos, "repository", "repositories")} · ${plural(world.running, "run")} in progress · ${world.waiting} waiting`
			: offline
				? "HitchQuill is starting. Your work appears here in a moment."
				: day
					? `History · ${longDate(day.day)} · ${plural(day.finished, "run")} finished that day`
					: model.line;
		app.querySelector("#actions").innerHTML =
			(world && ui.mode !== "World"
				? B(
						"mode:World",
						"World",
						"globe",
						"outline",
						"Every repository as a city",
					)
				: "") +
			(inWorld
				? B(
						"mode:Outside",
						here ? `Back to ${here.name}` : "Back",
						"tower",
						"outline",
					)
				: "") +
			(away() && !inWorld
				? B(
						"city:",
						`Back to ${world.cities.find((item) => item.here)?.name ?? "this window"}`,
						"home",
						"outline",
						"Back to this window's city",
					)
				: "") +
			(away()
				? ""
				: B(
						"mini",
						"Mini HQ",
						"tower",
						"approve",
						"Open Mini HQ in its own window",
					)) +
			B("create", "Create", "plus", "primary");
		const awayEl = app.querySelector("#away");
		awayEl.innerHTML = day || inWorld || away() ? "" : awayBar(model);
		awayEl.dataset.tone = model.away?.waiting
			? "wait"
			: model.away?.failed
				? "bad"
				: "ok";
		app.querySelector("#experiences").innerHTML = inWorld ? "" : strip();
		const aside = app.querySelector("aside");
		const top = aside.scrollTop;
		aside.innerHTML = inWorld ? worldPanel() : panel(model);
		if (ui.keepScroll) aside.scrollTop = top;
		ui.keepScroll = false;
		for (const swatch of aside.querySelectorAll("[data-hue]"))
			swatch.style.background = swatch.dataset.hue;
		app.querySelector("#command").hidden = ui.mode !== "Command";
		if (ui.mode === "Command") commandCentre(model);
		toolbar();
		showWorld();
	}

	/* ---------- the world ---------- */

	/** The city's facility walls and window light from its repository's palette. */
	function cityWalls() {
		const here = city();
		const chosen =
			!away() && extras().look?.theme && extras().look.theme !== "Graphite";
		if (!here?.palette || chosen) return undefined;
		const mix = (hex, amount) => {
			const n = Number.parseInt(hex.slice(1), 16);
			const f = (c) =>
				Math.max(
					0,
					Math.min(
						255,
						Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount),
					),
				);
			return `#${((f((n >> 16) & 255) << 16) | (f((n >> 8) & 255) << 8) | f(n & 255)).toString(16).padStart(6, "0")}`;
		};
		const wall = here.palette.wall;
		return {
			walls: [mix(wall, 0.32), mix(wall, 0.04), mix(wall, -0.3)],
			glow: here.palette.glow,
		};
	}

	/**
	 * The close-up and the cutaway in the city's own colours: the art's fixed
	 * coral, lit windows and stone walls swapped for the city's palette, as the
	 * map's tower does. A city keeps the default art when the person chose a
	 * theme for it, or there is no world.
	 */
	function cityArt(svg) {
		const walls = cityWalls();
		const accent = city()?.palette?.accent;
		if (!walls || !accent) return svg;
		const swap = {
			"#f44b21": accent,
			"#ff3915": accent,
			"#ff5724": accent,
			"#ff8256": accent,
			"#ff8150": walls.glow,
			"#ff8051": walls.glow,
			"#ffe2b1": "#f4f1ea",
			"#f4cf9b": walls.glow,
			"#faf6ec": walls.walls[0],
			"#c4c1b9": walls.walls[1],
			"#777979": walls.walls[2],
		};
		return svg.replace(
			/#(?:f44b21|ff3915|ff5724|ff8256|ff8150|ff8051|ffe2b1|f4cf9b|faf6ec|c4c1b9|777979)\b/gi,
			(hex) => swap[hex.toLowerCase()] ?? hex,
		);
	}

	/** What the city's colours are now, for the art caches' keys. */
	function artTint() {
		const walls = cityWalls();
		return walls ? `${city()?.palette?.accent}${walls.glow}` : "";
	}

	/** Scrolling held at the city's widest view; enough of it opens the world. */
	let zoomOut = 0;
	/** Scrolling in over one island; enough of it enters that city. */
	let zoomIn = { key: "", amount: 0 };

	/** The map point under a pointer event, in the world SVG's own units. */
	function worldPoint(svg, event) {
		const point = svg.createSVGPoint();
		point.x = event.clientX;
		point.y = event.clientY;
		const matrix = svg.getScreenCTM();
		return matrix ? point.matrixTransform(matrix.inverse()) : point;
	}

	function bindWorld() {
		const svg = app.querySelector("#world");
		let drag;
		// Pointer capture sends the click to the map itself: what was pressed is
		// the element that counts.
		let pressed;
		svg.addEventListener("click", (event) => {
			if (drag?.moved) return;
			const hit = pressed ?? event.target;
			pressed = undefined;
			const bridge = hit.closest("[data-bridge]");
			if (bridge) {
				pickBridge(bridge.dataset.bridge);
				return;
			}
			const badge = hit.closest("[data-badge]");
			if (badge) {
				enterCity(badge.dataset.badge);
				setTimeout(() => act("needs"), 600);
				return;
			}
			const island = hit.closest("[data-city]");
			if (island && !ui.arrange) enterCity(island.dataset.city);
			else if (island) {
				ui.island = island.dataset.city;
				render();
			}
		});
		svg.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			const bridge = event.target.closest("[data-bridge]");
			if (bridge) {
				event.preventDefault();
				pickBridge(bridge.dataset.bridge);
				return;
			}
			const target = event.target.closest("[data-badge],[data-city]");
			if (!target) return;
			event.preventDefault();
			enterCity(target.dataset.badge ?? target.dataset.city);
		});
		// Pointing at an island keeps its own bridges bright.
		svg.addEventListener("pointerover", (event) => {
			const key = event.target.closest?.("[data-city]")?.dataset.city ?? "";
			if (key === ui.focus || drag) return;
			ui.focus = key;
			showWorld();
		});
		svg.addEventListener("pointerleave", () => {
			if (!ui.focus) return;
			ui.focus = "";
			showWorld();
		});
		svg.addEventListener("pointerdown", (event) => {
			endHint();
			pressed = event.target;

			const island = event.target.closest("[data-city]");
			const start = worldPoint(svg, event);
			drag =
				island && ui.arrange
					? {
							kind: "island",
							key: island.dataset.city,
							node: island,
							start,
							moved: false,
						}
					: {
							kind: "pan",
							start: [event.clientX, event.clientY],
							pan: [...ui.worldPan],
							moved: false,
						};
			svg.setPointerCapture(event.pointerId);
		});
		svg.addEventListener("pointermove", (event) => {
			if (!drag) return;
			if (drag.kind === "island") {
				const point = worldPoint(svg, event);
				const dx = point.x - drag.start.x;
				const dy = point.y - drag.start.y;
				if (Math.hypot(dx, dy) > 4) drag.moved = true;
				drag.node.setAttribute("transform", `translate(${dx} ${dy})`);
				drag.at = [dx, dy];
				return;
			}
			const dx = event.clientX - drag.start[0];
			const dy = event.clientY - drag.start[1];
			if (Math.hypot(dx, dy) > 4) drag.moved = true;
			const scale = svg.viewBox.baseVal.width / Math.max(1, svg.clientWidth);
			ui.worldPan = [
				drag.pan[0] + dx * scale * ui.worldZoom,
				drag.pan[1] + dy * scale * ui.worldZoom,
			];
			showWorld();
		});
		svg.addEventListener("pointerup", () => {
			const done = drag;
			setTimeout(() => {
				drag = undefined;
			});
			if (done?.kind !== "island" || !done.moved || !done.at) return;
			const city = world.cities.find((item) => item.key === done.key);
			if (!city) return;
			const [cx, cy] = project(city.plot);
			const plot = unproject(cx + done.at[0], cy + done.at[1]);
			vscode.postMessage({ type: "islandMove", key: done.key, plot });
		});
		svg.addEventListener(
			"wheel",
			(event) => {
				endHint();
				event.preventDefault();
				const island = event.target.closest("[data-city]");
				// Scrolling in over an island, past the map's closest view, enters it.
				if (event.deltaY < 0 && island && !ui.arrange) {
					if (zoomIn.key !== island.dataset.city)
						zoomIn = { key: island.dataset.city, amount: 0 };
					zoomIn.amount -= event.deltaY;
					if (ui.worldZoom >= 2.4 && zoomIn.amount > 260) {
						zoomIn = { key: "", amount: 0 };
						enterCity(island.dataset.city);
						return;
					}
				}
				const before = worldPoint(svg, event);
				ui.worldZoom = Math.max(
					0.5,
					Math.min(3, ui.worldZoom * Math.exp(-event.deltaY * 0.0015)),
				);
				showWorld();
				// Keep the point under the pointer where it was.
				const after = worldPoint(svg, event);
				ui.worldPan = [
					ui.worldPan[0] + (after.x - before.x) * ui.worldZoom,
					ui.worldPan[1] + (after.y - before.y) * ui.worldZoom,
				];
				showWorld();
				const reset = app.querySelector('#camera [data-a="reset"]');
				if (reset)
					reset.lastChild.textContent = `${Math.round(ui.worldZoom * 100)}%`;
			},
			{ passive: false },
		);
	}

	function showWorld() {
		const svg = app.querySelector("#world");
		if (!svg) return;
		const on = ui.mode === "World" && Boolean(world);
		// An <svg> has no `hidden` property: the attribute is what hides it.
		svg.toggleAttribute("hidden", !on);
		app.querySelector("#map canvas").hidden = on;
		if (!on) return;
		// paint() stops before it reaches the close-up and cutaway layers in the
		// World, so the last mode's would otherwise stay over the map.
		for (const id of ["#hero", "#cut"]) {
			const layer = app.querySelector(id);
			if (layer) layer.hidden = true;
		}
		drawWorld(svg, world, {
			selected: ui.island,
			arranging: ui.arrange,
			zoom: ui.worldZoom,
			pan: ui.worldPan,
			bridge: ui.bridge,
			focus: ui.focus,
			activeOnly: ui.activeOnly,
			reduce: still(),
		});
		tidyWorldLabels(svg);
	}

	/** The world map's hint: shown in the controls bar for a few seconds, or
	 * until the person first touches the map, then faded out. */
	const hint = { shownAt: 0, done: false, timer: 0 };
	function endHint() {
		if (hint.done) return;
		hint.done = true;
		clearTimeout(hint.timer);
		const el = app.querySelector("#controls .world-hint");
		if (!el) return;
		el.classList.add("gone");
		setTimeout(() => el.remove(), still() ? 0 : 450);
	}

	const PURPOSES = [
		["backend", "Industrial works"],
		["frontend", "Glass studios"],
		["ai", "Research labs"],
		["data", "Data harbour"],
		["infra", "Control towers"],
		["mobile", "Compact campus"],
		["docs", "Library quarter"],
		["general", "Office district"],
		["personal", "Garden office"],
	];

	function worldPanel() {
		const bridge = ui.bridge
			? (world.bridges ?? []).find(
					(item) => `${item.a}|${item.b}` === ui.bridge,
				)
			: undefined;
		if (bridge) return bridgePanel(bridge);
		const picked = world.cities.find((item) => item.key === ui.island);
		if (picked && ui.view === "cityLook") {
			const options = PURPOSES.map(
				([value, name]) =>
					`<option value="${value}"${value === picked.purpose ? " selected" : ""}>${esc(name)}</option>`,
			).join("");
			return `<div class="row">${B("back", "Back", "arrow")}</div><h2>${esc(picked.name)}</h2><p>${esc(picked.style)} · worked out from what the repository does${picked.summary ? `: “${esc(picked.summary)}”` : "."}</p>
			<form id="cityLook" data-key="${esc(picked.key)}" class="form"><label>Architecture<select name="purpose">${options}</select></label><label>Colour<input type="color" name="accent" value="${esc(picked.palette.accent)}"></label><div class="row"><button type="submit" class="primary">Save</button>${B(`cityAuto:${picked.key}`, "Use the worked-out look", "refresh", "outline")}</div></form>
			<p class="sub">A look never changes what agents can do.</p>`;
		}
		// Personal first, then the busiest, then by name.
		const rows = [...world.cities]
			.sort(
				(a, b) =>
					Number(b.key === "personal") - Number(a.key === "personal") ||
					b.waiting - a.waiting ||
					b.running - a.running ||
					a.name.localeCompare(b.name),
			)
			.map((item) => {
				const counts = [
					item.running
						? `<span class="chip run" title="${esc(`${item.running} running`)}">${item.running} running</span>`
						: "",
					item.waiting
						? `<span class="chip wait" title="${esc(`${item.waiting} waiting for you`)}">${item.waiting} waiting</span>`
						: "",
				].join("");
				const idle = item.live ? "Quiet" : "Idle";
				const named = (key) =>
					world.cities.find((other) => other.key === key)?.name ?? key;
				const uses = (world.bridges ?? []).flatMap((bridge) =>
					bridge.packages
						.filter((link) => link.from === item.key)
						.map((link) => named(link.to)),
				);
				const now = [
					...new Set(
						(world.bridges ?? []).flatMap((bridge) =>
							bridge.lanes
								.filter((lane) => lane.from === item.key)
								.map((lane) => named(lane.to)),
						),
					),
				];
				return `<div class="cityrow${item.key === ui.island ? " on" : ""}"><button type="button" class="city" data-a="city:${esc(item.key)}"><span class="dot" data-hue="${esc(item.palette.accent)}"></span><span class="text"><span class="top"><strong>${esc(item.name)}</strong>${item.current ? '<span class="here">On screen</span>' : ""}<span class="chips">${counts || `<span class="chip idle">${idle}</span>`}</span></span><span class="sub">${esc(item.label)} · ${esc(item.style)}${item.worktrees ? ` · ${plural(item.worktrees, "worktree")}` : ""}</span>${item.summary ? `<span class="sub summary" title="${esc(item.summary)}">${esc(item.summary)}</span>` : ""}${uses.length ? `<span class="sub">Uses ${esc(uses.join(", "))}</span>` : ""}${now.length ? `<span class="sub live">Working in ${esc(now.join(", "))} now</span>` : ""}</span></button><button type="button" class="ghost" data-a="cityLookOpen:${esc(item.key)}" title="Change ${esc(item.name)}'s look" aria-label="Change ${esc(item.name)}'s look">${icon("sliders")}</button></div>`;
			})
			.join("");
		return `${connections()}<div class="row wrap"><h2>Your cities</h2>${B("create", "New chat", "plus", "outline", "Start a chat in this window's city")}</div>
		<p class="sub">Select an island to open its headquarters. Every repository you have worked in is a city; work outside one lives in Personal.</p>
		<div class="cityrows">${rows}</div>
		<article><h3>Map layout</h3><div class="col">${B("arrange", ui.arrange ? "Finish arranging" : "Arrange cities", "move", ui.arrange ? "on" : "")}${B("islandsAuto", "Automatic placement", "refresh")}${world.bridges?.length || world.groups?.length ? `${B("roads", world.hideRoutes ? "Show connections" : "Hide connections", "branch")}` : ""}${B("worldRefresh", "Look for repositories again", "pulse")}</div>
		<p class="sub">Personal sits in the middle; the other cities are placed around it, the busiest first, each next to the cities it is linked to. Arranged islands keep their place until Automatic placement.</p>
		<p class="sub">Each city's counts come from its own HitchQuill. A city whose HitchQuill is not running shows as idle until you open it.</p></article>`;
	}

	/** What a bridge is, in a few words: why it stands. */
	function bridgeKind(bridge) {
		if (bridge.temporary && !bridge.packages.length && !bridge.worked.length)
			return "Orchestration";
		if (bridge.packages.length) return "Shared package";
		return "Worked across";
	}

	/** Which way work moves on a bridge now. */
	function bridgeWay(bridge) {
		const out = bridge.lanes.some((lane) => lane.from === bridge.a);
		const back = bridge.lanes.some((lane) => lane.from === bridge.b);
		return out && back
			? "Two-way"
			: out
				? "Outbound"
				: back
					? "Return"
					: "Idle";
	}

	/** The bridges, busiest first: each opens its details. */
	function connections() {
		const list = (world.bridges ?? []).filter(
			(bridge) => !ui.activeOnly || bridge.lanes.length,
		);
		const groups = (world.groups ?? []).filter(
			(group) => group.keys.length >= 2,
		);
		if (world.hideRoutes) return "";
		if (!(world.bridges ?? []).length && !groups.length)
			return `<article class="connections"><h3>Connections</h3><p class="sub">No chat has worked across two cities yet. A bridge appears when a chat or orchestration step in one city reads or edits another city's files, or when one repository depends on a package another publishes.</p></article>`;
		const name = (key) =>
			world.cities.find((city) => city.key === key)?.name ?? key;
		const hue = (key) =>
			world.cities.find((city) => city.key === key)?.palette.accent ??
			"#657483";
		const active = (world.bridges ?? []).filter(
			(bridge) => bridge.lanes.length,
		).length;
		const rows = [...list]
			.sort(
				(a, b) =>
					b.lanes.length - a.lanes.length || (b.width ?? 0) - (a.width ?? 0),
			)
			.map((bridge) => {
				const way = bridgeWay(bridge);
				const from = bridge.lanes[0]?.from;
				return `<button type="button" class="item conn" data-a="bridge:${esc(`${bridge.a}|${bridge.b}`)}"><span class="dot" data-hue="${esc(from ? hue(from) : "#657483")}"></span><span>${esc(name(bridge.a))} ↔ ${esc(name(bridge.b))}<span class="sub">${esc(bridgeKind(bridge))}</span></span><em class="way-chip${way === "Idle" ? "" : " live"}">${esc(way)}</em></button>`;
			})
			.join("");
		const groupRows = groups
			.map((group) => {
				const members = group.keys.map(name);
				return `<div class="item conn group" title="${esc(group.id)}"><span class="dot ring"></span><span>${esc(group.name)}<span class="sub">${esc(members.join(", "))}</span></span><em class="way-chip">Same group</em></div>`;
			})
			.join("");
		const none = (world.bridges ?? []).length
			? `<p>No bridge has work moving now. ${B("bridgesAll", "Show every bridge", "", "outline")}</p>`
			: `<p class="sub">No chat has worked across two cities yet. A bridge appears when a chat or orchestration step in one city reads or edits another city's files.</p>`;
		return `<article class="connections"><h3>Connections${(world.bridges ?? []).length ? ` · ${active} active` : ""}</h3><div class="list">${rows || none}${groupRows}</div><p class="sub">Bridges carry work between cities; each lane takes the colour of the city sending it. Dotted sea routes join repositories of the same Git group.</p></article>`;
	}

	function pickBridge(id) {
		ui.bridge = ui.bridge === id ? "" : id;
		ui.island = "";
		ui.view = "";
		render();
	}

	function ago(at) {
		const minutes = Math.round((Date.now() - at) / 60_000);
		if (minutes < 1) return "just now";
		if (minutes < 60) return `${minutes} min ago`;
		const hours = Math.round(minutes / 60);
		if (hours < 24) return `${plural(hours, "hour")} ago`;
		return `${plural(Math.round(hours / 24), "day")} ago`;
	}

	/** Why a bridge is there, what moves on it now, and the chats behind it. */
	function bridgePanel(bridge) {
		const name = (key) =>
			world.cities.find((city) => city.key === key)?.name ?? key;
		const hue = (key) =>
			world.cities.find((city) => city.key === key)?.palette.accent ?? "#999";
		const way = (from, to) =>
			`<span class="dot" data-hue="${esc(hue(from))}"></span>${esc(name(from))} → ${esc(name(to))}`;
		const directions = [
			[bridge.a, bridge.b],
			[bridge.b, bridge.a],
		]
			.map(([from, to]) => {
				const moving = bridge.lanes.filter((lane) => lane.from === from);
				const worked = bridge.worked.find((item) => item.from === from);
				const state = moving.length
					? moving
							.map((lane) => `${LANE_WORDS[lane.kind]} ${name(lane.to)}`)
							.join(" · ")
					: worked
						? `Quiet · last ${ago(worked.lastAt)}`
						: "Quiet";
				return `<div class="way${moving.length ? " live" : ""}"><span class="top">${way(from, to)}</span><span class="sub">${esc(state.charAt(0).toUpperCase() + state.slice(1))}</span></div>`;
			})
			.join("");
		const evidence = [
			...bridge.packages.map(
				(item) =>
					`<li>${esc(name(item.from))} depends on ${esc(item.via.join(", "))}, which ${esc(name(item.to))} publishes</li>`,
			),
			...bridge.worked.map(
				(item) =>
					`<li>Agents in ${esc(name(item.from))} worked in ${esc(name(item.to))} ${esc(plural(item.count, "time"))} · last ${esc(ago(item.lastAt))}</li>`,
			),
			...(bridge.temporary
				? [
						"<li>An orchestration is delegating work here. The bridge goes when it ends.</li>",
					]
				: []),
		].join("");
		const chats = bridge.chats.length
			? `<h3>Chats behind it</h3><div class="list">${bridge.chats
					.map((chat) =>
						item(
							`bridgeChat:${chat.city}|${chat.threadId}`,
							"chat",
							chat.title || "A chat",
							`In ${name(chat.city)} · ${ago(chat.at)}`,
						),
					)
					.join("")}</div>`
			: "";
		return `<div class="row">${B("bridgeBack", "Back", "arrow")}</div><small>BRIDGE</small><h2>${esc(name(bridge.a))} ↔ ${esc(name(bridge.b))}</h2><div class="ways">${directions}</div><h3>Why it is here</h3><ul class="evidence">${evidence || "<li>No evidence left: it will go on the next look.</li>"}</ul>${chats}<p class="sub">Drawn from repository files and HitchQuill's own runs only. A chain of bridges never makes a shortcut.</p>`;
	}

	function enterCity(key) {
		ui.island = "";
		ui.arrange = false;
		home();
		reset();
		vscode.postMessage({ type: "enterCity", key });
		arrive();
	}

	function awayBar(model) {
		const away = model.away;
		if (!away || (!away.finished && !away.failed && !away.waiting)) return "";
		// Finished and failed open their chats right here; waiting goes to the
		// decisions beside the scene. Nothing leaves the screen on its own.
		const stat = (act, kind, glyph, count, words) => {
			const open = act === `awayList:${ui.awayList}`;
			return `<button type="button" class="stat ${kind}${open ? " open" : ""}" data-a="${act}" title="${esc(words)}"${act.startsWith("awayList") ? ` aria-expanded="${open}"` : ""}>${icon(glyph)}<b>${count}</b><span>${esc(words.replace(/^\d+ /, ""))}</span>${act.startsWith("awayList") ? icon("chevron-down") : ""}</button>`;
		};
		const since = away.since
			? `Since you looked ${esc(away.since)}`
			: "Since you last looked";
		const shown = (away.items ?? []).filter(
			(item) => item.kind === ui.awayList,
		);
		const list = ui.awayList
			? `<div class="away-list" role="list">${
					shown.length
						? shown
								.map(
									(item) =>
										`<button type="button" class="away-row ${item.kind}" role="listitem" data-a="open:${esc(item.sessionId)}" title="Open this chat">${icon(item.kind === "bad" ? "warning" : "check")}<span class="away-chat">${esc(item.chat)}</span><span class="away-age">${item.runs > 1 ? `${item.runs} runs ${item.kind === "bad" ? "failed" : "finished"} · latest ${esc(item.age)}` : `${item.kind === "bad" ? "failed" : "finished"} ${esc(item.age)}`}</span>${icon("arrow-right")}</button>`,
								)
								.join("")
						: `<p class="away-none">${ui.awayList === "bad" ? "The failed runs are no longer listed." : "The finished runs are no longer listed."}</p>`
				}${B("activity", "See all in Activity", "", "away-all")}</div>`
			: "";
		return `<span class="badge">${icon(away.waiting ? "bell" : away.failed ? "warning" : "check")}</span><span class="say"><strong>While you were away</strong><small>${since}</small></span><span class="stats">${
			away.finished
				? stat(
						"awayList:ok",
						"ok",
						"check",
						away.finished,
						`${plural(away.finished, "run")} finished`,
					)
				: ""
		}${away.failed ? stat("awayList:bad", "bad", "warning", away.failed, `${away.failed} failed`) : ""}${
			away.waiting
				? stat(
						"needs",
						"wait",
						"bell",
						away.waiting,
						`${away.waiting} waiting on you`,
					)
				: ""
		}</span>${away.waiting ? B("needs", `Review ${away.waiting}`, "", "go") : ""}${B("dismissAway", "", "close", "x", "Dismiss")}${list}`;
	}

	function toolbar() {
		if (ui.mode === "World") {
			// Every bridge, or only those with work moving now, as in the mocks.
			const switcher =
				world.bridges?.length && !world.hideRoutes
					? B("bridgesAll", "All bridges", "", ui.activeOnly ? "" : "on") +
						B("bridgesActive", "Active only", "", ui.activeOnly ? "on" : "")
					: "";
			app.querySelector("#tabs").innerHTML =
				B("mode:World", "World", "globe", "on") + switcher;
			if (!hint.shownAt && !ui.arrange) {
				hint.shownAt = Date.now();
				hint.timer = window.setTimeout(endHint, 5000);
			}
			// The hint sits in the controls bar, never over a city's label; how
			// to arrange stays while arranging.
			const words = ui.arrange
				? "Drag an island to a new spot · drop it on another to swap them"
				: hint.done
					? ""
					: "Select an island to open it · Scroll in over one to enter it";
			app.querySelector("#controls").innerHTML =
				(words ? `<span class="world-hint">${esc(words)}</span>` : "") +
				(document.fullscreenEnabled
					? B("full", "", "maximize", "", "Fullscreen")
					: "");
			app.querySelector("#camera").hidden = false;
			app.querySelector("#legend").hidden = true;
			app.querySelector("#timeline").hidden = true;
			app.querySelector("#camera").innerHTML =
				B("minus", "−", "", "", "Zoom out") +
				B(
					"reset",
					`${Math.round(ui.worldZoom * 100)}%`,
					"",
					"",
					"Reset the map",
				) +
				B("plus", "+", "", "", "Zoom in");
			app.querySelector("#legend").textContent = "";
			return;
		}
		const tabs = [
			...(world ? ["World"] : []),
			"Outside",
			"HQ detail",
			"Inside",
			...(campusRoot && ui.mode === "Campus" ? ["Campus"] : []),
			...(ui.mode === "Command" ? ["Command"] : []),
		];
		const glyph = {
			World: "globe",
			Outside: "grid",
			"HQ detail": "tower",
			Inside: "door",
			Campus: "orchestration",
			Command: "desktop",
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
		const command = ui.mode === "Command";
		app.querySelector("#camera").hidden = command;
		app.querySelector("#legend").hidden = command;
		timeline();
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
						? `${plural(state.model.floors, "floor")} · the busiest offices are shown · select one to see its chats`
						: crews.length
							? "Select an office to see its chats · an orchestration's floor opens it"
							: "Select an office to see its chats · the top floors open the command centre and archive"
					: "Drag to pan · Scroll to zoom · Right-click for actions";
	}

	/* ---------- the right rail ---------- */

	function overview(model) {
		const needs = model.needs
			.map((need) => {
				const busy = pending.has(need.requestId) || replay ? " disabled" : "";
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
		const look = persona(site);
		return `${B("back", "Back", "undo")}<div class="row wrap"><small>${esc(site.label.toUpperCase())}</small>${chip(site.state)}</div><h2>${esc(look.name)}</h2>${look.name !== site.name ? `<p class="sub">${esc(site.name)}</p>` : ""}<p class="clamp">${esc(siteLine(site))}</p><div class="row wrap">${replay ? "" : actions}${replay ? "" : B(`lens:persona:${site.id}`, "Personalise", "edit")}${!replay && site.sessionId && ["Working", "Waiting"].includes(site.state) ? B(`follow:${site.sessionId}`, "Follow", "pulse") : ""}</div>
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
		return `${B("back", "Back", "undo")}<small>ORCHESTRATION</small><h2>${esc(crew.name)}</h2><p>${esc(crewSteps(crew))}</p>${order ? `<p class="sub">${esc(order)}</p>` : ""}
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
			.filter((site) => match(site.name, site.label, siteLine(site)))
			.map((site) =>
				item(
					`site:${site.id}`,
					KIND_ICON[site.kind] ?? "cloud",
					site.name,
					`${site.label} · ${siteLine(site)}`,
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
		if (journey?.kind === "follow") return followPanel();
		if (replay) return replayPanel(model);
		if (ui.lens) {
			const html = lensPanel(model);
			if (html) return html;
			ui.lens = "";
		}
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

	/* ---------- the companion experiences ---------- */

	const PALETTE = {
		Coral: "#ff7855",
		Mint: "#83e7c1",
		Iris: "#b9a2ff",
		Gold: "#ffcc71",
	};
	const DEFAULT_HUES = ["#89b9ff", "#c1a2ff", "#8cebc6", "#f7b36f"];
	const EQUIPMENT_FOR = {
		schedule: "Indexing",
		agent: "Code analysis",
		crew: "Research",
		cloud: "Testing",
	};

	/** A building's nameplate, colour and equipment: cosmetic, kept by id. */
	function persona(site) {
		const saved = extras().personas?.[site.id] ?? {};
		const index = Math.max(
			0,
			state.model.sites.findIndex((s) => s.id === site.id),
		);
		return {
			name: saved.name || site.name,
			colour: saved.colour ?? "",
			hue: PALETTE[saved.colour] ?? DEFAULT_HUES[index % 4],
			tool: saved.tool ?? EQUIPMENT_FOR[site.kind] ?? "Code analysis",
		};
	}

	const longDate = (day) =>
		new Date(`${day}T12:00:00`).toLocaleDateString(undefined, {
			day: "numeric",
			month: "short",
		});
	const clock = (iso) =>
		new Date(iso).toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
		});
	const replayDay = () =>
		replay ? extras().history?.[replay.index] : undefined;

	function strip() {
		const count = (extras().incidents ?? []).length;
		const night = ui.prefs.light === "Night";
		return [
			B("lens:command", "Command centre", "desktop"),
			B("lens:agents", "Follow agent", "agent"),
			B(
				"lens:incidents",
				count ? `Incidents · ${count}` : "Incidents",
				"warning",
				count ? "warn" : "",
			),
			B("lens:memories", "Memories", "archive"),
			B("lens:customise", "Customise", "sliders"),
			B(
				"night",
				night ? "Local light" : "Night shift",
				"moon",
				night ? "on" : "",
			),
			B("flyover", "Flyover", "play"),
			B("month", "Last month", "clock", replay ? "on" : ""),
		].join("");
	}

	function siteRow(site, sub = siteLine(site)) {
		return item(
			`site:${site.id}`,
			KIND_ICON[site.kind] ?? "cloud",
			persona(site).name,
			sub,
			chip(site.state),
		);
	}

	function lensPanel(model) {
		const back = B("lens:", "City", "undo");
		const [lens, arg] = [
			ui.lens.split(":")[0],
			ui.lens.split(":").slice(1).join(":"),
		];
		switch (lens) {
			case "incidents": {
				const incidents = extras().incidents ?? [];
				return `${back}<h2>Infrastructure</h2><p>Problems with the services your work depends on. Each clears when its service reports it fixed, not when it is opened.</p>${
					incidents
						.map(
							(incident) =>
								`<div class="card incident ${esc(incident.kind)}"><div class="row wrap"><strong>${esc(incident.title)}</strong><em class="state failed">Warning</em></div><p class="sub">${esc(incident.service)}${incident.since ? ` · since ${esc(clock(incident.since))}` : ""}</p><p>${esc(incident.detail)}</p><div class="row">${B(`recover:${incident.id}`, incident.action, "check", "approve")}${incident.siteId ? B(`site:${incident.siteId}`, "Show on map", "pulse") : ""}</div></div>`,
						)
						.join("") ||
					"<p>No incidents. Connectors, the cloud runner and your budget look healthy.</p>"
				}`;
			}
			case "agents": {
				const sites = model.sites;
				const chats = model.working.filter((run) => !run.step);
				return `${back}<h2>Meet your agents</h2><p>Follow one to watch its run, step by step, from its own tool calls.</p>${
					sites
						.map((site) => {
							const look = persona(site);
							const live =
								site.sessionId && ["Working", "Waiting"].includes(site.state);
							return `<div class="card agent"><h3><i class="swatch" data-hue="${esc(look.hue)}"></i>${esc(look.name)}</h3><p class="sub">${esc(`${look.tool} · ${site.label} · ${plural(site.successes, "successful run")}`)}</p><div class="row">${live ? B(`follow:${site.sessionId}`, "Follow", "pulse", "approve") : `<span class="sub">${esc(liveLine(site))}</span>`}${B(`lens:persona:${site.id}`, "Personalise", "edit")}</div></div>`;
						})
						.join("") ||
					"<p>No agents yet. Scheduled tasks, orchestrations, cloud tasks and background agents appear here.</p>"
				}${section(
					`Chats working now · ${chats.length}`,
					chats
						.map(
							(run) =>
								`<div class="row between">${item(`open:${run.sessionId}`, "chat", run.chat, run.age)}${B(`follow:${run.sessionId}`, "Follow", "pulse")}</div>`,
						)
						.join(""),
					"No chat is working right now.",
				)}`;
			}
			case "persona": {
				const site = model.sites.find((s) => s.id === arg);
				if (!site) return "";
				const look = persona(site);
				const options = (list, current) =>
					list
						.map(
							(name) =>
								`<option${name === current ? " selected" : ""}>${esc(name)}</option>`,
						)
						.join("");
				return `${B("lens:agents", "Agents", "undo")}<form id="persona" data-id="${esc(site.id)}"><h2>Agent identity</h2><p class="sub">${esc(site.name)}. Looks only: it never changes what the agent may do.</p><label>Name<input name="name" maxlength="28" value="${esc(look.name)}"></label><label>Equipment<select name="tool">${options(["Code analysis", "Indexing", "Research", "Testing"], look.tool)}</select></label><label>Colour<select name="colour">${options(Object.keys(PALETTE), look.colour || "")}${look.colour ? "" : '<option value="" selected>Automatic</option>'}</select></label><button type="submit" class="primary">Save agent</button></form>`;
			}
			case "memories": {
				const memories = extras().memories ?? [];
				const kinds = [
					["plaque", "Plaques"],
					["monument", "Rooftop"],
					["veteran", "Veteran offices"],
				];
				return `${back}<h2>City memories</h2><p>What the city keeps from your work. Select one to see where it came from.</p>${kinds
					.map(([kind, title]) =>
						section(
							title,
							memories
								.filter((memory) => memory.kind === kind)
								.map(
									(memory) =>
										`<div class="card memory">${item(
											memory.sessionId
												? `open:${memory.sessionId}`
												: memory.siteId
													? `site:${memory.siteId}`
													: "lens:memories",
											kind === "veteran"
												? (KIND_ICON[
														model.sites.find((s) => s.id === memory.siteId)
															?.kind
													] ?? "agent")
												: kind === "plaque"
													? "branch"
													: "tower",
											memory.title,
											`${memory.detail}${memory.date ? ` · ${longDate(memory.date.slice(0, 10))}` : ""}`,
										)}${memory.url ? B(`memoryUrl:${memory.id}`, "Open merge request", "arrow") : ""}</div>`,
								)
								.join(""),
							{
								plaque:
									"The first merge request opened from a chat earns a plaque.",
								monument:
									"10, 100, 500 and 1000 finished runs each add to the roof.",
								veteran:
									"A building with five successful runs keeps decorations.",
							}[kind],
						),
					)
					.join("")}`;
			}
			case "customise": {
				const look = extras().look ?? {};
				const options = (list, current) =>
					list
						.map(
							(name) =>
								`<option${name === current ? " selected" : ""}>${esc(name)}</option>`,
						)
						.join("");
				const [first, second] = ui.swap;
				const name = (id) =>
					persona(model.sites.find((s) => s.id === id) ?? { id, name: id })
						.name;
				return `${back}<h2>Customise city</h2><form id="look"><label>Headquarters name<input name="title" maxlength="36" value="${esc(look.title ?? "")}" placeholder="Your headquarters"></label><label>Architecture<select name="theme">${options(["Graphite", "Copper", "Glacier"], look.theme)}</select></label><label>Mascot colour<select name="mascot">${options(Object.keys(PALETTE), look.mascot)}</select></label><label class="check"><input type="checkbox" name="flyover"${look.flyover === false ? "" : " checked"}>Fly over the city on return</label><button type="submit" class="primary">Apply</button></form>
				${section(
					"Move buildings",
					`<p>${esc(
						second
							? `Swap ${name(first)} and ${name(second)}?`
							: first
								? `Now choose where ${name(first)} goes.`
								: "Choose two buildings to swap their plots.",
					)}</p>${
						second
							? `<div class="row">${B("swapGo", "Swap plots", "check", "approve")}${B("swapNo", "Cancel", "close")}</div>`
							: model.sites
									.map((site) =>
										B(
											`swapPick:${site.id}`,
											persona(site).name,
											"grip",
											first === site.id ? "approve" : "",
										),
									)
									.join("")
					}<div class="row wrap">${B("districts", "Group districts by type", "layers")}${B("autoLayout", "Restore automatic layout", "undo")}</div>`,
					"",
				)}`;
			}
			case "running":
				return `${back}${section(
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
						.join("") +
						model.sites
							.filter((site) => site.state === "Working" && !site.sessionId)
							.map((site) => siteRow(site))
							.join(""),
				)}`;
			case "schedules": {
				const schedules = model.sites.filter(
					(site) => site.kind === "schedule",
				);
				return `${back}${section(
					`Schedules · ${schedules.length}`,
					schedules
						.map((site) => {
							const next = model.upNext.find((up) => up.id === site.id);
							return siteRow(
								site,
								next ? `Next run ${next.next}` : siteLine(site),
							);
						})
						.join(""),
					"No scheduled tasks yet.",
				)}`;
			}
			case "cloud": {
				const cloud = model.sites.filter((site) => site.kind === "cloud");
				return `${back}${section(
					`Cloud jobs · ${cloud.length}`,
					cloud.map((site) => siteRow(site)).join(""),
					"No cloud tasks right now.",
				)}`;
			}
		}
		return "";
	}

	function followPanel() {
		const lines = journey.lines ?? [];
		const done = journey.done;
		return `${B("unfollow", "Back to city", "undo")}<small>FOLLOWING</small><h2>${esc(journey.name)}</h2><p class="sub">${esc(done ? "The run has finished." : "Live from its tool calls. Details stay in the chat.")}</p>${section(
			"Activity",
			lines
				.slice()
				.reverse()
				.map(
					(line, i) =>
						`<p class="step${i || done ? " done" : ""}">${i || done ? "✓" : "●"} ${esc(line)}</p>`,
				)
				.join(""),
			"Waiting for its next step…",
		)}<div class="row">${B(`open:${journey.sessionId}`, done ? "Open the result" : "Open chat", "chat", done ? "approve" : "")}</div>`;
	}

	function replayPanel(model) {
		const day = replayDay();
		if (!day) return overview(model);
		const shown = model.sites.filter((site) => day.sites.includes(site.id));
		return `${B("live", "Back to today", "undo")}<small>HISTORY PREVIEW</small><h2>${esc(longDate(day.day))}</h2><p>${esc(`${plural(day.floors, "floor")} · ${plural(shown.length, "building")} · ${plural(day.finished, "run")} finished that day.`)}</p><p class="sub">Live actions are off while you look back. Buildings seen before records began stand throughout${extras().historyCapped ? "; the tower counts your last 1,000 finished runs" : ""}.</p>${section(
			"Standing then",
			shown.map((site) => siteRow(site, site.label)).join(""),
			"Only the headquarters stood then.",
		)}`;
	}

	function timeline() {
		const bar = app.querySelector("#timeline");
		const history = extras().history ?? [];
		bar.hidden = !replay || !history.length;
		if (bar.hidden || ui.scrubbing) return;
		const day = history[replay.index];
		bar.innerHTML = `${B("play", "", replay.playing ? "pause" : "play", "", replay.playing ? "Pause the time-lapse" : "Play the month")}<input id="day" type="date" aria-label="City date" min="${esc(history[0].day)}" max="${esc(history.at(-1).day)}" value="${esc(day.day)}"><input id="scrub" type="range" aria-label="Day of the last month" min="0" max="${history.length - 1}" value="${replay.index}">${B("live", "Exit replay")}`;
	}

	function commandCentre(model) {
		const ex = extras();
		const history = ex.history ?? [];
		const spend = ex.spend;
		const incidents = ex.incidents ?? [];
		const at = clock(new Date().toISOString());
		const schedules = model.sites.filter((site) => site.kind === "schedule");
		const series = history.slice(-18).map((day) => day.finished);
		const peak = Math.max(1, ...series);
		const bars = (values) =>
			values.length
				? `<div class="bars">${values.map((value) => `<i data-h="${Math.round(8 + (value / peak) * 90)}"></i>`).join("")}</div>`
				: '<div class="bars empty"></div>';
		const screen = (act, label, value, sub, tone, chart = "") =>
			`<button type="button" class="screen ${tone}" data-a="${act}"><span>${esc(label)}</span><strong>${esc(value)}</strong>${chart}<small>${esc(sub)}</small></button>`;
		const box = app.querySelector("#command");
		box.innerHTML = `<div class="room"><small>OPERATIONS · LIVE FLOOR</small><h2>Command centre</h2><div class="screens">${screen(
			"lens:running",
			"Active agents",
			String(
				model.working.length +
					model.sites.filter((s) => s.state === "Working" && !s.sessionId)
						.length,
			),
			`Finished per day, last ${series.length} days · ${at}`,
			"coral",
			bars(series),
		)}${screen(
			"needs",
			"Decisions",
			String(model.needs.length),
			model.needs[0]
				? `Oldest ${model.needs[0].age} · ${at}`
				: `None waiting · ${at}`,
			"red",
		)}${screen(
			"lens:schedules",
			"Schedules",
			String(schedules.length),
			model.upNext[0]
				? `Next: ${model.upNext[0].name} ${model.upNext[0].next}`
				: "Nothing scheduled",
			"blue",
		)}${screen(
			"lens:incidents",
			"Incidents",
			String(incidents.length),
			incidents.length
				? incidents
						.map((i) => i.title)
						.slice(0, 2)
						.join(" · ")
				: `All services healthy · ${at}`,
			"gold",
		)}${screen(
			"usage",
			"Spend, last 24 h",
			spend?.available ? `$${spend.costUsd.toFixed(2)}` : "—",
			spend?.available
				? `${spend.requests !== undefined ? `${spend.requests} requests · ` : ""}updated ${clock(spend.at)}`
				: "Unavailable: sign in to see spend",
			"mint",
		)}</div><div class="console"><i></i><i></i><i></i></div><div class="row">${B("mode:Inside", "Office floors", "door")}${B("mode:Outside", "City", "tower")}</div></div>`;
		for (const bar of box.querySelectorAll("[data-h]"))
			bar.style.height = `${bar.dataset.h}%`;
	}

	/** Fly past the buildings with results, then settle on the tower. */
	function startFlyover() {
		const order = { Waiting: 0, Failed: 1, Complete: 2, Working: 3 };
		const stops = sites
			.filter((site) => site.state in order)
			.sort((a, b) => order[a.state] - order[b.state])
			.slice(0, 5);
		home();
		journey = {
			kind: "flyover",
			stops: [...stops, root],
			step: -1,
			start: performance.now(),
		};
		render();
	}

	function flyoverFrame(now) {
		const stops = journey.stops;
		const step = Math.min(
			stops.length - 1,
			Math.floor((now - journey.start) / 2600),
		);
		if (step !== journey.step) {
			journey.step = step;
			const stop = stops[step];
			const line =
				stop === root
					? "Welcome back to headquarters"
					: `${persona(stop).name} · ${liveLine(stop)}`;
			app.querySelector("#caption").innerHTML =
				`<div><small>WHILE YOU WERE AWAY</small><strong>${esc(line)}</strong></div>${B("endJourney", "Skip", "close")}`;
		}
		const stop = stops[step];
		const hit = map.where(stop);
		if (hit) {
			const [W, H] = map.size();
			const zoom = stop === root ? 1 : 1.6;
			const k = 0.06;
			const dx = W / 2 - (hit.x + hit.w / 2);
			const dy = H / 2 - (hit.y + hit.h / 2);
			ui.pan = [ui.pan[0] + dx * k, ui.pan[1] + dy * k];
			ui.zoom += (zoom - ui.zoom) * k;
		}
		if (now - journey.start > stops.length * 2600 + 600) endJourney();
	}

	function endJourney() {
		const was = journey;
		journey = undefined;
		app.querySelector("#caption").innerHTML = "";
		if (was?.kind === "follow") vscode.postMessage({ type: "unfollow" });
		reset();
		render();
	}

	function followFrame() {
		const site = journey.siteId ? objects.get(journey.siteId) : undefined;
		const at = map.followPoint();
		if (!at) return;
		const [W, H] = map.size();
		const k = 0.08;
		ui.pan = [ui.pan[0] + (W / 2 - at[0]) * k, ui.pan[1] + (H / 2 - at[1]) * k];
		ui.zoom += (1.7 - ui.zoom) * k;
		void site;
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
		const memories = extras().memories ?? [];
		const plaque = memories.some((memory) => memory.kind === "plaque");
		const monument = memories.filter(
			(memory) => memory.kind === "monument",
		).length;
		const key = `${mood}${count}${stories}${ui.prefs.reduce}${plaque}${monument}${artTint()}`;
		const hero = app.querySelector("#hero");
		if (key !== heroKey) {
			heroKey = key;
			let art = campus(3, mood, false, "", stories)
				.replace("39 -69 526 351", `-45 ${-51 - rise} 694 ${356 + rise}`)
				.replace(
					"</svg>",
					`${monument ? `<g class="memory" data-memory="monument" transform="translate(318 ${-14 - rise})"><path d="M0 ${-8 - monument * 3}L${5 + monument}-4L0 0L${-5 - monument}-4Z" fill="#ffc766" stroke="#fff0ac"/></g>` : ""}${plaque ? '<g class="memory" data-memory="plaque" transform="translate(322 166)"><rect x="-9" y="-7" width="18" height="14" rx="1.5" fill="#d19b48"/><rect x="-6.5" y="-4.5" width="13" height="9" fill="#443528"/><circle r="2.4" fill="#ffd272"/></g>' : ""}${count ? `<g transform="translate(297 ${6 - rise})"><circle r="10" fill="#ea3f47"/><text text-anchor="middle" font-size="12" y="4" font-weight="700" fill="white">${Number(count)}</text></g>` : ""}</svg>`,
				);
			if (busy)
				art = art.replace("><defs>", `><style>${WINDOWS}</style><defs>`);
			if (ui.prefs.reduce) art = art.replace(/<animate .*?[/]>/g, "");
			setArt(hero, cityArt(art));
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
		const picked = ui.chosen.startsWith("site:") ? ui.chosen.slice(5) : "";
		const floors = crews
			.map(
				(crew) =>
					`${crew.id}:${crew.name}:${crew.state}:${crew.status}:${crewSteps(crew)}:${(crew.children ?? []).map((step) => step.state).join()}`,
			)
			.join("|");
		const key = `${model.inside}|${names.join("|")}|${assignments.join()}|${chosen}|${picked}|${floors}|${ui.prefs.reduce}|${artTint()}`;
		const cut = app.querySelector("#cut");
		if (key !== cutKey) {
			cutKey = key;
			setArt(
				cut,
				cityArt(
					stackFloors(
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
						model.inside,
						crews,
						picked,
					),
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

	/** When the person last moved, dragged or scrolled on the map: frames
	 * run at the display's pace for a moment after, so panning is smooth. */
	let touched = 0;
	const wake = () => {
		touched = performance.now();
	};

	/** How long to wait between frames now. A loop that asked for every
	 * display frame (120 a second on a ProMotion screen) kept the GPU busy
	 * even when it drew nothing. */
	function frameGap() {
		if (!state || !map || document.hidden || !onScreen) return 250;
		if (journey || performance.now() - touched < 600) return 16;
		// 20 frames a second is smooth for the city's slow traffic; behind
		// other windows it only needs to stay alive, not to be watched.
		if (!document.hasFocus()) return 250;
		return ui.prefs.low || ui.prefs.reduce ? 100 : 50;
	}

	function frame(now) {
		if (disposed) return;
		const gap = frameGap();
		if (gap <= 16) requestAnimationFrame(frame);
		else setTimeout(() => requestAnimationFrame(frame), gap - 4);
		// Nothing moves while the window or this screen is hidden.
		if (!state || !map || document.hidden || !onScreen) return;
		if (now - last < gap - 8) return;
		const dt = Math.min(0.2, (now - last) / 1000);
		last = now;
		if (!state.still && !ui.prefs.reduce && !reducedMotion.matches) time += dt;
		if (journey?.kind === "flyover") flyoverFrame(now);
		if (journey?.kind === "follow") {
			const target = (journey.lines?.length ?? 0) % 2 ? 1 : 0;
			journey.pos += (target - journey.pos) * Math.min(1, dt * 1.6);
		}
		if (replay?.playing) {
			const history = extras().history ?? [];
			if (now - (replay.last ?? 0) > 700) {
				replay.last = now;
				if (replay.index < history.length - 1) replay.index++;
				else replay.playing = false;
				render();
			}
		}
		paint();
		if (journey?.kind === "follow" && !journey.manual) followFrame();
	}

	/** Draws one frame now: also called when a model arrives, so the city shows even before the next animation frame. */
	function paint() {
		if (!state || !map) return;
		if (ui.mode === "World") return;
		const reduce = Boolean(ui.prefs.reduce || reducedMotion.matches);
		const campusView = ui.mode === "Campus" && campusRoot;
		const day = replayDay();
		const ex = extras();
		const memories = ex.memories ?? [];
		const followed =
			journey?.kind === "follow"
				? (sites.find((site) => site.sessionId === journey.sessionId) ?? root)
				: undefined;
		map.draw({
			root: campusView ? campusRoot : root,
			sites: campusView
				? campusSites
				: day
					? sites.filter((site) => day.sites.includes(site.id))
					: sites,
			floors: campusView ? 2 : day ? day.floors : state.model.floors,
			waiting: day ? 0 : state.model.needs.length,
			incidents: campusView || day ? [] : (ex.incidents ?? []),
			hue: (site) => persona(site).hue,
			theme: ex.look?.theme ?? "Graphite",
			// The repository's own colours, unless this city chose a theme.
			...(cityWalls() ?? {}),
			mascot: PALETTE[ex.look?.mascot] ?? PALETTE.Coral,
			overnight: day ? 0 : (ex.finishedOvernight ?? 0),
			plaque: !day && memories.some((memory) => memory.kind === "plaque"),
			monument: day
				? 0
				: memories.filter((memory) => memory.kind === "monument").length,
			follow: followed
				? { site: followed, pos: journey.pos, carrying: journey.done }
				: undefined,
			history: Boolean(day),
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
		// Only when it changes: setting it every frame is a change every frame.
		if (hero.hidden !== (ui.mode !== "HQ detail"))
			hero.hidden = ui.mode !== "HQ detail";
		if (cut.hidden !== (ui.mode !== "Inside"))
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
		ui.lens = "";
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
		ui.lens = "";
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
		if (replay && ["approve", "deny", "building", "create"].includes(verb))
			return;
		if (journey?.kind === "flyover" && verb !== "endJourney") endJourney();
		switch (verb) {
			case "mini":
				return post({ type: "mini" });
			case "lens":
				if (journey?.kind === "follow") endJourney();
				if (arg === "command") {
					home();
					ui.mode = "Command";
					arrive();
					break;
				}
				ui.lens = arg;
				ui.view = "";
				ui.swap = [];
				if (ui.mode !== "Command" && ui.mode !== "Outside") home();
				break;
			case "recover":
				return post({ type: "recover", id: arg });
			case "usage":
				return post({ type: "usage" });
			case "memoryUrl":
				return post({ type: "memoryUrl", id: arg });
			case "night":
				ui.prefs.light = ui.prefs.light === "Night" ? "Local" : "Night";
				keep();
				heroKey = "";
				break;
			case "flyover":
				replay = undefined;
				return startFlyover();
			case "endJourney":
			case "unfollow":
				return endJourney();
			case "follow": {
				replay = undefined;
				const site = sites.find((s) => s.sessionId === arg);
				const run = state.model.working.find((w) => w.sessionId === arg);
				home();
				journey = {
					kind: "follow",
					sessionId: arg,
					name: site ? persona(site).name : (run?.chat ?? "A chat"),
					lines: [],
					done: false,
					pos: 0,
				};
				post({ type: "follow", sessionId: arg });
				app.querySelector("#caption").innerHTML =
					`<div><small>FOLLOWING</small><strong>${esc(journey.name)}</strong></div>${B("endJourney", "Stop following", "close")}`;
				break;
			}
			case "month": {
				const history = extras().history ?? [];
				if (replay || !history.length) replay = undefined;
				else {
					home();
					replay = { index: 0, playing: !still(), last: 0 };
				}
				break;
			}
			case "play":
				if (replay) {
					const end = (extras().history?.length ?? 1) - 1;
					if (replay.index >= end) replay.index = 0;
					replay.playing = !replay.playing;
				}
				break;
			case "live":
				replay = undefined;
				break;
			case "swapPick":
				if (!ui.swap.includes(arg)) ui.swap = [...ui.swap, arg].slice(-2);
				ui.keepScroll = true;
				break;
			case "swapGo":
				if (ui.swap.length === 2)
					post({ type: "swap", a: ui.swap[0], b: ui.swap[1] });
				ui.swap = [];
				ui.keepScroll = true;
				break;
			case "swapNo":
				ui.swap = [];
				ui.keepScroll = true;
				break;
			case "districts":
			case "autoLayout":
				ui.swap = [];
				return post({ type: verb });
			case "mode":
				if (arg === "Campus" || arg === "Command") return;
				home();
				ui.mode = arg;
				if (arg === "World") {
					ui.worldZoom = 1;
					ui.worldPan = [0, 0];
				}
				arrive();
				break;
			case "city":
				// Another repository's city, or (no key) this window's own.
				enterCity(arg || world?.cities.find((item) => item.here)?.key || "");
				return;
			case "cityLookOpen":
				ui.island = arg;
				ui.view = "cityLook";
				break;
			case "cityAuto":
				ui.view = "";
				return post({ type: "cityLook", key: arg, value: null });
			case "arrange":
				ui.arrange = !ui.arrange;
				break;
			case "islandsAuto":
				return post({ type: "islandsAuto" });
			case "worldRefresh":
				return post({ type: "worldRefresh" });
			case "activeOnly":
				ui.activeOnly = !ui.activeOnly;
				render();
				return;
			case "bridgesAll":
			case "bridgesActive":
				ui.activeOnly = verb === "bridgesActive";
				render();
				return;
			case "bridge":
				pickBridge(arg);
				return;
			case "bridgeBack":
				ui.bridge = "";
				render();
				return;
			case "bridgeChat": {
				const split = arg.indexOf("|");
				return post({
					type: "openCityChat",
					key: arg.slice(0, split),
					sessionId: arg.slice(split + 1),
				});
			}
			case "roads":
				world.hideRoutes = !world.hideRoutes;
				render();
				return post({ type: "routes", hidden: world.hideRoutes });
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
			case "awayList":
				ui.awayList = ui.awayList === arg ? "" : arg;
				render();
				app.querySelector(`#away [data-a="awayList:${arg}"]`)?.focus();
				return;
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
				if (ui.mode === "World") {
					ui.worldZoom = Math.max(
						0.5,
						Math.min(3, ui.worldZoom * (verb === "plus" ? 1.2 : 1 / 1.2)),
					);
					break;
				}
				ui.zoom = Math.max(
					0.45,
					Math.min(4, ui.zoom * (verb === "plus" ? 1.2 : 1 / 1.2)),
				);
				break;
			case "reset":
				if (ui.mode === "World") {
					ui.worldZoom = 1;
					ui.worldPan = [0, 0];
					break;
				}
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
		for (const kind of ["pointerdown", "pointermove", "wheel"])
			cv.addEventListener(kind, wake, { passive: true });
		cv.addEventListener("pointerdown", (event) => {
			if (journey?.kind === "flyover") endJourney();
			if (journey?.kind === "follow") journey.manual = true;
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
			box.innerHTML = hoverCard(s);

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
			const moved = Math.hypot(
				event.clientX - drag[0],
				event.clientY - drag[1],
			);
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
			if (s?.incident) return act("lens:incidents");
			if (s?.memory) return act("lens:memories");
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
			if (s?.incident || s?.memory)
				return act(s.incident ? "lens:incidents" : "lens:memories");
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
				if (journey?.kind === "flyover") endJourney();
				if (journey?.kind === "follow") journey.manual = true;
				// Zooming out past the whole city shows the world it is part of.
				if (
					event.deltaY > 0 &&
					ui.zoom <= 0.46 &&
					ui.mode === "Outside" &&
					!journey &&
					!replay &&
					(world?.cities.length ?? 0) > 1
				) {
					zoomOut += event.deltaY;
					if (zoomOut > 240) {
						zoomOut = 0;
						act("mode:World");
						render();
					}
					return;
				}
				zoomOut = 0;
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
		if (event.target.closest("#hero .memory")) {
			act("lens:memories");
			return;
		}
		const crewFloor = event.target.closest("#cut .crew");
		if (crewFloor) {
			app.querySelector("#tip")?.setAttribute("hidden", "");
			act(`building:${crewFloor.dataset.crew}`);
			return;
		}
		const upper = event.target.closest("#cut .upper");

		if (upper) {
			const floor = Number(upper.dataset.upper);
			if (floor === 2) act("lens:command");
			else if (floor === 1) vscode.postMessage({ type: "activity" });
			else act("lens:cloud");
			return;
		}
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
	// An orchestration's floor in the cutaway gets the same short hover card
	// as a building: its title, state and step progress.
	app.addEventListener("pointermove", (event) => {
		const tip = app.querySelector("#tip");
		const mapEl = app.querySelector("#map");
		if (!tip || !mapEl || !event.target.closest?.("#cut")) return;
		const floor = event.target.closest(".crew");
		const crew = floor && crews.find((site) => site.id === floor.dataset.crew);
		if (!crew) {
			tip.hidden = true;
			return;
		}
		tip.innerHTML = hoverCard(crew);
		tip.hidden = false;
		const area = mapEl.getBoundingClientRect();
		const x = event.clientX - area.left;
		const y = event.clientY - area.top;
		tip.style.left = `${Math.max(0, Math.min(area.width - tip.offsetWidth, x + 14))}px`;
		tip.style.top = `${Math.max(0, y - tip.offsetHeight - 12)}px`;
	});
	app.addEventListener("pointerout", (event) => {
		if (
			event.target.closest?.("#cut .crew") &&
			!event.relatedTarget?.closest?.("#cut .crew")
		)
			app.querySelector("#tip")?.setAttribute("hidden", "");
	});
	app.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			const pop = app.querySelector("#pop");
			if (pop) pop.hidden = true;
		}
		const office = event.target.closest?.("#cut .office, #cut .upper");
		if (office && ["Enter", " "].includes(event.key)) {
			event.preventDefault();
			office.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		}
	});
	app.addEventListener("change", (event) => {
		if (event.target.id === "day" && replay) {
			const index = (extras().history ?? []).findIndex(
				(day) => day.day === event.target.value,
			);
			if (index >= 0) {
				replay.index = index;
				replay.playing = false;
				render();
			}
			return;
		}
		if (event.target.id === "scrub") {
			ui.scrubbing = false;
			render();
			return;
		}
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
		if (event.target.id === "scrub" && replay) {
			ui.scrubbing = true;
			replay.index = Number(event.target.value);
			replay.playing = false;
			app.querySelector("aside").innerHTML = panel(state.model);
			const day = replayDay();
			if (day) {
				app.querySelector("#stats").textContent =
					`History · ${longDate(day.day)} · ${plural(day.finished, "run")} finished that day`;
				app.querySelector("#day").value = day.day;
			}
			return;
		}
		if (event.target.id !== "find") return;
		ui.query = event.target.value;
		const caret = event.target.selectionStart;
		app.querySelector("aside").innerHTML = panel(state.model);
		const input = app.querySelector("#find");
		input?.focus();
		input?.setSelectionRange(caret, caret);
	});

	app.addEventListener("submit", (event) => {
		event.preventDefault();
		const form = event.target;
		const data = Object.fromEntries(new FormData(form));
		if (form.id === "cityLook") {
			const key = form.dataset.key;
			const current = world?.cities.find((item) => item.key === key);
			vscode.postMessage({
				type: "cityLook",
				key,
				// A colour is sent only when it was changed: a new architecture
				// otherwise brings its own colours.
				value: {
					purpose: data.purpose,
					...(data.accent !== current?.palette.accent
						? { palette: { accent: data.accent } }
						: {}),
				},
			});
			ui.view = "";
			ui.keepScroll = true;
			return;
		}
		if (form.id === "look") {
			vscode.postMessage({
				type: "look",
				value: {
					title: String(data.title ?? ""),
					theme: data.theme,
					mascot: data.mascot,
					flyover: form.querySelector("[name=flyover]")?.checked === true,
				},
			});
			ui.keepScroll = true;
		} else if (form.id === "persona") {
			vscode.postMessage({
				type: "persona",
				id: form.dataset.id,
				value: {
					name: String(data.name ?? ""),
					tool: data.tool,
					colour: data.colour,
				},
			});
			ui.lens = "agents";
			render();
		}
	});

	/** The return flyover plays once per absence, when the person allows it. */
	let flown = false;
	function receive(data) {
		if (data?.type === "follow") {
			if (journey?.kind !== "follow" || journey.sessionId !== data.sessionId)
				return;
			const grew = data.lines.length !== journey.lines.length;
			journey.lines = data.lines;
			journey.done = data.done;
			if (data.title && !sites.some((s) => s.sessionId === data.sessionId))
				journey.name = data.title;
			if (grew || data.done) {
				const latest = data.lines.at(-1);
				app.querySelector("#caption").innerHTML =
					`<div><small>${esc(journey.name)}</small><strong>${esc(data.done ? "Finished · the result is in the chat" : (latest ?? "Following"))}</strong></div>${B("endJourney", "Stop following", "close")}`;
				app.querySelector("aside").innerHTML = followPanel();
			}
			return;
		}
		if (data?.type === "world") {
			world = data.world;
			if (state) render();
			return;
		}
		if (data?.type === "focus" && data.target === "needs") {
			act("needs");
			return;
		}
		if (data?.type === "focus" && data.target === "world") {
			if (world && ui.mode !== "World") act("mode:World");
			return;
		}
		if (data?.type !== "model") return;
		state = data;
		// The extension sends a fresh model after every decision, done or not.
		pending = new Set();
		syncScene();
		render();
		paint();
		const away = data.model.away;
		if (!away) flown = false;
		else if (
			(away.finished || away.failed || away.waiting) &&
			!flown &&
			data.extras?.look?.flyover !== false &&
			!still() &&
			!journey &&
			!replay &&
			ui.mode === "Outside" &&
			!ui.chosen
		) {
			flown = true;
			startFlyover();
		}
	}
	reducedMotion.addEventListener("change", render);
	requestAnimationFrame(frame);
	return {
		receive,
		dispose() {
			disposed = true;
			seen?.disconnect();
			reducedMotion.removeEventListener("change", render);
			if (document.fullscreenElement)
				document.exitFullscreen?.().catch(() => {});
		},
	};
}
