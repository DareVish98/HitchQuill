// The world map: every repository HitchQuill has worked in, as an island
// city on dark water, plus Personal for work outside one. Each island's look
// comes from what its repository does (the extension works it out from the
// files and README), its colours from the repository itself, its height from
// the work finished there. The red count is that city's decisions waiting.
// Drawn as one SVG; no style attributes (the page's policy refuses them).

/** One island's size, and the (larger) spacing of the grid they sit on. */
const TILE_W = 300;
const TILE_H = 172;
const GRID_W = 360;
const GRID_H = 208;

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

function shade(hex, amount) {
	const n = Number.parseInt(hex.slice(1), 16);
	const mix = (c) =>
		Math.max(
			0,
			Math.min(
				255,
				Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount),
			),
		);
	const r = mix((n >> 16) & 255);
	const g = mix((n >> 8) & 255);
	const b = mix(n & 255);
	return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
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

/** An isometric block standing on (x, y): its two faces, roof and windows. */
function block(x, y, w, h, palette, options = {}) {
	const d = w * 0.58;
	const wall = options.glass ? shade(palette.wall, 0.35) : palette.wall;
	const left = shade(wall, 0.12);
	const right = shade(wall, -0.28);
	const roof = options.glass ? shade(palette.glow, -0.35) : shade(wall, 0.42);
	const top = y - h;
	const parts = [
		`<path d="M${x - w / 2} ${y - d / 2}L${x} ${y}L${x} ${top}L${x - w / 2} ${top - d / 2}Z" fill="${left}"/>`,
		`<path d="M${x} ${y}L${x + w / 2} ${y - d / 2}L${x + w / 2} ${top - d / 2}L${x} ${top}Z" fill="${right}"/>`,
		`<path d="M${x - w / 2} ${top - d / 2}L${x} ${top}L${x + w / 2} ${top - d / 2}L${x} ${top - d}Z" fill="${roof}"/>`,
	];
	// Window rows: lit ones in the city's glow, the rest dark.
	const rows = Math.max(1, Math.floor(h / 9) - 1);
	const lit = options.lit ?? 0.4;
	const random = options.random ?? Math.random;
	for (let row = 0; row < rows; row++) {
		const wy = y - 8 - row * 9;
		for (const side of [-1, 1]) {
			for (let col = 0; col < 3; col++) {
				const t = (col + 0.7) / 3.4;
				const wx = x + side * (w / 2) * t;
				const sy = wy - (side < 0 ? (d / 2) * t : (d / 2) * t);
				const on = random() < lit;
				parts.push(
					`<rect x="${(wx - 2).toFixed(1)}" y="${(sy - 3).toFixed(1)}" width="4" height="4" fill="${on ? palette.glow : shade(wall, -0.5)}" opacity="${on ? 0.95 : 0.8}"/>`,
				);
			}
		}
	}
	return { svg: parts.join(""), top: top - d / 2 };
}

