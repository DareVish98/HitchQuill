/**
 * The component library canvases import from "cursor/canvas" (or
 * "hitchquill/canvas"): layout, text, stats, tables and a bar chart, built only
 * from the host elements and styles the canvas runtime allows. Canvases
 * written for Cursor use this same set of names.
 */

type Props = Record<string, unknown> & { children?: unknown };
type Create = (
	type: unknown,
	props: Record<string, unknown> | null,
	...children: unknown[]
) => unknown;
type Style = Record<string, string | number>;

const TONES: Record<string, string> = {
	neutral: "var(--vscode-descriptionForeground, #9d9d9d)",
	info: "var(--vscode-charts-blue, #3794ff)",
	success: "var(--vscode-charts-green, #89d185)",
	warning: "var(--vscode-charts-yellow, #cca700)",
	danger: "var(--vscode-charts-red, #f14c4c)",
};
const SERIES = [
	TONES.info,
	TONES.success,
	TONES.warning,
	TONES.danger,
	"var(--vscode-charts-purple, #b180d7)",
	"var(--vscode-charts-orange, #d18616)",
];
const MUTED = TONES.neutral as string;
const BORDER = "var(--vscode-panel-border, rgba(128, 128, 128, 0.35))";
const SURFACE =
	"var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08))";

const tone = (name: unknown): string =>
	TONES[typeof name === "string" ? name : "neutral"] ?? (MUTED as string);
const px = (value: unknown, fallback: number): string =>
	`${typeof value === "number" && Number.isFinite(value) ? value : fallback}px`;
const merge = (base: Style, extra: unknown): Style =>
	extra && typeof extra === "object" ? { ...base, ...(extra as Style) } : base;
const list = (children: unknown): unknown[] =>
	Array.isArray(children)
		? children
		: children === undefined || children === null
			? []
			: [children];

