// One orchestration on its page, as the shell's Orchestrations screen draws it
// (library.js `orchestrationDetail`): its progress and what needs you, the map
// of its steps round the coordination hub, and the picked step with
// everything the full orchestration tab shows for it. The parts come from
// orchestration-ui.mjs, which the shell's pages share.
import { campus } from "@media/headquarters/art.js";
import {
	orchestrationMapParts,
	setOrchestration,
} from "@media/orchestration-ui.mjs";
import { art, button, chip, h, icon, iconButton } from "./parts.js";

/** Where up to five stations stand round the hub, in percent. */
const STATION_SPOTS = [
	[[76, 53]],
	[
		[21, 46],
		[79, 46],
	],
	[
		[20, 43],
		[79, 41],
		[63, 77],
	],
	[
		[20, 28],
		[79, 28],
		[79, 73],
		[20, 73],
	],
	[
		[18, 26],
		[51, 16],
		[82, 28],
		[80, 74],
		[19, 74],
	],
];

/** The map's look for a step, from the full tab's kind for it. */
export const MAP_KIND = {
	done: ["complete", "ok"],
	running: ["running", "blue"],
	waiting: ["paused", "warm"],
	failed: ["failed", "fail"],
	idle: ["waiting", ""],
};

const FINISHED = ["done", "incomplete", "failed", "cancelled"];

/**
 * @param {any} item the list item, with `full`
 * @param {{
 *   business: boolean, now: number,
 *   pick: { step?: string, page?: number },
 *   render: () => void,
 *   back: () => void,
 *   stop: () => void,
 *   stopping: boolean,
 *   openChat: (sessionId: string) => void,
 *   retry: (childId: string) => void,
 *   view: "map" | "grid",
 *   setView: (view: "map" | "grid") => void,
 *   grid: () => HTMLElement,
 * }} options
 */
