/** The website's line icons, drawn on a 16-unit grid like the app's. */
const D: Record<string, string> = {
	chart: "M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5",
	layers: "M1 5l7-4 7 4-7 4ZM1 8l7 4 7-4M1 11l7 4 7-4",
	sliders: "M1 5h3M7 5h8M1 11h8M12 11h3M4 3h3v4H4ZM9 9h3v4H9Z",
	export: "M8 2.5v7M5 6.5l3 3 3-3M3 11v2.5h10V11",
	terminal: "m3 5 3 3-3 3M8 11h5",
	shield: "M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z",
	arrow: "M2 8h12M9 3l5 5-5 5",
	close: "m4 4 8 8M12 4l-8 8",
	file: "M4 2h5l3 3v9H4zM9 2v3h3",
	folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
	plus: "M8 3v10M3 8h10",
	undo: "M5.5 4 3 6.5 5.5 9M3 6.5h6.5a3.5 3.5 0 0 1 0 7H7",
	grid: "M2 2h5v5H2ZM9 2h5v5H9ZM2 9h5v5H2ZM9 9h5v5H9Z",
	users:
		"M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M1 14a5 5 0 0 1 10 0M11 3q4 2 0 4M12 10q3 1 3 4",
	pulse: "M1 8h3l2-6 4 12 2-6h3",
	plug: "M6 2.5v3M10 2.5v3M4.5 5.5h7V8a3.5 3.5 0 0 1-7 0zM8 11.5v2",
	cloud: "M4 12a3 3 0 1 1 .5-6A4 4 0 0 1 12 7a2.5 2.5 0 1 1 0 5Z",
	memory: "M4 2.5h8v11l-4-2.5-4 2.5z",
	chat: "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z",
	external: "M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5",
	search: "M10.5 10.5 14 14M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0",
};

export type IconName = keyof typeof D | "copy" | "globe";

export function Icon({ name }: { name: IconName }) {
	return (
		<svg viewBox="0 0 16 16" className="ico" aria-hidden="true">
			{name === "copy" ? (
				<>
					<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1" />
					<path d="M3 10.5V3h7.5" />
				</>
			) : name === "globe" ? (
				<>
					<circle cx="8" cy="8" r="5.5" />
					<path d="M2.5 8h11M8 2.5c1.8 2 1.8 9 0 11M8 2.5c-1.8 2-1.8 9 0 11" />
				</>
			) : (
				<path d={D[name]} />
			)}
		</svg>
	);
}

/** The HitchQuill wordmark: the house, the Q with its two eyes, the name. */
export function Wordmark() {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			viewBox="0 0 1042 198"
			role="img"
			aria-label="HitchQuill"
		>
			<path
				fill="currentColor"
				fillRule="evenodd"
				d="M8 75L69 31V91H113V31L174 75V175H120V128H62V175H8Z"
			/>
			<path
				fill="currentColor"
				fillRule="evenodd"
				d="M264 168A81 81 0 1 1 295 144L311 184Z M235 140A45 45 0 1 0 235 50A45 45 0 1 0 235 140Z"
			/>
			<path
				fill="#FF3915"
				fillRule="evenodd"
				d="M212 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z M244 86a7 7 0 0 1 14 0v16a7 7 0 0 1-14 0Z"
			/>
			<g fill="currentColor" fillRule="evenodd">
				<path
					transform="translate(384 49)"
					d="M0 0H24V38H61V0H85V100H61V60H24V100H0Z"
				/>
				<path transform="translate(482 49)" d="M0 0H23V19H0Z M0 27H23V100H0Z" />
				<path
					transform="translate(513 49)"
					d="M11 8H34V27H51V46H34V73Q34 81 43 81H51V100H38Q11 100 11 75V46H0V27H11Z"
				/>
				<path
					transform="translate(569 49)"
					d="M75 55H52C50 48 45 45 38 45C28 45 22 53 22 63.5S28 82 38 82C45 82 50 79 52 72H75C72 90 58 102 38 102C16 102 0 86 0 63.5S16 25 38 25C58 25 72 37 75 55Z"
				/>
				<path
					transform="translate(654 49)"
					d="M0 0H23V36C28 29 36 25 45 25C62 25 72 37 72 56V100H49V60C49 50 45 45 37 45C28 45 23 51 23 61V100H0Z"
				/>
				<path
					transform="translate(735 49)"
					d="M53 -2C83 -2 106 20 106 50C106 64 101 75 93 84L112 104H81L74 98C68 101 61 102 53 102C23 102 0 80 0 50S23 -2 53 -2Z M53 20C36 20 24 33 24 50S36 80 53 80Q56 80 59 79L44 63H73L77 67Q82 60 82 50C82 33 70 20 53 20Z"
				/>
				<path
					transform="translate(853 49)"
					d="M0 27H23V67C23 77 27 82 35 82C44 82 49 76 49 66V27H72V100H49V91C44 98 36 102 27 102C10 102 0 90 0 71Z"
				/>
				<path transform="translate(938 49)" d="M0 0H23V19H0Z M0 27H23V100H0Z" />
				<path transform="translate(974 49)" d="M0 0H23V100H0Z" />
				<path transform="translate(1010 49)" d="M0 0H23V100H0Z" />
			</g>
		</svg>
	);
}
