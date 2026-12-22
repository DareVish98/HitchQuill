// The world map: every repository HitchQuill has worked in, as an island
// city on dark water, plus Personal for work outside one. Each island's look
// comes from what its repository does (the extension works it out from the
// files and README), its colours from the repository itself, its height from
// the work finished there. The red count is that city's decisions waiting.
// Drawn as one SVG; no style attributes (the page's policy refuses them).

/** One island's size, and the (larger) spacing of the grid they sit on. */
const TILE_W = 300;
const TILE_H = 172;
const GRID_W = 780;
const GRID_H = 445;

const esc = (value) =>
	String(value ?? "").replace(
		/[&<>"']/g,
		(c) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				c
			],
	);

/** Plot (x, y) on the island grid to the map's own coordinates. */
export function project(plot) {
	return [(plot.x - plot.y) * (GRID_W / 2), (plot.x + plot.y) * (GRID_H / 2)];
}

/** The plot nearest a point of the map (for dropping a moved island). */
export function unproject(px, py) {
	const a = px / (GRID_W / 2);
	const b = py / (GRID_H / 2);
	return { x: Math.round((a + b) / 2), y: Math.round((b - a) / 2) };
}

/** A small seeded random, so an island looks the same on every draw. */
function seeded(text) {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++)
		h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return () => {
		h = Math.imul(h ^ (h >>> 15), 2246822507);
		h = Math.imul(h ^ (h >>> 13), 3266489909);
		h ^= h >>> 16;
		return (h >>> 0) / 4294967296;
	};
}

/** The island's scale: its art is drawn at the mocks' size, then grown to
 * the grid's tile. */
const ART = 2;

/** A colour with an alpha, from "#rrggbb" and 0..255. */
const alpha = (hex, a) =>
	`${hex.slice(0, 7)}${Math.round(a).toString(16).padStart(2, "0")}`;

const pt = ([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`;

/** Where (x, y, z) on an island lands: a flat isometric, as in the mocks. */
const iso = (x, y, z) => [x - y, (x + y) * 0.445 - z];

/** An isometric box centred on (x, y): its two faces and its top. */
function box(x, y, z, w, h, top, left, right) {
	const a = iso(x - w, y - w, z + h);
	const b = iso(x + w, y - w, z + h);
	const d = iso(x + w, y + w, z + h);
	const e = iso(x - w, y + w, z + h);
	const down = ([u, v]) => [u, v + h];
	const face = (points, fill) =>
		`<polygon points="${points.map(pt).join(" ")}" fill="${fill}"/>`;
	return (
		face([e, d, down(d), down(e)], left) +
		face([d, b, down(b), down(d)], right) +
		face([a, b, d, e], top)
	);
}

/** A pine on the island's ground. */
function pine(x, y) {
	const [u, v] = iso(x, y, 2);
	return `<polygon points="${pt([u, v - 16])} ${pt([u - 5, v])} ${pt([u, v + 2])}" fill="#8cb199"/><polygon points="${pt([u, v - 16])} ${pt([u + 5, v])} ${pt([u, v + 2])}" fill="#376453"/>`;
}

/** An office of `floors` storeys, its windows lit in the city's colour. */
function office(x, y, floors, main, hue, lit, random) {
	const w = main ? 14 : 8;
	let svg = "";
	for (let f = 0; f < floors; f++) {
		svg += box(
			x,
			y,
			2 + f * 6,
			w,
			5,
			main ? "#d9d8cf" : "#86949d",
			main ? "#595c61" : "#424d5d",
			"#222d38",
		);
		for (let j = -w + 2; j < w; j += 4)
			for (const [u, v] of [
				iso(x + j, y + w, 6 + f * 6),
				iso(x + w, y + j, 6 + f * 6),
			])
				svg += `<rect x="${u.toFixed(1)}" y="${v.toFixed(1)}" width="2" height="3" fill="${random() < lit ? hue : "#26303b"}"/>`;
		svg += box(
			x,
			y,
			7 + f * 6,
			w + 1,
			1,
			main ? "#e3e3da" : "#a7b3b8",
			main ? "#c5bdaf" : "#6e828e",
			"#6c747a",
		);
	}
	const z = floors * 6 + 2;
	svg += box(x, y, z, w - 2, 2, "#6a7884", "#415363", "#434a53");
	let roof;
	if (main) {
		svg += box(x, y, z + 2, 6, 4, "#e5e6dd", "#a4adb1", "#747a77");
		const [a, b] = iso(x, y, z + 5);
		roof = [a, b - 14];
		svg += `<rect x="${a.toFixed(1)}" y="${(b - 14).toFixed(1)}" width="1" height="15" fill="#e3e1d5"/><circle cx="${a.toFixed(1)}" cy="${(b - 14).toFixed(1)}" r="2" fill="${hue}"/><polygon class="flag" points="${pt([a + 1, b - 14])} ${pt([a + 10, b - 12])} ${pt([a + 10, b - 7])} ${pt([a + 1, b - 9])}" fill="${hue}"/>`;
	}
	return { svg, roof };
}

