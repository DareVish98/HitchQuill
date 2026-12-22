// The Changes tab: the chat's Jira tickets and merge requests first (each
// merge request with its pipeline pill and card), then the "Files changed"
// fold with the scope menu and each file's diff, the sub-agents and
// background processes, and where the branch stands. A port of the same tab
// in HitchQuill Code's Review panel (media/review.js).
import { ciDuration, ciGraphColumns, ciGraphStages } from "@media/ci-graph.mjs";
import { renderDiff } from "@media/diff-render.mjs";
import {
	basename,
	changeBar,
	count,
	el,
	icon,
	iconButton,
	rowButton,
	SCOPES,
	statusMark,
	textButton,
	totals,
} from "./ui.js";

/** @typedef {import("./pane.js").ReviewPane} Pane */

function scopeMenu(/** @type {Pane} */ pane, changes) {
	const files = changes.files?.length ?? 0;
	const details = el("details", "rv-scope");
	const summary = el("summary", "rv-scope-toggle");
	summary.setAttribute("aria-label", `Change scope: ${changes.scope}`);
	const caret = el("span", "rv-caret", "▾");
	caret.setAttribute("aria-hidden", "true");
	summary.append(
		files
			? `${count.format(files)} file${files === 1 ? "" : "s"} · ${changes.scope} `
			: `No changes · ${changes.scope} `,
		caret,
	);
	const menu = el("div", "t-menu rv-menu");
	menu.setAttribute("role", "menu");
	menu.setAttribute("aria-label", "Show changes from");
	for (const scope of SCOPES) {
		const item = el("button", "rv-menu-item");
		item.type = "button";
		item.setAttribute("role", "menuitemradio");
		item.setAttribute("aria-checked", String(scope === changes.scope));
		item.append(
			scope === changes.scope
				? icon("check", { size: "sm" })
				: el("span", "rv-menu-pad"),
			scope[0].toUpperCase() + scope.slice(1),
		);
		item.addEventListener("click", () => {
			details.open = false;
			pane.state.scopeMenuOpen = false;
			if (scope !== changes.scope) pane.act({ type: "scope", scope });
		});
		menu.append(item);
	}
	// A redraw while it is open keeps it open.
	details.open = Boolean(pane.state.scopeMenuOpen);
	summary.setAttribute("aria-expanded", String(details.open));
	details.addEventListener("toggle", () => {
		const reopened = details.open && pane.state.scopeMenuOpen;
		pane.state.scopeMenuOpen = details.open;
		summary.setAttribute("aria-expanded", String(details.open));
		if (details.open && !reopened)
			/** @type {HTMLElement | null} */ (
				menu.querySelector("[aria-checked=true]")
			)?.focus();
	});
	menu.addEventListener("keydown", (event) => {
		const items = [...menu.querySelectorAll("button")];
		const index = items.indexOf(
			/** @type {HTMLButtonElement} */ (pane.shadow.activeElement),
		);
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			items[(index + step + items.length) % items.length]?.focus();
		} else if (event.key === "Escape") {
			details.open = false;
			summary.focus();
		}
	});
	summary.setAttribute("aria-expanded", "false");
	summary.setAttribute("aria-haspopup", "menu");
	details.append(summary, menu);
	return details;
}

/** A file's diff: the one the chat recorded, or Git's, read when opened. */
export function diffBody(/** @type {Pane} */ pane, file, mode) {
	if (file.unified) return renderDiff(file, mode);
	const read = pane.diffFor(file.path);
	if (read?.unified)
		return renderDiff({ ...file, unified: read.unified }, mode);
	return el(
		"p",
		"rv-diff-none",
		read?.error
			? `Couldn't read this change: ${read.error}`
			: read?.unified === ""
				? "Git shows no difference for this file now."
				: "Reading the change…",
	);
}

function diffBlock(/** @type {Pane} */ pane, file) {
	const state = pane.state;
	const block = el("div", "rv-diff");
	const head = el("div", "rv-diff-head");
	head.append(el("code", "rv-diff-path", file.path));
	const modes = el("div", "rv-seg");
	modes.setAttribute("role", "group");
	modes.setAttribute("aria-label", "Diff layout");
	if (state.wide)
		for (const [mode, label] of [
			["unified", "Unified"],
			["split", "Split"],
		]) {
			const button = el("button", "rv-seg-button", label);
			button.type = "button";
			button.setAttribute("aria-pressed", String(state.diffMode === mode));
			button.addEventListener("click", () => pane.setDiffMode(mode));
			modes.append(button);
		}
	head.append(
		...(state.wide ? [modes] : []),
		iconButton("copy", "Copy path", () => pane.copy(file.path)),
	);
	block.append(
		head,
		diffBody(pane, file, state.wide ? state.diffMode : "unified"),
	);
	return block;
}

