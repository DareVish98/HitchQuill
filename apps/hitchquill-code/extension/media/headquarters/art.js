const svgMark =
	'<path fill="currentColor" fill-rule="evenodd" d="M8 75L69 31V91H113V31L174 75V175H120V128H62V175H8Z"/><path fill="currentColor" fill-rule="evenodd" d="M264 168A81 81 0 1 1 295 144L311 184Z M235 140A45 45 0 1 0 235 50A45 45 0 1 0 235 140Z"/>';
const eyes = {
	ready:
		'<path fill="#FF3915" fill-rule="evenodd" d="M212 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z M244 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z"/>',
	thinking:
		'<path fill="#FF3915" fill-rule="evenodd" d="M219 75a7 7 0 0 1 14 0v12a7 7 0 0 1-14 0Z M249 75a7 7 0 0 1 14 0v12a7 7 0 0 1-14 0Z"/>',
	working:
		'<path fill="#FF3915" fill-rule="evenodd" d="M206 85h16a7 7 0 0 1 0 14h-16a7 7 0 0 1 0-14Z M248 85h16a7 7 0 0 1 0 14h-16a7 7 0 0 1 0-14Z"/>',
	happy:
		'<path fill="#FF3915" fill-rule="evenodd" d="M199 104Q204 70 216 70Q228 70 233 104C234 113 224 115 222 107L216 90L210 107C208 115 198 113 199 104Z M237 104Q242 70 254 70Q266 70 271 104C272 113 262 115 260 107L254 90L248 107C246 115 236 113 237 104Z"/>',
	resting:
		'<path fill="none" stroke="#FF3915" stroke-width="7" stroke-linecap="round" d="M203 98Q216 109 229 98 M241 98Q254 109 267 98"/>',
	alert:
		'<path fill="#FF3915" fill-rule="evenodd" d="M208 81a9 9 0 0 1 18 0v27a9 9 0 0 1-18 0Z M244 81a9 9 0 0 1 18 0v27a9 9 0 0 1-18 0Z"/>',
};
const face = (m) => svgMark + '<g class="eyepair">' + eyes[m] + "</g>";
const avatar = (m, cl = "") =>
	'<svg aria-hidden="true" class="' +
	cl +
	'" viewBox="0 0 328 198">' +
	face(m) +
	"</svg>";