/** The lots around the tower, back to front. */
const LOTS = [
	[-28, 0],
	[0, -28],
	[-28, 28],
	[28, -28],
	[28, 0],
	[0, 28],
	[28, 28],
];

/** One city's island, as in the mocks: a lit ring on the water, a layered
 * base in the city's colour, a tower that grows with finished work and an
 * office per site, its name below and the red count of what waits. */
function island(city, selected, arranging) {
	const [cx, cy] = project(city.plot);
	const random = seeded(city.key);
	const hue = city.palette.accent;
	const garden = city.purpose === "personal";
	const style = city.purpose;
	const bright = selected || city.current;
	let art = `<ellipse cx="0" cy="13" rx="98" ry="38" fill="${alpha(hue, 0x18)}"/>`;
	for (const w of [94, 100])
		art += `<polygon class="ring" points="0,${(-w * 0.44).toFixed(1)} ${w},0 0,${(w * 0.44).toFixed(1)} ${-w},0" fill="none" stroke="${alpha(hue, bright ? 0xaa : 0x42)}" stroke-width="1"/>`;
	art += box(0, 0, -12, 44, 10, "#45535b", "#283744", "#15212a");
	art += box(0, 0, -4, 44, 2, hue, alpha(hue, 0xaa), alpha(hue, 0x66));
	art += box(
		0,
		0,
		-2,
		44,
		3,
		garden ? "#467965" : "#53616c",
		"#364451",
		"#233140",
	);
	for (let x = -1; x < 2; x++)
		for (let y = -1; y < 2; y++)
			art += box(
				x * 28,
				y * 28,
				1,
				12,
				1,
				garden ? "#638d69" : "#34424e",
				"#202a31",
				"#263543",
			);
	const floors = Math.max(2, Math.min(11, city.floors + 1));
	const lit = city.running ? Math.min(0.9, 0.45 + city.running * 0.1) : 0.32;
	const buildings = Math.min(LOTS.length, Math.max(1, city.sites));
	let roof = [0, -60];
	LOTS.forEach(([x, y], n) => {
		if (n === 4) {
			const tower = office(0, 0, floors, true, hue, lit, random);
			art += tower.svg;
			roof = tower.roof ?? roof;
		}
		if (n >= buildings || (garden && n % 2)) {
			art += pine(x, y) + pine(x + 8, y - 5);
			return;
		}
		if (style === "data" && n === 2)
			for (let v = -1; v <= 1; v++)
				art += box(x + v * 7, y, 2, 3, 20, hue, "#91a7b4", "#48606e");
		else if ((style === "backend" || style === "infra") && n === 3)
			for (const v of [-5, 5])
				art += box(x + v, y, 2, 4, 32, "#ffbf86", "#a87755", "#764435");
		else if (style === "frontend" && n === 2)
			for (let v = 0; v < 4; v++)
				art += box(x, y, 2 + v * 4, 11 - v * 2, 4, hue, "#816495", "#534669");
		else
			art += office(
				x,
				y,
				1 + Math.floor(random() * 4),
				false,
				hue,
				lit,
				random,
			).svg;
	});
	const name = city.name.length > 22 ? `${city.name.slice(0, 21)}…` : city.name;
	const labelW = Math.max(72, name.length * 9.6 + 26);
	// Under the name: what runs and waits there, so the map reads without the list.
	const running = city.running ? `${city.running} running` : "";
	const waiting = city.waiting ? `${city.waiting} waiting` : "";
	const plain =
		[running && `● ${running}`, waiting].filter(Boolean).join(" · ") ||
		(city.live ? "Quiet" : "Idle");
	const status =
		running || waiting
			? [
					running && `<tspan fill="${hue}">●</tspan> ${running}`,
					waiting && `<tspan class="waits">${waiting}</tspan>`,
				]
					.filter(Boolean)
					.join(" · ")
			: plain;
	const statusLen = plain.length;
	const statusW = Math.max(52, statusLen * 6.4 + 18);
	const label = `<g class="name"><rect x="${(-labelW / 2).toFixed(1)}" y="44" width="${labelW.toFixed(1)}" height="28" rx="8" fill="${bright ? hue : "#111c26"}" fill-opacity="${bright ? 1 : 0.96}" stroke="${alpha(hue, bright ? 0xff : 0x55)}" stroke-width="1"/><text x="0" y="63.5" text-anchor="middle" fill="${bright ? "#131a22" : hue}">${esc(name)}</text></g><g class="status${running || waiting ? " busy" : ""}"><rect x="${(-statusW / 2).toFixed(1)}" y="76" width="${statusW.toFixed(1)}" height="18" rx="9" fill="#0b141c" fill-opacity="0.9"/><text x="0" y="88.5" text-anchor="middle">${status}</text></g>`;
	const [rx, ry] = roof;
	const badge = city.waiting
		? `<g class="badge" data-badge="${esc(city.key)}" role="button" tabindex="0" aria-label="${esc(`${city.waiting} waiting in ${city.name}`)}"><circle cx="${(rx + 12).toFixed(1)}" cy="${(ry - 10).toFixed(1)}" r="11" fill="#e5484d" opacity="0.25"/><rect x="${(rx + 3).toFixed(1)}" y="${(ry - 19).toFixed(1)}" width="${city.waiting > 9 ? 24 : 18}" height="17" rx="6" fill="#d9363e"/><text x="${(rx + (city.waiting > 9 ? 15 : 12)).toFixed(1)}" y="${(ry - 6.5).toFixed(1)}" text-anchor="middle" class="count">${city.waiting > 99 ? "99+" : city.waiting}</text></g>`
		: "";
	const sleep = city.live ? "" : ` opacity="0.92"`;
	return `<g class="island${arranging ? " arranging" : ""}${bright ? " on" : ""}" data-city="${esc(city.key)}" role="button" tabindex="0" aria-label="${esc(`${city.name}: ${city.style}, ${city.running} running, ${city.waiting} waiting. Open its headquarters`)}"${sleep}><g transform="translate(${cx.toFixed(1)} ${cy.toFixed(1)}) scale(${ART})">${art}${label}${badge}</g></g>`;
}