function fileRow(/** @type {Pane} */ pane, file, selected) {
	const wrap = el("div", `rv-change${selected ? " rv-selected" : ""}`);
	wrap.setAttribute("role", "listitem");
	const row = el("div", "rv-file rv-change-row");
	const open = el("button", "rv-file-open rv-change-open");
	open.type = "button";
	open.setAttribute("aria-expanded", String(selected));
	open.title = selected ? "Hide the diff" : `Show the diff for ${file.path}`;
	const text = String(file.path);
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	const dir = at < 0 ? "" : text.slice(0, at);
	const name = at < 0 ? text : text.slice(at + 1);
	const who = el("span", "rv-change-who");
	who.append(
		el("span", "rv-caret", selected ? "▾" : "▸"),
		statusMark(file.status),
		el("code", "rv-path", name),
	);
	if (dir) {
		const where = el("span", "rv-change-dir");
		where.append(el("bdi", "", dir));
		who.append(where);
	}
	open.append(who, totals(file.added, file.deleted), changeBar(file));
	open.addEventListener("click", () => {
		pane.state.openPath = selected ? null : file.path;
		pane.state.revealOpened = !selected;
		if (!selected && !file.unified) pane.loadDiff(file.path);
		pane.render();
	});
	const tools = el("span", "rv-file-tools");
	tools.append(
		iconButton("file", `Open ${basename(file.path)}`, () =>
			pane.act({ type: "openFile", path: file.path }),
		),
		iconButton("folder-open", "Show in folder", () =>
			pane.act({ type: "revealFile", path: file.path }),
		),
	);
	row.append(open, tools);
	wrap.append(row);
	if (selected) wrap.append(diffBlock(pane, file));
	return wrap;
}

const MERGE_REQUEST_STATE_TEXT = {
	open: "Open",
	draft: "Draft",
	merged: "Merged",
	closed: "Closed",
};
const MR_ROWS_SHOWN = 5;
const MR_ICONS = {
	open: "merge-request",
	draft: "merge-request",
	merged: "merged",
	closed: "merge-request",
};
const CI_TEXT = {
	passed: "Passed",
	running: "Running",
	failed: "Failed",
	warnings: "Warnings",
	manual: "Manual",
	none: "No CI",
};
const CI_ICONS = {
	passed: "ci-passed",
	running: "ci-running",
	failed: "ci-failed",
	warnings: "ci-warning",
	manual: "ci-manual",
	none: "ci-none",
};
const CI_JOB_TEXT = {
	failed: "failed",
	warning: "allowed to fail",
	running: "running",
	pending: "waiting",
	passed: "passed",
};
const CI_JOB_ICONS = {
	failed: "ci-failed",
	warning: "ci-warning",
	running: "ci-running",
	pending: "clock",
	passed: "ci-passed",
};
let tipCount = 0;

/** Opens the card where there is room: under the pill, or over it when the
 * window is short, right-aligned to the pill and kept inside the window.
 * Fixed positioning keeps the pane's scrolling from clipping it. */
export function placeCiTip(/** @type {HTMLElement} */ wrap) {
	const pill = wrap.querySelector(".rv-ci-pill, .rv-tk-link");
	const tip = /** @type {HTMLElement | null} */ (
		wrap.querySelector(".rv-ci-tip")
	);
	if (!pill || !tip) return;
	const margin = 8;
	const gap = 6;
	const bounds = pill.getBoundingClientRect();
	// The card stays inside the pane, as it stays inside the shell's panel.
	const root = tip.getRootNode();
	const pane =
		root instanceof ShadowRoot
			? root.host.getBoundingClientRect()
			: { left: 0, width: document.documentElement.clientWidth };
	const viewLeft = pane.left;
	const viewWidth = pane.width;
	const viewHeight = window.innerHeight;
	const stages = Number(tip.dataset.stages) || 0;
	const wanted = stages ? Math.min(960, Math.max(320, stages * 240 + 24)) : 272;
	const width = Math.min(wanted, viewWidth - margin * 2);
	tip.style.width = `${width}px`;
	tip.style.maxHeight = "";
	const graph = /** @type {HTMLElement | null} */ (
		tip.querySelector(".rv-ci-graph")
	);
	graph?.style.removeProperty("--ci-col-max");
	const natural = tip.offsetHeight;
	const below = viewHeight - bounds.bottom - gap - margin;
	const above = bounds.top - gap - margin;
	const under = below >= natural || below >= above;
	const room = Math.max(120, under ? below : above);
	tip.style.maxHeight = `${room}px`;
	if (graph) {
		const cap = graph.clientHeight - 10;
		if (cap > 80) graph.style.setProperty("--ci-col-max", `${cap}px`);
	}
	const height = Math.min(natural, room);
	tip.style.top = `${under ? bounds.bottom + gap : bounds.top - gap - height}px`;
	tip.style.left = `${viewLeft + Math.max(margin, Math.min(bounds.right - viewLeft - width, viewWidth - width - margin))}px`;
	tip.dataset.placement = under ? "below" : "above";
}