const wordmark =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1042 198" role="img" aria-label="HitchQuill">\n  <path fill="currentColor" fill-rule="evenodd" d="M8 75L69 31V91H113V31L174 75V175H120V128H62V175H8Z"/>\n  <path fill="currentColor" fill-rule="evenodd" d="M264 168A81 81 0 1 1 295 144L311 184Z M235 140A45 45 0 1 0 235 50A45 45 0 1 0 235 140Z"/>\n  <path fill="#FF3915" fill-rule="evenodd" d="M212 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z M244 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z"/>\n  <path transform="translate(384 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H24V38H61V0H85V100H61V60H24V100H0Z"/>\n  <path transform="translate(482 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H23V19H0Z M0 27H23V100H0Z"/>\n  <path transform="translate(513 49)" fill="currentColor" fill-rule="evenodd" d="M11 8H34V27H51V46H34V73Q34 81 43 81H51V100H38Q11 100 11 75V46H0V27H11Z"/>\n  <path transform="translate(569 49)" fill="currentColor" fill-rule="evenodd" d="M75 55H52C50 48 45 45 38 45C28 45 22 53 22 63.5S28 82 38 82C45 82 50 79 52 72H75C72 90 58 102 38 102C16 102 0 86 0 63.5S16 25 38 25C58 25 72 37 75 55Z"/>\n  <path transform="translate(654 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H23V36C28 29 36 25 45 25C62 25 72 37 72 56V100H49V60C49 50 45 45 37 45C28 45 23 51 23 61V100H0Z"/>\n  <path transform="translate(735 49)" fill="currentColor" fill-rule="evenodd" d="M53 -2C83 -2 106 20 106 50C106 64 101 75 93 84L112 104H81L74 98C68 101 61 102 53 102C23 102 0 80 0 50S23 -2 53 -2Z M53 20C36 20 24 33 24 50S36 80 53 80Q56 80 59 79L44 63H73L77 67Q82 60 82 50C82 33 70 20 53 20Z"/>\n  <path transform="translate(853 49)" fill="currentColor" fill-rule="evenodd" d="M0 27H23V67C23 77 27 82 35 82C44 82 49 76 49 66V27H72V100H49V91C44 98 36 102 27 102C10 102 0 90 0 71Z"/>\n  <path transform="translate(938 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H23V19H0Z M0 27H23V100H0Z"/>\n  <path transform="translate(974 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H23V100H0Z"/>\n  <path transform="translate(1010 49)" fill="currentColor" fill-rule="evenodd" d="M0 0H23V100H0Z"/>\n</svg>';
const PATHS = {
	search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>',
	plus: '<path d="M8 3v10M3 8h10"/>',
	"chevron-down": '<path d="m4 6 4 4 4-4"/>',
	"caret-down":
		'<path d="M4.5 6.5h7L8 10.5z" fill="currentColor" stroke="none"/>',
	"chevron-right": '<path d="m6 4 4 4-4 4"/>',
	"chevron-up": '<path d="m4 10 4-4 4 4"/>',
	"chevron-left": '<path d="m10 4-4 4 4 4"/>',
	folder: '<path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/>',
	"folder-open":
		'<path d="M2 12.5V4.5h4l1.5 1.5H13v1.5M2 12.5l1.8-5h10.7l-1.8 5z"/>',
	gear: '<circle cx="8" cy="8" r="2"/><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"/>',
	chat: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/>',
	orchestration:
		'<circle cx="8" cy="3.5" r="1.5"/><circle cx="3.5" cy="12" r="1.5"/><circle cx="8" cy="12" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/><path d="M8 5v5.5M8 7.5 3.5 10.5M8 7.5l4.5 3"/>',
	board:
		'<rect x="2" y="2.5" width="3.5" height="11" rx="1"/><rect x="6.25" y="2.5" width="3.5" height="7" rx="1"/><rect x="10.5" y="2.5" width="3.5" height="9" rx="1"/>',
	library: '<path d="M3 2.5v11M6 2.5v11M9 3l3.5 10"/>',
	file: '<path d="M4 2h5l3 3v9H4zM9 2v3h3"/>',
	branch:
		'<circle cx="5" cy="4" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="11" cy="6" r="1.5"/><path d="M5 5.5v5M11 7.5c0 2-2 2.5-6 3"/>',
	"merge-request":
		'<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><path d="M4 5v6M12 11V6.5A2 2 0 0 0 10 4.5H8.5M10 3 8.5 4.5 10 6"/>',
	merged:
		'<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="8.5" r="1.5"/><path d="M4 5v6M5.3 4.8C9 5.2 12 5.6 12 7"/>',
	more: '<circle cx="3.5" cy="8" r=".7"/><circle cx="8" cy="8" r=".7"/><circle cx="12.5" cy="8" r=".7"/>',
	shield: '<path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z"/>',
	"shield-off":
		'<path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4zM2.5 2.5l11 11"/>',
	send: '<path d="M8 13V3M4 7l4-4 4 4"/>',
	stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1"/>',
	split:
		'<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M8 3v10"/>',
	check: '<path d="m3.5 8.5 3 3 6-7"/>',
	"arrow-right": '<path d="M3 8h10M9 4l4 4-4 4"/>',
	close: '<path d="m4 4 8 8M12 4l-8 8"/>',
	terminal: '<path d="m3 5 3 3-3 3M8 11h5"/>',
	edit: '<path d="M3 13l1-3.5L10.5 3 13 5.5 6.5 12z"/>',
	link: '<path d="M7 9a2.5 2.5 0 0 0 3.5 0l2-2A2.5 2.5 0 0 0 9 3.5l-1 1M9 7a2.5 2.5 0 0 0-3.5 0l-2 2A2.5 2.5 0 0 0 7 12.5l1-1"/>',
	upload: '<path d="M3 10.5v2.5h10v-2.5M8 10V3M5 6l3-3 3 3"/>',
	lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
	globe:
		'<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.8 2 1.8 9 0 11M8 2.5c-1.8 2-1.8 9 0 11"/>',
	desktop:
		'<rect x="2" y="3" width="12" height="8" rx="1"/><path d="M6 14h4M8 11v3"/>',
	external: '<path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5"/>',
	copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1"/><path d="M3 10.5V3h7.5"/>',
	trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5"/>',
	refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>',
	play: '<path d="M5 3.5v9l7-4.5z"/>',
	pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
	attach:
		'<path d="M10.5 5 6 9.5a1.5 1.5 0 0 0 2 2l5-5a3 3 0 0 0-4.5-4.5L3.5 7a4.5 4.5 0 0 0 6.5 6.5"/>',
	sparkle:
		'<path d="M8 2.5 9.3 6.7 13.5 8 9.3 9.3 8 13.5 6.7 9.3 2.5 8 6.7 6.7z"/>',
	clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>',
	warning: '<path d="M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1"/>',
	error: '<circle cx="8" cy="8" r="5.5"/><path d="m6 6 4 4M10 6l-4 4"/>',
	info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.5v3.5M8 5.2v.1"/>',
	question:
		'<circle cx="8" cy="8" r="5.5"/><path d="M6.5 6.5a1.5 1.5 0 1 1 2 1.4c-.4.2-.5.5-.5.9v.4M8 11v.1"/>',
	filter: '<path d="M2.5 3.5h11L9.5 8.5v4l-3-1.5V8.5z"/>',
	pin: '<path d="M6 2.5h4M7 2.5v4l-2.5 2.5h7L9 6.5v-4M8 9v4.5"/>',
	agent:
		'<rect x="3.5" y="5" width="9" height="7.5" rx="2"/><path d="M8 2.5V5M6 8.5v.5M10 8.5v.5"/>',
	skill:
		'<path d="M3 13.5V3.5a1 1 0 0 1 1-1h8.5v9H4a1 1 0 0 0-1 1 1 1 0 0 0 1 1h8.5"/>',
	plug: '<path d="M6 2.5v3M10 2.5v3M4.5 5.5h7V8a3.5 3.5 0 0 1-7 0zM8 11.5v2"/>',
	canvas:
		'<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="m2.5 10 3-3 3 3 2-2 3 3"/>',
	chart: '<path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5"/>',
	process:
		'<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="m5 6.5 2 1.5-2 1.5M8.5 10H11"/>',
	memory: '<path d="M4 2.5h8v11l-4-2.5-4 2.5z"/>',
	fork: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="11.5" cy="3.5" r="1.5"/><circle cx="8" cy="12.5" r="1.5"/><path d="M4.5 5c0 3 3.5 3 3.5 6M11.5 5c0 3-3.5 3-3.5 6"/>',
	export: '<path d="M8 2.5v7M5 6.5l3 3 3-3M3 11v2.5h10V11"/>',
	swap: '<path d="M3 5.5h9.5L10 3M13 10.5H3.5L6 13"/>',
	grip: '<circle cx="6" cy="4" r=".7"/><circle cx="10" cy="4" r=".7"/><circle cx="6" cy="8" r=".7"/><circle cx="10" cy="8" r=".7"/><circle cx="6" cy="12" r=".7"/><circle cx="10" cy="12" r=".7"/>',
	archive:
		'<rect x="2.5" y="3" width="11" height="3" rx=".75"/><path d="M3.5 6v6.5h9V6M6.5 8.5h3"/>',
	undo: '<path d="M5.5 4 3 6.5 5.5 9M3 6.5h6.5a3.5 3.5 0 0 1 0 7H7"/>',
	checklist:
		'<path d="m2.5 4.5 1.2 1.2L6 3.5M2.5 10.5l1.2 1.2L6 9.5M8 4.5h5.5M8 10.5h5.5"/>',
	commit: '<circle cx="8" cy="8" r="2.5"/><path d="M2 8h3.5M10.5 8H14"/>',
	circle: '<circle cx="8" cy="8" r="4.5"/>',
	"ci-passed": '<circle cx="8" cy="8" r="6.5"/><path d="M5.2 8.2l2 2 3.6-4"/>',
	"ci-failed":
		'<circle cx="8" cy="8" r="6.5"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8"/>',
	"ci-running":
		'<circle cx="8" cy="8" r="6.5" stroke-opacity=".3"/><path d="M8 1.5a6.5 6.5 0 0 1 6.5 6.5"/>',
	"ci-none": '<circle cx="8" cy="8" r="6.5" stroke-dasharray="2.2 2.2"/>',
	"ci-warning": '<circle cx="8" cy="8" r="6.5"/><path d="M8 4.6v4M8 10.7v.1"/>',
	"ci-skipped":
		'<circle cx="8" cy="8" r="6.5"/><path d="M5.6 8h4.8M8.8 6l1.8 2-1.8 2"/>',
	"ci-canceled": '<circle cx="8" cy="8" r="6.5"/><path d="M3.4 12.6l9.2-9.2"/>',
	"ci-manual": '<circle cx="8" cy="8" r="6.5"/><path d="M6.6 5.4v5.2l4-2.6z"/>',
	compress:
		'<path d="M8 2.5v4M6 4.5l2 2 2-2M8 13.5v-4M6 11.5l2-2 2 2M3 8h10"/>',
	maximize: '<path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/>',
	restore:
		'<path d="M13.5 2.5 9.5 6.5M9.5 3v3.5H13M2.5 13.5l4-4M6.5 13V9.5H3"/>',
};
function logo(name) {
	let g = "";
	if (name === "Slack")
		g =
			'<g transform="translate(12 12)">' +
			["#36c5f0", "#2eb67d", "#ecb22e", "#e01e5a"]
				.map(
					(c, i) =>
						'<g fill="' +
						c +
						'" transform="rotate(' +
						i * 90 +
						')"><rect x="-10.7" y="-5.15" width="10" height="4.45" rx="2.22"/><path d="M-.7-6.2h-2.25a2.25 2.25 0 1 1 2.25-2.25z"/></g>',
				)
				.join("") +
			"</g>";
	else if (name === "GitLab")
		g =
			'<path fill="#e24329" d="M2 10 4.5 2 8 9h8l3.5-7 3.4 11.2L12 22 1.1 13.2Z"/><path fill="#fc6d26" d="M1.7 10 8 9l4 13Zm20.6 0L16 9l-4 13Z"/><path fill="#fca326" d="m1.7 10 10.3 12L1 14.2Zm20.6 0L12 22l11-7.8Z"/>';
	else if (name === "Jira")
		g =
			'<path fill="#528fff" d="M8 2h14v14q-5 0-5-5V7h-4q-5 0-5-5"/><path fill="#347ff2" d="M4 6h12v12q-5 0-5-5v-2H9Q4 11 4 6"/><path fill="#1868db" d="M1 11h10v11q-5 0-5-5v-1q-5 0-5-5"/>';
	else if (name === "Databricks")
		g =
			'<path fill="none" stroke="#ff5635" stroke-width="2" d="m2 7 10-5 10 5-10 5L2 7Zm0 4 10 5 10-5M2 15l10 5 10-5"/>';
	else if (name === "Sourcegraph")
		g =
			'<path stroke="#f5674c" d="m4 4 16 16" stroke-width="3.8" stroke-linecap="round"/><path stroke="#8a77fe" d="m2 14 20-5" stroke-width="3.8" stroke-linecap="round"/><path stroke="#36b8cb" d="m14 2-4 20" stroke-width="3.8" stroke-linecap="round"/>';
	else if (name === "Argus")
		g =
			'<path d="M2 12Q12-3 22 12Q12 27 2 12Z" fill="none" stroke="#9d87ef" stroke-width="2.3"/><circle cx="12" cy="12" r="4" fill="#9d87ef"/>';
	else return icon(name);
	return (
		'<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">' + g + "</svg>"
	);
}
function campus(
	level = 3,
	mood = "alert",
	earned = false,
	miniature = "",
	stories = 0,
) {
	const floors = stories || [1, 2, 3, 4, 6][level - 1],
		rise = 20 * (floors - 3),
		zoom = level === 1 ? 0.76 : level === 2 ? 0.88 : 1;
	const p = (a, b, z = 0) =>
		[302 + (a - b) * 1.28, 147 + (a + b) * 0.515 - z]
			.map((v) => +v.toFixed(2))
			.join(",");
	const ink = "#292c2e",
		dark = "#131619",
		ash = "#53565a",
		ice = "#faf6ec",
		stone = "#c4c1b9",
		brick = "#f44b21",
		lit = "#ff8150";
	let a =
		'<svg class="heroArt" viewBox="' +
		(miniature
			? "107 -26 390 275"
			: level === 5
				? "25 -80 628 375"
				: "39 -69 526 351") +
		'" preserveAspectRatio="xMidYMid meet" aria-label="Isometric HitchQuill headquarters with a rooftop beacon" role="img"><defs><radialGradient id="hq-live-glow"><stop stop-color="#ff5724" stop-opacity=".65"/><stop offset="1" stop-color="#ff5724" stop-opacity="0"/></radialGradient></defs>';
	const poly = (pts, col, stroke = "none", sw = 0.65) => {
		a +=
			'<polygon points="' +
			pts.map((t) => p(...t)).join(" ") +
			'" fill="' +
			col +
			'" stroke="' +
			stroke +
			'" stroke-width="' +
			sw +
			'" stroke-linejoin="round"/>';
	};
	const line = (pts, col, w = 1, d = "") => {
		a +=
			'<polyline fill="none" points="' +
			pts.map((t) => p(...t)).join(" ") +
			'" stroke="' +
			col +
			'" stroke-width="' +
			w +
			'" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="' +
			d +
			'"/>';
	};
	const circ = (x, y, z, r, col) => {
		const [cx, cy] = p(x, y, z).split(",");
		a +=
			'<circle cx="' +
			cx +
			'" cy="' +
			cy +
			'" r="' +
			r +
			'" fill="' +
			col +
			'"/>';
	};
	const top = (x, y, w, h, z, c, stroke) =>
		poly(
			[
				[x, y, z],
				[x + w, y, z],
				[x + w, y + h, z],
				[x, y + h, z],
			],
			c,
			stroke,
		);
	function box(x, y, w, h, z, l, pal = [ice, stone, "#777979"], stroke = ink) {
		const X = x + w,
			Y = y + h,
			Z = z + l;
		poly(
			[
				[x, Y, Z],
				[X, Y, Z],
				[X, Y, z],
				[x, Y, z],
			],
			pal[1],
			stroke,
		);
		poly(
			[
				[X, y, Z],
				[X, Y, Z],
				[X, Y, z],
				[X, y, z],
			],
			pal[2],
			stroke,
		);
		top(x, y, w, h, Z, pal[0], stroke);
	}
	const metal = [ash, ink, dark],
		cream = [ice, "#dedbd2", "#999993"],
		flame = [lit, brick, "#a93316"];
	if (!miniature) {
		a += '<g opacity=".2">';
		for (let i = -330; i <= 330; i += 24) {
			line(
				[
					[i, -350],
					[i, 350],
				],
				"currentColor",
				0.6,
			);
			line(
				[
					[-350, i],
					[350, i],
				],
				"currentColor",
				0.6,
			);
		}
		a += '</g><g opacity=".5">';
		for (let x = -240; x <= 240; x += 48)
			for (let y = -192; y <= 192; y += 48) {
				line(
					[
						[x - 2, y],
						[x + 2, y],
					],
					"currentColor",
					0.85,
				);
				line(
					[
						[x, y - 2],
						[x, y + 2],
					],
					"currentColor",
					0.85,
				);
			}
		a += "</g>";
		for (const [x, y, dx, dy] of [
			[-74, 9, -99, 0],
			[69, -29, 64, 0],
			[-25, -66, 0, -85],
			[43, 62, 0, 74],
			[-46, 55, 0, 44],
		]) {
			const side = dx ? 0 : 31,
				up = dx ? 30 : 0;
			line(
				[
					[x, y],
					[x + dx, y + dy],
					[x + dx + side, y + dy + up],
					[x + dx * 1.9 + side, y + dy * 1.9 + up],
				],
				"var(--line)",
				3,
			);
			line(
				[
					[x, y],
					[x + dx, y + dy],
					[x + dx + side, y + dy + up],
					[x + dx * 1.9 + side, y + dy * 1.9 + up],
				],
				"var(--faint)",
				0.75,
				"12 5 2 5",
			);
			a +=
				'<path class="packet" fill="none" stroke="var(--lamp)" stroke-linecap="round" stroke-width="1.9" stroke-dasharray="10 190" pathLength="200" d="M' +
				p(x, y) +
				" L" +
				p(x + dx, y + dy) +
				" L" +
				p(x + dx + side, y + dy + up) +
				" L" +
				p(x + dx * 1.9 + side, y + dy * 1.9 + up) +
				'"/>';
			circ(x + dx, y + dy, 0, 4, "var(--paper)");
			circ(x + dx, y + dy, 0, 2.4, "var(--lamp)");
		}
		for (const [x, y, w, h, t] of [
			[-125, 5, 25, 24, 9],
			[-117, 11, 12, 10, 14],
			[60, -107, 28, 22, 13],
			[73, -104, 9, 12, 17],
			[115, -6, 26, 17, 8],
			[-86, -107, 16, 9, 7],
			[-135, -32, 11, 13, 9],
		]) {
			a += '<g opacity=".65">';
			box(
				x,
				y,
				w,
				h,
				0,
				t,
				["var(--hi)", "var(--panel)", "var(--lift)"],
				"var(--faint)",
			);
			for (let j = 3; j < w - 1; j += 5)
				line(
					[
						[x + j, y + h, 2],
						[x + j, y + h, t - 2],
					],
					"var(--faint)",
					0.7,
				);
			a += "</g>";
		}
		if (level >= 4) {
			for (const dir of level === 5 ? [-1, 1] : [-1]) {
				const l = dir < 0 ? -132 : 118,
					b = dir < 0 ? -37 : -78;
				box(l, b, 61, 59, 0, 5, metal);
				box(l + 1, b + 1, 59, 57, 5, 1, cream);
				box(l + 7, b + 7, 45, 42, 6, 32, metal);
				for (let j = 0; j < 2; j++) {
					for (let x = 0; x < 7; x++)
						box(l + 10 + x * 5.6, b + 49, 4, 1, 9 + j * 15, 10, [
							ice,
							x % 3 === 0 ? lit : "#445059",
							ink,
						]);
					for (let y = 0; y < 6; y++)
						box(l + 52, b + 9 + y * 6.6, 1, 4.8, 9 + j * 15, 10, [
							ice,
							ink,
							y % 2 === 0 ? "#53656d" : "#9c593a",
						]);
					box(l + 5, b + 5, 50, 46, 20 + 15 * j, 3, cream);
				}
				box(l + 6, b + 6, 48, 44, 38, 2, cream);
				box(l + 9, b + 9, 42, 38, 40, 1, metal);
				for (let j = 0; j < 3; j++)
					box(l + 13 + j * 11, b + 14, 9, 25, 41, 1.8, ["#53687a", ink, ash]);
				if (dir === 1) {
					const [cx, cy] = p(l + 30, b + 26, 43).split(",");
					a +=
						'<g transform="translate(' +
						cx +
						" " +
						cy +
						')"><path d="M-6 0L0-19 6 0Z" fill="#b2b2ad" stroke="#383839"/><g transform="translate(0 -17) rotate(-23)"><path d="M-21 0Q0 29 21 0Z" fill="#e2e2d7" stroke="#383839"/><ellipse rx="21" ry="6" fill="#abb0ae" stroke="#383839"/><path d="M-6 1L0-15 6 1" fill="none" stroke="#faf9f0" stroke-width="1.4"/><circle cy="-15" r="2.6" fill="#ff5730"/></g></g>';
				}
			}
		}
	}
	a +=
		'<g class="district" transform="translate(302 148) scale(' +
		zoom +
		') translate(-302 -148)">';
	box(-77, -55, 151, 115, 0, 4, metal);
	box(-75, -54, 147, 112, 4, 2, ["#737575", "#a4a19a", "#5f6363"]);
	top(-72, -51, 141, 106, 6.1, "#505456", ink);
	for (let x = -69; x < 69; x += 11)
		line(
			[
				[x, -50, 6.2],
				[x, 55, 6.2],
			],
			"#6d6e6a",
			0.55,
		);
	for (let y = -50; y < 55; y += 11)
		line(
			[
				[-72, y, 6.2],
				[69, y, 6.2],
			],
			"#6d6e6a",
			0.55,
		);
	function tree(x, y, h) {
		box(x - 3, y - 3, 6, 6, 6, 1, metal);
		line(
			[
				[x, y, 7],
				[x, y, h + 6],
			],
			ink,
			2,
		);
		for (const z of [0, 5, 10]) {
			const w = (h - z) * 0.31,
				t = 8 + z;
			poly(
				[
					[x - w, y, t],
					[x, y + w, t - 2],
					[x, y, t + h * 0.64],
				],
				"#9a9e92",
				ink,
			);
			poly(
				[
					[x + w, y, t],
					[x, y + w, t - 2],
					[x, y, t + h * 0.64],
				],
				"#363c38",
				ink,
			);
		}
	}
	for (const [x, y, h] of [
		[-66, 10, 21],
		[-64, 25, 15],
		[62, -42, 20],
		[63, -30, 16],
		[-61, -21, 22],
	])
		tree(x, y, h);
	box(-52, -34, 103, 70, 6, 4, cream);
	box(-48, -31, 96, 64, 10, 65 + rise, metal);
	function pane(x, y, z, v, k, f) {
		const pts = v
			? [
					[x, y, z],
					[x, y + 4.8, z],
					[x, y + 4.8, z + 13],
					[x, y, z + 13],
				]
			: [
					[x, y, z],
					[x + 4.8, y, z],
					[x + 4.8, y, z + 13],
					[x, y, z + 13],
				];
		a +=
			'<polygon class="pane" style="animation-delay:-' +
			((k * 1.17 + f * 2.13) % 5) +
			's" data-floor="' +
			f +
			'" data-k="' +
			k +
			'" points="' +
			pts.map((t) => p(...t)).join(" ") +
			'" fill="#24282d"/>';
	}
	for (let floor = 0; floor < floors; floor++) {
		const z = 12 + floor * 20;
		for (let x = -46; x < 46; x += 6) {
			pane(x, 33, z, false, (x + 46) / 6, floor);
			line(
				[
					[x, 33, z],
					[x, 33, z + 13],
				],
				"#83827b",
				0.85,
			);
			line(
				[
					[x, 33, z + 11],
					[x + 4.5, 33, z + 11],
				],
				"#5e6261",
				0.65,
			);
		}
		for (let y = -30; y < 31; y += 6) {
			const glow = (y + floor * 6) % 24 === 0;
			pane(48, y, z, true, 26 - (y + 30) / 6, floor);
			line(
				[
					[48, y, z],
					[48, y, z + 13],
				],
				"#888982",
				0.8,
			);
			line(
				[
					[48, y, z + 10],
					[48, y + 4, z + 10],
				],
				"#707170",
				0.75,
			);
		}
		box(-51, -34, 102, 70, z + 14, 4, cream);
	}
	for (let y = -30; y < 34; y += 12)
		box(50, y, 2, 1.4, 10, 60 + rise, ["#d4d1c8", "#c9c4ba", "#686966"]);
	if (level === 1) {
		box(-49, 34, 39, 3, 7, 23, cream);
		a +=
			'<g transform="matrix(.112 .045 0 .112 ' +
			p(-44, 37, 29).replace(",", " ") +
			')" color="#141518">' +
			face(mood) +
			"</g>";
	} else {
		box(-49, 34, 39, 3, 28 + rise, 41, cream);
		a +=
			'<g transform="matrix(.139 .05592 0 .139 ' +
			p(-46, 37, 63 + rise).replace(",", " ") +
			')" class="wallmark" color="#17191b">' +
			face(mood) +
			"</g>";
	}
	box(-7, 34, 3, 3, 10, 59 + rise, flame);
	a += '<g transform="translate(0 ' + -rise + ')">';
	box(-51, -35, 103, 72, 70, 5, cream);
	box(-48, -32, 97, 66, 75, 1, ["#a4a29c", "#6e706e", "#95978e"]);
	top(-45, -29, 91, 60, 76.2, "#757877", ink);
	for (let i = -38; i < 44; i += 10)
		line(
			[
				[i, -29, 76.3],
				[i, 31, 76.3],
			],
			"#898989",
			0.65,
		);
	box(-20, -21, 48, 31, 76.5, 9, metal);
	box(-21, -22, 50, 33, 85.5, 2, cream);
	for (let j = 0; j < 3; j++) {
		box(-16 + j * 14, -16, 11, 19, 88, 2, metal);
		for (let k = 0; k < 5; k++)
			line(
				[
					[-15 + j * 14, -14 + k * 3.4, 90],
					[-6 + j * 14, -14 + k * 3.4, 90],
				],
				"#a6a59c",
				0.7,
			);
	}
	for (let i = 0; i < 2; i++) {
		box(31, 1 + i * 13, 11, 10, 76, 5, cream);
		circ(36.5, 6 + i * 13, 81.5, 3.6, ink);
		circ(36.5, 6 + i * 13, 81.5, 1.35, ash);
		a +=
			'<g transform="translate(' +
			p(36.5, 6 + i * 13, 81.5) +
			') scale(1 .56)"><path class="fan" d="M-3 0h6M0-3v6" stroke="#aeafa9" stroke-width="1"/></g>';
	}
	if (level >= 3) {
		for (let j = 0; j < 5; j++) {
			const x = -38 + 10 * j,
				y = 21;
			box(x, y, 9, 7, 76.8, 4, ["#79926e", "#65785b", "#415942"]);
			for (let k = 0; k < 3; k++)
				circ(
					x + 2 + k * 2,
					y + 4,
					81 + Math.sin(j + k),
					2.8,
					["#99ae76", "#6f905d", "#b0c585"][k],
				);
		}
	}
	if (level > 1) {
		box(-37, -18, 8, 8, 76, 5, metal);
		line(
			[
				[-33, -14, 81],
				[-33, -14, 115],
			],
			"#8d8e8c",
			2.1,
		);
		line(
			[
				[-33, -14, 82],
				[-33, -14, 113],
			],
			ice,
			0.8,
		);
		line(
			[
				[-38, -14, 99],
				[-28, -14, 99],
			],
			stone,
			1.4,
		);

		a +=
			'<g transform="translate(277.68 7.8)"><circle r="17" fill="url(#hq-live-glow)"/><circle class="pulse" r="6" fill="none" stroke="var(--lamp)"/><circle r="3" fill="var(--lamp)"/><circle r="1" fill="white"/></g>';
	}
	a +=
		'<g class="hq-alert-beacon" transform="translate(' +
		p(-32, -13, 113) +
		')"><circle class="hq-alert-ring" r="7" fill="none" stroke="#ff7147" stroke-width="1.4"/><circle r="4" fill="#ff5633"/><circle r="1.6" fill="#ffe7db"/></g>';

	line(
		[
			[33, -22, 76],
			[33, -22, 112],
		],
		"#b5b4ab",
		1.7,
	);

	a +=
		'<g transform="translate(372.4 41.7)"><path fill="' +
		(earned || level === 5 ? "#ffc653" : "#ff5027") +
		'" d="M0 0Q7 5 14 4T24 6V19Q18 16 12 17T0 13Z"><animate attributeName="d" dur="2.7s" repeatCount="indefinite" values="M0 0Q7 5 14 4T24 6V19Q18 16 12 17T0 13Z;M0 0Q7 1 14 5T24 9V22Q18 21 12 18T0 13Z;M0 0Q7 5 14 4T24 6V19Q18 16 12 17T0 13Z"/></path></g></g>';
	box(3, 33, 23, 2, 10, 16, flame);
	box(6, 35, 17, 1, 10, 14, metal);
	line(
		[
			[14.5, 36, 10],
			[14.5, 36, 24],
		],
		"#ffc6a5",
		1.3,
	);
	box(-1, 33, 31, 11, 25, 2.5, flame);
	for (let i = 0; i < 4; i++) box(1, 36 + i * 3, 27, 3.5, 6, 4 - i, cream);
	for (const [x, y, h] of [
		[-52, 46, 20],
		[-41, 48, 15],
		[57, 42, 18],
		[62, 28, 22],
	])
		tree(x, y, h);
	for (const x of [-8, 37]) {
		line(
			[
				[x, 49, 6],
				[x, 49, 19],
			],
			ink,
			1.8,
		);
		circ(x, 49, 20, 2, lit);
	}
	for (let j = 0; j < 6; j++) top(3 + j * 4, 59, 2, 13, 0.2, "var(--faint)");
	a += "</g>";
	return (a + "</svg>").replaceAll(
		"hq-live-glow",
		miniature ? "hq-live-glow-" + miniature : "hq-live-glow",
	);
}

