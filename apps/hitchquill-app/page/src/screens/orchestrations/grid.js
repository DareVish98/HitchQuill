// The orchestration on a grid: the orchestrator and every step side by side,
// one tile each, as HitchQuill Code's Grid shows them ("Open on grid"). A tile
// has its state, what it is doing or asks, the last prompt and answer, and
// answers its question or approval in place.
import { excerptParts, questionOptions, tilePill } from "@media/grid-ui.mjs";
import {
	attentionLine,
	dotState,
	isRunning,
	needsYou,
} from "@media/multi-chat-ui.mjs";
import { button, h, iconButton } from "./parts.js";

/** "2 need you · 3 running", or "Nothing running". */
export function gridSummary(tiles) {
	const need = tiles.filter((tile) => needsYou(tile)).length;
	const running = tiles.filter((tile) => isRunning(tile)).length;
	const parts = [];
	if (need) parts.push([`${need} need${need === 1 ? "s" : ""} you`, true]);
	if (running) parts.push([`${running} running`, false]);
	if (!parts.length) parts.push(["Nothing running", false]);
	return parts;
}

/** Parent first, then the steps, as tiles. */
export function gridTiles(full, business) {
	if (!full) return [];
	const parent = {
		...(full.parent || {}),
		id: full.parentSessionId,
		title: business ? "HitchQuill" : "Orchestrator",
		status: full.parentStatus,
		model: full.parentModel,
		exchange: undefined,
		preview: full.parentPreview,
		isParent: true,
	};
	return [
		...(full.parentSessionId ? [parent] : []),
		...(full.children || []).map((child) => ({ ...child, isParent: false })),
	];
}

function excerpt(text, limit) {
	return h(
		"span",
		{},
		excerptParts(text, limit).map((part) =>
			part.code ? h("code", { text: part.text }) : part.text,
		),
	);
}

/**
 * @param {any} full the orchestration as the map draws it
 * @param {{
 *   business: boolean, now: number,
 *   state: { focused?: string },
 *   render: () => void,
 *   openChat: (sessionId: string) => void,
 *   answer: (tile: any, text: string) => void,
 *   decide: (tile: any, approved: boolean) => void,
 * }} options
 */
export function orchestrationGrid(full, options) {
	const tiles = gridTiles(full, options.business);
	const focused = tiles.find((tile) => tile.id === options.state.focused);
	const shown = focused ? [focused] : tiles;
	const columns = Math.max(1, Math.ceil(Math.sqrt(shown.length)));
	const summary = h(
		"span",
		{ class: "orch-grid-summary" },
		gridSummary(tiles).flatMap(([text, attention], index) => [
			index ? " · " : "",
			h("span", { class: attention ? "attention" : "", text }),
		]),
	);
	const grid = h(
		"div",
		{
			class: "orch-grid",
			style: { "--columns": String(columns) },
			role: "list",
		},
		shown.map((tile) => gridTile(tile, options, Boolean(focused))),
	);
	return h(
		"section",
		{ class: "orch-grid-box", "aria-label": "Grid" },
		h(
			"header",
			{ class: "orch-grid-head" },
			h("h2", { text: "Grid" }),
			summary,
			focused
				? button(
						"Show every tile",
						() => {
							options.state.focused = undefined;
							options.render();
						},
						{ kind: "t-ghost", iconName: "restore", key: "grid-restore" },
					)
				: null,
		),
		tiles.length
			? grid
			: h("p", { class: "orch-muted", text: "No chats yet." }),
	);
}

function gridTile(tile, options, alone) {
	const pill = tilePill(tile, options.now);
	const attention = attentionLine(tile);
	const head = h(
		"div",
		{ class: "orch-tile-head" },
		h("span", { class: "t-dot", "data-state": dotState(tile) }),
		h("span", { class: "orch-tile-title", text: tile.title || "Chat" }),
		pill.text
			? h("span", {
					class: "t-pill",
					"data-state": pill.state,
					text: pill.text,
				})
			: null,
		iconButton(
			alone ? "restore" : "maximize",
			alone ? "Show every tile" : "Maximise tile",
			() => {
				options.state.focused = alone ? undefined : tile.id;
				options.render();
			},
			{ key: `grid-max:${tile.id}` },
		),
	);
	const body = h("div", { class: "orch-tile-body" });
	if (attention)
		body.append(h("p", { class: "orch-tile-attn", text: attention }));
	else if (tile.held && tile.after?.length)
		body.append(
			h("p", {
				class: "orch-muted",
				text: `Waits for ${tile.after.map((step) => step.title).join(", ")}`,
			}),
		);
	else if (tile.activity)
		body.append(h("p", { class: "orch-muted", text: tile.activity }));
	const exchange = tile.exchange;
	if (exchange?.user)
		body.append(
			h(
				"div",
				{ class: "orch-tile-said orch-tile-user" },
				excerpt(exchange.user, alone ? 1200 : 200),
			),
		);
	const answer =
		exchange?.assistant || tile.report || tile.preview || tile.brief;
	if (answer)
		body.append(
			h(
				"div",
				{ class: "orch-tile-said" },
				excerpt(answer, alone ? 3000 : 320),
			),
		);
	if (!attention && !answer && !exchange?.user)
		body.append(h("p", { class: "orch-muted", text: "Nothing said yet." }));
	const waiting = waitingRow(tile, options);
	return h(
		"article",
		{
			class: `orch-tile${needsYou(tile) ? " needs" : ""}`,
			role: "listitem",
			"data-key": `grid-tile:${tile.id}`,
		},
		head,
		body,
		waiting,
		h(
			"div",
			{ class: "orch-card-actions orch-tile-foot" },
			button("Open chat", () => options.openChat(tile.id), {
				key: `grid-open:${tile.id}`,
			}),
		),
	);
}

/** The tile's question or approval, answered in place. */
function waitingRow(tile, options) {
	if (tile.question?.requestId) {
		if (tile.question.count > 1)
			return h(
				"div",
				{ class: "orch-question-options" },
				button(
					`Answer ${tile.question.count} questions…`,
					() => options.openChat(tile.id),
					{ kind: "t-primary" },
				),
			);
		return h(
			"div",
			{ class: "orch-question-options" },
			questionOptions(tile.question).map((option) =>
				button(option, () => options.answer(tile, option), {
					key: `grid-answer:${tile.id}:${option}`,
				}),
			),
		);
	}
	if (tile.approval?.requestId)
		return h(
			"div",
			{ class: "orch-question-options" },
			button("Allow", () => options.decide(tile, true), {
				kind: "t-primary",
				key: `grid-allow:${tile.id}`,
			}),
			button("Deny", () => options.decide(tile, false), {
				kind: "t-ghost",
				key: `grid-deny:${tile.id}`,
			}),
		);
	return null;
}
