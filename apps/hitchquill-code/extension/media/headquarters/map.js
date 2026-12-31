// The city map, drawn on a canvas: the tower at the centre, a plot for every
// facility, roads, traffic and the live signals of real work. Ported from the
// HitchQuill City design (city.js); the scene comes from the extension's model.
import { campus } from "./art.js";

const TAU = Math.PI * 2;
export const COLORS = {
	Working: "#ff8059",
	Thinking: "#a9bbff",
	Waiting: "#ff545c",
	Failed: "#ffbe68",
	Complete: "#75dfad",
	Paused: "#808894",
	Idle: "#a5afbd",
	Blocked: "#ffa85b",
};
/** The model's kinds as the design's building types. */
/** Lit windows on a busy tower: the city and the close-up share them. */
export const WINDOWS =
	'.pane:nth-of-type(3n){fill:#634c42}.pane[data-k="3"],.pane[data-k="8"],.pane[data-k="20"]{fill:#ffe2b1}.pane:nth-of-type(4n+1),.pane:nth-of-type(5n){fill:#ff8051}';

export const TYPE = {
	tower: 0,
	schedule: 1,
	agent: 2,
	crew: 3,
	cloud: 4,
	folder: 5,
};
/** The work beside a folder's building, by kind: its kiosk's walls. */
const ANNEX = { schedule: "#cac6b9", cloud: "#8194ab", agent: "#d3dbe4" };
const CONSTRUCTION_MS = 10_000;

export const active = (site) => site.state === "Working";

/** Facility walls by architecture: top, left and right faces. */
const THEME = {
	Graphite: ["#586573", "#34414e", "#202937"],
	Copper: ["#76604f", "#4d3b30", "#30241d"],
	Glacier: ["#6d8291", "#47606f", "#2c3f4c"],
};
/** Short labels for incidents on the map. */
const INCIDENT_LABEL = {
	signin: "Sign-in",
	ratelimit: "Queued",
	failed: "Failed",
	runner: "Offline",
	budget: "Budget",
};

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{ fresh: (site: object) => boolean, wave: (site: object) => boolean }} live
 */