function pointerOnCard(
	/** @type {Pane} */ pane,
	/** @type {HTMLElement} */ wrap,
) {
	const pointer = pane.state.pointer;
	if (!pointer) return false;
	const gap = 8;
	for (const node of [
		wrap.querySelector(".rv-ci-pill, .rv-tk-link"),
		wrap.querySelector(".rv-ci-tip"),
	]) {
		const box = node?.getBoundingClientRect();
		if (
			box &&
			pointer.x >= box.left - gap &&
			pointer.x <= box.right + gap &&
			pointer.y >= box.top - gap &&
			pointer.y <= box.bottom + gap
		)
			return true;
	}
	return false;
}

function restoreCiScroll(
	/** @type {Pane} */ pane,
	/** @type {HTMLElement} */ tip,
) {
	const graph = tip.querySelector(".rv-ci-graph");
	if (graph) graph.scrollLeft = pane.state.ciScroll.left;
	for (const [col, top] of Object.entries(pane.state.ciScroll.cols)) {
		const list = tip.querySelector(`[data-col="${col}"]`);
		if (list) list.scrollTop = /** @type {number} */ (top);
	}
}

/** A merge request's pipeline as a small pill. Hovering or focusing it opens
 * a card with the pipeline's graph (Retry and Play on its jobs) or the jobs
 * worth a look, and links to the full view and the pipeline. */