/**
 * Repositories of one Git group, joined by faint sea routes: the shortest
 * set of routes that links them all (a minimum spanning tree on the map),
 * so a group of five draws four routes, never every pair. Drawn under the
 * bridges, which carry the evidence of work across.
 */
function groupRoutes(world, cities, options) {
	const groups = world?.groups ?? [];
	if (world?.hideRoutes || !groups.length) return "";
	const at = new Map(cities.map((city) => [city.key, project(city.plot)]));
	const f = (n) => n.toFixed(1);
	let svg = "";
	for (const group of groups) {
		const keys = group.keys.filter((key) => at.has(key));
		if (keys.length < 2) continue;
		// Prim's algorithm: grow the tree by its shortest edge out.
		const inTree = [keys[0]];
		const edges = [];
		while (inTree.length < keys.length) {
			let best;
			for (const a of inTree)
				for (const b of keys) {
					if (inTree.includes(b)) continue;
					const [ax, ay] = at.get(a);
					const [bx, by] = at.get(b);
					const d = Math.hypot(ax - bx, ay - by);
					if (!best || d < best.d - 0.5) best = { a, b, d };
				}
			if (!best) break;
			inTree.push(best.b);
			edges.push(best);
		}
		const words = `${group.name} group`;
		const tagW = Math.max(100, words.length * 12.5 + 32);
		// The name goes where a route is clearest of every island: each one
		// takes a box from its tower's top (with its waiting badge) down to
		// its name and counts, as wide as its name or its base.
		const boxes = cities
			.filter((city) => at.has(city.key))
			.map((city) => {
				const [x, y] = at.get(city.key);
				const floors = Math.max(2, Math.min(11, city.floors + 1));
				const len = Math.min(22, city.name.length);
				return {
					x,
					w: Math.max(200, len * 9.6 + 26),
					top: y - 12 * floors - 70,
					bottom: y + 195,
				};
			});
		// How far a tag at a point stays from the nearest box (negative inside).
		const clearance = ([px, py]) =>
			Math.min(
				...boxes.map((box) =>
					Math.max(
						Math.abs(px - box.x) - tagW / 2 - box.w,
						Math.max(box.top - py, py - box.bottom) - 17,
					),
				),
			);
		let tag;
		let room = Number.NEGATIVE_INFINITY;
		for (const edge of edges) {
			const [ax, ay] = at.get(edge.a);
			const [bx, by] = at.get(edge.b);
			for (const t of [0.5, 0.4, 0.6, 0.3, 0.7]) {
				const point = [ax + (bx - ax) * t, ay + (by - ay) * t];
				const clear = clearance(point);
				if (clear > room + 0.01) {
					room = clear;
					tag = point;
				}
			}
		}
		const near = (edge) =>
			!options.focus || edge.a === options.focus || edge.b === options.focus;
		const routes = edges
			.map((edge) => {
				const [ax, ay] = at.get(edge.a);
				const [bx, by] = at.get(edge.b);
				const d = `M${f(ax)} ${f(ay + 4)}L${f(bx)} ${f(by + 4)}`;
				return `<g class="route${near(edge) ? "" : " far"}"><path class="shoal" d="${d}"/><path class="lane" d="${d}"/></g>`;
			})
			.join("");
		const label = tag
			? `<g class="tag"><rect x="${f(tag[0] - tagW / 2)}" y="${f(tag[1] - 17)}" width="${f(tagW)}" height="34" rx="17"/><text x="${f(tag[0])}" y="${f(tag[1] + 6.5)}" text-anchor="middle">${esc(words)}</text></g>`
			: "";
		svg += `<g class="group" role="img" aria-label="${esc(`Same Git group, ${group.name}: ${keys.length} repositories`)}"><title>${esc(`${keys.length} repositories in the ${group.id} group`)}</title>${routes}${label}</g>`;
	}
	return svg ? `<g class="groups">${svg}</g>` : "";
}

