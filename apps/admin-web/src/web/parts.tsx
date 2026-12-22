import { type ReactNode, useState } from "react";
import { Icon, type IconName } from "./icons";

/** The colours models and covers take, in order. */
export const COLORS = [
	"#ff714d",
	"#a69afd",
	"#61d2b5",
	"#78adf7",
	"#e4b96c",
	"#d58ab3",
	"#8598aa",
	"#9cc879",
	"#c4bdb9",
];

export const compact = (value: number) =>
	new Intl.NumberFormat("en", {
		notation: "compact",
		maximumFractionDigits: 1,
	}).format(value);

/** Dollars from micro-dollars. Under a cent keeps four decimals, so a cached
 * call is not shown as free. */
export function usd(micros: number | string) {
	const amount = Number(micros);
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		...(amount > 0 && amount < 10_000
			? { minimumFractionDigits: 4, maximumFractionDigits: 4 }
			: {}),
	}).format(amount / 1_000_000);
}

export function Seg<T extends string | number>({
	options,
	value,
	onChange,
	label,
}: {
	options: ReadonlyArray<readonly [T, string]>;
	value: T;
	onChange: (value: T) => void;
	label: string;
}) {
	return (
		<fieldset className="wseg" aria-label={label}>
			{options.map(([key, name]) => (
				<button
					key={String(key)}
					type="button"
					className={key === value ? "on" : undefined}
					aria-pressed={key === value}
					onClick={() => onChange(key)}
				>
					{name}
				</button>
			))}
		</fieldset>
	);
}

export function Panel({
	title,
	right,
	children,
	className,
}: {
	title: ReactNode;
	right?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<section className={`wpanel${className ? ` ${className}` : ""}`}>
			<div className="wrow between">
				<h2>{title}</h2>
				{right}
			</div>
			{children}
		</section>
	);
}

export function Title({ name, right }: { name: string; right?: ReactNode }) {
	return (
		<div className="wrow between wtitle">
			<h1>{name}</h1>
			<div className="wrow">{right}</div>
		</div>
	);
}

export function Flat({
	icon,
	children,
	onClick,
}: {
	icon?: IconName;
	children: ReactNode;
	onClick: () => void;
}) {
	return (
		<button type="button" className="wflat" onClick={onClick}>
			{icon ? <Icon name={icon} /> : null}
			{children}
		</button>
	);
}

export type Point = { day: string; value: number };

/** Every day from `from` to today (UTC), so days without calls show as zero. */
export function daysFrom(from: Date): string[] {
	const out: string[] = [];
	const day = new Date(
		Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()),
	);
	const today = new Date().toISOString().slice(0, 10);
	for (let i = 0; i < 400; i += 1) {
		const key = day.toISOString().slice(0, 10);
		out.push(key);
		if (key >= today) break;
		day.setUTCDate(day.getUTCDate() + 1);
	}
	return out;
}

const dayLabel = (day: string) =>
	new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

/** A smooth area chart of one value a day, with a hover read-out. */
export function DailyChart({
	points,
	format,
	label,
	money = false,
}: {
	points: Point[];
	format: (value: number) => string;
	label: string;
	/** Values are micro-dollars: the axis shows "$1.2K". */
	money?: boolean;
}) {
	const [hover, setHover] = useState<number | null>(null);
	const data = points.length === 1 ? [points[0], points[0]] : points;
	const n = data.length;
	const top = Math.max(0, ...data.map((p) => p?.value ?? 0));
	// Four even steps on a round unit, so the gridlines read cleanly.
	// Counts step in whole numbers; money in round micro-dollar units.
	const unit = top > 0 ? 0.25 * 10 ** Math.floor(Math.log10(top / 4)) : 1;
	const raw =
		top > 0 ? Math.ceil(Number((top / 4 / unit).toFixed(6))) * unit : 1;
	const step = money ? raw : Math.max(1, Math.ceil(raw));
	const xy = data.map(
		(p, i) =>
			[(i * 720) / Math.max(1, n - 1), 200 - ((p?.value ?? 0) * 50) / step] as [
				number,
				number,
			],
	);
	const line = xy.length
		? `M0 ${xy[0]?.[1]}${xy
				.slice(1)
				.map(([x, y], i) => {
					const [u, v] = xy[i] ?? [0, 0];
					const w = (x - u) * 0.36;
					return ` C${u + w} ${v},${x - w} ${y},${x} ${y}`;
				})
				.join("")}`
		: "";
	const ticks = Math.min(n, 6);
	const tickLabel = (value: number) =>
		money ? `$${compact(value / 1_000_000)}` : compact(value);
	return (
		<div
			className="wchart"
			onPointerLeave={() => setHover(null)}
			onPointerMove={(event) => {
				const box = event.currentTarget.getBoundingClientRect();
				setHover(
					Math.max(
						0,
						Math.min(
							n - 1,
							Math.round(((event.clientX - box.left) / box.width) * (n - 1)),
						),
					),
				);
			}}
		>
			{[0, 1, 2, 3, 4].map((i) => (
				<div className="waxis" key={i} style={{ bottom: `${i * 25}%` }}>
					<span>{tickLabel(i * step)}</span>
				</div>
			))}
			{Array.from({ length: ticks }, (_, i) => {
				const index = Math.round((i * (n - 1)) / Math.max(1, ticks - 1));
				return (
					<b
						className="wx"
						key={index}
						style={{ left: `${(i * 100) / Math.max(1, ticks - 1)}%` }}
					>
						{dayLabel(data[index]?.day ?? "")}
					</b>
				);
			})}
			<svg viewBox="0 0 720 200" preserveAspectRatio="none" role="img">
				<title>{label}</title>
				<defs>
					<linearGradient id="wshade" x2="0" y2="1">
						<stop stopColor="#ff6841" stopOpacity=".33" />
						<stop offset="1" stopColor="#ff6841" stopOpacity=".01" />
					</linearGradient>
				</defs>
				<path d={`${line} L720 200H0Z`} fill="url(#wshade)" />
				<path
					d={line}
					stroke="#ff744c"
					fill="none"
					strokeWidth="2.6"
					vectorEffect="non-scaling-stroke"
				/>
			</svg>
			{hover !== null && data[hover] ? (
				<div
					className="wcursor"
					style={{ left: `${(hover * 100) / Math.max(1, n - 1)}%` }}
				>
					<div
						className="wtip"
						style={
							hover > n / 2
								? { transform: "translateX(calc(-100% - 16px))" }
								: undefined
						}
					>
						{dayLabel(data[hover]?.day ?? "")} ·{" "}
						{format(data[hover]?.value ?? 0)}
					</div>
				</div>
			) : null}
		</div>
	);
}

