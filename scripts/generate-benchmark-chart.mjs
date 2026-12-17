#!/usr/bin/env node
// Draws the benchmark charts in the README and docs/benchmarks.md from the
// data in docs/benchmarks/, each in a light and a dark version:
//   overview-*.svg  solved, cost and time: HitchQuill, Claude Code and Pi
//   harness-*.svg   HitchQuill against Claude Code on every Claude model
// Run it again after changing the data:
//   node scripts/generate-benchmark-chart.mjs [--check]
// --check fails if the SVGs on disk differ from what the data gives.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) =>
	JSON.parse(readFileSync(join(root, "docs/benchmarks", file), "utf8"));

const THEMES = {
	light: {
		bg: "#FFFEFC",
		border: "#E6E3DE",
		ink: "#0C0C10",
		muted: "#6B6965",
		bar: "#D9D5CF",
		accent: "#FF3915",
	},
	dark: {
		bg: "#0C0C10",
		border: "#2A2A31",
		ink: "#FFFEFC",
		muted: "#A09D98",
		bar: "#3A3A42",
		accent: "#FF3915",
	},
};
const FONT =
	"-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const W = 880;
const xml = (s) =>
	String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const seconds = (v) => `${Math.round(v)} s`;
const dollars = (v) => (v < 0.1 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`);

function median(values) {
	const s = [...values].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Summary of a set of runs: solved, mean cost, median time. */
export function summarise(runs, harness, models) {
	const v = runs.filter(
		(r) => r.harness === harness && models.includes(r.model),
	);
	if (!v.length) return null;
	return {
		harness,
		runs: v.length,
		solved: v.filter((r) => r.solved).length,
		cost: v.reduce((a, r) => a + r.cost, 0) / v.length,
		seconds: median(v.map((r) => r.seconds)),
	};
}

function frame(height, title, subtitle, body, footer, theme, label) {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" font-family="${FONT}" role="img" aria-label="${xml(label)}">
<rect x="0.5" y="0.5" width="${W - 1}" height="${height - 1}" rx="12" fill="${theme.bg}" stroke="${theme.border}"/>
<text x="32" y="44" font-size="19" font-weight="700" fill="${theme.ink}">${xml(title)}</text>
<text x="${W - 32}" y="44" font-size="13" text-anchor="end" fill="${theme.muted}">${xml(subtitle)}</text>
${body}
<text x="32" y="${height - 24}" font-size="12" fill="${theme.muted}">${xml(footer)}</text>
</svg>
`;
}

const DATA = "2026-12-harness-runs.json";
const CLAUDE = (m) => m.startsWith("claude-");
/** claude-opus-5-5 → opus, gpt-oss-20b → gpt-oss, gpt-6-2-sol → gpt. */
const family = (m) =>
	CLAUDE(m)
		? m.split("-")[1]
		: m.startsWith("gpt-oss")
			? "gpt-oss"
			: m.split("-")[0];
const percent = (s) => `${Math.round((100 * s.solved) / s.runs)}%`;

/** HitchQuill against Claude Code on every Claude model. */
function harnessChart(theme) {
	const data = read(DATA);
	const models = Object.keys(data.models).filter(CLAUDE);
	const pairs = models.map((m) => ({
		model: data.models[m],
		ours: summarise(data.runs, "HitchQuill", [m]),
		theirs: summarise(data.runs, "Claude Code", [m]),
	}));
	const labelW = 120;
	const barMax = 210;
	const top = 112;
	const group = 48;
	const panel = (x, title, key, format) => {
		const max = Math.max(...pairs.flatMap((p) => [p.ours[key], p.theirs[key]]));
		let out = `<text x="${x}" y="${top - 18}" font-size="13" font-weight="600" fill="${theme.muted}">${xml(title)}</text>`;
		pairs.forEach((p, i) => {
			const y = top + i * group;
			if (x < 400)
				out += `<text x="32" y="${y + 21}" font-size="14" font-weight="600" fill="${theme.ink}">${xml(p.model)}</text>`;
			[
				[p.ours, true],
				[p.theirs, false],
			].forEach(([s, ours], k) => {
				const by = y + k * 19;
				const w = Math.max(3, Math.round((s[key] / max) * barMax));
				out += `<rect x="${x}" y="${by}" width="${w}" height="15" rx="3" fill="${ours ? theme.accent : theme.bar}"/>`;
				out += `<text x="${x + w + 7}" y="${by + 12}" font-size="12.5" font-weight="${ours ? 700 : 400}" fill="${ours ? theme.ink : theme.muted}">${xml(format(s[key]))}</text>`;
			});
		});
		return out;
	};
	const legend = `<rect x="32" y="62" width="12" height="12" rx="2" fill="${theme.accent}"/><text x="50" y="72" font-size="13" fill="${theme.ink}">HitchQuill</text><rect x="134" y="62" width="12" height="12" rx="2" fill="${theme.bar}"/><text x="152" y="72" font-size="13" fill="${theme.ink}">Claude Code</text>`;
	const ours = summarise(data.runs, "HitchQuill", models);
	const theirs = summarise(data.runs, "Claude Code", models);
	const height = top + pairs.length * group + 40;
	return frame(
		height,
		"Every Claude model, against Claude Code",
		`${Object.keys(data.tasks).length} tasks × ${data.repeats} runs · lower is better`,
		legend +
			panel(32 + labelW, "Cost per run", "cost", dollars) +
			panel(32 + labelW + 350, "Median time", "seconds", seconds),
		`Solved on hidden tests: HitchQuill ${ours.solved}/${ours.runs}, Claude Code ${theirs.solved}/${theirs.runs}. ${data.title}.`,
		theme,
		`${data.title}: cost per run and median time on ${models.length} Claude models, HitchQuill against Claude Code`,
	);
}