/** What each kind of lane says, for its label and the bridge's details. */
export const LANE_WORDS = {
	investigate: "an agent is looking into",
	work: "an agent is working in",
	deliver: "a result is on its way back to",
	orchestrate: "an orchestration step is working in",
};

/**
 * Bridges between cities, one per pair: from a package one publishes and
 * the other depends on, or from agents that worked across. A quiet bridge
 * is dotted and fades with age; it widens the more the two work together.
 * Work moving now runs in its own lane each way, in the colour of the city
 * it comes from: a drone investigating, dashes working, a van bringing a
 * result home, and a lit arc for an orchestration's delegation.
 */
function bridges(world, cities, options) {
	const list = world?.bridges ?? [];
	if (world?.hideRoutes || !list.length) return "";
	const at = new Map(cities.map((city) => [city.key, project(city.plot)]));
	const names = new Map(cities.map((city) => [city.key, city.name]));
	const colour = new Map(cities.map((city) => [city.key, city.palette.accent]));
	const f = (n) => n.toFixed(1);
	let n = 0;
	return `<g class="bridges">${list
		.map((bridge) => {
			if (options.activeOnly && !bridge.lanes.length) return "";
			const a = at.get(bridge.a);
			const b = at.get(bridge.b);
			if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return "";
			// From island to island, under them: each city stands on its end.
			const [x1, y1] = [a[0], a[1] + 4];
			const [x2, y2] = [b[0], b[1] + 4];
			const len = Math.hypot(x2 - x1, y2 - y1) || 1;
			const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
			const id = `${bridge.a}|${bridge.b}`;
			const near =
				options.focus &&
				(bridge.a === options.focus || bridge.b === options.focus);
			const busy = bridge.lanes.length > 0;
			const cls = [
				"bridge",
				busy ? "busy" : "quiet",
				options.selected === id ? "on" : "",
				options.focus && !near ? "far" : "",
				bridge.temporary ? "temporary" : "",
			]
				.filter(Boolean)
				.join(" ");
			const label = `${names.get(bridge.a) ?? bridge.a} and ${names.get(bridge.b) ?? bridge.b}${
				busy
					? `: ${bridge.lanes.length} moving now`
					: bridge.packages.length
						? ": a shared package"
						: ": they have worked together"
			}. Show why`;
			const width = Math.min(38, 18 + (bridge.width ?? 1) * 4);
			const run = (y, w, stroke, extra = "") =>
				`<path d="M0 ${f(y)}H${f(len)}" stroke="${stroke}" stroke-width="${f(w)}"${extra}/>`;
			// An orchestration's delegation with nothing else behind it: a
			// lit, dashed arc that goes when the orchestration ends.
			if (
				bridge.temporary &&
				!bridge.packages.length &&
				!bridge.worked.length
			) {
				// Bowed out to one side (the upper one), clear of the islands.
				let nx = -(y2 - y1) / len;
				let ny = (x2 - x1) / len;
				if (ny > 0 || (ny === 0 && nx < 0)) {
					nx = -nx;
					ny = -ny;
				}
				const bow = Math.max(120, len * 0.4);
				const mx = (x1 + x2) / 2 + nx * bow;
				const my = (y1 + y2) / 2 + ny * bow;
				const d = `M${f(x1)} ${f(y1)}Q${f(mx)} ${f(my)} ${f(x2)} ${f(y2)}`;
				const pathId = `lane${n++}`;
				const lane = bridge.lanes[0];
				const hue = colour.get(lane?.from ?? bridge.a) ?? "#ffd676";
				const drone = options.reduce
					? ""
					: `<g class="drone">${droneArt(hue)}<animateMotion dur="5s" repeatCount="indefinite"><mpath href="#${pathId}"/></animateMotion></g>`;
				const lx = (x1 + 2 * mx + x2) / 4;
				const ly = (y1 + 2 * my + y2) / 4;
				return `<g class="${cls}" data-bridge="${esc(id)}" role="button" tabindex="0" aria-label="${esc(label)}"><path class="bed" d="${d}" stroke-width="22"/><path id="${pathId}" class="arc" d="${d}"/>${drone}<g class="tag"><rect x="${f(lx - 66)}" y="${f(ly - 46)}" width="132" height="32" rx="9"/><text x="${f(lx)}" y="${f(ly - 24)}" text-anchor="middle">Temporary</text></g></g>`;
			}
			let deck;
			if (!busy) {
				deck = `<path class="bed" d="M0 0H${f(len)}" stroke-width="${f(width + 10)}"/>${run(0, Math.max(2.4, width / 6), "#90a3ad", ' stroke-dasharray="4 8" stroke-linecap="round" class="quietline"')}`;
			} else {
				let ties = "";
				for (let j = 10; j < len; j += 16)
					ties += `<rect x="${f(j)}" y="${f(-width / 2)}" width="2.4" height="${f(width)}" fill="#132534"/>`;
				deck = `<path class="bed" d="M0 0H${f(len)}" stroke-width="${f(width + 10)}"/>${run(4, width + 6, "#0c131c")}${run(0, width + 3, "#566679")}${run(0, width, "#263748")}${ties}${run(0, 1.2, "#8093a0", ' stroke-dasharray="5 6"')}`;
				for (const lane of bridge.lanes) {
					const forward = lane.from === bridge.a;
					const hue = colour.get(lane.from) ?? "#c9b98f";
					const y = (forward ? -1 : 1) * width * 0.28;
					const [sx, ex] = forward ? [0, len] : [len, 0];
					const pathId = `lane${n++}`;
					const words = `${names.get(lane.from) ?? lane.from} to ${names.get(lane.to) ?? lane.to}: ${LANE_WORDS[lane.kind] ?? "working in"} ${names.get(lane.to) ?? lane.to}`;
					const chevrons = [0.38, 0.62]
						.map((frac) => {
							const x = sx + (ex - sx) * frac;
							const dir = forward ? 1 : -1;
							return `<path class="arrow" d="M${f(x - 5 * dir)} ${f(y - 4)}L${f(x + 3 * dir)} ${f(y)}L${f(x - 5 * dir)} ${f(y + 4)}" stroke="${hue}"/>`;
						})
						.join("");
					const mover =
						lane.kind === "investigate"
							? droneArt(hue)
							: lane.kind === "deliver"
								? vanArt(hue)
								: `<circle r="5" fill="${hue}" opacity="0.35"/><circle r="3.6" fill="${hue}"/><circle r="1.6" fill="#fff"/>`;
					const moving = options.reduce
						? `<g transform="translate(${f((sx + ex) / 2)} ${f(y)})">${mover}</g>`
						: [0, 1, 2]
								.slice(
									0,
									lane.kind === "investigate" || lane.kind === "deliver"
										? 1
										: 3,
								)
								.map(
									(k) =>
										`<g>${mover}<animateMotion dur="${lane.kind === "deliver" ? 4 : 3.4}s" begin="${(-k * 1.13).toFixed(2)}s" repeatCount="indefinite"><mpath href="#${pathId}"/></animateMotion></g>`,
								)
								.join("");
					deck += `<g class="lane ${esc(lane.kind)}"><title>${esc(words)}</title><path id="${pathId}" class="track" d="M${f(sx)} ${f(y)}H${f(ex)}" stroke="${alpha(hue, 0x9f)}"/>${chevrons}${moving}</g>`;
				}
			}
			return `<g class="${cls}" data-bridge="${esc(id)}" role="button" tabindex="0" aria-label="${esc(label)}" opacity="${busy ? 1 : (bridge.freshness ?? 1).toFixed(2)}"><g transform="translate(${f(x1)} ${f(y1)}) rotate(${f(angle)})">${deck}</g></g>`;
		})
		.join("")}</g>`;
}