export function createLibrary(h: Create): Record<string, unknown> {
	const box =
		(tag: string, style: (props: Props) => Style) =>
		(props: Props = {}) =>
			h(
				tag,
				{
					style: merge(style(props), props.style),
					...(props.title ? { title: props.title } : {}),
				},
				...list(props.children),
			);

	const heading = (tag: string, size: number) =>
		box(tag, () => ({
			margin: 0,
			fontSize: size,
			fontWeight: 600,
			lineHeight: 1.25,
		}));

	const Stack = box("div", (p) => ({
		display: "flex",
		flexDirection: "column",
		gap: px(p.gap, 12),
		alignItems: typeof p.align === "string" ? alignment(p.align) : "stretch",
	}));
	const Row = box("div", (p) => ({
		display: "flex",
		flexDirection: "row",
		flexWrap: p.wrap ? "wrap" : "nowrap",
		gap: px(p.gap, 8),
		alignItems: alignment(p.align),
		justifyContent: alignment(p.justify),
	}));
	const Grid = box("div", (p) => ({
		display: "grid",
		gridTemplateColumns: `repeat(${Math.max(1, Math.min(12, Number(p.columns) || 2))}, minmax(0, 1fr))`,
		gap: px(p.gap, 12),
	}));
	const Card = (props: Props = {}) =>
		h(
			"div",
			{
				style: merge(
					{
						border: `1px solid ${BORDER}`,
						borderRadius: 8,
						padding: px(props.padding, 12),
						backgroundColor: SURFACE,
					},
					props.style,
				),
			},
			...(props.title
				? [
						h(
							"div",
							{ style: { fontWeight: 600, marginBottom: 8 } },
							props.title,
						),
					]
				: []),
			...list(props.children),
		);
	const Text = (props: Props = {}) =>
		h(
			"span",
			{
				style: merge(
					{
						color: props.tone ? tone(props.tone) : "inherit",
						fontSize: typeof props.size === "number" ? props.size : 13,
						fontWeight: props.weight ?? (props.strong ? 600 : 400),
					},
					props.style,
				),
			},
			...list(props.children),
		);
	const Pill = (props: Props = {}) => {
		const color = tone(props.tone ?? "info");
		const active = props.active === true;
		return h(
			"button",
			{
				...(typeof props.onClick === "function"
					? { onClick: props.onClick }
					: {}),
				style: merge(
					{
						border: `1px solid ${active ? color : BORDER}`,
						borderRadius: 999,
						padding: "2px 10px",
						fontSize: 12,
						backgroundColor: active ? color : "transparent",
						color: active
							? "var(--vscode-editor-background, #1e1e1e)"
							: "inherit",
						fontFamily: "inherit",
					},
					props.style,
				),
			},
			...list(props.children),
		);
	};
	const Stat = (props: Props = {}) =>
		h(
			"div",
			{
				style: merge(
					{
						border: `1px solid ${BORDER}`,
						borderRadius: 8,
						padding: "10px 12px",
						backgroundColor: SURFACE,
					},
					props.style,
				),
			},
			h(
				"div",
				{ style: { fontSize: 11, color: MUTED, textTransform: "uppercase" } },
				props.label,
			),
			h(
				"div",
				{
					style: {
						fontSize: 22,
						fontWeight: 600,
						marginTop: 4,
						color: props.tone ? tone(props.tone) : "inherit",
					},
				},
				props.value,
			),
			...(props.hint
				? [
						h(
							"div",
							{ style: { fontSize: 11, color: MUTED, marginTop: 2 } },
							props.hint,
						),
					]
				: []),
		);
	const Callout = (props: Props = {}) => {
		const color = tone(props.tone ?? "info");
		return h(
			"div",
			{
				style: merge(
					{
						border: `1px solid ${BORDER}`,
						borderLeft: `3px solid ${color}`,
						borderRadius: 6,
						padding: "8px 12px",
						backgroundColor: SURFACE,
					},
					props.style,
				),
			},
			...(props.title
				? [
						h(
							"div",
							{ style: { fontWeight: 600, marginBottom: 2 } },
							props.title,
						),
					]
				: []),
			...list(props.children),
		);
	};
	const Table = (props: Props = {}) => {
		const headers = list(props.headers);
		const rows = list(props.rows).map((row) => list(row));
		const cell: Style = {
			textAlign: "left",
			padding: "6px 10px",
			verticalAlign: "top",
			borderBottom: `1px solid ${BORDER}`,
			overflowWrap: "break-word",
		};
		return h(
			"div",
			{ style: { overflow: "auto", maxWidth: "100%" } },
			h(
				"table",
				{
					style: merge(
						{ borderCollapse: "collapse", width: "100%", fontSize: 12.5 },
						props.style,
					),
				},
				...(headers.length
					? [
							h(
								"thead",
								null,
								h(
									"tr",
									null,
									...headers.map((header) =>
										h(
											"th",
											{ style: { ...cell, color: MUTED, fontWeight: 600 } },
											header,
										),
									),
								),
							),
						]
					: []),
				h(
					"tbody",
					null,
					...rows.map((row) =>
						h(
							"tr",
							null,
							...row.map((value) => h("td", { style: cell }, value)),
						),
					),
				),
			),
		);
	};
	const BarChart = (props: Props = {}) => {
		const categories = list(props.categories).map(String);
		const series = list(props.series).map((item, index) => {
			const entry = (item ?? {}) as {
				name?: unknown;
				data?: unknown;
				color?: unknown;
			};
			return {
				name: String(entry.name ?? `Series ${index + 1}`),
				data: list(entry.data).map((value) => Math.max(0, Number(value) || 0)),
				color:
					typeof entry.color === "string" && TONES[entry.color]
						? (TONES[entry.color] as string)
						: (SERIES[index % SERIES.length] as string),
			};
		});
		const height = typeof props.height === "number" ? props.height : 160;
		const top = Math.max(1, ...series.flatMap((item) => item.data));
		return h(
			"div",
			{
				style: merge(
					{ display: "flex", flexDirection: "column", gap: 8 },
					props.style,
				),
			},
			h(
				"div",
				{
					style: {
						display: "flex",
						alignItems: "flex-end",
						gap: 12,
						height,
						borderBottom: `1px solid ${BORDER}`,
						padding: "0 4px",
					},
				},
				...categories.map((_, column) =>
					h(
						"div",
						{
							style: {
								flex: 1,
								display: "flex",
								alignItems: "flex-end",
								justifyContent: "center",
								gap: 3,
								height: "100%",
							},
						},
						...series.map((item) =>
							h("div", {
								title: `${item.name}: ${item.data[column] ?? 0}`,
								style: {
									width: "100%",
									maxWidth: 28,
									height: `${((item.data[column] ?? 0) / top) * 100}%`,
									minHeight: (item.data[column] ?? 0) > 0 ? 2 : 0,
									backgroundColor: item.color,
									borderRadius: 3,
								},
							}),
						),
					),
				),
			),
			h(
				"div",
				{ style: { display: "flex", gap: 12, padding: "0 4px" } },
				...categories.map((name) =>
					h(
						"div",
						{
							style: {
								flex: 1,
								textAlign: "center",
								fontSize: 11,
								color: MUTED,
							},
						},
						name,
					),
				),
			),
			h(
				"div",
				{ style: { display: "flex", gap: 12, flexWrap: "wrap", fontSize: 11 } },
				...series.map((item) =>
					h(
						"span",
						{ style: { display: "flex", alignItems: "center", gap: 4 } },
						h("span", {
							style: {
								display: "inline-block",
								width: 10,
								height: 10,
								borderRadius: 2,
								backgroundColor: item.color,
							},
						}),
						item.name,
					),
				),
			),
		);
	};

	return {
		Stack,
		Row,
		Grid,
		Card,
		Text,
		Pill,
		Stat,
		Callout,
		Table,
		BarChart,
		H1: heading("h1", 22),
		H2: heading("h2", 17),
		H3: heading("h3", 14),
		Divider: () =>
			h("hr", {
				style: {
					border: 0,
					borderBottom: `1px solid ${BORDER}`,
					width: "100%",
				},
			}),
		Code: box("code", () => ({
			fontFamily: "var(--vscode-editor-font-family, monospace)",
			fontSize: 12,
		})),
		Spacer: (props: Props = {}) =>
			h("div", { style: { height: px(props.size, 12), width: "100%" } }),
	};
}

function alignment(value: unknown): string {
	switch (value) {
		case "start":
			return "flex-start";
		case "end":
			return "flex-end";
		case "center":
		case "stretch":
		case "baseline":
			return String(value);
		case "between":
			return "space-between";
		default:
			return "flex-start";
	}
}