/** The headline: solved, cost and time, on the Claude models and on all models. */
function overviewChart(theme) {
	const data = read(DATA);
	const all = Object.keys(data.models).filter((m) =>
		data.runs.some((r) => r.harness === "Pi" && r.model === m),
	);
	const claude = all.filter(CLAUDE);
	const cohorts = [
		{
			title: `${claude.length} Claude models`,
			rows: ["HitchQuill", "Claude Code", "Pi"].map((h) =>
				summarise(data.runs, h, claude),
			),
		},
		{
			title: `All ${all.length} models, ${new Set(all.map(family)).size} families`,
			rows: ["HitchQuill", "Pi"].map((h) => summarise(data.runs, h, all)),
		},
	];
	const labelW = 108;
	const colW = 236;
	const barMax = 120;
	const row = 30;
	const panels = [
		["Solved", (s) => s.solved / s.runs, percent, "higher is better"],
		["Cost per run", (s) => s.cost, (s) => dollars(s.cost), "lower is better"],
		[
			"Median time",
			(s) => s.seconds,
			(s) => seconds(s.seconds),
			"lower is better",
		],
	];
	let y = 92;
	let body = "";
	panels.forEach(([title, , , hint], j) => {
		const x = 32 + labelW + j * colW;
		body += `<text x="${x}" y="${y - 12}" font-size="13" font-weight="600" fill="${theme.muted}">${xml(title)}</text>`;
		body += `<text x="${x}" y="${y + 4}" font-size="11" fill="${theme.muted}">${xml(hint)}</text>`;
	});
	y += 22;
	for (const cohort of cohorts) {
		body += `<text x="32" y="${y + 14}" font-size="12" font-weight="700" letter-spacing="0.4" fill="${theme.muted}">${xml(cohort.title.toUpperCase())}</text>`;
		y += 24;
		cohort.rows.forEach((s, i) => {
			const ours = s.harness === "HitchQuill";
			const ry = y + i * row;
			body += `<text x="32" y="${ry + 15}" font-size="14" font-weight="${ours ? 700 : 400}" fill="${theme.ink}">${xml(s.harness)}</text>`;
			panels.forEach(([, value, format], j) => {
				const x = 32 + labelW + j * colW;
				const max = Math.max(...cohort.rows.map(value));
				const w = Math.max(3, Math.round((value(s) / max) * barMax));
				body += `<rect x="${x}" y="${ry + 2}" width="${w}" height="18" rx="3" fill="${ours ? theme.accent : theme.bar}"/>`;
				body += `<text x="${x + w + 8}" y="${ry + 16}" font-size="13.5" font-weight="${ours ? 700 : 500}" fill="${theme.ink}">${xml(format(s))}</text>`;
			});
		});
		y += cohort.rows.length * row + 14;
	}
	const runs = data.runs.length;
	return frame(
		y + 44,
		"Same model, same tasks, fewer dollars",
		`${runs} runs · ${Object.keys(data.tasks).length} tasks × ${data.repeats} repeats`,
		body,
		`Hidden tests graded by the test runner. ${data.title}; full results in docs/benchmarks.md.`,
		theme,
		`${data.title}: share of runs solved, cost per run and median time for HitchQuill, Claude Code and Pi`,
	);
}

const check = process.argv.includes("--check");
let stale = false;
for (const [chart, draw] of [
	["overview", overviewChart],
	["harness", harnessChart],
]) {
	for (const [name, theme] of Object.entries(THEMES)) {
		const file = join(root, `docs/benchmarks/${chart}-${name}.svg`);
		const body = draw(theme);
		if (check) {
			let current = "";
			try {
				current = readFileSync(file, "utf8");
			} catch {}
			if (current !== body) {
				console.error(`${file} is out of date`);
				stale = true;
			}
		} else writeFileSync(file, body);
	}
}
if (stale) process.exit(1);
