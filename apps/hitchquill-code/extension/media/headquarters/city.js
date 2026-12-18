// Isometric geometry for Headquarters growth. Heights and footprints share
// one continuous progress value, so nearby plots can grow at their own pace.
const development = [
	[-125, -111, 45, 38, 52, 0.16],
	[-46, -156, 39, 39, 85, 0.23],
	[38, -159, 37, 44, 69, 0.31],
	[119, -117, 47, 39, 110, 0.4],
	[-159, -41, 44, 39, 61, 0.25],
	[-158, 42, 42, 43, 125, 0.44],
	[148, -43, 40, 43, 128, 0.46],
	[152, 42, 43, 47, 73, 0.35],
	[-110, 122, 46, 45, 102, 0.48],
	[-37, 154, 40, 39, 50, 0.34],
	[44, 156, 44, 39, 83, 0.46],
	[117, 119, 47, 42, 65, 0.4],
	[-184, -129, 41, 39, 105, 0.58],
	[-103, -188, 37, 38, 135, 0.61],
	[106, -196, 38, 41, 117, 0.65],
	[187, -120, 38, 42, 125, 0.62],
	[-188, 117, 39, 39, 101, 0.61],
	[-113, 190, 41, 41, 96, 0.66],
	[110, 189, 42, 43, 106, 0.7],
	[186, 115, 37, 36, 131, 0.72],
];
const clip = (value, min = 0, max = 1) => Math.max(min, Math.min(value, max));
const ease = (value) => {
	const t = clip(value);
	return t * t * (3 - 2 * t);
};
const point = (x, y, z = 0) =>
	[430 + (x - y) * 1.02, 280 + (x + y) * 0.39 - z]
		.map((value) => value.toFixed(2))
		.join(",");
const polygon = (vertices, fill, stroke = "none", weight = 0.6) =>
	'<polygon points="' +
	vertices.map((vertex) => point(...vertex)).join(" ") +
	'" fill="' +
	fill +
	'" stroke="' +
	stroke +
	'" stroke-width="' +
	weight +
	'"/>';
const path = (vertices, stroke, width, opacity = 1) =>
	'<polyline points="' +
	vertices.map((vertex) => point(...vertex)).join(" ") +
	'" fill="none" stroke="' +
	stroke +
	'" stroke-width="' +
	width +
	'" opacity="' +
	opacity +
	'"/>';
const dot = (x, y, z, r, fill) => {
	const [cx, cy] = point(x, y, z).split(",");
	return (
		'<circle cx="' +
		cx +
		'" cy="' +
		cy +
		'" r="' +
		r +
		'" fill="' +
		fill +
		'"/>'
	);
};
const themes = {
	main: ["#574b43", "#262e34", "#e6dfcf", "#ff7147"],
	office: ["#3b484b", "#222e35", "#868c88", "#9bc6bb"],
	service: ["#44414b", "#272631", "#827984", "#ff9b75"],
	bright: ["#405059", "#232e3b", "#9aa6ac", "#a1c9d8"],
};

function block(x, y, w, d, z, height, theme, windowDensity = 1) {
	const [front, side, roof, light] = theme,
		tx = x + w,
		ty = y + d,
		top = z + height;
	const trim = "#161b20";
	let art =
		polygon(
			[
				[x, ty, z],
				[tx, ty, z],
				[tx, ty, top],
				[x, ty, top],
			],
			front,
			trim,
		) +
		polygon(
			[
				[tx, y, z],
				[tx, ty, z],
				[tx, ty, top],
				[tx, y, top],
			],
			side,
			trim,
		) +
		polygon(
			[
				[x, y, top],
				[tx, y, top],
				[tx, ty, top],
				[x, ty, top],
			],
			roof,
			trim,
		);
	art += path(
		[
			[x, ty, top],
			[tx, ty, top],
			[tx, y, top],
		],
		light,
		0.55,
		0.55,
	);
	if (height < 6) return art;
	const cols = Math.max(1, Math.floor(w / 9)),
		rows = Math.max(1, Math.floor((height - 4) / 8));
	for (let row = 0; row < rows; row++) {
		const floor = z + 3 + row * 8;
		for (let col = 0; col < cols; col++) {
			const px = x + 3 + (col * (w - 6)) / cols;
			if ((row * 3 + col * 5) % 9 <= windowDensity * 8)
				art += polygon(
					[
						[px, ty, floor],
						[px + 3.4, ty, floor],
						[px + 3.4, ty, floor + 2.8],
						[px, ty, floor + 2.8],
					],
					light,
				);
		}
		const count = Math.floor(d / 9);
		for (let col = 0; col < count; col++) {
			const py = y + 3 + (col * (d - 6)) / count;
			if ((row * 5 + col * 3) % 10 <= windowDensity * 7)
				art += polygon(
					[
						[tx, py, floor],
						[tx, py + 3.4, floor],
						[tx, py + 3.4, floor + 2.8],
						[tx, py, floor + 2.8],
					],
					light,
				);
		}
	}
	return art;
}