function ciPill(/** @type {Pane} */ pane, ci, mrLabel, scope) {
	if (!ci || !CI_TEXT[ci.status]) return undefined;
	const state = pane.state;
	const wrap = el("span", "rv-ci");
	const url =
		typeof ci.pipelineUrl === "string" && /^https?:\/\//.test(ci.pipelineUrl)
			? ci.pipelineUrl
			: undefined;
	const pill = url ? el("a", "rv-ci-pill") : el("span", "rv-ci-pill");
	if (url) /** @type {HTMLAnchorElement} */ (pill).href = url;
	else pill.tabIndex = 0;
	pill.dataset.status = ci.status;
	pill.append(
		icon(CI_ICONS[ci.status], { size: "sm" }),
		el("span", "", CI_TEXT[ci.status]),
	);
	pill.setAttribute(
		"aria-label",
		`${mrLabel}: pipeline ${CI_TEXT[ci.status].toLowerCase()}`,
	);
	wrap.append(pill);
	if (ci.status === "none" && !ci.stages?.length) return wrap;
	if (!ci.jobs?.length && !ci.pipelineId && !ci.stages?.length) return wrap;
	const tip = el("div", "rv-ci-tip");
	tip.id = `rv-ci-tip-${++tipCount}`;
	tip.setAttribute("role", "tooltip");
	pill.setAttribute("aria-describedby", tip.id);
	const head = el("div", "rv-ci-tip-head");
	head.append(
		el("strong", "", ci.pipelineId ? `Pipeline ${ci.pipelineId}` : "Pipeline"),
	);
	if (ci.status === "running" && ci.total)
		head.append(el("span", "", `${ci.unfinished} of ${ci.total} jobs left`));
	tip.append(head);
	const stages = ciGraphStages(ci);
	if (stages) {
		tip.dataset.stages = String(ciGraphColumns(stages));
		tip.append(pane.ciGraph(stages, scope));
	} else if (ci.jobs?.length) {
		const list = el("div", "rv-ci-jobs");
		if (ci.jobs.length > 7) {
			list.tabIndex = 0;
			list.setAttribute("role", "group");
			list.setAttribute("aria-label", "Jobs");
		}
		for (const job of ci.jobs) {
			const row = el("div", "rv-ci-job");
			row.dataset.status = job.status;
			const took = job.status === "running" ? ciDuration(job.seconds) : "";
			const label = CI_JOB_TEXT[job.status] ?? job.status;
			row.append(
				icon(CI_JOB_ICONS[job.status] ?? "circle", { size: "sm" }),
				el("span", "rv-ci-job-name", job.name),
				el("span", "rv-ci-job-state", took ? `${label} · ${took}` : label),
			);
			list.append(row);
		}
		if (ci.moreJobs > 0)
			list.append(el("div", "rv-ci-more", `+${ci.moreJobs} more`));
		tip.append(list);
	}
	const approval =
		ci.approved === true
			? "Approved"
			: ci.approved === false
				? "Not approved"
				: "";
	if (url || approval || (scope?.url && stages)) {
		const foot = el("div", "rv-ci-foot");
		if (scope?.url && stages) {
			const expand = el("button", "rv-ci-expand", "Open full view");
			expand.type = "button";
			expand.title = "Open the whole pipeline over the window";
			expand.addEventListener("click", () =>
				pane.act({ type: "ciExpand", url: scope.url }),
			);
			foot.append(expand);
			if (approval || url) foot.append(" · ");
		}
		if (approval) foot.append(approval);
		if (approval && url) foot.append(" · ");
		if (url) {
			const open = el("a", "rv-ci-open", "Open pipeline");
			open.href = url;
			foot.append(open);
		}
		tip.append(foot);
	}
	wrap.append(tip);
	const show = () => {
		if (state.ciTipKey !== mrLabel) state.ciScroll = { left: 0, cols: {} };
		state.ciTipKey = mrLabel;
		wrap.dataset.open = "1";
		state.ciTipOpen = wrap;
		placeCiTip(wrap);
		restoreCiScroll(pane, tip);
	};
	const close = () => {
		delete wrap.dataset.open;
		if (state.ciTipKey === mrLabel) state.ciTipKey = undefined;
	};
	const hideUnlessInUse = () =>
		setTimeout(() => {
			if (!wrap.isConnected) return;
			if (!wrap.matches(":hover, :focus-within")) close();
		}, 0);
	wrap.addEventListener("pointerenter", show);
	wrap.addEventListener("focusin", show);
	wrap.addEventListener("pointerleave", hideUnlessInUse);
	wrap.addEventListener("focusout", hideUnlessInUse);
	wrap.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || !wrap.dataset.open) return;
		close();
		/** @type {HTMLElement | null} */ (pane.shadow.activeElement)?.blur();
	});
	// Redrawn while its card was open: open the new one in its place, and keep
	// it while the pointer is still on it.
	if (state.ciTipKey === mrLabel)
		requestAnimationFrame(() => {
			if (!wrap.isConnected) return;
			show();
			if (!wrap.matches(":hover, :focus-within") && !pointerOnCard(pane, wrap))
				close();
		});
	return wrap;
}

function approvalNote(ci) {
	if (typeof ci?.approved !== "boolean") return undefined;
	const note = el(
		"span",
		"rv-mr-approval",
		ci.approved ? "Approved" : "Not approved",
	);
	note.dataset.approved = String(ci.approved);
	note.prepend(icon(ci.approved ? "ci-passed" : "clock", { size: "sm" }));
	return note;
}

