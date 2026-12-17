// HitchQuill webview icon set: 16px, 1.5 stroke, drawn to sit beside codicons in
// native views. Webviews cannot load the workbench codicon font, so every
// surface takes its icons from here instead of unicode glyphs.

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

/** Names available to callers; tests use this to catch typos. */
export const ICON_NAMES = Object.freeze(Object.keys(PATHS));

/** SVG markup for an icon. `label` makes it meaningful; otherwise it is hidden from AT. */
export function iconSvg(name, { size = "md", label = "" } = {}) {
	const body = PATHS[name] ?? PATHS.info;
	const cls = size === "sm" ? "t-icon t-icon-sm" : "t-icon";
	const a11y = label
		? `role="img" aria-label="${String(label).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}"`
		: 'aria-hidden="true" focusable="false"';
	return `<svg class="${cls}" viewBox="0 0 16 16" ${a11y}>${body}</svg>`;
}

/** DOM element version for code that builds nodes with createElement. */
export function icon(name, options = {}) {
	const template = document.createElement("template");
	template.innerHTML = iconSvg(name, options);
	return template.content.firstElementChild;
}