export function createMap(canvas, live) {
	const c = canvas.getContext("2d");
	let W = 0;
	let H = 0;
	let t = 0;
	let scale = 1;
	let ox = 0;
	let oy = 0;
	let hits = [];
	/** Map labels drawn this frame, so a new one moves clear of the rest. */
	let tags = [];
	/** Where the followed agent is on screen, for the camera. */
	let followAt;
	const towerCache = new Map();

	function poly(points, color, stroke, width = 1) {
		c.beginPath();
		points.forEach(([x, y], i) => {
			if (i) c.lineTo(x, y);
			else c.moveTo(x, y);
		});
		if (color) {
			c.closePath();
			c.fillStyle = color;
			c.fill();
		}
		if (stroke) {
			c.strokeStyle = stroke;
			c.lineWidth = width;
			c.stroke();
		}
	}
	function dot(x, y, r, col, glow = 0, ry = r) {
		c.fillStyle = col;
		c.shadowColor = col;
		c.shadowBlur = glow;
		c.beginPath();
		// A size that shrinks past zero (zoomed far out, a pulse at its low)
		// draws nothing rather than stopping the whole picture.
		c.ellipse(x, y, Math.max(0, r), Math.max(0, ry), 0, 0, TAU);
		c.fill();
		c.shadowBlur = 0;
	}
	function rect(x, y, w, h, col) {
		c.fillStyle = col;
		c.fillRect(x, y, w, h);
	}
	function label(x, y, str, col = "#eceef3", bg = "#10151cee", size = 12) {
		c.font = `600 ${size}px "Hanken Grotesk", sans-serif`;
		const w = c.measureText(str).width + 16;
		c.fillStyle = bg;
		c.beginPath();
		c.roundRect(x - w / 2, y - 10, w, 21, 6);
		c.fill();
		c.fillStyle = col;
		c.textAlign = "center";
		c.fillText(str, x, y + 4);
		return w;
	}
	/** A label that moves up until it overlaps no other label. */
	function tag(x, y, str, col, bg) {
		c.font = '600 12px "Hanken Grotesk", sans-serif';
		const w = c.measureText(str).width + 16;
		let top = y;
		for (let tries = 0; tries < 6; tries++) {
			const clash = tags.find(
				(t) => Math.abs(t.x - x) < (t.w + w) / 2 && Math.abs(t.y - top) < 22,
			);
			if (!clash) break;
			top = clash.y - 23;
		}
		tags.push({ x, y: top, w });
		label(x, top, str, col, bg);
		return top;
	}
	function robot(x, y, hue, k = 1) {
		c.save();
		c.translate(x, y);
		c.scale(k, k);
		dot(0, 1, 10, "#0006", 0, 3);
		for (const i of [-1, 1])
			rect(i * 4 - 2, -4, 4, 5 + Math.sin(t * 9) * i, "#d1d6d5");
		rect(-6, -13, 12, 10, hue);
		rect(-9, -22, 18, 12, "#fff5de");
		rect(-7, -20, 14, 8, "#18212c");
		for (const i of [-1, 1]) rect(i * 3 - 1, -18, 2, 4, hue);
		rect(-1, -27, 2, 5, "#b2bac4");
		dot(0, -27, 2, hue, 5);
		c.restore();
	}
	const P = (x, y, z = 0) => [
		ox + (x - y) * scale,
		oy + ((x + y) * 0.444 - z) * scale,
	];
	function slab(
		x,
		y,
		z,
		w,
		d,
		h,
		top = "#637180",
		l = "#354353",
		r = "#212c39",
		edge,
	) {
		const a = P(x - w / 2, y - d / 2, z + h);
		const b = P(x + w / 2, y - d / 2, z + h);
		const f = P(x + w / 2, y + d / 2, z + h);
		const g = P(x - w / 2, y + d / 2, z + h);
		const v = h * scale;
		const down = ([i, j]) => [i, j + v];
		poly([g, f, down(f), down(g)], l);
		poly([b, f, down(f), down(b)], r);
		poly([a, b, f, g], top, edge, 0.7);
	}
	const path = (a, b, col, width = 1) =>
		poly([P(...a), P(...b)], null, col, width);
	function tree(x, y) {
		slab(x, y, 0, 2, 2, 7);
		const a = P(x, y, 22);
		const b = P(x, y, 4);
		poly([a, [b[0] - 6 * scale, b[1]], b], "#748177", "#242a2c", 0.65);
		poly([a, [b[0] + 6 * scale, b[1]], b], "#39473f", "#242a2c", 0.65);
	}
	function ping(x, y, n) {
		const r = t % 2;
		c.globalAlpha = (1 - r / 2) * 0.65;
		dot(x, y, 7 + 10 * r, "#ff435544", 14);
		c.globalAlpha = 1;
		dot(x, y, 4, "#ff485a", 12);
		label(x + 20, y, String(n), "white", "#d8364a");
	}

	/** A facility: its floors come from its own successful runs. */
	function build(s, x, y, scene) {
		const moving = active(s);
		const lit = moving || s.state === "Waiting";
		const accent = COLORS[s.state] ?? COLORS.Idle;
		let h = s.floors;
		const w = [0, 41, 36, 36, 45, 44, 39][s.type] ?? 36;
		const fresh = live.fresh(s) && !scene.reduce;
		if (fresh)
			h = Math.max(
				1,
				Math.floor((h * (Date.now() - s.born)) / CONSTRUCTION_MS),
			);
		let top = 9;
		slab(x, y, 0, 84, 84, 3, "#46515a", "#25313a", "#19252d", "#687884");
		slab(x, y, 3, 77, 77, 2, "#303b46");
		if (scene.chosen === s || scene.hover === s)
			slab(x, y, 5, 69, 69, 1, accent, accent, accent);
		slab(x, y, 6, w + 9, w + 9, 3, "#677684");
		const walls = scene.walls ?? THEME[scene.theme] ?? THEME.Graphite;
		for (let i = 0; i < h; i++) {
			slab(x, y, top, w, w, 10, ...walls);
			for (let j = 3; j < w - 2; j += 6) {
				// At night a quiet building goes dark; work stays lit.
				const on = lit
					? Math.sin(i * 4 + j * 12 + t * 2) > 0.05
					: !scene.night && s.state === "Complete" && j % 4 === 1;
				const light = on ? (scene.glow ?? "#ffdfad") : "#121d2a";
				slab(
					x - w / 2 + j,
					y + w / 2,
					top + 2,
					3.6,
					0.35,
					5,
					light,
					light,
					light,
				);
				slab(
					x + w / 2,
					y - w / 2 + j,
					top + 2,
					0.35,
					3.6,
					5,
					light,
					light,
					light,
				);
			}
			top += 10;
			const line =
				i === h - 1 && lit ? accent : s.type === 1 ? "#cac6b9" : "#78858a";
			slab(x, y, top, w + 2, w + 2, 1.6, "#bbbcb4", line, line);
			top += 1.6;
		}
		slab(x, y, top, w - 4, w - 4, 2, "#82919d");
		top += 2;
		const speed = moving ? t * 2 : 0;
		const trim = ["", "#ff613b", "#83b3c2", "#e89b44", "#a0bbd6", "#87c5af"][
			s.type
		];
		const cream = "#eee6d5";
		for (const j of [-1, 1]) {
			slab(
				x + j * (w / 2 - 1),
				y + w / 2,
				8,
				2,
				2,
				top - 8,
				cream,
				"#b7b7ab",
				"#6c747b",
			);
			slab(
				x + w / 2,
				y + j * (w / 2 - 1),
				8,
				2,
				2,
				top - 8,
				cream,
				"#b7b7ab",
				"#6c747b",
			);
		}
		for (let j = 0; j < 4; j++)
			slab(
				x,
				y + w / 2 + 4 + j * 2,
				5,
				15,
				2,
				4 - j,
				cream,
				"#8b8b80",
				"#757874",
			);
		slab(x, y + w / 2 + 1, 9, 11, 2, 10, trim, "#191f21", trim);
		slab(x, y + w / 2 + 4, 18, 16, 7, 1.7, trim, trim, "#904a35");
		for (const j of [-1, 1]) {
			slab(
				x + j * 11,
				y + w / 2 + 8,
				5,
				1,
				1,
				11,
				"#fff",
				"#20272e",
				"#28303a",
			);
			dot(...P(x + j * 11, y + w / 2 + 8, 17), 1.6, "#ffcb89", 6);
		}
		for (let j = 0; j < 6; j++)
			slab(x - 7 + j * 3, y + 49, 0.4, 1.5, 10, 0.2, "#999d97");
		for (const j of [-1, 1])
			slab(x, y + j * (w / 2 - 1), top, w, 1.4, 1.7, cream);
		if ([2, 4].includes(s.type)) {
			const [u, v] = P(x, y, top + 2);
			c.save();
			c.translate(u, v);
			c.scale(scale, scale * 0.5);
			dot(0, 0, 19, "#162330");
			c.rotate(speed);
			for (let j = 0; j < 8; j++) {
				c.rotate(TAU / 8);
				rect(4, -3, 13, 6, s.type === 4 ? "#8194ab" : "#d3dbe4");
			}
			dot(0, 0, 6, accent);
			c.restore();
			if (s.type === 4) {
				slab(x + 28, y, 5, 18, 18, 6);
				label(...P(x + 28, y, 13), "H", "#fff", "#35414e", 10);
			}
		} else if (s.type === 3) {
			for (const i of [-1, 1]) {
				slab(x + i * 27, y, 5, 11, 26, 23);
				slab(x + i * 27, y, 28, 10, 25, 2, accent);
			}
			slab(x, y, top, 20, 20, 9);
			top += 9;
		} else {
			slab(x, y - 6, top, 32, 15, 5, cream);
			for (let j = -1; j <= 1; j++)
				for (let a = -2; a <= 2; a++)
					slab(x + j * 10, y - 6 + a * 2.4, top + 5, 9, 2, 0.6, "#232e39");
			for (const j of [-1, 1]) {
				slab(x + j * 8, y + 9, top, 9, 8, 4, cream);
				dot(
					...P(x + j * 8, y + 9, top + 4),
					3 * scale,
					"#3c4148",
					0,
					1.5 * scale,
				);
			}
			const [a, b] = P(x - 16, y, top);
			rect(a, b - 22 * scale, 1, 22 * scale, "#eee");
			poly(
				[
					[a, b - 22 * scale],
					[a + 12 * scale, b - (20 + Math.sin(t * 3)) * scale],
					[a + 12 * scale, b - 13 * scale],
					[a, b - 15 * scale],
				],
				trim,
			);
			top += 12;
		}
		if (fresh) {
			// The crane, while the building goes up.
			const k = x - 28;
			for (let i = 0; i < 80; i += 8)
				slab(k, y, i, 3, 3, 7, "#ffd874", "#e5983c", "#a36c2c");
			slab(k + 16, y, 80, 54, 3, 3, "#ffd874", "#e5983c", "#a36c2c");
			path([k + 33, y, 80], [k + 33, y, 46 + Math.sin(t * 3) * 12], "#ddd");
		}
		// A folder's scheduled tasks, cloud tasks and agents: kiosks beside it,
		// each capped in its own state's colour.
		const annex = s.attached ?? [];
		annex.slice(0, 4).forEach((work, j) => {
			const ax = x + 34;
			const ay = y - 27 + j * 13;
			const cap = COLORS[work.state] ?? COLORS.Idle;
			const wall = ANNEX[work.kind] ?? ANNEX.agent;
			slab(ax, ay, 1, 10, 10, 9, wall, "#59646f", "#3a444e");
			slab(ax, ay, 10, 10, 10, 2, cap, cap, cap);
			if (active(work) && !scene.reduce)
				dot(...P(ax, ay, 15 + Math.sin(t * 4 + j)), 1.8, cap, 8);
		});
		if (annex.length > 4)
			label(
				...P(x + 34, y + 27, 6),
				`+${annex.length - 4}`,
				"#fff",
				"#35414e",
				10,
			);
		if (s.state === "Waiting") ping(...P(x, y, top + 15), s.waiting || 1);
		if (s.state === "Failed")
			dot(...P(x, y, top + 12), 4 + 2 * Math.sin(t * 5), accent, 14);
		if (s.state === "Paused") {
			const [u, v] = P(x, y, top + 14);
			rect(u - 5, v - 6, 3, 11, "#c9ced6");
			rect(u + 2, v - 6, 3, 11, "#c9ced6");
		}
		if (live.wave(s) && !scene.reduce) {
			const [u, v] = P(x, y);
			const r = ((Date.now() / 1000) % 3) / 3;
			c.strokeStyle = "#74ffbe";
			c.lineWidth = 2;
			c.beginPath();
			c.ellipse(u, v, Math.max(0, 95 * r), Math.max(0, 44 * r), 0, 0, TAU);
			c.stroke();
		}
		const [u, v] = P(x, y);
		hits.push({
			s,
			x: u - w * scale,
			y: v - (top + 18) * scale,
			w: 2 * w * scale,
			h: (top + 38) * scale,
		});
		// Its agent at the door, in the colour the person chose; five
		// successful runs earn the office its decorations.
		if (!scene.campus && scene.hue) {
			const hue = scene.hue(s);
			const followed = scene.follow?.site === s;
			if (!followed) robot(...P(x + 12, y + 31, 7), hue, 0.7 * scale);
			if (s.successes >= 5)
				for (let j = 0; j < 3; j++)
					slab(
						x - 27 + j * 6,
						y + 29,
						6,
						4,
						5,
						4 + j * 2,
						hue,
						hue,
						"#00000055",
					);
		}
		// A folder's name is always on its building: the city reads as folders.
		if (
			scene.chosen === s ||
			scene.hover === s ||
			scene.campus ||
			scene.zoom > 1.4 ||
			s.type === TYPE.folder
		)
			label(u, v + 31 * scale, s.name.slice(0, 24), accent);
		if (scene.campus) label(u, v - (top + 22) * scale, s.state, accent);
	}

	/** The tower: the design's headquarters art, as tall as the work behind it. */
	function drawHQ(s, x, y, scene) {
		const [u, v] = P(x, y);
		const f = Math.max(1, scene.floors);
		const rise = 20 * (f - 3);
		const k = scale * 0.63;
		const alert = scene.campus ? 0 : scene.waiting;
		const key = `${f}${s.state}${Boolean(alert)}${Boolean(scene.reduce)}${scene.glow ?? ""}`;
		if (!towerCache.has(key)) {
			const img = new Image();
			const mood = alert ? "alert" : active(s) ? "working" : "ready";
			let svg = campus(3, mood, false, "core", f)
				.replace(
					"<svg ",
					`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${(300 + rise) * 3}" `,
				)
				.replace("107 -26 390 275", `102 ${-45 - rise} 400 ${300 + rise}`)
				.replace(
					"><defs>",
					`><style>${
						// A repository's city lights its windows in its own colour.
						scene.glow
							? WINDOWS.replaceAll("#ff8051", scene.glow).replaceAll(
									"#ffe2b1",
									"#f4f1ea",
								)
							: WINDOWS
					}</style><defs>`,
				)
				.replaceAll("var(--lamp)", "#ff6842")
				.replaceAll("var(--faint)", "#afada2");
			if (!active(s) && !alert) svg = svg.replace(/<style>.*?<[/]style>/, "");
			if (scene.reduce) svg = svg.replace(/<animate .*?[/]>/g, "");
			img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
			towerCache.set(key, img);
			if (towerCache.size > 8)
				towerCache.delete(towerCache.keys().next().value);
		}
		const img = towerCache.get(key);
		if (img.naturalWidth)
			c.drawImage(
				img,
				u - 200 * k,
				v - (192 + rise) * k,
				400 * k,
				(300 + rise) * k,
			);
		const bx = u - 24 * k;
		const by = v - (139 + rise) * k;
		// City memories: a rooftop light per milestone, a plaque by the door.
		if (scene.monument > 0 && !scene.campus) {
			const size = 6 + scene.monument * 3;
			const top = by - 18 * k;
			poly(
				[
					[bx + 18 * k, top - size * k],
					[bx + 18 * k + (size / 2) * k, top - (size / 2) * k],
					[bx + 18 * k, top],
					[bx + 18 * k - (size / 2) * k, top - (size / 2) * k],
				],
				"#ffc766",
				"#fff0ac",
			);
		}
		if (scene.plaque && !scene.campus) {
			const px = u + 34 * k;
			const py = v + 6 * k;
			rect(px - 8 * k, py - 6 * k, 16 * k, 12 * k, "#d19b48");
			rect(px - 6 * k, py - 4 * k, 12 * k, 8 * k, "#443528");
			dot(px, py, 2.5 * k, "#ffd272", 4);
			hits.push({
				s: {
					id: "memory:plaque",
					name: "First merge request",
					state: "Memory",
					job: "A plaque by the entrance",
					memory: true,
				},
				x: px - 10 * k,
				y: py - 10 * k,
				w: 20 * k,
				h: 20 * k,
			});
		}
		// The antenna: the exact count of decisions waiting.
		if (alert) ping(bx, by, alert);
		else dot(bx, by, 3, "#ff7439", 14);
		if (active(s))
			for (let j = 0; j < f; j++) {
				const q = (j + Math.floor(t * 2)) % 7;
				const a = u + (7 + q * 6) * k;
				const b = v - (1 + j * 20 - q * 2.4) * k;
				poly(
					[
						[a, b],
						[a + 5 * k, b + 2 * k],
						[a + 5 * k, b - 10 * k],
						[a, b - 12 * k],
					],
					"#fff0beaa",
				);
			}
		hits.push({
			s,
			x: u - 104 * k,
			y: v - (150 + rise) * k,
			w: 208 * k,
			h: (197 + rise) * k,
		});
		if (scene.hover === s || scene.campus) label(u, v + 58 * k, s.name);
	}

	/** Plot positions round the tower: the first ring, then outwards. */
	function spots(count, rotation) {
		const out = [
			[0, 0],
			[-1, 0],
			[0, -1],
			[1, 0],
			[0, 1],
			[-1, 1],
			[1, -1],
			[1, 1],
			[-1, -1],
		];
		for (let r = 2; out.length <= count; r++)
			for (let i = -r; i < r; i++) out.push([r, -i], [i, r], [-r, i], [-i, -r]);
		return out.slice(0, count + 1).map(([x, y]) => {
			let [a, b] = [x, y];
			for (let j = 0; j < rotation; j++) [a, b] = [-b, a];
			return [a * 114, b * 114];
		});
	}

	/**
	 * Draws one frame.
	 * scene: { root, sites (each with .plot), floors, waiting, chosen, hover,
	 *   zoom, pan, rotation, time, reduce, campus, light, weather }
	 */
	function draw(scene) {
		const ratio = Math.min(devicePixelRatio, scene.low ? 1 : 2);
		W = canvas.clientWidth;
		H = canvas.clientHeight;
		if (
			canvas.width !== Math.round(W * ratio) ||
			canvas.height !== Math.round(H * ratio)
		) {
			canvas.width = Math.round(W * ratio);
			canvas.height = Math.round(H * ratio);
		}
		c.setTransform(ratio, 0, 0, ratio, 0, 0);
		hits = [];
		tags = [];
		followAt = undefined;
		t = scene.reduce ? 0 : scene.time;
		const hour = new Date().getHours();
		const light =
			scene.light === "Local"
				? hour < 6 || hour >= 20
					? "Night"
					: hour < 10
						? "Morning"
						: hour < 17
							? "Noon"
							: "Sunset"
				: scene.light;
		scene.night = light === "Night";
		const grad = c.createRadialGradient(
			W / 2,
			H * 0.45,
			10,
			W / 2,
			H * 0.45,
			W * 0.7,
		);
		grad.addColorStop(
			0,
			{
				Morning: "#51575a",
				Noon: "#51585b",
				Sunset: "#594136",
				Night: "#27323f",
			}[light] ?? "#51585b",
		);
		grad.addColorStop(1, "#10151b");
		rect(0, 0, W, H, grad);
		for (let j = -32; j <= 32; j++) {
			const top = H / 2 + j * 42 + (scene.pan[1] % 42);
			for (const d of [-1, 1])
				poly(
					[
						[0, top - W * 0.2 * d],
						[W, top + W * 0.2 * d],
					],
					null,
					"#c3c5bf10",
					0.8,
				);
		}
		if (scene.map !== false) outside(scene);
		if (scene.history && scene.map !== false) rect(0, 0, W, H, "#c8a26b14");
		if (scene.weather && scene.weather !== "Clear")
			for (let j = 0; j < 95; j++) {
				const snow = scene.weather === "Snow";
				rect(
					(j * 173 + 10 * t) % W,
					(j * 71 + t * (snow ? 24 : 180)) % H,
					1.6,
					snow ? 2 : 7,
					"#d9eaff68",
				);
			}
	}

	function outside(scene) {
		const sites = scene.sites;
		const count = Math.max(0, ...sites.map((s) => s.plot + 1));
		const points = spots(count, scene.rotation);
		const placed = [
			{ s: scene.root, x: 0, y: 0, i: 0 },
			...sites.map((s) => {
				const [x, y] = points[s.plot + 1];
				return { s, x, y, i: s.plot + 1 };
			}),
		];
		const r = Math.max(
			1,
			...points.map(([x, y]) => Math.max(Math.abs(x), Math.abs(y)) / 114),
		);
		const d = r * 114 + 57;
		const height = scene.campus ? 5 : scene.floors * 1.22 + 3;
		const top = Math.max(d * 0.888 + 68, height * 11.6 + 61);
		const bottom = d * 0.888 + 20;
		scale =
			Math.min((W - 35) / (4 * d), (H - 125) / (top + bottom)) * scene.zoom;
		ox = W / 2 + scene.pan[0];
		oy = H / 2 + ((top - bottom) * scale) / 2 + scene.pan[1];
		slab(
			0,
			0,
			-14,
			2 * d,
			2 * d,
			13,
			"#151e28",
			"#26303c",
			"#202731",
			"#617080",
		);
		for (let i = -r; i <= r; i++)
			for (let j = -r; j <= r; j++) {
				const x = i * 114;
				const y = j * 114;
				slab(x, y, -1, 99, 99, 1, "#25303a", "#3c4853", "#313f50", "#43525f");
				for (let k = -48; k < 49; k += 12) {
					path([x + k, y - 49], [x + k, y + 49], "#384552", 0.55);
					path([x - 49, y + k], [x + 49, y + k], "#384552", 0.55);
					path([x + k, y + 57], [x + k + 5, y + 57], "#677482");
					path([x + 57, y + k], [x + 57, y + k + 5], "#677482");
				}
				tree(x - 39, y + 38);
				tree(x - 27, y + 39);
				tree(x + 39, y - 39);
			}
		// Live roads: packets from the tower to working sites, barriers on
		// blocked ones.
		for (const { x, y, s, i } of placed.slice(1)) {
			if (!active(s) && s.state !== "Blocked") continue;
			const a = x > 0 ? 57 : -57;
			const b = y > 0 ? 57 : -57;
			const route = [
				[0, 0],
				[a, 0],
				[a, y - b],
				[x, y - b],
				[x, y],
			];
			route.slice(1).forEach((p, j) => {
				const q = route[j];
				const k = (t * 0.8 + i * 0.27) % 1;
				path(q, p, s.state === "Blocked" ? "#ff9843" : "#a95740", 1.6);
				if (active(s))
					dot(
						...P(q[0] + (p[0] - q[0]) * k, q[1] + (p[1] - q[1]) * k),
						2.5,
						"#ffb38c",
						8,
					);
			});
			if (s.state === "Blocked")
				for (let j = -2; j <= 2; j++)
					slab(
						x + j * 5,
						y - b,
						0,
						5,
						3,
						9,
						j % 2 ? "#ee9e47" : "#fff",
						j % 2 ? "#ee9e47" : "#fff",
					);
		}
		// Traffic on the ring roads, slower when nothing is going on.
		const traffic = Math.min(6, 2 + sites.length);
		for (let i = 0; i < traffic; i++) {
			const x = ((t * 37 + i * 82) % (d * 2)) - d;
			const y = i % 2 ? 57 : -57;
			slab(x, y, 1, 12, 6, 5, "#e6e4da", i % 2 ? "#dd633e" : "#6497be", "#eee");
			dot(...P(x + 7, y, 3), 1.5, "#ffe9cf", 6);
		}
		placed
			.sort((a, b) => a.x + a.y - b.x - b.y)
			.forEach(({ s, x, y, i }) => {
				c.globalAlpha =
					scene.chosen && scene.chosen !== s && scene.chosen !== scene.root
						? 0.56
						: 1;
				if (i) build(s, x, y, scene);
				else drawHQ(s, x, y, scene);
				c.globalAlpha = 1;
			});
		const at = (site) => placed.find((p) => p.s === site) ?? placed[0];
		if (scene.night && !scene.campus) {
			// Streetlights at the crossings, and a van with the overnight result.
			for (let i = -r; i < r; i++)
				for (let j = -r; j < r; j++) {
					const [lx, ly] = P(57 + i * 114, 57 + j * 114, 0);
					rect(lx, ly - 13 * scale, 1, 13 * scale, "#8492a1");
					dot(lx, ly - 14 * scale, 2, "#ffd894", 12);
					dot(lx, ly, 9 * scale, "#ffd17830", 0, 4 * scale);
				}
			if (scene.overnight > 0) {
				const vx = ((t * 23) % (d * 2)) - d;
				slab(vx, 57, 1, 17, 8, 7, "#eee", scene.mascot ?? "#fb693e");
				dot(...P(vx + 9, 57, 3), 2, "#ffe994", 13);
			}
		}
		const later = [];
		for (const incident of scene.incidents ?? []) {
			const spot = incident.siteId
				? placed.find((p) => p.s.id === incident.siteId)
				: undefined;
			const home = spot ?? placed[0];
			// Each kind by the tower has its own corner, so none hides another.
			const [ox2, oy2] = spot
				? [0, 0]
				: ({ signin: [-70, 60], budget: [70, 40], runner: [60, -70] }[
						incident.kind
					] ?? [70, 40]);
			const x = home.x + ox2;
			const y = home.y + oy2;
			const [u, v] = P(x + 29, y + 22, 5);
			if (incident.kind === "signin") {
				robot(u, v, "#ffb24c", 0.72 * scale);
				robot(u + 16 * scale, v + 8 * scale, "#ffb24c", 0.58 * scale);
			} else if (incident.kind === "ratelimit") {
				for (let j = 0; j < 4; j++)
					slab(
						x + 57,
						y - 32 + j * 17,
						2,
						8,
						12,
						5,
						"#ddd",
						"#c87039",
						"#767371",
					);
			} else if (incident.kind === "failed") {
				for (const side of [-1, 1])
					dot(
						u + side * 12 * scale,
						v - 4 * scale,
						4 + Math.sin(t * 5 + side) * 2,
						Math.sin(t * 6 + side) > 0 ? "#ff9939" : "#7a4a20",
						16,
					);
			} else if (incident.kind === "runner") {
				slab(x + 28, y, 12, 21, 21, 1, "#15191e", "#15191e", "#15191e");
			} else if (incident.kind === "budget") {
				slab(x, y, 3, 30, 24, 16, "#989180");
				for (const j of [-7, 7]) slab(x + j, y, 19, 7, 7, 17, "#ff8030");
			}
			// Labels go on after every incident's art, so none is covered.
			later.push(() => {
				const top = tag(
					u,
					v - 23 * scale,
					INCIDENT_LABEL[incident.kind] ?? "Warning",
					"#ffbf78",
				);
				hits.push({
					s: {
						id: `incident:${incident.id}`,
						name: incident.title,
						state: "Warning",
						job: incident.detail,
						incident,
					},
					x: u - 30,
					y: top - 12,
					w: 60,
					h: 25 + (v - top),
				});
			});
		}
		for (const draw of later) draw();
		if (scene.follow && !scene.campus) {
			// The followed agent walks between its building and the tower.
			const from = at(scene.follow.site);
			const to = from.i ? placed[0] : (placed[1] ?? { x: 57, y: 57 });
			const k = scene.follow.pos;
			const fx = from.x + (to.x - from.x) * k;
			const fy = from.y + (to.y - from.y) * k;
			const [u, v] = P(fx + 12, fy + 31, 7);
			const hue =
				scene.hue && scene.follow.site.id !== "tower"
					? scene.hue(scene.follow.site)
					: (scene.mascot ?? "#ff7855");
			robot(u, v, hue, 1.3 * scale);
			if (scene.follow.carrying)
				rect(u + 8 * scale, v - 14 * scale, 9 * scale, 11 * scale, "#fff1c3");
			followAt = [u, v - 12 * scale];
		}
	}

	/** The building under a point, topmost first. */
	function pick(x, y) {
		return hits
			.slice()
			.reverse()
			.find((h) => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h)?.s;
	}

	/** Where a building stands on screen, for focus and menus. */
	const where = (site) => hits.find((h) => h.s === site);

	return {
		draw,
		pick,
		where,
		size: () => [W, H],
		followPoint: () => followAt,
	};
}
