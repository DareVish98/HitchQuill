const palette = [
	"#ff8256",
	"#82b9ff",
	"#b39afa",
	"#74d6ad",
	"#efb361",
	"#80cfcf",
];
const rooms = [
	"Writing",
	"Engineering",
	"Orchestration",
	"Research",
	"Operations",
	"Studio",
];
function interior(
	active = -1,
	done = [],
	stopped = [],
	lv = 3,
	earned = false,
	guests = [],
	motion = "day",
	live = false,
	assignments = [],
	names = rooms,
	upper = ["Operations", "Archive", "Command centre"],
) {
	// Room names are the person's folder names: text, never markup.
	const safe = (text) =>
		String(text ?? "")
			.slice(0, 26)
			.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	const floors = [1, 2, 3, 4, 6][lv - 1],
		dy = 125 * (3 - floors);
	const rect = (x, y, w, h, c, r = 0, extra = "") =>
		'<rect x="' +
		x +
		'" y="' +
		y +
		'" width="' +
		w +
		'" height="' +
		h +
		'" rx="' +
		r +
		'" fill="' +
		c +
		'" ' +
		extra +
		"/>";
	const path = (d, c, stroke = "none", w = 1) =>
		'<path d="' +
		d +
		'" fill="' +
		c +
		'" stroke="' +
		stroke +
		'" stroke-width="' +
		w +
		'" stroke-linejoin="round" stroke-linecap="round"/>';
	const line = (d, c, w = 1) => path(d, "none", c, w);
	const dot = (x, y, r, c) =>
		'<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + c + '"/>';
	const group = (x, y, s, b) =>
		'<g transform="translate(' +
		x +
		" " +
		y +
		") scale(" +
		s +
		')">' +
		b +
		"</g>";
	const ink = "#181d24",
		cream = "#f3eadb",
		gray = "#78818a",
		steel = "#454b55";
	const plank = (x, y, w, h, d, c, side, top) =>
		group(
			x,
			y,
			1,
			rect(0, 0, w, h, c) +
				path(
					"M0 0l" +
						d +
						" " +
						-d * 0.46 +
						"h" +
						w +
						"l-" +
						d +
						" " +
						d * 0.46 +
						"Z",
					top,
				) +
				path(
					"M" +
						w +
						" 0l" +
						d +
						" " +
						-d * 0.46 +
						"v" +
						h +
						"l-" +
						d +
						" " +
						d * 0.46 +
						"Z",
					side,
				),
		);
	const plant = (x, y, s) =>
		group(
			x,
			y,
			s,
			line("M0 0v-24M0-8l-9-7M0-13l9-8", "#567157", 1.6) +
				path("M0-11Q-13-12-12-22Q-2-22 0-11", "#6c9f73") +
				path("M0-18Q-6-27 0-32Q7-26 0-18", "#87bc8b") +
				path("M0-7Q13-9 13-20Q2-18 0-7", "#528356") +
				path("M-8-9H8L6 1H-6Z", "#c58a64") +
				rect(-9, -11, 18, 4, "#ffcca2", 1),
		);
	const box = (x, y, s, accent) =>
		group(
			x,
			y,
			s,
			plank(0, 0, 32, 22, 5, steel, ink, gray) +
				rect(2, 3, 28, 15, ink, 1) +
				line("M5 8h10M5 11h16M5 14h6", accent, 1.5) +
				dot(27, 20, 1, "#99f4bc"),
		);
	function bot(x, y, i, c, still) {
		let b =
			rect(-10, -4, 8, 6, ink, 2) +
			rect(3, -4, 8, 6, ink, 2) +
			rect(-10, -17, 20, 14, cream, 4) +
			rect(-7, -14, 14, 10, c, 2) +
			rect(-2, -11, 4, 4, ink, 1);
		b +=
			'<g class="' +
			(still ? "" : "bob") +
			'" style="animation-delay:-' +
			i * 0.57 +
			's">' +
			line("M0-32v-8", gray, 2) +
			dot(0, -40, 2.6, c) +
			rect(-16, -34, 32, 21, "#d6d3ca", 7) +
			rect(-16, -35, 32, 19, cream, 6) +
			rect(-13, -32, 26, 14, "#182228", 5) +
			rect(-18, -30, 4, 10, c, 2) +
			rect(14, -30, 4, 10, c, 2);
		if (still) b += line("M-8-24q3 3 6 0M2-24q3 3 6 0", c, 1.8);
		else
			b +=
				'<g class="eyes" style="animation-delay:-' +
				i * 0.34 +
				's">' +
				rect(-7, -28, 3.5, 6, c, 1.7) +
				rect(3, -28, 3.5, 6, c, 1.7) +
				"</g>";
		b +=
			'</g><g class="' +
			(still ? "" : "type") +
			'">' +
			line("M-10-10l-4 6 7 1M10-10l4 6-7 1", cream, 4) +
			"</g>";
		return group(x, y, 1, b);
	}
	let html =
		'<svg class="insideArt" viewBox="0 ' +
		(dy > 0 ? dy / 2 : dy) +
		" " +
		(motion && lv >= 2 ? 780 : 626) +
		" " +
		(436 - Math.min(0, dy)) +
		'" role="group" aria-label="Cutaway of headquarters" ><defs><pattern id="tiles" patternUnits="userSpaceOnUse" width="20" height="9"><path d="M0 0H20M0 0L-18 9M20 0L2 9" fill="none" stroke="#999c9e" stroke-width=".4" opacity=".4"/></pattern></defs>';
	html +=
		path("M24 411H557L615 383L614 393L561 423H24Z", "#33373e") +
		path("M24 409H556L613 383H82Z", "#bab8ae");
	for (let f = 0; f < floors; f++) {
		const y = 305 - f * 125;
		let shell =
			rect(23, -7, 534, 112, "#282e35") +
			path("M556-7l45-22v111l-45 23Z", "#4a4d50");
		if (f >= 3) {
			const c = ["#84efb4", "#fcbd79", "#9dc3ff"][f - 3],
				title = safe(upper[f - 3]);
			let extra =
				rect(26, -5, 532, 108, "#1b232b") +
				path("M26 103L61 80H558V103Z", "#4b5259") +
				'<g class="upper" role="button" tabindex="0" data-upper="' +
				(f - 3) +
				'" aria-label="' +
				title +
				'">' +
				rect(40, 7, 150, 24, "#11161b", 4) +
				'<text x="52" y="23" font-size="14" font-weight="600" fill="' +
				c +
				'">' +
				title +
				" ↗</text></g>" +
				plant(74, 91, 1.4);
			if (f === 3)
				for (let k = 0; k < 7; k++) {
					let rack = plank(0, 0, 38, 69, 9, steel, ink, gray);
					for (let a = 0; a < 7; a++)
						rack +=
							rect(3, 3 + 9 * a, 32, 7, ink, 1) +
							rect(6, 5 + 9 * a, 19, 2, "#657381") +
							rect(
								29,
								5 + 9 * a,
								3,
								3,
								(k + a) % 3 ? c : "#fdb968",
								1,
								'class="typing" style="animation-delay:-' + a * k * 0.13 + 's"',
							);
					extra += group(188 + 48 * k, 13, 1, rack);
				}
			if (f === 4)
				for (let k = 0; k < 4; k++) {
					let shelf = plank(0, 0, 76, 70, 7, "#936855", "#533635", "#f1c59e");
					for (let a = 0; a < 3; a++) {
						shelf += rect(4, 3 + a * 22, 68, 19, "#322d2a");
						for (let z = 0; z < 11; z++)
							shelf += rect(
								6 + 6 * z,
								7 + a * 22 + ((a + z) % 4),
								5,
								15 - ((a + z) % 4),
								[c, "#96b8c7", "#82bb91", "#ff8256", "#e6dbcc"][
									(k + a + z) % 5
								],
							);
					}
					extra += group(194 + 80 * k, 12, 1, shelf);
				}
			if (f === 5) {
				extra +=
					rect(182, 5, 293, 64, "#374957", 4) +
					rect(186, 9, 285, 56, "#101e2b", 2);
				for (let a = 0; a < 29; a++) {
					const h = 10 + ((a * 37) % 37) + Math.sin(a) * 8;
					extra += rect(192 + a * 9.5, 60 - h, 6, h, a % 3 ? c : "#62ccba", 1);
				}
				extra += plant(515, 88, 1.4);
			}
			extra +=
				bot(139, 91, f, c, false) +
				rect(
					24,
					-5,
					532,
					108,
					"transparent",
					0,
					'class="rim" stroke="transparent" stroke-width="2"',
				);
			// The whole floor opens what its sign says, not only the sign.
			shell +=
				'<g role="button" tabindex="0" class="office upper" data-upper="' +
				(f - 3) +
				'" aria-label="' +
				title +
				'" data-agent="' +
				(f + 3) +
				'" style="--rc:' +
				c +
				'">' +
				extra +
				"</g>";
		} else
			for (let j = 0; j < 2; j++) {
				const i = f * 2 + j,
					c = palette[i],
					sel = active === i,
					wait = i < 3 && !done[i],
					still = live
						? !assignments[i]?.startsWith("active")
						: stopped[i] || done[i];
				let b =
					rect(0, -3, 263, 109, sel ? "#50535a" : "#34373d") +
					rect(0, -3, 263, 109, c, 0, 'opacity="' + (sel ? 0.23 : 0.06) + '"') +
					path("M0-3L34-20H263V84L223 104H0Z", "#171d27") +
					rect(34, -6, 229, 90, "#303842") +
					rect(34, -6, 229, 90, c, 0, 'opacity=".09"');
				b +=
					path("M0-3L34-19V83L0 103Z", "#444c54") +
					path("M0 104L34 82H263L225 104Z", "#626269") +
					path("M0 104L34 82H263L225 104Z", "url(#tiles)");
				b +=
					rect(40, 1, 215, 2, "#11191f") +
					rect(99, 2, 88, 3, "#fff4ca", 1) +
					path("M99 5H187L211 78H77Z", "#fff8d60a");
				b +=
					rect(43, 12, 119, 19, "#171c22", 3) +
					rect(49, 17, 3, 9, c, 1) +
					'<text x="58" y="25.5" font-size="11.5" font-weight="600" fill="#f7f4ea">' +
					safe(names[i] ?? "") +
					"</text>";
				if (i === 1 || i === 4) {
					b += plank(210, 14, 40, 71, 6, "#1d242a", "#111619", "#86898b");
					for (let k = 0; k < 6; k++)
						b +=
							rect(213, 18 + k * 10, 34, 8, steel, 1) +
							dot(217, 22 + k * 10, 1.4, k % 3 ? c : "#f5c960") +
							line("M224 " + (22 + k * 10) + "h18", ink, 2);
				} else if (i === 2 || i === 5) {
					b +=
						rect(153, 13, 93, 47, "#d8d7ca", 2) +
						rect(156, 16, 87, 41, "#efeadb", 1);
					for (let k = 0; k < 6; k++)
						b +=
							rect(
								162 + (k % 3) * 25,
								22 + Math.floor(k / 3) * 16,
								19,
								12,
								[c, "#ffb568", "#90c49d"][k % 3],
								1,
							) +
							rect(
								165 + (k % 3) * 25,
								25 + Math.floor(k / 3) * 16,
								10,
								1.5,
								"#30353c77",
							);
					b += plant(227, 87, 1.02);
				} else {
					b +=
						rect(151, 11, 95, 44, "#919798", 2) +
						rect(154, 14, 89, 38, "#16232f", 1);
					for (let k = 0; k < 9; k++)
						b += rect(
							157 + k * 9,
							49 - [8, 12, 6, 17, 11, 21, 15, 26, 21][k],
							5,
							[8, 12, 6, 17, 11, 21, 15, 26, 21][k],
							c,
							1,
						);
					b +=
						line("M157 33l15-5 12 2 19-8 11 1 23-5", "#fff8de", 1.2) +
						plant(233, 89, 1.15);
				}
				if (i % 2 === 0)
					b +=
						plank(25, 63, 49, 25, 6, "#966849", "#614532", "#d6b896") +
						rect(29, 67, 41, 17, ink) +
						Array.from({ length: 8 }, (_, j) =>
							rect(
								30 + j * 5,
								70 + (j % 3) * 2,
								3.5,
								14 - (j % 3) * 2,
								[c, "#efdaab", "#8291ad"][j % 3],
							),
						).join("") +
						plant(48, 60, 0.78);
				else b += plant(39, 90, 1.4) + box(56, 57, 0.9, c);
				b +=
					rect(90, 58, 34, 34, "#14191e", 7) + rect(93, 59, 28, 30, steel, 6);
				if (
					(!live || assignments[i]) &&
					(!motion || lv < 2 || ![1, 2, 3].includes(i))
				)
					b += bot(107, 81, i, c, still);
				b +=
					plank(78, 83, 117, 6, 14, "#c9b197", "#86654a", "#f0dec3") +
					rect(82, 89, 5, 15, ink) +
					rect(185, 89, 5, 15, ink) +
					rect(95, 81, 29, 2, "#535961", 1);
				b += rect(155, 66, 4, 13, "#b8bcc0") + rect(147, 78, 20, 2, steel);
				b +=
					plank(131, 43, 53, 31, 3, "#10161c", "#8c949d", "#bac3c3") +
					rect(134, 46, 47, 25, "#19232d");
				if (i === 3 || i === 4)
					b += line("M137 62l6-2 6-8 6 10 7-6 6 5 9-9", c, 1.8);
				else
					for (let k = 0; k < 5; k++)
						b += rect(
							138 + (k % 2) * 5,
							49 + k * 4,
							[25, 32, 19, 27, 15][k],
							2,
							k % 2 ? c : "#c9d0d5",
							1,
							'class="' +
								(still ? "" : "typing") +
								'" style="animation-delay:-' +
								(i + k) * 0.7 +
								's"',
						);
				b += rect(191, 68, 9, 10, c, 2) + line("M200 70q8 3 0 6", c, 1.5);
				if (guests.includes(rooms[i]))
					b += group(209, 100, 0.82, bot(0, 0, i, "#fed569", false));
				if ((wait && !live) || (live && assignments[i]?.includes("alert")))
					b +=
						'<g class="room-alert">' +
						dot(25, 32, 9, "#ff572c") +
						line("M25 28v4M25 36v.1", "#141517", 2) +
						"</g>";
				if (done[i])
					b += dot(25, 32, 9, "#85e1af") + line("M21 32l3 3 5-6", ink, 1.8);
				b += rect(
					0,
					-3,
					262,
					108,
					"transparent",
					0,
					'class="rim" stroke="' +
						(sel ? c : "transparent") +
						'" stroke-width="2.5"',
				);
				shell +=
					'<g role="button" aria-label="' +
					safe(names[i] ?? "") +
					' room" tabindex="0" class="office" data-agent="' +
					i +
					'" transform="translate(' +
					(26 + j * 265) +
					' 0)" style="--rc:' +
					c +
					'">' +
					b +
					"</g>";
			}
		shell +=
			plank(21, 104, 537, 7, 39, "#c9c8bf", "#898b8b", "#e9e8df") +
			rect(21, -6, 6, 111, cream) +
			(f < 3 ? rect(287, -6, 7, 111, cream) : "") +
			rect(552, -6, 6, 111, cream);
		if (f < floors - 1)
			shell +=
				rect(22, -16, 535, 13, "#53585b") +
				rect(22, -16, 535, 2, "#191d22") +
				rect(24, -10, 531, 2, "#a3a39c");
		html += group(0, y, 1, shell);
	}
	html +=
		'<g transform="translate(0 ' +
		dy +
		')">' +
		plank(20, 42, 539, 9, 43, "#e6e3db", "#979a99", "#faf6ed") +
		plank(85, 25, 77, 10, 16, steel, ink, gray) +
		plank(352, 27, 83, 8, 13, steel, ink, gray);
	for (let k = 0; k < 6; k++) html += rect(89 + k * 12, 28, 8, 4, ink, 1);
	html +=
		line("M522 30V5", "#aaacab", 2) +
		dot(522, 5, 3, "#ff5932") +
		path("M523 6l22 4v12l-22-4Z", earned || lv === 5 ? "#ffc653" : "#ff562c");
	if (lv >= 3)
		for (let i = 0; i < 4; i++)
			html += plant(222 + i * 25, 36, 0.6 + (i % 2) * 0.22);
	if (lv === 5)
		html +=
			line("M473 35V18M461 35H484", gray, 4) +
			path("M452 4Q456 34 490 28Z", cream) +
			line("M471 17l9-12", gray, 2) +
			dot(480, 5, 2.5, "#ef5627");
	return html + "</g>" + (motion && lv >= 2 ? dayAtHQ() : "") + "</svg>";

	function dayAtHQ() {
		const motionActive = (scene) => motion === "day" || motion === scene;
		const handoff = motionActive("handoff"),
			coffee = motionActive("coffee");
		const routes = [
			{
				agent: 1,
				active: handoff,
				times: [0, 0.04, 0.12, 0.2, 0.31, 0.48, 0.58, 0.66, 0.75, 0.8, 1],
				points: [
					[398, 386],
					[423, 404],
					[594, 404],
					[594, 279],
					[470, 279],
					[470, 279],
					[594, 279],
					[594, 404],
					[423, 404],
					[398, 386],
					[398, 386],
				],
			},
			{
				agent: 2,
				active: handoff,
				times: [0, 0.07, 0.17, 0.31, 0.48, 0.63, 1],
				points: [
					[133, 261],
					[153, 280],
					[307, 280],
					[435, 280],
					[435, 280],
					[155, 280],
					[133, 261],
				],
			},
			{
				agent: 3,
				active: coffee,
				times: [0, 0.36, 0.4, 0.49, 0.57, 0.67, 0.8, 0.86, 0.92, 0.98, 1],
				points: [
					[398, 261],
					[398, 261],
					[432, 278],
					[594, 278],
					[594, 403],
					[685, 403],
					[685, 403],
					[594, 403],
					[594, 278],
					[432, 278],
					[398, 261],
				],
			},
		];
		// Planters, service lift, and coffee bar occupy the shared space outside the six rooms.
		let out = '<g class="hq-life" pointer-events="none">';
		out +=
			rect(567, 164, 49, 248, "#2b343f", 3) +
			rect(576, 166, 30, 244, "#18212c", 3);
		for (const y of [178, 303])
			out +=
				rect(572, y, 37, 104, "#334353", 3) +
				line("M590 " + y + "v101", "#212933", 1.5);
		out +=
			plank(613, 411, 129, 7, 25, "#90785f", "#514339", "#d2b99c") +
			rect(613, 309, 129, 99, "#42362f", 3) +
			rect(623, 317, 111, 36, "#1e252b", 4);
		out +=
			'<text x="680" y="339" fill="#ffdcaa" text-anchor="middle" font-size="13" font-weight="700">COFFEE</text>';
		out +=
			plank(624, 378, 101, 19, 15, "#995c41", "#5b392b", "#e3bc90") +
			box(636, 355, 0.64, "#95d7ad") +
			plant(729, 383, 1);
		out +=
			rect(669, 367, 10, 10, "#f4cf9b", 2) +
			line("M679 369q7 1 0 5", "#f4cf9b", 1.6);
		out +=
			'<g class="hq-steam">' +
			line("M673 364q-4-5 0-10m5 10q-4-5 0-10", "#fff7d9", 1.3) +
			"</g>";
		out +=
			rect(403, 209, 93, 28, "#203b43", 4) +
			line("M412 225l15-4 17 4 16-6 19 3", "#91e7bc", 1.7);
		if (handoff)
			out +=
				'<g opacity="0"><animate attributeName="opacity" dur="24s" repeatCount="indefinite" calcMode="discrete" keyTimes="0;.31;.49;1" values="0;1;0;0"/>' +
				rect(395, 184, 105, 20, "#e3efe3", 5) +
				'<text x="447" y="198" text-anchor="middle" fill="#203426" font-size="10.5" font-weight="750">Pairing on a review</text></g>';
		if (coffee)
			out +=
				'<g opacity="0"><animate attributeName="opacity" dur="24s" repeatCount="indefinite" calcMode="discrete" begin="-' +
				(motion === "coffee" ? 8 : 0) +
				's" keyTimes="0;.68;.83;1" values="0;1;0;0"/>' +
				rect(640, 286, 88, 19, "#ffdda9", 5) +
				'<text x="684" y="299" text-anchor="middle" fill="#4c3421" font-size="10.5" font-weight="750">Coffee break</text></g>';
		for (const route of routes) {
			const { agent, active, times, points } = route,
				c = palette[agent];
			const [x, y] = points[0];
			const offset = motion === "coffee" ? 8 : 0;
			if (!active) {
				out += bot(x, y, agent, c, !!stopped[agent] || !!done[agent]);
				continue;
			}
			const steps = points.map(([px, py]) => px + " " + py).join(";");
			const walking = points
				.map((point, j) =>
					j + 1 < points.length && String(point) !== String(points[j + 1])
						? "1"
						: "0",
				)
				.join(";");
			out +=
				'<g transform="translate(' +
				x +
				" " +
				y +
				')"><animateTransform attributeName="transform" type="translate" values="' +
				steps +
				'" keyTimes="' +
				times.join(";") +
				'" dur="24s" begin="-' +
				offset +
				's" repeatCount="indefinite"/>';
			out +=
				'<ellipse rx="13" ry="3.4" fill="#101721" opacity=".43"/>' +
				group(0, 0, 0.82, bot(0, 0, agent, c, false));
			out +=
				'<g opacity="0" class="hq-stride"><animate attributeName="opacity" dur="24s" repeatCount="indefinite" calcMode="discrete" begin="-' +
				offset +
				's" keyTimes="' +
				times.join(";") +
				'" values="' +
				walking +
				'"/>' +
				line("M-7-3l-4 4M5-3l6 3", cream, 3) +
				"</g></g>";
		}
		return out + "</g>";
	}
}

export { interior, rooms };