function boxHead(title, countText, open, toggle) {
	const head = el("button", "rv-mr-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(open));
	head.append(
		el("span", "", title),
		el("span", "rv-mr-count", countText),
		icon(open ? "chevron-down" : "chevron-right", { size: "sm" }),
	);
	head.addEventListener("click", toggle);
	return head;
}

/** Every merge request the chat raised or worked on, in any repository. */
function mergeRequestBox(/** @type {Pane} */ pane, snapshot) {
	const list = snapshot.mergeRequests ?? [];
	if (!list.length) return undefined;
	const state = pane.state;
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", "Merge requests");
	box.append(
		boxHead(
			"Merge requests",
			String(list.length),
			state.mergeRequestsOpen,
			() => {
				state.mergeRequestsOpen = !state.mergeRequestsOpen;
				pane.render();
			},
		),
	);
	if (!state.mergeRequestsOpen) return box;
	const rows = el("ul", "rv-mrs");
	for (const mr of state.mergeRequestsAll
		? list
		: list.slice(0, MR_ROWS_SHOWN)) {
		const item = el("li", "rv-mr");
		const mrState = mr.state ?? "open";
		const mark = el("span", "rv-mr-icon");
		mark.dataset.state = mrState;
		mark.setAttribute("aria-hidden", "true");
		mark.append(icon(MR_ICONS[mrState] ?? "merge-request", { size: "md" }));
		const text = el("span", "rv-mr-text");
		const link = el("a", "rv-mr-title", mr.title || mr.label);
		link.href = mr.url;
		link.title = mr.title ? `${mr.title}\n${mr.url}` : mr.url;
		const sub = el(
			"span",
			"rv-mr-sub",
			mr.state
				? `${mr.label} · ${MERGE_REQUEST_STATE_TEXT[mr.state] ?? mr.state}`
				: mr.label,
		);
		const approval =
			mrState === "open" || mrState === "draft"
				? approvalNote(mr.ci)
				: undefined;
		if (approval) sub.append(" · ", approval);
		text.append(link, sub);
		item.append(mark, text);
		const remove = () => pane.act({ type: "removeMergeRequest", url: mr.url });
		item.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			void pane.contextMenu(mr.label, [
				{ label: "Open merge request", run: () => pane.openLink(mr.url) },
				{ label: "Remove from this list", run: remove },
			]);
		});
		const pill = ciPill(
			pane,
			mr.ci,
			mr.label,
			mr.host && mr.project
				? { host: mr.host, project: mr.project, url: mr.url }
				: undefined,
		);
		if (pill) item.append(pill);
		const drop = rowButton(
			"close",
			"Remove from this list",
			remove,
			`Remove ${mr.label} from this list`,
		);
		drop.classList.add("rv-mr-remove");
		item.append(drop);
		rows.append(item);
	}
	box.append(rows);
	if (list.length > MR_ROWS_SHOWN) {
		const more = el(
			"button",
			"rv-mr-more",
			state.mergeRequestsAll
				? "Show fewer"
				: `Show ${list.length - MR_ROWS_SHOWN} more`,
		);
		more.type = "button";
		more.addEventListener("click", () => {
			state.mergeRequestsAll = !state.mergeRequestsAll;
			pane.render();
		});
		box.append(more);
	}
	return box;
}

function ticketFact(grid, label, value) {
	if (!value) return;
	grid.append(el("dt", "", label), el("dd", "", value));
}

/** The card shown on hover or focus: everything the row only hints at. */
function ticketCard(ticket) {
	const tip = el("div", "rv-ci-tip rv-tk-tip");
	tip.id = `rv-tk-tip-${++tipCount}`;
	tip.setAttribute("role", "tooltip");
	const head = el("div", "rv-ci-tip-head");
	head.append(el("strong", "", ticket.key));
	if (ticket.type) head.append(el("span", "", ticket.type));
	tip.append(head);
	if (ticket.title) tip.append(el("div", "rv-tk-card-title", ticket.title));
	const grid = el("dl", "rv-tk-facts");
	ticketFact(grid, "Status", ticket.status);
	ticketFact(
		grid,
		"Assignee",
		ticket.assignee === null
			? "Unassigned"
			: (ticket.assignee ?? (ticket.read ? "Unassigned" : "")),
	);
	ticketFact(grid, "Sprint", ticket.sprint ?? (ticket.read ? "None" : ""));
	ticketFact(grid, "Type", ticket.type);
	ticketFact(grid, "Priority", ticket.priority);
	ticketFact(grid, "Reporter", ticket.reporter);
	if (grid.childNodes.length) tip.append(grid);
	if (ticket.description) tip.append(el("p", "rv-tk-desc", ticket.description));
	if (!ticket.read)
		tip.append(
			el(
				"p",
				"rv-tk-desc",
				ticket.signIn
					? `Jira isn't connected, so HitchQuill can't read this ticket${ticket.title ? " now; this is what the chat last read" : ""}. Connect Atlassian in Library → Connectors.`
					: ticket.error
						? `Couldn't read this ticket. ${ticket.error}`
						: "Reading this ticket…",
			),
		);
	if (ticket.url) {
		const foot = el("div", "rv-ci-foot");
		const open = el("a", "rv-ci-open", "Open in Jira");
		open.href = ticket.url;
		foot.append(open);
		tip.append(foot);
	}
	return tip;
}

/** The Jira tickets the chat works on or made, with a card on hover and a
 * pencil that opens the ticket's editor. */