/** A drone, seen from above: four rotors round a lit body. */
function droneArt(hue) {
	let svg = "";
	for (const x of [-8, 8])
		for (const y of [-6, 6])
			svg += `<line x1="0" y1="0" x2="${x}" y2="${y}" stroke="#adbbc9" stroke-width="2"/><circle cx="${x}" cy="${y}" r="4" fill="#162735"/><circle cx="${x}" cy="${y}" r="2.6" fill="${hue}"/>`;
	return `<g transform="translate(0 -13)">${svg}<rect x="-5" y="-4" width="10" height="8" fill="#ebeff4"/><rect x="-3" y="-3" width="6" height="6" fill="${hue}"/></g>`;
}

/** A van bringing a result home. */
function vanArt(hue) {
	return `<rect x="-10" y="-6" width="20" height="12" fill="#101a24"/><rect x="-9" y="-5" width="12" height="10" fill="#ffd18c"/><rect x="-4" y="-5" width="2" height="10" fill="#fff0cb"/><rect x="4" y="-4" width="6" height="8" fill="${hue}"/><rect x="7" y="-3" width="2" height="6" fill="#192537"/>`;
}

/**
 * Draws the world into `svg` (an <svg> element). `selected` outlines one
 * island; `arranging` shows the grid islands snap to; `bridge` is the bridge
 * picked, `focus` the island pointed at (its bridges stay bright).
 */