/** The extra the style adds: domes, tanks, dishes, chimneys, columns, trees. */
function feature(style, x, y, palette, random) {
	const accent = palette.accent;
	switch (style) {
		case "ai":
			return `<path d="M${x - 14} ${y}a14 9 0 0 1 28 0Z" fill="${shade(palette.glow, -0.2)}" opacity="0.9"/><ellipse cx="${x}" cy="${y}" rx="14" ry="4" fill="${shade(palette.wall, -0.3)}"/><circle cx="${x}" cy="${y - 6}" r="2.5" fill="${palette.glow}"/>`;
		case "data":
			return [0, 1, 2]
				.map((i) => {
					const cx = x - 16 + i * 14;
					return `<rect x="${cx - 6}" y="${y - 16}" width="12" height="16" fill="${shade(palette.wall, 0.2)}"/><ellipse cx="${cx}" cy="${y}" rx="6" ry="2.5" fill="${shade(palette.wall, -0.2)}"/><ellipse cx="${cx}" cy="${y - 16}" rx="6" ry="2.5" fill="${shade(accent, -0.1)}"/>`;
				})
				.join("");
		case "infra":
			return `<line x1="${x}" y1="${y}" x2="${x}" y2="${y - 26}" stroke="${shade(palette.wall, 0.4)}" stroke-width="2"/><path d="M${x - 9} ${y - 30}a10 6 0 0 0 18 0Z" fill="${shade(palette.wall, 0.5)}"/><circle cx="${x}" cy="${y - 34}" r="2" fill="${accent}"/>`;
		case "backend":
			return `<rect x="${x - 8}" y="${y - 26}" width="5" height="26" fill="${shade(palette.wall, 0.15)}"/><rect x="${x + 2}" y="${y - 20}" width="5" height="20" fill="${shade(palette.wall, 0.05)}"/><circle cx="${x - 5}" cy="${y - 31}" r="4" fill="#c9c4bd" opacity="${0.3 + random() * 0.3}"/>`;
		case "docs":
			return `<path d="M${x - 16} ${y - 4}h32l-16 -8Z" fill="${shade(palette.wall, 0.5)}"/>${[
				0, 1, 2, 3,
			]
				.map(
					(i) =>
						`<rect x="${x - 13 + i * 8}" y="${y - 2}" width="3" height="12" fill="${shade(palette.wall, 0.55)}"/>`,
				)
				.join("")}`;
		case "frontend":
			return `<path d="M${x - 12} ${y}L${x} ${y - 22}L${x + 12} ${y}Z" fill="${shade(palette.glow, -0.15)}" opacity="0.85"/><path d="M${x} ${y - 22}L${x + 12} ${y}" stroke="${palette.glow}" stroke-width="1"/>`;
		case "mobile":
			return `<rect x="${x - 6}" y="${y - 18}" width="12" height="18" rx="3" fill="${shade(palette.wall, 0.25)}"/><rect x="${x - 4}" y="${y - 16}" width="8" height="12" rx="1" fill="${palette.glow}" opacity="0.8"/>`;
		case "personal":
			return "";
		default:
			return `<line x1="${x}" y1="${y}" x2="${x}" y2="${y - 18}" stroke="#ddd" stroke-width="1"/><path d="M${x} ${y - 18}h10l-2 3 2 3h-10Z" fill="${accent}"/>`;
	}
}

function trees(cx, cy, count, random, green) {
	let svg = "";
	for (let i = 0; i < count; i++) {
		const a = random() * Math.PI * 2;
		const r = 40 + random() * 50;
		const x = cx + Math.cos(a) * r * 1.4;
		const y = cy + Math.sin(a) * r * 0.55 + 6;
		svg += `<path d="M${x} ${y - 13}L${x - 4} ${y}h8Z" fill="${green}"/>`;
	}
	return svg;
}