export function jiraTicketBox(/** @type {Pane} */ pane, snapshot) {
	const list = snapshot.jiraTickets ?? [];
	if (!list.length) return undefined;
	const state = pane.state;
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", "Jira tickets");
	box.append(
		boxHead("Jira tickets", String(list.length), state.jiraTicketsOpen, () => {
			state.jiraTicketsOpen = !state.jiraTicketsOpen;
			pane.render();
		}),
	);
	if (!state.jiraTicketsOpen) return box;
	const rows = el("ul", "rv-mrs");
	for (const ticket of list) {
		const item = el("li", "rv-mr rv-tk");
		const mark = el("span", "rv-tk-dot");
		mark.dataset.category = ticket.statusCategory ?? "";
		mark.setAttribute("aria-hidden", "true");
		const text = el("span", "rv-mr-text");
		const link = el("a", "rv-mr-title rv-tk-link", ticket.title || ticket.key);
		if (ticket.url) link.href = ticket.url;
		else link.tabIndex = 0;
		const who =
			ticket.assignee === null
				? "Unassigned"
				: (ticket.assignee ?? (ticket.read ? "Unassigned" : ""));
		// The key is the title until the summary is known: never both.
		const facts = [ticket.title ? ticket.key : "", ticket.type, ticket.sprint];
		if (ticket.read) facts.push(who);
		else if (!ticket.title)
			facts.push(
				ticket.signIn
					? "Connect Jira to see its summary"
					: ticket.error
						? "Couldn't read it from Jira"
						: "Reading from Jira…",
			);
		const sub = facts.filter(Boolean).join(" · ");
		text.append(link);
		if (sub) text.append(el("span", "rv-mr-sub", sub));
		item.append(mark, text);
		if (ticket.status) {
			const pill = el("span", "rv-ci-pill rv-tk-status", ticket.status);
			pill.dataset.category = ticket.statusCategory ?? "";
			item.append(pill);
		}
		if (ticket.signIn)
			item.append(
				textButton(
					"Connect",
					() => pane.act({ type: "connectJira" }),
					"rv-tk-connect",
				),
			);
		else
			item.append(
				rowButton("edit", `Edit ${ticket.key}`, () =>
					pane.act({
						type: "editJiraTicket",
						key: ticket.key,
						url: ticket.url,
					}),
				),
			);
		const tip = ticketCard(ticket);
		link.setAttribute("aria-describedby", tip.id);
		item.append(tip);
		const show = () => {
			item.dataset.open = "1";
			state.ciTipOpen = item;
			placeCiTip(item);
		};
		const hideUnlessInUse = () =>
			setTimeout(() => {
				if (!item.matches(":hover, :focus-within")) delete item.dataset.open;
			}, 0);
		item.addEventListener("pointerenter", show);
		item.addEventListener("focusin", show);
		item.addEventListener("pointerleave", hideUnlessInUse);
		item.addEventListener("focusout", hideUnlessInUse);
		item.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || !item.dataset.open) return;
			delete item.dataset.open;
			/** @type {HTMLElement | null} */ (pane.shadow.activeElement)?.blur();
		});
		rows.append(item);
	}
	box.append(rows);
	return box;
}

/** Where the work stands: the branch, and whether it is committed and pushed. */
function shipStrip(snapshot) {
	const { branch } = snapshot;
	const total = snapshot.changes?.files?.length ?? 0;
	const pending = snapshot.uncommitted ?? total;
	const unpushed = snapshot.unpushed ?? 0;
	const settled = pending === 0 && (total > 0 || unpushed > 0);
	if (!branch && !settled) return undefined;
	const strip = el("section", "rv-strip");
	strip.setAttribute("aria-label", "Branch and shipping");
	if (branch) {
		const line = el("div", "rv-strip-line");
		const code = el("code", "rv-strip-branch", branch);
		code.title = branch;
		line.append(icon("branch", { size: "sm" }), code);
		strip.append(line);
	}
	const facts = el("div", "rv-strip-line rv-strip-facts");
	if (settled) {
		const state = el("span", unpushed > 0 ? "rv-strip-warn" : "rv-strip-ok");
		state.append(
			icon(unpushed > 0 ? "warning" : "check", { size: "sm" }),
			unpushed > 0
				? `${unpushed} commit${unpushed === 1 ? "" : "s"} not pushed`
				: "Committed and pushed",
		);
		facts.append(state);
	} else if (unpushed > 0) {
		const state = el("span", "rv-strip-warn");
		state.append(
			icon("warning", { size: "sm" }),
			`${unpushed} commit${unpushed === 1 ? "" : "s"} not pushed`,
		);
		facts.append(state);
	}
	if (facts.childNodes.length) strip.append(facts);
	return strip;
}

