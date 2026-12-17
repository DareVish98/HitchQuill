import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	axisTicks,
	buildChart,
	chartSummary,
	curvePath,
	monotoneTangents,
	niceScale,
	PLOT_TOP,
	periodAt,
	periodX,
	seriesPeak,
	VIEW_HEIGHT,
	VIEW_WIDTH,
	valueToY,
} from "../extension/media/usage-chart.mjs";

test("y scale rounds up to a clean 1/2/5 step", () => {
	assert.deepEqual(niceScale(66.3), { max: 80, ticks: [0, 20, 40, 60, 80] });
	assert.deepEqual(niceScale(3.2), { max: 4, ticks: [0, 1, 2, 3, 4] });
	assert.deepEqual(niceScale(0.37), {
		max: 0.4,
		ticks: [0, 0.1, 0.2, 0.3, 0.4],
	});
	assert.equal(niceScale(965_000_000).max, 1_000_000_000);
	assert.deepEqual(niceScale(0), { max: 0, ticks: [0] });
	assert.deepEqual(niceScale(Number.NaN), { max: 0, ticks: [0] });
	// An exact multiple does not gain an empty extra step.
	assert.equal(niceScale(40).max, 40);
});

test("overlapping areas scale to the tallest single series, not the sum", () => {
	const periods = [
		{ key: "a", cost: [10, 30], tokens: [5, 1] },
		{ key: "b", cost: [25, 20], tokens: [9, 9] },
	];
	assert.equal(seriesPeak(periods, "cost"), 30);
	assert.equal(seriesPeak(periods, "tokens"), 9);
	const { scale, paths } = buildChart(periods, 2, "cost");
	assert.equal(scale.max, 30);
	assert.deepEqual(
		paths.map((path) => path.total),
		[35, 50],
	);
	assert.match(paths[0].area, / L960,220 L0,220 Z$/);
});

test("values and periods map onto the view box", () => {
	assert.equal(valueToY(0, 100), VIEW_HEIGHT);
	assert.equal(valueToY(100, 100), PLOT_TOP);
	assert.equal(valueToY(5, 0), VIEW_HEIGHT);
	assert.equal(periodX(0, 30), 0);
	assert.equal(periodX(29, 30), VIEW_WIDTH);
	assert.equal(periodX(0, 1), VIEW_WIDTH / 2);
	assert.equal(periodAt(0, 30), 0);
	assert.equal(periodAt(1, 30), 29);
	assert.equal(periodAt(0.5, 3), 1);
	assert.equal(periodAt(-2, 3), 0);
	assert.equal(periodAt(0.4, 0), -1);
});

test("the smooth curve never overshoots below zero between points", () => {
	// A spike between two idle days: a naive spline would dip below the baseline.
	const points = [0, 0, 100, 0, 0].map((value, index) => ({
		x: periodX(index, 5),
		y: valueToY(value, 100),
	}));
	const tangents = monotoneTangents(points);
	assert.equal(tangents[1], 0, "flat neighbour keeps a flat tangent");
	assert.equal(tangents[3], 0);
	const path = curvePath(points);
	const ys = [...path.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)].map(
		(match) => Number(match[2]),
	);
	assert.ok(Math.max(...ys) <= VIEW_HEIGHT, "nothing below the baseline");
	assert.ok(Math.min(...ys) >= PLOT_TOP, "nothing above the peak");
	assert.match(path, /^M0,220 C/);
	// A single period draws a flat line across.
	assert.equal(curvePath([{ x: 480, y: 50 }]), "M0,50 L960,50");
	assert.equal(curvePath([]), "");
});

test("x-axis labels are evenly spaced and keep both ends", () => {
	assert.deepEqual(axisTicks(30, 6), [0, 6, 12, 17, 23, 29]);
	assert.deepEqual(axisTicks(3, 6), [0, 1, 2]);
	assert.deepEqual(axisTicks(0), []);
	assert.deepEqual(axisTicks(24, 7), [0, 4, 8, 12, 15, 19, 23]);
});

test("the chart's text alternative gives the total, peak and shares", () => {
	const text = chartSummary({
		periods: [
			{ key: "2026-10-19", cost: [10, 2], tokens: [1, 1] },
			{ key: "2026-10-20", cost: [30, 8], tokens: [1, 1] },
		],
		series: [{ model: "Sol" }, { model: "Luna" }],
		metric: "cost",
		format: (value) => `$${value}`,
		formatPeriod: (key) => key,
		seriesName: (entry) => entry.model,
		resolution: "day",
	});
	assert.equal(
		text,
		"Daily cost over the last 2 days: $50 in total. Highest day: 2026-10-20 at $38. Sol $40 (80%), Luna $10 (20%).",
	);
	assert.equal(
		chartSummary({
			periods: [{ key: "x", cost: [0], tokens: [0] }],
			series: [{}],
			metric: "tokens",
			format: String,
			formatPeriod: String,
			seriesName: () => "",
			resolution: "hour",
		}),
		"No processed tokens in the last hour.",
	);
});

test("the Library usage page draws the chart from these helpers, in vanilla SVG", async () => {
	const view = await readFile(
		new URL("../extension/media/library.js", import.meta.url),
		"utf8",
	);
	assert.match(view, /from "\.\/usage-chart\.mjs"/);
	assert.match(view, /document\.createElementNS\(SVG_NS, tag\)/);
	assert.match(view, /"aria-describedby": summaryId/);
	assert.match(view, /"Show as table"/);
	assert.doesNotMatch(view, /innerHTML|insertAdjacentHTML|outerHTML/);
});