const extra = {
	home: "M2 7l6-5 6 5v7H9v-4H7v4H2Z",
	inbox: "M1.5 9l2-6h9l2 6v4h-13ZM2 9h4l1 2h2l1-2h4",
	bell: "M3 11h10l-1-3V6a4 4 0 0 0-8 0v2ZM7 14h2M8 1v1",
	cloud: "M4 12a3 3 0 1 1 .5-6A4 4 0 0 1 12 7a2.5 2.5 0 1 1 0 5Z",
	grid: "M2 2h5v5H2ZM9 2h5v5H9ZM2 9h5v5H2ZM9 9h5v5H9Z",
	arrow: "M2 8h12M9 3l5 5-5 5",
	users:
		"M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M1 14a5 5 0 0 1 10 0M11 3q4 2 0 4M12 10q3 1 3 4",
	pulse: "M1 8h3l2-6 4 12 2-6h3",
	layers: "M1 5l7-4 7 4-7 4ZM1 8l7 4 7-4M1 11l7 4 7-4",
	door: "M3 14V2h10v12M2 14h12M6 3v11M10 8h.3",
	menu: "M2 4h12M2 8h12M2 12h12",
	sun: "M11 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 1v1M8 14v1M1 8h1M14 8h1M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1",
	moon: "M13 10A6 6 0 0 1 6 2a6 6 0 1 0 7 8Z",
	flag: "M3 14V2q2-2 5 0t5 0v7q-2 2-5 0T3 9",
	sliders: "M1 5h3M7 5h8M1 11h8M12 11h3M4 3h3v4H4ZM9 9h3v4H9Z",
	tower: "M2 14h12M4 14V3l8-2v13M7 5h2M7 8h2M7 11h2",
	globe:
		"M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1M1 8h14M8 1c2 2 3 4.5 3 7s-1 5-3 7M8 1C6 3 5 5.5 5 8s1 5 3 7",
	move: "M8 1v14M1 8h14M8 1 6 3m2-2 2 2M8 15l-2-2m2 2 2-2M1 8l2-2M1 8l2 2m12-2-2-2m2 2-2 2",
};
function icon(n) {
	return (
		'<svg viewBox="0 0 16 16" class="ico" aria-hidden="true">' +
		(extra[n] ? '<path d="' + extra[n] + '"/>' : PATHS[n] || PATHS.circle) +
		"</svg>"
	);
}

export { avatar, campus, icon, wordmark };