const WORKER_PILL = {
	running: ["Running", "running", "ci-running"],
	waiting: ["Waiting", "running", "ci-running"],
	done: ["Done", "passed", "ci-passed"],
	failed: ["Failed", "failed", "ci-failed"],
	cancelled: ["Stopped", "none", "ci-canceled"],
};

function workerRow(/** @type {Pane} */ pane, worker) {
	const state = pane.state;
	const live = worker.status === "running" || worker.status === "waiting";
	const agent = worker.kind === "agent";
	const wrap = el("li", "rv-worker");
	const item = el("div", "rv-mr rv-worker-row");
	const mark = el("span", "rv-mr-icon rv-worker-icon");
	mark.setAttribute("aria-hidden", "true");
	mark.append(icon(agent ? "agent" : "process", { size: "md" }));
	const text = el("button", "rv-worker-text");
	text.type = "button";
	const open = state.openWorkerId === worker.id;
	text.setAttribute("aria-expanded", String(open));
	text.title = agent ? "Show this sub-agent's work" : "Show this process";
	text.append(
		el("span", `rv-mr-title${agent ? "" : " rv-worker-mono"}`, worker.title),
		el(
			"span",
			"rv-mr-sub",
			`${agent ? "Sub-agent" : "Process"}${worker.meta ? ` · ${worker.meta}` : ""}`,
		),
	);
	text.addEventListener("click", () => {
		state.openWorkerId = open ? undefined : worker.id;
		pane.render();
	});
	const [label, status, glyph] = WORKER_PILL[worker.status] ?? WORKER_PILL.done;
	const pill = el("span", "rv-ci-pill");
	pill.dataset.status = status;
	pill.append(icon(glyph, { size: "sm" }), el("span", "", label));
	item.append(mark, text, pill);
	if (live)
		item.append(
			rowButton(
				"stop",
				agent ? "Stop this sub-agent" : "Stop this process",
				() =>
					pane.act({ type: "stopWorker", id: worker.id, kind: worker.kind }),
			),
		);
	else
		item.append(
			rowButton(
				"close",
				"Remove from this list",
				() =>
					pane.act({ type: "dismissWorker", id: worker.id, kind: worker.kind }),
				`Remove ${worker.title} from this list`,
			),
		);
	wrap.append(item);
	if (open) {
		const detail = el("div", "rv-worker-detail");
		const lines = el("div", "rv-term");
		const output = state.workerOutput.get(worker.id);
		const shownLines = output?.lines?.length
			? output.lines.slice(-200)
			: (worker.steps ?? []);
		for (const line of shownLines) lines.append(el("div", "", line));
		if (output?.loading) lines.append(el("div", "rv-muted", "Reading…"));
		if (output?.error)
			lines.append(el("div", "rv-muted", `Couldn't read it: ${output.error}`));
		if (!lines.childNodes.length)
			lines.append(el("div", "", "Nothing recorded yet."));
		detail.append(lines);
		const actions = el("div", "rv-row rv-worker-actions");
		if (agent && live) {
			const input = el("input", "rv-cloud-loginput");
			input.placeholder = "Message this sub-agent";
			input.setAttribute("aria-label", "Message this sub-agent");
			input.id = `rv-worker-input-${worker.id}`;
			const submit = () => {
				const value = input.value.trim();
				if (!value) return;
				pane.act({ type: "messageWorker", id: worker.id, text: value });
				input.value = "";
			};
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") submit();
			});
			actions.append(input, rowButton("send", "Send", submit, "Send message"));
		}
		actions.append(
			rowButton(
				"external",
				output?.lines ? "Read it again" : "Show full output",
				() =>
					pane.act({ type: "openWorker", id: worker.id, kind: worker.kind }),
			),
		);
		detail.append(actions);
		wrap.append(detail);
	}
	return wrap;
}

const WORKER_GROUPS = {
	agent: { title: "Sub-agents", stop: "Stop all sub-agents" },
	process: { title: "Background processes", stop: "Stop all processes" },
};

