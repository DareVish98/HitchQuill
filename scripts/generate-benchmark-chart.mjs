#!/usr/bin/env node
// Draws the benchmark charts in the README and docs/benchmarks.md from the
// data in docs/benchmarks/, each in a light and a dark version:
//   harness-*.svg  HitchQuill against Claude Code and Codex (11 tasks)
//   pi-*.svg       HitchQuill against Pi, Claude Code and OpenCode (3 tasks)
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

/** Per-model summary of the 11-task runs: solved, mean cost, median time. */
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

/** HitchQuill against Claude Code (Claude models) and Codex (GPT models). */
function harnessChart(theme) {
	const data = read("2026-11-harness-runs.json");
	const models = Object.keys(data.models);
	const pairs = models.map((m) => {
		const rival = m.startsWith("gpt") ? "Codex" : "Claude Code";
		return {
			model: data.models[m],
			ours: summarise(data.runs, "HitchQuill", [m]),
			theirs: summarise(data.runs, rival, [m]),
		};
	});
	const labelW = 150;
	const barMax = 200;
	const top = 112;
	const group = 52;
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
				const by = y + k * 20;
				const w = Math.max(3, Math.round((s[key] / max) * barMax));
				out += `<rect x="${x}" y="${by}" width="${w}" height="16" rx="3" fill="${ours ? theme.accent : theme.bar}"/>`;
				out += `<text x="${x + w + 7}" y="${by + 13}" font-size="12.5" font-weight="${ours ? 700 : 400}" fill="${ours ? theme.ink : theme.muted}">${xml(`${format(s[key])}${ours ? "" : ` ${s.harness}`}`)}</text>`;
			});
		});
		return out;
	};
	const legend = `<rect x="32" y="62" width="12" height="12" rx="2" fill="${theme.accent}"/><text x="50" y="72" font-size="13" fill="${theme.ink}">HitchQuill</text><rect x="134" y="62" width="12" height="12" rx="2" fill="${theme.bar}"/><text x="152" y="72" font-size="13" fill="${theme.ink}">Claude Code on Claude models, Codex on GPT models</text>`;
	const claude = models.filter((m) => !m.startsWith("gpt"));
	const gpt = models.filter((m) => m.startsWith("gpt"));
	const solved = (h, set) => {
		const x = summarise(data.runs, h, set);
		return `${x.solved}/${x.runs}`;
	};
	const height = top + pairs.length * group + 44;
	return frame(
		height,
		"Same model, same 11 tasks",
		"lower is better",
		legend +
			panel(32 + labelW, "Cost per run", "cost", dollars) +
			panel(32 + labelW + 340, "Median time", "seconds", seconds),
		`Solved on hidden tests: HitchQuill ${solved("HitchQuill", claude)} vs Claude Code ${solved("Claude Code", claude)} on Claude, ${solved("HitchQuill", gpt)} vs Codex ${solved("Codex", gpt)} on GPT. ${data.title}.`,
		theme,
		`${data.title}: cost per run and median time, HitchQuill against Claude Code and Codex on five models`,
	);
}

/** The earlier three-task run, the one that included Pi. */
function piChart(theme) {
	const data = read("2026-10-harness.json");
	const cohort = data.cohorts.find((c) => c.model === "Claude Sonnet 4.6");
	const rows = cohort.results.all;
	const labelW = 104;
	const barMax = 250;
	const top = 104;
	const gap = 34;
	const panel = (x, title, key, format) => {
		const max = Math.max(...rows.map((r) => r[key]));
		let out = `<text x="${x}" y="84" font-size="13" font-weight="600" fill="${theme.muted}">${xml(title)}</text>`;
		rows.forEach((row, i) => {
			const y = top + i * gap;
			const ours = row.harness === "HitchQuill";
			const w = Math.max(4, Math.round((row[key] / max) * barMax));
			out += `<text x="${x}" y="${y + 15}" font-size="14" font-weight="${ours ? 700 : 400}" fill="${theme.ink}">${xml(row.harness)}</text>`;
			out += `<rect x="${x + labelW}" y="${y}" width="${w}" height="22" rx="4" fill="${ours ? theme.accent : theme.bar}"/>`;
			out += `<text x="${x + labelW + w + 8}" y="${y + 16}" font-size="14" font-weight="${ours ? 700 : 500}" fill="${theme.ink}">${xml(format(row[key]))}</text>`;
		});
		return out;
	};
	const solved = rows
		.map((r) => `${r.harness} ${r.solved}/${r.runs}`)
		.join(", ");
	return frame(
		292,
		`Against Pi and OpenCode too: ${cohort.model}`,
		"3 tasks × 5 runs · lower is better",
		panel(32, "Time per task (median)", "seconds", seconds) +
			panel(
				460,
				"Estimated cost per task (median)",
				"cost",
				(v) => `$${v.toFixed(2)}`,
			),
		`Solved: ${solved}. ${data.title}; full results in docs/benchmarks.md.`,
		theme,
		`${data.title}: median time and cost per task on ${cohort.model}, HitchQuill against Pi, Claude Code and OpenCode`,
	);
}

const check = process.argv.includes("--check");
let stale = false;
for (const [chart, draw] of [
	["harness", harnessChart],
	["pi", piChart],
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