export function orchestrationDetail(item, options) {
	const { pick } = options;
	setOrchestration(item.full, { business: options.business, now: options.now });
	const parts = orchestrationMapParts(
		pick.step === "parent" ? undefined : pick.step,
	);
	const steps = parts.waves.flatMap((wave) => wave.steps);
	const back = button("All orchestrations", options.back, {
		kind: "t-ghost lib-back",
		iconName: "chevron-left",
		key: "orch-back",
	});
	const running = !item.stopped && !FINISHED.includes(parts.state);
	const head = h(
		"div",
		{ class: "lib-page-head lib-detail-head" },
		h(
			"div",
			{ class: "lib-page-heading" },
			h(
				"div",
				{ class: "lib-eyebrow" },
				"ORCHESTRATION · ",
				h("span", { text: parts.stateWord.toUpperCase() }),
				item.folderName && !options.business
					? h("span", { text: ` · ${item.folderName.toUpperCase()}` })
					: null,
			),
			h("h1", { class: "lib-page-title" }, item.title || "Orchestration"),
			item.objective
				? h("p", { class: "lib-page-about orch-about" }, item.objective)
				: null,
		),
		h(
			"div",
			{ class: "lib-toolbar-actions" },
			h(
				"div",
				{
					class: "orch-view-switch",
					role: "group",
					"aria-label": "Show as",
				},
				["map", "grid"].map((view) =>
					button(view === "map" ? "Map" : "Grid", () => options.setView(view), {
						kind: options.view === view ? "is-on" : "t-ghost",
						iconName: view === "map" ? "orchestration" : "board",
						key: `orch-view:${view}`,
						title:
							view === "map"
								? "The steps round the coordination hub"
								: "Every chat of this orchestration side by side",
					}),
				),
			),
			running && item.parentSessionId
				? button(options.stopping ? "Stopping…" : "Stop", options.stop, {
						iconName: "stop",
						key: "orch-stop",
						title: "Stop every step; each step's work is saved as a commit",
						disabled: options.stopping,
					})
				: null,
			button(
				"Coordination chat",
				() => item.parentSessionId && options.openChat(item.parentSessionId),
				{
					kind: "t-primary",
					iconName: "chat",
					key: "orch-chat",
					disabled: !item.parentSessionId,
				},
			),
		),
	);
	const top = [back, head, parts.overview, parts.needs, parts.summary];
	if (options.view === "grid") return [...top, options.grid()];
	if (!steps.length)
		return [
			...top,
			h(
				"div",
				{ class: "crew-layout crew-layout-empty" },
				h(
					"div",
					{ class: "lib-panel-box lib-empty" },
					h("p", {
						text: "No steps yet. The coordination chat is planning them.",
					}),
				),
				h("aside", { class: "station-inspector orch-inspector" }, parts.parent),
			),
		];
	const pages = Math.max(1, Math.ceil(steps.length / 5));
	const parentPicked = pick.step === "parent";
	const index = Math.max(
		0,
		steps.findIndex((step) => step.id === parts.picked),
	);
	const page = Math.min(pick.page ?? Math.floor(index / 5), pages - 1);
	const start = page * 5;
	const shown = steps.slice(start, start + 5);
	const spots = STATION_SPOTS[shown.length - 1];
	const complete = steps.filter((step) => step.kind === "done").length;
	const planned = steps.filter((step) => step.planned).length;
	const choose = (step) => {
		pick.step = step.id;
		options.render();
	};
	const svgNs = "http://www.w3.org/2000/svg";
	const paths = document.createElementNS(svgNs, "svg");
	paths.setAttribute("class", "handoff-paths");
	paths.setAttribute("viewBox", "0 0 100 100");
	paths.setAttribute("preserveAspectRatio", "none");
	paths.setAttribute("aria-hidden", "true");
	shown.forEach((step, i) => {
		const [x, y] = spots[i];
		const path = document.createElementNS(svgNs, "path");
		path.setAttribute("class", MAP_KIND[step.kind]?.[0] ?? "waiting");
		path.setAttribute(
			"d",
			`M50 50 L${(50 + x) / 2} ${50 + (y - 50) * 0.22} L${x} ${y}`,
		);
		paths.append(path);
	});
	const hub = h(
		"button",
		{
			type: "button",
			class: `station hub-station${parentPicked ? " station-selected" : ""}`,
			style: { "--x": "50%", "--y": "50%" },
			"aria-pressed": parentPicked ? "true" : "false",
			"aria-label": "The orchestrator",
			"data-key": "orch-hub",
			onclick: () => {
				pick.step = "parent";
				options.render();
			},
		},
		art(campus(2, "alert", false, "hub")),
		h(
			"span",
			{ class: "station-label" },
			icon("orchestration", { size: "sm" }),
			"Coordination hub",
		),
	);
	const stations = shown.map((step, i) => {
		const [x, y] = spots[i];
		const kind = MAP_KIND[step.kind]?.[0] ?? "waiting";
		const selected = !parentPicked && start + i === index;
		return h(
			"button",
			{
				type: "button",
				class: `station ${kind}${selected ? " station-selected" : ""}${step.planned ? " station-planned" : ""}`,
				style: { "--x": `${x}%`, "--y": `${y}%` },
				"aria-pressed": selected ? "true" : "false",
				"aria-label": `${step.title} · ${step.label}`,
				"data-key": `orch-station:${step.id}`,
				onclick: () => choose(step),
			},
			art(
				campus(
					1,
					kind === "running"
						? "working"
						: kind === "paused"
							? "alert"
							: "ready",
					false,
					`station-${i}`,
				),
			),
			h("span", { class: "station-label" }, h("i"), h("span", {}, step.title)),
		);
	});
	const pager =
		pages > 1
			? h(
					"div",
					{ class: "map-pagination" },
					iconButton(
						"chevron-left",
						"Previous stations",
						() => {
							pick.page = Math.max(0, page - 1);
							options.render();
						},
						{ key: "orch-prev" },
					),
					h("span", {
						text: `${start + 1}–${start + shown.length} / ${steps.length}`,
					}),
					iconButton(
						"chevron-right",
						"Next stations",
						() => {
							pick.page = Math.min(pages - 1, page + 1);
							options.render();
						},
						{ key: "orch-next" },
					),
				)
			: null;
	const legend = h(
		"div",
		{ class: "map-legend" },
		[
			["complete", "Complete"],
			["running", "Running"],
			["paused", "Needs you"],
			["failed", "Failed"],
			["waiting", "Waiting"],
		].map(([kind, word]) => h("span", {}, h("i", { class: kind }), word)),
	);
	const map = h(
		"section",
		{ class: "crew-campus", "aria-label": "Orchestration map" },
		h(
			"header",
			{},
			h("h2", { text: "Orchestration map" }),
			h("span", {
				text: `${complete} of ${steps.length - planned} complete${planned ? ` · ${planned} planned` : ""}`,
			}),
		),
		h("div", { class: "campus-ground" }, paths, hub, stations),
		pager,
		legend,
	);
	// The plan in waves: a step starts once what it waits for has finished.
	const plan = h(
		"section",
		{ class: "orch-plan" },
		h("h3", { text: "Execution plan" }),
		parts.waves.map((wave) =>
			h(
				"div",
				{ class: "orch-plan-wave" },
				wave.label
					? h("p", { class: "orch-wave-label", text: wave.label })
					: null,
				h(
					"ol",
					{ class: "crew-steps" },
					wave.steps.map((step) => {
						const [kind, tone] = MAP_KIND[step.kind] ?? ["waiting", ""];
						const i = steps.indexOf(step);
						return h(
							"li",
							{},
							h(
								"button",
								{
									type: "button",
									class: !parentPicked && i === index ? "selected" : "",
									"data-key": `orch-plan:${step.id}`,
									onclick: () => {
										pick.page = Math.floor(i / 5);
										choose(step);
									},
								},
								h("span", {}, h("i", { class: kind }), step.title),
								chip(step.label, tone),
							),
						);
					}),
				),
			),
		),
	);
	// A step that finished can still be run again with the same brief.
	const picked = steps[index];
	const panel = parentPicked ? [parts.parent] : parts.step;
	if (!parentPicked && picked && !picked.planned && picked.kind === "done")
		panel
			.find((node) => node.classList?.contains("orch-sel-actions"))
			?.append(
				button("Retry step", () => options.retry(picked.id), {
					iconName: "refresh",
					key: "orch-step-retry",
					title: "A fresh attempt in the same worktree, with the same brief",
				}),
			);
	const inspector = h(
		"aside",
		{ class: "station-inspector orch-inspector" },
		...panel,
		plan,
	);
	return [...top, h("div", { class: "crew-layout" }, map, inspector)];
}