/** One box for the sub-agents, one for the background processes. */
function workersBox(/** @type {Pane} */ pane, snapshot, kind) {
	const workers = (snapshot.workers ?? []).filter(
		(worker) => worker.kind === kind,
	);
	if (!workers.length) return undefined;
	const state = pane.state;
	const group = WORKER_GROUPS[kind];
	const open = !state.workerGroupClosed.has(kind);
	const running = workers.filter(
		(worker) => worker.status === "running" || worker.status === "waiting",
	);
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", group.title);
	box.append(
		boxHead(
			group.title,
			running.length ? `${running.length} running` : String(workers.length),
			open,
			() => {
				if (open) state.workerGroupClosed.add(kind);
				else state.workerGroupClosed.delete(kind);
				pane.render();
			},
		),
	);
	if (!open) return box;
	if (running.length > 1) {
		const all = el("button", "rv-mr-more", group.stop);
		all.type = "button";
		all.addEventListener("click", () =>
			pane.act({ type: "stopAllWorkers", kind }),
		);
		box.append(all);
	}
	if (running.length < workers.length) {
		const clear = el("button", "rv-mr-more", "Clear finished");
		clear.type = "button";
		clear.addEventListener("click", () =>
			pane.act({ type: "dismissFinishedWorkers", kind }),
		);
		box.append(clear);
	}
	const rows = el("ul", "rv-mrs");
	for (const worker of workers) rows.append(workerRow(pane, worker));
	box.append(rows);
	return box;
}

/** The chat hasn't changed a file in any scope: nothing to scope or ship. */
function chatHasNoEdits(snapshot) {
	return (
		!snapshot.changes?.files?.length &&
		!(snapshot.files ?? []).some((file) => file.reason !== "read")
	);
}

export function changesPanel(/** @type {Pane} */ pane, snapshot) {
	const state = pane.state;
	const panel = el("div", "rv-changes");
	const changes = snapshot.changes ?? {
		scope: "last turn",
		added: 0,
		deleted: 0,
		files: [],
	};
	// Tickets and merge requests lead; the file list is last and folds.
	const tickets = jiraTicketBox(pane, snapshot);
	if (tickets) panel.append(tickets);
	const requests = mergeRequestBox(pane, snapshot);
	if (requests) panel.append(requests);
	if (chatHasNoEdits(snapshot)) {
		panel.append(
			el(
				"p",
				"rv-empty",
				requests || tickets
					? "No files changed in this chat's own folder."
					: "Nothing to review yet — this chat hasn't changed any files.",
			),
		);
		return panel;
	}
	const filesBox = el("details", "rv-files-fold");
	filesBox.open = state.filesFoldOpen;
	filesBox.addEventListener("toggle", () => {
		state.filesFoldOpen = filesBox.open;
	});
	const head = el("summary", "rv-group-title rv-files-fold-title");
	head.append(
		el("span", "", "Files changed"),
		el("span", "rv-group-count", String(changes.files?.length ?? 0)),
	);
	if (changes.files?.length)
		head.append(totals(changes.added, changes.deleted));
	filesBox.append(head, scopeMenu(pane, changes));
	if (!changes.files?.length)
		filesBox.append(el("p", "rv-empty", `No changes · ${changes.scope}`));
	else {
		const row = el("div", "rv-review-row");
		const button = el("button", "rv-review-btn", "Review changes");
		button.type = "button";
		button.addEventListener("click", () =>
			pane.act({ type: "openChangesTab" }),
		);
		row.append(button);
		filesBox.append(row);
	}
	const list = el("div", "rv-files rv-changes-list");
	list.setAttribute("role", "list");
	const files = changes.files ?? [];
	const shown =
		state.openPath === null
			? undefined
			: (files.find((file) => file.path === state.openPath) ?? files[0])?.path;
	for (const file of files)
		list.append(fileRow(pane, file, file.path === shown));
	if (list.childNodes.length) {
		filesBox.append(list);
		list.addEventListener("scroll", () => {
			state.changesListScroll = list.scrollTop;
		});
		requestAnimationFrame(() => {
			list.scrollTop = state.changesListScroll;
			if (state.revealOpened) {
				state.revealOpened = false;
				list
					.querySelector(".rv-selected")
					?.scrollIntoView({ block: "nearest" });
			}
		});
	}
	panel.append(filesBox);
	for (const kind of ["agent", "process"]) {
		const workers = workersBox(pane, snapshot, kind);
		if (workers) panel.append(workers);
	}
	const strip = shipStrip(snapshot);
	if (strip) panel.append(strip);
	return panel;
}
