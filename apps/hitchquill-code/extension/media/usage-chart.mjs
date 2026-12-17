// Pure helpers for the Library Usage chart: scales, smooth monotone curves
// and the text summary that stands in for the picture. No DOM access, so
// tests import this module directly.

export const VIEW_WIDTH = 960;
export const VIEW_HEIGHT = 220;
export const PLOT_TOP = 8;
export const TICK_COUNT = 4;

/** A clean 1/2/5 × 10ⁿ step that covers `peak` in about `count` ticks. */
export function niceScale(peak, count = TICK_COUNT) {
	if (!(peak > 0) || !Number.isFinite(peak)) return { max: 0, ticks: [0] };
	const rawStep = peak / count;
	const magnitude = 10 ** Math.floor(Math.log10(rawStep));
	const normalized = rawStep / magnitude;
	const step =
		(normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) *
		magnitude;
	const max = Math.ceil(peak / step - 1e-9) * step;
	const ticks = [];
	for (let index = 0; index * step <= max + step * 1e-6; index++)
		ticks.push(Number((index * step).toPrecision(12)));
	return { max, ticks };
}

/** Overlapping (not stacked) areas each start at zero, so the scale covers
 * the tallest single series, not the per-period sum. */
export function seriesPeak(periods, metric) {
	let peak = 0;
	for (const period of periods)
		for (const value of period[metric] ?? []) peak = Math.max(peak, value);
	return peak;
}

export function valueToY(value, max, height = VIEW_HEIGHT, top = PLOT_TOP) {
	return max > 0 ? height - (value / max) * (height - top) : height;
}

export function periodX(index, count, width = VIEW_WIDTH) {
	return count < 2 ? width / 2 : (index * width) / (count - 1);
}

/** Fritsch–Carlson tangents: the curve never overshoots its points, so a
 * day with no spend never dips below zero. */
export function monotoneTangents(points) {
	const count = points.length;
	if (count < 2) return [0];
	const slopes = [];
	for (let index = 0; index < count - 1; index++) {
		const dx = points[index + 1].x - points[index].x;
		slopes.push(dx === 0 ? 0 : (points[index + 1].y - points[index].y) / dx);
	}
	const tangents = Array.from({ length: count }, () => 0);
	tangents[0] = slopes[0];
	tangents[count - 1] = slopes[count - 2];
	for (let index = 1; index < count - 1; index++) {
		const previous = slopes[index - 1];
		const next = slopes[index];
		tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
	}
	for (let index = 0; index < count - 1; index++) {
		const slope = slopes[index];
		if (slope === 0) {
			tangents[index] = 0;
			tangents[index + 1] = 0;
			continue;
		}
		const a = tangents[index] / slope;
		const b = tangents[index + 1] / slope;
		const magnitude = a * a + b * b;
		if (magnitude > 9) {
			const scale = 3 / Math.sqrt(magnitude);
			tangents[index] = scale * a * slope;
			tangents[index + 1] = scale * b * slope;
		}
	}
	return tangents;
}

const fixed = (value) => Number(value.toFixed(2));

/** SVG path data for a smooth line through `points`. */
export function curvePath(points) {
	if (!points.length) return "";
	if (points.length === 1) {
		const [point] = points;
		return `M0,${fixed(point.y)} L${VIEW_WIDTH},${fixed(point.y)}`;
	}
	const tangents = monotoneTangents(points);
	let path = `M${fixed(points[0].x)},${fixed(points[0].y)}`;
	for (let index = 0; index < points.length - 1; index++) {
		const from = points[index];
		const to = points[index + 1];
		const dx = to.x - from.x;
		path += ` C${fixed(from.x + dx / 3)},${fixed(from.y + (tangents[index] * dx) / 3)} ${fixed(to.x - dx / 3)},${fixed(to.y - (tangents[index + 1] * dx) / 3)} ${fixed(to.x)},${fixed(to.y)}`;
	}
	return path;
}

/** The line closed down to the baseline, for the translucent wash. */
export function areaPath(line, width = VIEW_WIDTH, height = VIEW_HEIGHT) {
	return line ? `${line} L${width},${height} L0,${height} Z` : "";
}

/** Everything the SVG needs: the scale and one line/area per series. */
export function buildChart(periods, seriesCount, metric) {
	const scale = niceScale(seriesPeak(periods, metric));
	const paths = Array.from({ length: seriesCount }, (_, slot) => {
		const points = periods.map((period, index) => ({
			x: periodX(index, periods.length),
			y: valueToY(period[metric]?.[slot] ?? 0, scale.max),
		}));
		const line = curvePath(points);
		return {
			slot,
			total: periods.reduce(
				(sum, period) => sum + (period[metric]?.[slot] ?? 0),
				0,
			),
			line,
			area: areaPath(line),
		};
	});
	return { scale, paths };
}

/** Hovered period for a pointer at `fraction` (0–1) across the plot. */
export function periodAt(fraction, count) {
	if (count < 1) return -1;
	return Math.min(
		count - 1,
		Math.max(0, Math.round(Math.max(0, Math.min(1, fraction)) * (count - 1))),
	);
}

/** Up to `max` evenly spaced x-axis label indexes, always first and last. */
export function axisTicks(count, max = 5) {
	if (count <= 0) return [];
	if (count <= max) return Array.from({ length: count }, (_, index) => index);
	const ticks = [];
	for (let index = 0; index < max; index++)
		ticks.push(Math.round((index * (count - 1)) / (max - 1)));
	return [...new Set(ticks)];
}

/** One-paragraph text alternative for screen readers and the chart's
 * description: total, the busiest period, and each series' share. */
export function chartSummary({
	periods,
	series,
	metric,
	format,
	formatPeriod,
	seriesName,
	resolution,
}) {
	const totals = periods.map((period) =>
		(period[metric] ?? []).reduce((sum, value) => sum + value, 0),
	);
	const total = totals.reduce((sum, value) => sum + value, 0);
	const unit = metric === "tokens" ? "processed tokens" : "cost";
	const unitName = resolution === "hour" ? "hour" : "day";
	const span =
		periods.length === 1 ? unitName : `${periods.length} ${unitName}s`;
	if (!(total > 0)) return `No ${unit} in the last ${span}.`;
	const peakIndex = totals.indexOf(Math.max(...totals));
	const shares = series
		.map((entry, slot) => ({
			name: seriesName(entry),
			value: periods.reduce(
				(sum, period) => sum + (period[metric]?.[slot] ?? 0),
				0,
			),
		}))
		.filter((entry) => entry.value > 0)
		.sort((a, b) => b.value - a.value)
		.map(
			(entry) =>
				`${entry.name} ${format(entry.value)} (${Math.round((entry.value / total) * 100)}%)`,
		);
	return `${resolution === "hour" ? "Hourly" : "Daily"} ${unit} over the last ${span}: ${format(total)} in total. Highest ${resolution === "hour" ? "hour" : "day"}: ${formatPeriod(periods[peakIndex].key)} at ${format(totals[peakIndex])}. ${shares.join(", ")}.`;
}