const escaped = (value) =>
	String(value ?? "").replace(
		/[&<>"']/g,
		(character) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
				character
			],
	);
const siteTheme = {
	schedule: themes.bright,
	agent: themes.office,
	crew: themes.service,
	cloud: themes.bright,
	process: themes.office,
	chat: themes.service,
};
function plotFor(index) {
	if (index < development.length) return development[index];
	const layer = Math.floor((index - development.length) / 16),
		edge = (index - development.length) % 16,
		distance = 247 + layer * 56;
	const shift = ((edge % 4) - 1.5) * 85;
	const positions = [
		[-distance, shift],
		[shift, -distance],
		[distance, shift],
		[shift, distance],
	];
	return [
		...positions[Math.floor(edge / 4)],
		42,
		39,
		61 + ((index * 31) % 70),
		0,
	];
}
function interactive(action, name, content, type) {
	return (
		'<g role="button" tabindex="0" class="city-interactive ' +
		type +
		'" data-city-action="' +
		escaped(action) +
		'" aria-label="' +
		escaped(name) +
		'"><title>' +
		escaped(name) +
		"</title>" +
		content +
		"</g>"
	);
}

export function cityGrowth(
	value,
	{ sites = [], alertCount = 0, interactiveTower = true } = {},
) {
	const t = clip(Number(value) / 100),
		growth = ease(t),
		district = ease((t - 0.12) / 0.78);
	const area = Math.max(
		106 + 132 * growth,
		...sites.map(
			(site) =>
				Math.max(
					...plotFor(site.plot ?? 0)
						.slice(0, 2)
						.map(Math.abs),
				) + 32,
		),
	);
	const pieces = [];
	const base = polygon(
		[
			[-area, -area, -7],
			[area, -area, -7],
			[area, area, -7],
			[-area, area, -7],
		],
		"#20262a",
		"#4b4e50",
		0.9,
	);
	let ground = base;
	for (let i = -Math.floor(area / 22) * 22; i <= area; i += 22) {
		if (Math.abs(i) > area) continue;
		ground +=
			path(
				[
					[i, -area, -6.7],
					[i, area, -6.7],
				],
				"#9aa5a3",
				0.55,
				0.19,
			) +
			path(
				[
					[-area, i, -6.7],
					[area, i, -6.7],
				],
				"#9aa5a3",
				0.55,
				0.19,
			);
	}
	for (const offset of [-81, 81, -139, 139]) {
		if (Math.abs(offset) > area - 12) continue;
		const streetAlpha = ease(
			(t - (Math.abs(offset) > 100 ? 0.48 : 0.08)) / 0.32,
		);
		if (streetAlpha <= 0) continue;
		ground +=
			path(
				[
					[offset, -area + 8, -6],
					[offset, area - 8, -6],
				],
				"#0f1418",
				11,
				streetAlpha,
			) +
			path(
				[
					[-area + 8, offset, -6],
					[area - 8, offset, -6],
				],
				"#0f1418",
				11,
				streetAlpha,
			) +
			path(
				[
					[offset, -area + 8, -5],
					[offset, area - 8, -5],
				],
				"#69787e",
				0.8,
				streetAlpha,
			) +
			path(
				[
					[-area + 8, offset, -5],
					[area - 8, offset, -5],
				],
				"#69787e",
				0.8,
				streetAlpha,
			);
	}
	sites.forEach((site, index) => {
		const [x, y, w, d, h] = plotFor(site.plot ?? index);
		const rise = 0.23 + 0.77 * ease(t);
		const height =
			6 +
			h *
				rise *
				(site.kind === "crew" ? 1.04 : site.kind === "agent" ? 0.82 : 0.66);
		const name =
			site.name + " · " + site.label + (site.status ? " · " + site.status : "");
		const art = block(
			x - w / 2,
			y - d / 2,
			w,
			d,
			-5,
			height,
			siteTheme[site.kind] || themes.office,
			site.status === "Running" ? 0.87 : 0.47,
		);
		const light =
			site.status === "Running" || site.status === "Active"
				? "#80d8ad"
				: site.status === "Needs you"
					? "#ff6b47"
					: "#929ca2";
		const live = site.status === "Running" ? " city-working" : "";
		pieces.push({
			depth: x + y + (w + d) / 2,
			art: interactive(
				site.action,
				name,
				art + dot(x, y, height - 5, 3, light),
				"city-building" + live,
			),
		});
	});
	const foot = 61 + 36 * growth,
		first = 18 + 72 * growth;
	const shoulders = 4 + 60 * ease((t - 0.24) / 0.74);
	const core = 5 + 79 * ease((t - 0.39) / 0.59);
	const crown = 4 + 56 * ease((t - 0.62) / 0.38);
	let tower =
		block(
			-foot / 2 - 9,
			-foot / 2 - 9,
			foot + 18,
			foot + 18,
			-5,
			6,
			themes.office,
			0.25,
		) + block(-foot / 2, -foot / 2, foot, foot, 1, first, themes.main, 0.52);
	const layers = [
		[foot * 0.8, 1 + first, shoulders, ease(t / 0.4)],
		[foot * 0.6, 1 + first + shoulders, core, ease((t - 0.19) / 0.57)],
		[foot * 0.39, 1 + first + shoulders + core, crown, ease((t - 0.4) / 0.55)],
	];
	for (const [width, z, height, opacity] of layers) {
		if (opacity > 0.002)
			tower +=
				'<g opacity="' +
				opacity.toFixed(3) +
				'">' +
				block(
					-width / 2,
					-width / 2,
					width,
					width,
					z,
					height,
					themes.main,
					0.29 + 0.55 * district,
				) +
				"</g>";
	}
	const needle = ease((t - 0.58) / 0.42);
	const lastVisible = layers.filter(([, , , opacity]) => opacity > 0.5).at(-1);
	const top = lastVisible ? lastVisible[1] + lastVisible[2] : 1 + first;
	tower +=
		path(
			[
				[0, 0, top],
				[0, 0, top + 13 + 22 * needle],
			],
			"#c5d3d5",
			1.7,
		) + dot(0, 0, top + 13 + 22 * needle, 2.6, "#ff623b");
	pieces.push({
		depth: foot,
		art: interactiveTower
			? interactive(
					"hq:inside",
					"Go inside Headquarters",
					tower,
					"city-headquarters",
				)
			: tower,
	});
	pieces.sort((a, b) => a.depth - b.depth);
	const [beaconX, beaconY] = point(0, 0, top + 13 + 22 * needle)
		.split(",")
		.map(Number);
	const badge = alertCount
		? interactive(
				"hq-alerts",
				alertCount +
					" " +
					(alertCount === 1 ? "approval needs you" : "approvals need you"),
				'<g transform="translate(' +
					beaconX +
					" " +
					beaconY +
					')"><circle class="hq-alert-ring" r="8" fill="none" stroke="#ff7452" stroke-width="2"/>' +
					'<circle r="5" fill="#ff5331"/><circle r="2" fill="#fff4ee"/><rect x="9" y="-12" width="' +
					(24 + Math.max(0, String(alertCount).length - 1) * 7) +
					'" height="24" rx="12" fill="#54251d" stroke="#ff805e"/>' +
					'<text x="' +
					(21 + Math.max(0, String(alertCount).length - 1) * 3.5) +
					'" y="4.5" text-anchor="middle" font-size="14" font-weight="750" fill="#fff4ee">' +
					alertCount +
					"</text></g>",
				"city-antenna",
			)
		: "";
	const width = Math.max(860, area * 4.17),
		height = Math.max(533, 337 + area * 0.8),
		left = 430 - width / 2;
	return (
		'<svg class="evolution-city" viewBox="' +
		left +
		" -57 " +
		width +
		" " +
		height +
		'" role="group" aria-label="Headquarters district">' +
		'<rect x="' +
		left +
		'" y="-57" width="' +
		width +
		'" height="' +
		height +
		'" fill="#14191c"/>' +
		ground +
		pieces.map((piece) => piece.art).join("") +
		badge +
		"</svg>"
	);
}