/** What each map last drew. */
const drawn = new WeakMap();

export function drawWorld(svg, world, options = {}) {
	const cities = world?.cities ?? [];
	if (!cities.length) {
		svg.innerHTML = "";
		return;
	}
	const points = cities.map((city) => project(city.plot));
	const xs = points.map((p) => p[0]);
	const ys = points.map((p) => p[1]);
	// Room around the islands: more above, where the towers rise, and below
	// for each name and what runs there.
	let minX = Math.min(...xs) - 200;
	let maxX = Math.max(...xs) + 200;
	let minY = Math.min(...ys) - 270;
	let maxY = Math.max(...ys) + 230;
	// A few islands stay together in the middle, not stretched to the corners.
	const padX = Math.max(0, 1300 - (maxX - minX)) / 2;
	const padY = Math.max(0, 760 - (maxY - minY)) / 2;
	minX -= padX;
	maxX += padX;
	minY -= padY;
	maxY += padY;
	const width = maxX - minX;
	const height = maxY - minY;
	const zoom = options.zoom ?? 1;
	const [panX, panY] = options.pan ?? [0, 0];
	const vw = width / zoom;
	const vh = height / zoom;
	svg.setAttribute(
		"viewBox",
		`${minX + (width - vw) / 2 - panX / zoom} ${minY + (height - vh) / 2 - panY / zoom} ${vw} ${vh}`,
	);
	const grid = options.arranging
		? (() => {
				let lines = "";
				for (let x = -6; x <= 6; x++)
					for (let y = -6; y <= 6; y++) {
						const [gx, gy] = project({ x, y });
						lines += `<path d="M${gx - GRID_W / 2} ${gy}L${gx} ${gy - GRID_H / 2}L${gx + GRID_W / 2} ${gy}L${gx} ${gy + GRID_H / 2}Z" class="plot"/>`;
					}
				return `<g class="grid">${lines}</g>`;
			})()
		: "";
	// Back to front, so nearer islands overlap the ones behind them.
	const ordered = [...cities].sort(
		(a, b) => a.plot.x + a.plot.y - (b.plot.x + b.plot.y),
	);
	// The water: faint wave streaks and swell lines, as in the mocks.
	let sea = "";
	const seaRandom = seeded("sea");
	for (let i = 0; i < 260; i++) {
		const x = minX - 400 + seaRandom() * (width + 800);
		const y = minY - 300 + seaRandom() * (height + 600);
		sea += `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${(2 + seaRandom() * 9).toFixed(0)}" height="1.2" fill="#9fcce0" opacity="0.1"/>`;
	}
	for (let i = -24; i < 24; i++)
		for (const k of [-1, 1]) {
			const y0 = minY + i * 60;
			sea += `<path d="M${(minX - 600).toFixed(0)} ${y0.toFixed(0)}l${(width + 1200).toFixed(0)} ${(k * (width + 1200) * 0.44).toFixed(0)}" stroke="#91bcd5" stroke-opacity="0.04" stroke-width="1"/>`;
		}
	// Bridges run over the water under the islands, so a city's name and
	// buildings always show above them.
	const html = `<g class="sea">${sea}</g>${grid}${groupRoutes(world, cities, {
		focus: options.focus,
	})}${bridges(world, cities, {
		selected: options.bridge,
		focus: options.focus,
		activeOnly: options.activeOnly,
		reduce: options.reduce,
	})}${ordered
		.map((city) =>
			island(city, city.key === options.selected, options.arranging),
		)
		.join("")}`;
	// Drawing the same again would restart every moving vehicle.
	if (html !== drawn.get(svg)) {
		svg.innerHTML = html;
		drawn.set(svg, html);
	}
}