/** One city's island: ground, skyline, label and its counts. */
function island(city, selected, arranging) {
	const [cx, cy] = project(city.plot);
	const random = seeded(city.key);
	const p = city.palette;
	const style = city.purpose;
	const w = TILE_W * 0.46;
	const h = TILE_H * 0.46;
	const ground = `<path d="M${cx - w} ${cy}L${cx} ${cy - h}L${cx + w} ${cy}L${cx} ${cy + h}Z" fill="${p.ground}" stroke="${city.current || selected ? p.accent : shade(p.ground, 0.25)}" stroke-width="${city.current || selected ? 2.5 : 1.2}"/><path d="M${cx - w} ${cy}L${cx} ${cy + h}L${cx} ${cy + h + 10}L${cx - w} ${cy + 10}Z" fill="${shade(p.ground, -0.4)}"/><path d="M${cx} ${cy + h}L${cx + w} ${cy}L${cx + w} ${cy + 10}L${cx} ${cy + h + 10}Z" fill="${shade(p.ground, -0.55)}"/>`;
	const glow = `<ellipse cx="${cx}" cy="${cy + 8}" rx="${w * 1.15}" ry="${h * 1.25}" fill="${p.accent}" opacity="${city.current ? 0.14 : 0.06}"/>`;
	// The skyline: the tower (taller with finished work), and a building per
	// site it has (scheduled tasks, agents...), at most eight.
	const floors = Math.max(1, Math.min(16, city.floors));
	const lit = city.running ? Math.min(0.9, 0.35 + city.running * 0.12) : 0.18;
	const slots = [
		[-46, 4],
		[44, 2],
		[-20, 26],
		[22, 28],
		[-62, -12],
		[62, -14],
		[-2, 40],
		[0, -30],
	];
	const satellites = Math.min(slots.length, city.sites);
	const parts = [];
	const order = slots
		.slice(0, satellites)
		.map((slot, index) => ({ slot, index }));
	order.sort((a, b) => a.slot[1] - b.slot[1]);
	const towerAt = [cx, cy + 6];
	let drewTower = false;
	const tower = () => {
		const height = 22 + floors * 7;
		const { svg, top } = block(towerAt[0], towerAt[1], 34, height, p, {
			lit,
			random,
			glass: style === "frontend",
		});
		parts.push(svg);
		// The antenna and, when something waits, the red count on it.
		parts.push(
			`<line x1="${towerAt[0]}" y1="${top + 4}" x2="${towerAt[0]}" y2="${top - 12}" stroke="#cfcac2" stroke-width="1.4"/><circle cx="${towerAt[0]}" cy="${top - 13}" r="2.6" fill="${city.waiting ? "#e5484d" : p.accent}"/>`,
		);
		if (city.waiting)
			parts.push(
				`<g class="badge" data-badge="${esc(city.key)}" role="button" tabindex="0" aria-label="${esc(`${city.waiting} waiting in ${city.name}`)}"><circle cx="${towerAt[0]}" cy="${top - 13}" r="9" fill="#e5484d" opacity="0.25"/><rect x="${towerAt[0] + 6}" y="${top - 26}" width="${city.waiting > 9 ? 26 : 20}" height="18" rx="6" fill="#d9363e"/><text x="${towerAt[0] + (city.waiting > 9 ? 19 : 16)}" y="${top - 13}" text-anchor="middle" class="count">${city.waiting > 99 ? "99+" : city.waiting}</text></g>`,
			);
		drewTower = true;
	};
	for (const { slot } of order) {
		if (!drewTower && slot[1] > 6) tower();
		const [dx, dy] = slot;
		const height = 14 + Math.floor(random() * 20);
		parts.push(
			block(cx + dx, cy + dy, 22 + random() * 6, height, p, {
				lit: lit * 0.8,
				random,
				glass: style === "frontend",
			}).svg,
		);
	}
	if (!drewTower) tower();
	const featureAt = [cx + 34, cy - 22];
	const extra = feature(style, featureAt[0], featureAt[1], p, random);
	const green = style === "personal" ? "#6fbf73" : "#3f5d46";
	const treeCount = style === "personal" ? 12 : 4;
	const label = `<g class="name"><rect x="${cx - 52}" y="${cy + h + 18}" width="104" height="22" rx="6" fill="#16171a" stroke="${shade(p.accent, -0.3)}"/><text x="${cx}" y="${cy + h + 33}" text-anchor="middle" fill="${p.accent}">${esc(city.name.length > 16 ? `${city.name.slice(0, 15)}…` : city.name)}</text></g>`;
	const busy = city.running
		? `<g class="running"><circle cx="${cx + w - 18}" cy="${cy - 4}" r="4" fill="${p.glow}"/><text x="${cx + w - 10}" y="${cy}" class="small" fill="#e8e4de">${city.running}</text></g>`
		: "";
	const sleep = city.live ? "" : ` opacity="0.92"`;
	return `<g class="island${arranging ? " arranging" : ""}" data-city="${esc(city.key)}" role="button" tabindex="0" aria-label="${esc(`${city.name}: ${city.style}, ${city.running} running, ${city.waiting} waiting. Open its headquarters`)}"${sleep}>${glow}${ground}${trees(cx, cy, treeCount, random, green)}${extra}${parts.join("")}${busy}${label}</g>`;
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
	// Where a line from the island's centre leaves its diamond.
	const shore = (from, to) => {
		const dx = to[0] - from[0];
		const dy = to[1] - from[1];
		const reach =
			1 / (Math.abs(dx) / (TILE_W / 2) + Math.abs(dy) / (TILE_H / 2));
		return [from[0] + dx * reach * 0.96, from[1] + dy * reach * 0.96];
	};
	const f = (n) => n.toFixed(1);
	let n = 0;
	return `<g class="bridges">${list
		.map((bridge) => {
			if (options.activeOnly && !bridge.lanes.length) return "";
			const a = at.get(bridge.a);
			const b = at.get(bridge.b);
			if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return "";
			const [x1, y1] = shore(a, b);
			const [x2, y2] = shore(b, a);
			const len = Math.hypot(x2 - x1, y2 - y1) || 1;
			// Right-hand traffic: each direction keeps to its own side.
			const nx = -(y2 - y1) / len;
			const ny = (x2 - x1) / len;
			const id = `${bridge.a}|${bridge.b}`;
			const near =
				options.focus &&
				(bridge.a === options.focus || bridge.b === options.focus);
			const cls = [
				"bridge",
				bridge.lanes.length ? "busy" : "quiet",
				options.selected === id ? "on" : "",
				options.focus && !near ? "far" : "",
				bridge.temporary ? "temporary" : "",
			]
				.filter(Boolean)
				.join(" ");
			const label = `${names.get(bridge.a) ?? bridge.a} and ${names.get(bridge.b) ?? bridge.b}${
				bridge.lanes.length
					? `: ${bridge.lanes.length} moving now`
					: bridge.packages.length
						? ": a shared package"
						: ": they have worked together"
			}. Show why`;
			const bed = `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`;
			const lanes = bridge.lanes
				.map((lane) => {
					const forward = lane.from === bridge.a;
					const side = forward ? 1 : -1;
					const ox = nx * 7 * side;
					const oy = ny * 7 * side;
					const [sx, sy, ex, ey] = forward
						? [x1 + ox, y1 + oy, x2 + ox, y2 + oy]
						: [x2 + ox, y2 + oy, x1 + ox, y1 + oy];
					const hue = colour.get(lane.from) ?? "#c9b98f";
					const pathId = `lane${n++}`;
					const words = `${names.get(lane.from) ?? lane.from} to ${names.get(lane.to) ?? lane.to}: ${LANE_WORDS[lane.kind] ?? "working in"} ${names.get(lane.to) ?? lane.to}`;
					// An orchestration's delegation arcs above the bridge, lit.
					const d =
						lane.kind === "orchestrate"
							? `M${f(sx)} ${f(sy)}Q${f((sx + ex) / 2 + nx * 60 * side)} ${f((sy + ey) / 2 - 90)} ${f(ex)} ${f(ey)}`
							: `M${f(sx)} ${f(sy)}L${f(ex)} ${f(ey)}`;
					// A chevron two thirds along, pointing the way the work goes.
					const angle = (Math.atan2(ey - sy, ex - sx) * 180) / Math.PI;
					const cx = sx + (ex - sx) * 0.66;
					const cy = sy + (ey - sy) * 0.66;
					const arrow =
						lane.kind === "orchestrate"
							? ""
							: `<path class="arrow" d="M-6 -5L3 0L-6 5" stroke="${hue}" transform="translate(${f(cx)} ${f(cy)}) rotate(${f(angle)})"/>`;
					const glyph =
						lane.kind === "investigate"
							? `<g class="drone" fill="${hue}"><rect x="-6" y="-4" width="12" height="8" rx="2.5"/><path d="M-12 -7h8M4 -7h8" stroke="${hue}" stroke-width="2"/><circle r="1.8" fill="#16171a"/></g>`
							: lane.kind === "deliver"
								? `<g class="van"><rect x="-10" y="-6" width="20" height="11" rx="2.5" fill="${hue}"/><rect x="3" y="-4.5" width="5" height="4" fill="#16171a" opacity="0.7"/><circle cx="-5" cy="5" r="2" fill="#16171a"/><circle cx="5" cy="5" r="2" fill="#16171a"/></g>`
								: "";
					const moving =
						glyph && !options.reduce
							? `<g>${glyph}<animateMotion dur="${lane.kind === "deliver" ? 4 : 5.5}s" repeatCount="indefinite" rotate="auto"><mpath href="#${pathId}"/></animateMotion></g>`
							: glyph
								? `<g transform="translate(${f((sx + ex) / 2)} ${f((sy + ey) / 2)}) rotate(${f(angle)})">${glyph}</g>`
								: "";
					return `<g class="lane ${esc(lane.kind)}"><title>${esc(words)}</title><path id="${pathId}" class="track" d="${d}" stroke="${hue}"/>${arrow}${moving}</g>`;
				})
				.join("");
			const width = 16 + (bridge.width ?? 1) * 4;
			return `<g class="${cls}" data-bridge="${esc(id)}" role="button" tabindex="0" aria-label="${esc(label)}" opacity="${bridge.freshness ?? 1}"><path class="bed" d="${bed}" stroke-width="${f(width)}"/>${bridge.lanes.length ? "" : `<path class="dots" d="${bed}"/>`}<circle class="end" cx="${f(x1)}" cy="${f(y1)}" r="7"/><circle class="end" cx="${f(x2)}" cy="${f(y2)}" r="7"/>${lanes}</g>`;
		})
		.join("")}</g>`;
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
	// Room around the islands: more above, where the towers rise.
	let minX = Math.min(...xs) - 200;
	let maxX = Math.max(...xs) + 200;
	let minY = Math.min(...ys) - 300;
	let maxY = Math.max(...ys) + 150;
	// A few islands stay together in the middle, not stretched to the corners.
	const padX = Math.max(0, 1400 - (maxX - minX)) / 2;
	const padY = Math.max(0, 800 - (maxY - minY)) / 2;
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
	// Bridges run over the water under the islands, so a city's name and
	// buildings always show above them.
	const html = `${grid}${bridges(world, cities, {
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