/** A ring of the top models and the rest. Pointing at a segment or a key
 * shows that model in the middle; clicking opens it. */
export function Ring({
	parts,
	count,
	onPick,
}: {
	parts: Array<{
		key: string;
		name: string;
		value: number;
		label: string;
		colour: string;
	}>;
	count: number;
	onPick: (index: number) => void;
}) {
	const [hover, setHover] = useState<number | null>(null);
	const sum = parts.reduce((total, part) => total + part.value, 0);
	const share = (value: number) => (sum > 0 ? value / sum : 0);
	// Each segment at least 2.5% of the ring, so a small model still shows.
	const shown = parts.map((part) =>
		sum > 0 && part.value > 0 ? Math.max(share(part.value), 0.025) : 0,
	);
	const scale = shown.reduce((a, b) => a + b, 0) || 1;
	const radius = 40;
	const around = 2 * Math.PI * radius;
	const gap = parts.filter((part) => part.value > 0).length > 1 ? 1.6 : 0;
	let offset = 0;
	const picked = hover === null ? undefined : parts[hover];
	const percent = (value: number) =>
		sum > 0 ? `${(share(value) * 100).toFixed(1)}%` : "—";
	return (
		<>
			<div className="wring">
				<svg viewBox="0 0 100 100" aria-hidden="true">
					<circle className="wring-track" cx="50" cy="50" r={radius} />
					{parts.map((part, i) => {
						const length = ((shown[i] ?? 0) / scale) * around;
						const from = offset;
						offset += length;
						if (length <= 0) return null;
						return (
							// biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; the key's buttons below do the same by keyboard.
							<circle
								key={part.key}
								cx="50"
								cy="50"
								r={radius}
								stroke={part.colour}
								strokeDasharray={`${Math.max(length - gap, 0.5)} ${around}`}
								strokeDashoffset={-from}
								className={
									hover === null ? undefined : hover === i ? "on" : "dim"
								}
								onPointerEnter={() => setHover(i)}
								onPointerLeave={() => setHover(null)}
								onClick={() => onPick(i)}
							/>
						);
					})}
				</svg>
				<div className="wring-mid" aria-live="polite">
					{picked ? (
						<>
							<b>{percent(picked.value)}</b>
							<small title={picked.name}>{picked.name}</small>
							<em>{picked.label}</em>
						</>
					) : (
						<>
							<b>{count}</b>
							<small>{count === 1 ? "model" : "models"}</small>
						</>
					)}
				</div>
			</div>
			<div className="wkeys">
				{parts.map((part, i) => (
					<button
						type="button"
						className={`wkey${hover === null ? "" : hover === i ? " on" : " dim"}`}
						key={part.key}
						onClick={() => onPick(i)}
						onPointerEnter={() => setHover(i)}
						onPointerLeave={() => setHover(null)}
						onFocus={() => setHover(i)}
						onBlur={() => setHover(null)}
					>
						<i style={{ color: part.colour }} />
						<em title={part.name}>{part.name}</em>
						<span>{percent(part.value)}</span>
						<b>{part.label}</b>
						<s
							style={{
								width: `${share(part.value) * 100}%`,
								background: part.colour,
							}}
						/>
					</button>
				))}
			</div>
		</>
	);
}

/** A model id as people say it: claude-opus-5-5 → Claude Opus 5.5,
 * gpt-6-sol → GPT-6 Sol. Ids it does not recognise come back as they are. */
export function modelName(id: string): string {
	const parts = id.split(/[-_]/).filter(Boolean);
	if (parts.length < 2) return id;
	const words: string[] = [];
	for (const part of parts) {
		const previous = words.at(-1);
		if (/^\d+(\.\d+)?$/.test(part) && previous !== undefined) {
			if (/\d$/.test(previous)) words[words.length - 1] = `${previous}.${part}`;
			else if (previous === "GPT") words[words.length - 1] = `GPT-${part}`;
			else words.push(part);
		} else if (/^gpt$/i.test(part)) words.push("GPT");
		else if (/^[a-z]+$/i.test(part))
			words.push(`${part.charAt(0).toUpperCase()}${part.slice(1)}`);
		else return id;
	}
	return words.join(" ");
}
