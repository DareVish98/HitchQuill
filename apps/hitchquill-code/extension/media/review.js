// Review panel (secondary side bar): Changes, Files, Terminal, Cloud and
// Details for the chat editor you're in, or the focused grid tile. An identity
// header on every tab names which chat that is. Cloud lists the person's cloud
// tasks (started with /cloud in a chat), whichever chat started them.

import { renderMarkdown } from "./chat-ui.mjs";
import { ciDuration, ciGraphColumns, ciGraphStages } from "./ci-graph.mjs";
import { createCiGraph } from "./ci-graph-ui.mjs";
import {
	offlineLine,
	quietExplanation,
	quietLine,
	quietMinutes,
	subAgentLine,
} from "./cloud-quiet.mjs";
import { feedChunk, newTimeline, nowSummary } from "./cloud-task-parse.mjs";
import { showContextMenu } from "./context-menu.mjs";
import { renderDiff } from "./diff-render.mjs";
import { installDismissibleMenus } from "./dismissible-menus.mjs";
import { icon } from "./icons.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const root = document.getElementById("review");
const saved = vscode.getState() ?? {};
let tab = typeof saved.tab === "string" ? saved.tab : "changes";
let diffMode = saved.diffMode === "split" ? "split" : "unified";
/** The file whose diff is open in Changes: null = none (the default when a
 * chat opens), a path = that file, undefined = the first one. */
let openPath = null;
let current = {
	snapshot: undefined,
	following: false,
	inactive: false,
	empty: "",
	business: false,
	server: true,
	cloud: undefined,
};

const SCOPES = ["last turn", "this chat", "working tree"];
const count = new Intl.NumberFormat(undefined);
const compact = new Intl.NumberFormat(undefined, {
	notation: "compact",
	maximumFractionDigits: 1,
});

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function act(action) {
	vscode.postMessage({ type: "action", action });
}

const { ciGraph } = createCiGraph({ act });

function basename(path) {
	return String(path).split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** "+18 −9" with the colours the mock uses. */
function totals(added, deleted) {
	const span = el("span", "rv-totals");
	span.append(
		el("span", "rv-add", `+${count.format(added || 0)}`),
		" ",
		el("span", "rv-del", `−${count.format(deleted || 0)}`),
	);
	span.setAttribute(
		"aria-label",
		`${count.format(added || 0)} added, ${count.format(deleted || 0)} removed`,
	);
	return span;
}

function tabsFor(following, business, hasPlan = false) {
	// The business window has no code to review: only what was made for them.
	if (business) return [["made", "Made for you"]];
	const plan = hasPlan ? [["plan", "Plan"]] : [];
	// Cloud tasks need a HitchQuill server; without one there is no Cloud tab.
	const list = tabsWithoutPlan(following).filter(
		([id]) => current.server || id !== "cloud",
	);
	return [list[0], ...plan, ...list.slice(1)];
}

function tabsWithoutPlan(following) {
	return following
		? [
				["made", "Made for you"],
				["changes", "Changes"],
				["terminal", "Terminal"],
				["browser", "Browser"],
				["cloud", "Cloud"],
			]
		: [
				["made", "Made for you"],
				["changes", "Changes"],
				["files", "Files"],
				["terminal", "Terminal"],
				["browser", "Browser"],
				["cloud", "Cloud"],
				["details", "Details"],
			];
}

function renderTabs(
	following,
	business,
	madeCount = 0,
	cloudLive = 0,
	hasPlan = false,
) {
	const list = tabsFor(following, business, hasPlan);
	if (!list.some(([id]) => id === tab)) tab = business ? "made" : "changes";
	// One section needs no tab strip: a plain heading reads better.
	if (list.length === 1) {
		const bar = el("div", "rv-made-title-bar");
		bar.append(
			el("span", "", list[0][1]),
			madeCount ? el("span", "rv-muted", String(madeCount)) : "",
		);
		return bar;
	}
	const nav = el("div", "rv-tabs");
	nav.setAttribute("role", "tablist");
	nav.setAttribute("aria-label", "Review");
	for (const [id, label] of list) {
		const button = el("button", "rv-tab", label);
		button.type = "button";
		// How many cloud tasks are running, so it is seen from any tab.
		if (id === "cloud" && cloudLive > 0) {
			button.append(el("span", "rv-tab-count", String(cloudLive)));
			button.setAttribute("aria-label", `Cloud, ${cloudLive} running`);
		}
		// A plan waiting on the person, seen from any tab.
		if (id === "plan") {
			button.append(el("span", "rv-tab-count", "1"));
			button.setAttribute("aria-label", "Plan, waiting for you");
		}
		button.id = `rv-tab-${id}`;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-selected", String(id === tab));
		button.setAttribute("aria-controls", "rv-panel");
		button.tabIndex = id === tab ? 0 : -1;
		button.addEventListener("click", () => selectTab(id));
		button.addEventListener("keydown", (event) => {
			const index = list.findIndex(([value]) => value === id);
			let next = -1;
			if (event.key === "ArrowRight") next = (index + 1) % list.length;
			else if (event.key === "ArrowLeft")
				next = (index - 1 + list.length) % list.length;
			else if (event.key === "Home") next = 0;
			else if (event.key === "End") next = list.length - 1;
			if (next < 0) return;
			event.preventDefault();
			selectTab(list[next][0]);
			document.getElementById(`rv-tab-${list[next][0]}`)?.focus();
		});
		nav.append(button);
	}
	return nav;
}

function selectTab(id) {
	tab = id;
	vscode.setState({ ...(vscode.getState() ?? {}), tab });
	vscode.postMessage({ type: "tab", tab });
	render();
}

function scopeMenu(changes) {
	const files = changes.files?.length ?? 0;
	const details = el("details", "rv-scope");
	const summary = el("summary", "rv-scope-toggle");
	summary.setAttribute("aria-label", `Change scope: ${changes.scope}`);
	summary.append(
		files
			? `${count.format(files)} file${files === 1 ? "" : "s"} · ${changes.scope} `
			: `No changes · ${changes.scope} `,
		Object.assign(el("span", "rv-caret", "▾"), { ariaHidden: "true" }),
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
			if (scope !== changes.scope) act({ type: "scope", scope });
		});
		menu.append(item);
	}
	details.addEventListener("toggle", () => {
		summary.setAttribute("aria-expanded", String(details.open));
		if (details.open) menu.querySelector("[aria-checked=true]")?.focus();
	});
	menu.addEventListener("keydown", (event) => {
		const items = [...menu.querySelectorAll("button")];
		const index = items.indexOf(document.activeElement);
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			items[(index + step + items.length) % items.length]?.focus();
		}
	});
	summary.setAttribute("aria-expanded", "false");
	summary.setAttribute("aria-haspopup", "menu");
	details.append(summary, menu);
	return details;
}

/** Side by side needs room: two columns in a narrow panel are too thin to
 * read, so below this width the diff stays one column. */
const SPLIT_MIN_WIDTH = 560;
let wide = false;

function setDiffMode(mode) {
	diffMode = mode;
	vscode.setState({ ...(vscode.getState() ?? {}), diffMode: mode });
	render();
}

/** A few blocks showing how a file's change splits between added and removed. */
function changeBar(file) {
	const bar = el("span", "rv-bar");
	bar.setAttribute("aria-hidden", "true");
	const total = (file.added || 0) + (file.deleted || 0);
	const blocks = 5;
	const added = total ? Math.round(((file.added || 0) / total) * blocks) : 0;
	for (let index = 0; index < blocks; index++)
		bar.append(
			el("i", total === 0 ? "" : index < added ? "rv-bar-add" : "rv-bar-del"),
		);
	return bar;
}

const STATUS_WORD = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed" };

function statusMark(status) {
	const letter = status || "M";
	const mark = el("span", `rv-status rv-status-${letter}`, letter);
	mark.title = STATUS_WORD[letter] ?? "Modified";
	return mark;
}

function iconButton(name, label, onClick) {
	const button = el("button", "t-icon-btn rv-tool");
	button.type = "button";
	button.setAttribute("aria-label", label);
	button.title = label;
	button.append(icon(name, { size: "sm" }));
	button.addEventListener("click", (event) => {
		event.stopPropagation();
		onClick();
	});
	return button;
}

function diffBlock(file) {
	const block = el("div", "rv-diff");
	const head = el("div", "rv-diff-head");
	head.append(el("code", "rv-diff-path", file.path));
	const modes = el("div", "rv-seg");
	modes.setAttribute("role", "group");
	modes.setAttribute("aria-label", "Diff layout");
	if (wide)
		for (const [mode, label] of [
			["unified", "Unified"],
			["split", "Split"],
		]) {
			const button = el("button", "rv-seg-button", label);
			button.type = "button";
			button.setAttribute("aria-pressed", String(diffMode === mode));
			button.addEventListener("click", () => setDiffMode(mode));
			modes.append(button);
		}
	head.append(
		...(wide ? [modes] : []),
		iconButton("copy", "Copy path", () => {
			void navigator.clipboard?.writeText(file.path).catch(() => undefined);
		}),
	);
	block.append(head);
	if (file.unified) block.append(renderDiff(file, wide ? diffMode : "unified"));
	else {
		const note = el(
			"p",
			"rv-diff-none",
			"This change wasn't recorded in the chat, so it can't be shown here. ",
		);
		const open = el("button", "rv-link", "Open the diff in the editor");
		open.type = "button";
		open.addEventListener("click", () =>
			act({ type: "openDiff", path: file.path }),
		);
		note.append(open);
		block.append(note);
	}
	return block;
}

let changesListScroll = 0;
let revealOpened = false;

function fileRow(file, following, selected) {
	const wrap = el("div", `rv-change${selected ? " rv-selected" : ""}`);
	wrap.setAttribute("role", "listitem");
	const row = el("div", "rv-file rv-change-row");
	const open = el("button", "rv-file-open rv-change-open");
	open.type = "button";
	open.setAttribute("aria-expanded", String(selected));
	open.title = selected ? "Hide the diff" : `Show the diff for ${file.path}`;
	const { dir, name } = (() => {
		const text = String(file.path);
		const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
		return at < 0
			? { dir: "", name: text }
			: { dir: text.slice(0, at), name: text.slice(at + 1) };
	})();
	const who = el("span", "rv-change-who");
	who.append(
		el("span", "rv-caret", selected ? "▾" : "▸"),
		statusMark(file.status),
		el("code", "rv-path", name),
	);
	if (dir && !following) {
		const where = el("span", "rv-change-dir");
		where.append(el("bdi", "", dir));
		who.append(where);
	}
	open.append(who, totals(file.added, file.deleted), changeBar(file));
	open.addEventListener("click", () => {
		openPath = selected ? null : file.path;
		revealOpened = !selected;
		render();
	});
	const tools = el("span", "rv-file-tools");
	tools.append(
		iconButton("file", `Open ${basename(file.path)}`, () =>
			act({ type: "openFile", path: file.path }),
		),
		iconButton("external", "Open the diff in the editor", () =>
			act({ type: "openDiff", path: file.path }),
		),
	);
	row.append(open, tools);
	wrap.append(row);
	if (selected) wrap.append(diffBlock(file));
	return wrap;
}

function mergeRequestLabel(mr) {
	if (!mr) return "";
	let project = "";
	try {
		const parts = new URL(mr.url).pathname.split("/-/")[0].split("/");
		project = parts.filter(Boolean).at(-1) ?? "";
	} catch {
		// Not a URL we can read a project from; the iid alone still helps.
	}
	if (mr.iid !== undefined) return `${project ? `${project} ` : ""}!${mr.iid}`;
	return mr.title || "Merge request";
}

const MERGE_REQUEST_STATE_TEXT = {
	open: "Open",
	draft: "Draft",
	merged: "Merged",
	closed: "Closed",
};

const MR_ROWS_SHOWN = 5;
let mergeRequestsOpen = true;
const openProcesses = new Set();
let mergeRequestsAll = false;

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
let ciTipCount = 0;

/** Opens the card where there is room: under the pill, or over it when the
 * panel is short, right-aligned to the pill and pushed back inside the panel
 * when it is narrow (the panel is usually docked at the edge of the window).
 * Fixed positioning keeps the panel's scrolling from clipping it. */
function placeCiTip(wrap) {
	const pill = wrap.querySelector(".rv-ci-pill, .rv-tk-link");
	const tip = wrap.querySelector(".rv-ci-tip");
	if (!pill || !tip) return;
	const margin = 8;
	const gap = 6;
	const bounds = pill.getBoundingClientRect();
	const viewWidth = document.documentElement.clientWidth;
	const viewHeight = window.innerHeight;
	// A pipeline graph is as wide as its stages (up to 760px, then it scrolls
	// sideways); the flat list stays a small card.
	const stages = Number(tip.dataset.stages) || 0;
	const wanted = stages ? Math.min(960, Math.max(320, stages * 240 + 24)) : 272;
	const width = Math.min(wanted, viewWidth - margin * 2);
	tip.style.width = `${width}px`;
	tip.style.maxHeight = "";
	const graph = tip.querySelector(".rv-ci-graph");
	graph?.style.removeProperty("--ci-col-max");
	const natural = tip.offsetHeight;
	const below = viewHeight - bounds.bottom - gap - margin;
	const above = bounds.top - gap - margin;
	const under = below >= natural || below >= above;
	const room = Math.max(120, under ? below : above);
	tip.style.maxHeight = `${room}px`;
	// A long stage scrolls inside its own column (header kept in view), so the
	// other stages stay on screen beside it.
	if (graph) {
		const cap = graph.clientHeight - 10;
		if (cap > 80) graph.style.setProperty("--ci-col-max", `${cap}px`);
	}
	const height = Math.min(natural, room);
	tip.style.top = `${under ? bounds.bottom + gap : bounds.top - gap - height}px`;
	tip.style.left = `${Math.max(margin, Math.min(bounds.right - width, viewWidth - width - margin))}px`;
	tip.dataset.placement = under ? "below" : "above";
}

let ciTipOpen;
/** Which merge request's card is open, and how far it was scrolled: the panel
 * redraws whenever the chat changes, which replaces the card, so the new one
 * is opened again where it was. */
let ciTipKey;
let ciScroll = { left: 0, cols: {} };
/** Where the pointer last was. A redraw replaces the element under it, and the
 * browser does not report `:hover` on the new one until the pointer moves, so
 * whether the pointer is still on the card is worked out from this instead. */
let ciPointer;
document.addEventListener(
	"pointermove",
	(event) => {
		ciPointer = { x: event.clientX, y: event.clientY };
	},
	true,
);
document.addEventListener("pointerleave", () => {
	ciPointer = undefined;
});

function pointerOnCiCard(wrap) {
	if (!ciPointer) return false;
	const gap = 8;
	for (const node of [
		wrap.querySelector(".rv-ci-pill, .rv-tk-link"),
		wrap.querySelector(".rv-ci-tip"),
	]) {
		const box = node?.getBoundingClientRect();
		if (
			box &&
			ciPointer.x >= box.left - gap &&
			ciPointer.x <= box.right + gap &&
			ciPointer.y >= box.top - gap &&
			ciPointer.y <= box.bottom + gap
		)
			return true;
	}
	return false;
}
document.addEventListener(
	"scroll",
	(event) => {
		const target = event.target;
		if (target instanceof Element && target.closest(".rv-ci-tip")) {
			if (target.classList.contains("rv-ci-graph"))
				ciScroll.left = target.scrollLeft;
			else if (target.dataset.col)
				ciScroll.cols[target.dataset.col] = target.scrollTop;
			return;
		}
		if (ciTipOpen?.isConnected && ciTipOpen.dataset.open) placeCiTip(ciTipOpen);
	},
	true,
);

function restoreCiScroll(tip) {
	const graph = tip.querySelector(".rv-ci-graph");
	if (graph) graph.scrollLeft = ciScroll.left;
	for (const [col, top] of Object.entries(ciScroll.cols)) {
		const list = tip.querySelector(`[data-col="${col}"]`);
		if (list) list.scrollTop = top;
	}
}
window.addEventListener("resize", () => {
	if (ciTipOpen?.isConnected && ciTipOpen.dataset.open) placeCiTip(ciTipOpen);
});

/** A merge request's pipeline as a small pill (icon and a word). Hovering or
 * focusing it opens a card listing the failed or unfinished jobs and linking
 * to the pipeline. Nothing is drawn until the pipeline has been read. */
function ciPill(ci, mrLabel, scope) {
	if (!ci || !CI_TEXT[ci.status]) return undefined;
	const wrap = el("span", "rv-ci");
	const url =
		typeof ci.pipelineUrl === "string" && /^https?:\/\//.test(ci.pipelineUrl)
			? ci.pipelineUrl
			: undefined;
	const pill = url ? el("a", "rv-ci-pill") : el("span", "rv-ci-pill");
	if (url) pill.href = url;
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
	tip.id = `rv-ci-tip-${++ciTipCount}`;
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
		tip.append(ciGraph(stages, scope));
	} else if (ci.jobs?.length) {
		// Without stages (jobs not grouped): up to about seven rows show; a
		// longer list scrolls (and can be reached from the keyboard).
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
			// The card cannot leave this panel; the full view is an editor tab.
			const expand = el("button", "rv-ci-expand", "Open full view");
			expand.type = "button";
			expand.title = "Open the whole pipeline in an editor tab";
			expand.addEventListener("click", () => {
				act({ type: "ciExpand", url: scope.url });
			});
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
		if (ciTipKey !== mrLabel) ciScroll = { left: 0, cols: {} };
		ciTipKey = mrLabel;
		wrap.dataset.open = "1";
		ciTipOpen = wrap;
		placeCiTip(wrap);
		restoreCiScroll(tip);
	};
	const close = () => {
		delete wrap.dataset.open;
		if (ciTipKey === mrLabel) ciTipKey = undefined;
	};
	const hideUnlessInUse = () =>
		setTimeout(() => {
			// A card the panel has already replaced says nothing about the new one.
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
		if (document.activeElement instanceof HTMLElement)
			document.activeElement.blur();
	});
	// The panel was redrawn while this card was open (a pipeline update, the
	// chat running, Retry or Play): open the new one in its place, and keep it
	// open while the pointer is still on it, even though the browser has not yet
	// reported `:hover` on the new element. Close it only when the pointer and
	// focus have both gone.
	if (ciTipKey === mrLabel)
		requestAnimationFrame(() => {
			if (!wrap.isConnected) return;
			show();
			if (!wrap.matches(":hover, :focus-within") && !pointerOnCiCard(wrap))
				close();
		});
	return wrap;
}

/** Whether the merge request has the approvals it needs, in words and colour
 * (green or amber) for the line under its title: what stands between it and
 * merging is often this. */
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

/** Every merge request the chat raised, in any repository: a collapsible
 * list with the request's title, its project and number, and a coloured
 * icon for open, draft, merged or closed. */
function mergeRequestBox(snapshot) {
	const list =
		snapshot.mergeRequests?.length || !snapshot.mergeRequest
			? (snapshot.mergeRequests ?? [])
			: [
					{
						url: snapshot.mergeRequest.url,
						label: mergeRequestLabel(snapshot.mergeRequest),
						title: snapshot.mergeRequest.title,
					},
				];
	if (!list.length) return undefined;
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", "Merge requests");
	const head = el("button", "rv-mr-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(mergeRequestsOpen));
	head.append(
		el("span", "", "Merge requests"),
		el("span", "rv-mr-count", String(list.length)),
		icon(mergeRequestsOpen ? "chevron-down" : "chevron-right", { size: "sm" }),
	);
	head.addEventListener("click", () => {
		mergeRequestsOpen = !mergeRequestsOpen;
		render();
	});
	box.append(head);
	if (!mergeRequestsOpen) return box;
	const rows = el("ul", "rv-mrs");
	const shown = mergeRequestsAll ? list : list.slice(0, MR_ROWS_SHOWN);
	for (const mr of shown) {
		const item = el("li", "rv-mr");
		const state = mr.state ?? "open";
		const mark = el("span", "rv-mr-icon");
		mark.dataset.state = state;
		mark.setAttribute("aria-hidden", "true");
		mark.append(icon(MR_ICONS[state] ?? "merge-request", { size: "md" }));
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
		// Approval reads as part of the line under the title, not a second chip
		// beside the pipeline's.
		const approval =
			state === "open" || state === "draft" ? approvalNote(mr.ci) : undefined;
		if (approval) sub.append(" · ", approval);
		text.append(link, sub);
		item.append(mark, text);
		const removeMr = () => act({ type: "removeMergeRequest", url: mr.url });
		item.addEventListener("contextmenu", (event) =>
			showContextMenu(event, [
				{ label: "Remove from this list", run: removeMr },
			]),
		);
		const pill = ciPill(
			mr.ci,
			mr.label,
			mr.host && mr.project
				? { host: mr.host, project: mr.project, url: mr.url }
				: undefined,
		);
		if (pill) item.append(pill);
		const drop = el("button", "rv-tk-edit rv-mr-remove");
		drop.type = "button";
		drop.title = "Remove from this list";
		drop.setAttribute("aria-label", `Remove ${mr.label} from this list`);
		drop.append(icon("close", { size: "sm" }));
		drop.addEventListener("click", removeMr);
		item.append(drop);
		rows.append(item);
	}
	box.append(rows);
	if (list.length > MR_ROWS_SHOWN) {
		const more = el(
			"button",
			"rv-mr-more",
			mergeRequestsAll
				? "Show fewer"
				: `Show ${list.length - MR_ROWS_SHOWN} more`,
		);
		more.type = "button";
		more.addEventListener("click", () => {
			mergeRequestsAll = !mergeRequestsAll;
			render();
		});
		box.append(more);
	}
	return box;
}

let jiraTicketsOpen = true;
let jiraTicketCount = 0;

const JIRA_CATEGORY_TEXT = {
	todo: "To do",
	inprogress: "In progress",
	done: "Done",
};

/** A line of the ticket card: a label and its value. */
function ticketFact(grid, label, value) {
	if (!value) return;
	grid.append(el("dt", "", label), el("dd", "", value));
}

/** The card shown on hover or focus: everything the row only hints at. */
function ticketCard(ticket) {
	const tip = el("div", "rv-ci-tip rv-tk-tip");
	tip.id = `rv-tk-tip-${++jiraTicketCount}`;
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
				ticket.error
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

/** The Jira tickets the chat works on or made: title, key, type, sprint,
 * who has it and its status at a glance, with a card on hover. */
function jiraTicketBox(snapshot) {
	const list = snapshot.jiraTickets ?? [];
	if (!list.length) return undefined;
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", "Jira tickets");
	const head = el("button", "rv-mr-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(jiraTicketsOpen));
	head.append(
		el("span", "", "Jira tickets"),
		el("span", "rv-mr-count", String(list.length)),
		icon(jiraTicketsOpen ? "chevron-down" : "chevron-right", { size: "sm" }),
	);
	head.addEventListener("click", () => {
		jiraTicketsOpen = !jiraTicketsOpen;
		render();
	});
	box.append(head);
	if (!jiraTicketsOpen) return box;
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
		text.append(
			link,
			el(
				"span",
				"rv-mr-sub",
				[ticket.key, ticket.type, ticket.sprint, who]
					.filter(Boolean)
					.join(" · "),
			),
		);
		item.append(mark, text);
		if (ticket.status) {
			const pill = el("span", "rv-ci-pill rv-tk-status", ticket.status);
			pill.dataset.category = ticket.statusCategory ?? "";
			item.append(pill);
		}
		const pencil = el("button", "rv-tk-edit");
		pencil.type = "button";
		pencil.title = `Edit ${ticket.key}`;
		pencil.setAttribute("aria-label", `Edit ${ticket.key}`);
		pencil.append(icon("edit", { size: "sm" }));
		pencil.addEventListener("click", () =>
			act({ type: "editJiraTicket", key: ticket.key, url: ticket.url }),
		);
		item.append(pencil);
		const tip = ticketCard(ticket);
		link.setAttribute("aria-describedby", tip.id);
		item.append(tip);
		const show = () => {
			item.dataset.open = "1";
			ciTipOpen = item;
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
			if (document.activeElement instanceof HTMLElement)
				document.activeElement.blur();
		});
		rows.append(item);
	}
	box.append(rows);
	return box;
}

/**
 * Where the work stands, in one quiet block under the files: the branch, and
 * whether the changes are committed and pushed, with the pipeline if there is
 * one. (Branch and Ship used to be two boxes of their own.)
 */
function shipStrip(snapshot) {
	const { branch, pipeline } = snapshot;
	const total = snapshot.changes?.files?.length ?? 0;
	const pending = snapshot.uncommitted ?? total;
	const unpushed = snapshot.unpushed ?? 0;
	const settled = pending === 0 && (total > 0 || unpushed > 0);
	if (!branch && !pipeline && !settled) return undefined;
	const strip = el("section", "rv-strip");
	strip.setAttribute("aria-label", "Branch and shipping");
	if (branch) {
		const line = el("div", "rv-strip-line");
		line.append(
			icon("branch", { size: "sm" }),
			Object.assign(el("code", "rv-strip-branch", branch), { title: branch }),
		);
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
	}
	if (pipeline) {
		const text = `pipeline${pipeline.id ? ` ${pipeline.id}` : ""} ${pipeline.status}`;
		if (pipeline.url) {
			const link = el("a", "rv-link", text);
			link.href = pipeline.url;
			facts.append(link);
		} else facts.append(el("span", "rv-muted", text));
	}
	if (facts.childNodes.length) strip.append(facts);
	return strip;
}

/** The commands the agent has run, newest first, each one line. */
function terminalBox(processes) {
	if (!processes?.length) return undefined;
	const box = el("section", "rv-box");
	box.setAttribute("aria-label", "Terminal");
	box.append(
		el(
			"h5",
			"",
			processes.length === 1 ? `Terminal · ${processes[0].label}` : "Terminal",
		),
	);
	const lines = el("div", "rv-term");
	for (const process of processes.slice(0, 8)) {
		const line = el("button", "rv-term-line");
		line.type = "button";
		line.title = `Open output for ${process.label}`;
		if (processes.length > 1)
			line.append(el("span", "rv-term-label", process.label));
		line.append(el("span", "rv-term-status", process.status));
		line.addEventListener("click", () =>
			act({ type: "openProcess", id: process.id }),
		);
		lines.append(line);
	}
	box.append(lines);
	return box;
}

/** The chat hasn't changed a file in any scope: nothing to scope or ship. */
function chatHasNoEdits(snapshot) {
	return (
		!snapshot.changes?.files?.length &&
		!(snapshot.files ?? []).some((file) => file.reason !== "read")
	);
}

/** "Review changes": opens the full merge-request style page for this chat. */
function reviewButton(changes) {
	const row = el("div", "rv-review-row");
	if (!changes.files?.length) return row;
	const button = el("button", "rv-review-btn", "Review changes");
	button.type = "button";
	button.addEventListener("click", () => act({ type: "openChangesTab" }));
	row.append(button);
	return row;
}

/** Whether the "Files changed" fold is open (the panel is rebuilt often).
 * Closed when a chat opens, with no file's diff expanded: the list is there
 * when you want it, not a wall of diff. */
let filesFoldOpen = false;

function changesPanel(snapshot, following) {
	const panel = el("div", "rv-changes");
	const changes = snapshot.changes ?? {
		scope: "last turn",
		added: 0,
		deleted: 0,
		files: [],
	};
	if (chatHasNoEdits(snapshot)) {
		// The merge requests it opened are what it made, even when the files they
		// hold were changed in another folder (a worktree, a step, a sub-agent):
		// they were hidden behind "nothing to review".
		const tickets = jiraTicketBox(snapshot);
		if (tickets) panel.append(tickets);
		const requests = mergeRequestBox(snapshot);
		if (requests) panel.append(requests);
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
	// Tickets and merge requests lead; the file list is last and collapsible.
	const tickets = jiraTicketBox(snapshot);
	if (tickets) panel.append(tickets);
	const requests = mergeRequestBox(snapshot);
	if (requests) panel.append(requests);
	const filesBox = el("details", "rv-files-fold");
	filesBox.open = filesFoldOpen;
	filesBox.addEventListener("toggle", () => {
		filesFoldOpen = filesBox.open;
	});
	const head = el("summary", "rv-group-title rv-files-fold-title");
	head.append(
		el("span", "", "Files changed"),
		el("span", "rv-group-count", String(changes.files?.length ?? 0)),
	);
	if (changes.files?.length)
		head.append(totals(changes.added, changes.deleted));
	filesBox.append(head);
	// The grid's tile variant lists the files straight away (mock D).
	if (!following) filesBox.append(scopeMenu(changes));
	if (!changes.files?.length)
		filesBox.append(el("p", "rv-empty", `No changes · ${changes.scope}`));
	else filesBox.append(reviewButton(changes));
	const list = el("div", "rv-files rv-changes-list");
	list.setAttribute("role", "list");
	const files = changes.files ?? [];
	const shown =
		openPath === null
			? undefined
			: (files.find((file) => file.path === openPath) ?? files[0])?.path;
	for (const file of files)
		list.append(fileRow(file, following, file.path === shown));
	if (list.childNodes.length) {
		filesBox.append(list);
		// The list is height-capped and the whole panel is rebuilt on every click,
		// so keep its scroll position, and bring a freshly opened file into view.
		list.addEventListener("scroll", () => {
			changesListScroll = list.scrollTop;
		});
		requestAnimationFrame(() => {
			list.scrollTop = changesListScroll;
			if (revealOpened) {
				revealOpened = false;
				list
					.querySelector(".rv-selected")
					?.scrollIntoView({ block: "nearest" });
			}
		});
	}
	panel.append(filesBox);
	for (const kind of ["agent", "process"]) {
		const workers = workersBox(snapshot, kind);
		if (workers) panel.append(workers);
	}
	if (following) {
		const terminal = terminalBox(snapshot.processes);
		if (terminal) panel.append(terminal);
	} else {
		const strip = shipStrip(snapshot);
		if (strip) panel.append(strip);
	}
	return panel;
}

/** Which worker is expanded. */
let openWorkerId;

const WORKER_PILL = {
	running: ["Running", "running", "ci-running"],
	waiting: ["Waiting", "running", "ci-running"],
	done: ["Done", "passed", "ci-passed"],
	failed: ["Failed", "failed", "ci-failed"],
	cancelled: ["Stopped", "none", "ci-canceled"],
};

function workerRow(worker) {
	const live = worker.status === "running" || worker.status === "waiting";
	const agent = worker.kind === "agent";
	const wrap = el("li", "rv-worker");
	const item = el("div", "rv-mr rv-worker-row");
	const mark = el("span", "rv-mr-icon rv-worker-icon");
	mark.setAttribute("aria-hidden", "true");
	mark.append(icon(agent ? "agent" : "process", { size: "md" }));
	const text = el("button", "rv-worker-text");
	text.type = "button";
	text.setAttribute("aria-expanded", String(openWorkerId === worker.id));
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
		openWorkerId = openWorkerId === worker.id ? undefined : worker.id;
		render();
	});
	const [label, status, glyph] = WORKER_PILL[worker.status] ?? WORKER_PILL.done;
	const pill = el("span", "rv-ci-pill");
	pill.dataset.status = status;
	pill.append(icon(glyph, { size: "sm" }), el("span", "", label));
	item.append(mark, text, pill);
	if (live) {
		const stop = el("button", "rv-tk-edit");
		stop.type = "button";
		stop.title = agent ? "Stop this sub-agent" : "Stop this process";
		stop.setAttribute("aria-label", stop.title);
		stop.append(icon("stop", { size: "sm" }));
		stop.addEventListener("click", () =>
			act({ type: "stopWorker", id: worker.id, kind: worker.kind }),
		);
		item.append(stop);
	} else {
		const remove = el("button", "rv-tk-edit");
		remove.type = "button";
		remove.title = "Remove from this list";
		remove.setAttribute("aria-label", `Remove ${worker.title} from this list`);
		remove.append(icon("close", { size: "sm" }));
		remove.addEventListener("click", () =>
			act({ type: "dismissWorker", id: worker.id }),
		);
		item.append(remove);
	}
	wrap.append(item);
	if (openWorkerId === worker.id) {
		const detail = el("div", "rv-worker-detail");
		const lines = el("div", "rv-term");
		for (const line of worker.steps ?? []) lines.append(el("div", "", line));
		if (!lines.childNodes.length)
			lines.append(el("div", "", "Nothing recorded yet."));
		detail.append(lines);
		const actions = el("div", "rv-row rv-worker-actions");
		if (agent && live) {
			const input = el("input", "rv-cloud-loginput");
			input.placeholder = "Message this sub-agent";
			input.setAttribute("aria-label", "Message this sub-agent");
			const submit = () => {
				const value = input.value.trim();
				if (!value) return;
				act({ type: "messageWorker", id: worker.id, text: value });
				input.value = "";
			};
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") submit();
			});
			const send = el("button", "rv-tk-edit");
			send.type = "button";
			send.title = "Send";
			send.setAttribute("aria-label", "Send message");
			send.append(icon("send", { size: "sm" }));
			send.addEventListener("click", submit);
			actions.append(input, send);
		}
		const full = el("button", "rv-tk-edit");
		full.type = "button";
		full.title = "Open full output";
		full.setAttribute("aria-label", "Open full output");
		full.append(icon("external", { size: "sm" }));
		full.addEventListener("click", () =>
			act({ type: "openWorker", id: worker.id, kind: worker.kind }),
		);
		actions.append(full);
		detail.append(actions);
		wrap.append(detail);
	}
	return wrap;
}

const WORKER_GROUPS = {
	agent: { title: "Sub-agents", stop: "Stop all sub-agents" },
	process: { title: "Background processes", stop: "Stop all processes" },
};
const workerGroupClosed = new Set();

/** One box for the sub-agents, one for the background processes this chat
 * started, so neither needs scrolling up the transcript to find. Any row can
 * be opened, and a running one stopped. */
function workersBox(snapshot, kind) {
	const workers = (snapshot.workers ?? []).filter(
		(worker) => worker.kind === kind,
	);
	if (!workers.length) return undefined;
	const group = WORKER_GROUPS[kind];
	const open = !workerGroupClosed.has(kind);
	const running = workers.filter(
		(worker) => worker.status === "running" || worker.status === "waiting",
	);
	const box = el("section", "rv-box rv-mrbox");
	box.setAttribute("aria-label", group.title);
	const head = el("button", "rv-mr-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(open));
	head.append(
		el("span", "", group.title),
		el(
			"span",
			"rv-mr-count",
			running.length ? `${running.length} running` : String(workers.length),
		),
		icon(open ? "chevron-down" : "chevron-right", { size: "sm" }),
	);
	head.addEventListener("click", () => {
		if (open) workerGroupClosed.add(kind);
		else workerGroupClosed.delete(kind);
		render();
	});
	box.append(head);
	if (!open) return box;
	if (running.length > 1) {
		const all = el("button", "rv-mr-more", group.stop);
		all.type = "button";
		all.addEventListener("click", () => act({ type: "stopAllWorkers", kind }));
		box.append(all);
	}
	if (running.length < workers.length) {
		const clear = el("button", "rv-mr-more", "Clear finished");
		clear.type = "button";
		clear.addEventListener("click", () =>
			act({ type: "dismissFinishedWorkers", kind }),
		);
		box.append(clear);
	}
	const rows = el("ul", "rv-mrs");
	for (const worker of workers) rows.append(workerRow(worker));
	box.append(rows);
	return box;
}

/** Files that are scratch space for the agent, not the user's project. */
const SCRATCH_PATH =
	/(^|\/)\.hitchquill\/|^\/tmp\/|^\/private\/tmp\/|^\/var\/folders\//;

const REASON_LABEL = {
	created: "Created",
	edited: "Edited",
	deleted: "Deleted",
	read: "Read",
};

function splitPath(path) {
	const text = String(path);
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return at < 0
		? { dir: "", name: text }
		: { dir: text.slice(0, at + 1), name: text.slice(at + 1) };
}

/** One file: what happened to it, its name, and where it lives. The folder
 * shortens from the left, so the end of the path (the part that tells files
 * apart) stays visible; the whole path is in the tooltip. */
function fileEntry(file, changed) {
	const { dir, name } = splitPath(file.path);
	const row = el("div", "rv-entry-row");
	row.setAttribute("role", "listitem");
	const main = el("button", "rv-file-open rv-entry");
	main.type = "button";
	// A changed file shows what changed; anything else just opens.
	const inChanges = changed
		? (current.snapshot?.changes?.files ?? []).find(
				(item) => item.path === file.path,
			)
		: undefined;
	main.title = inChanges
		? `Show what changed in ${file.path}`
		: `Open ${file.path}`;
	const mark = changed
		? statusMark(
				file.reason === "created" ? "A" : file.reason === "deleted" ? "D" : "M",
			)
		: el(
				"span",
				"rv-reason rv-reason-read",
				REASON_LABEL[file.reason] ?? file.reason,
			);
	const text = el("span", "rv-entry-text");
	text.append(el("span", "rv-entry-name", name));
	if (dir) {
		const where = el("span", "rv-entry-dir");
		where.append(el("bdi", "", dir));
		text.append(where);
	}
	main.append(mark, text);
	main.addEventListener("click", () => {
		if (inChanges) {
			openPath = file.path;
			selectTab("changes");
		} else act({ type: "openFile", path: file.path });
	});
	row.append(main);
	if (changed) {
		const tools = el("span", "rv-file-tools");
		tools.append(
			iconButton("file", `Open ${name}`, () =>
				act({ type: "openFile", path: file.path }),
			),
			iconButton("external", "Open the diff in the editor", () =>
				act({ type: "openDiff", path: file.path }),
			),
		);
		row.append(tools);
	}
	return row;
}

function fileGroup(title, files, { collapsed = false, changed = false } = {}) {
	if (!files.length) return undefined;
	const group = el(collapsed ? "details" : "section", "rv-group");
	const head = el(collapsed ? "summary" : "h5", "rv-group-title");
	head.append(
		el("span", "", title),
		el("span", "rv-group-count", String(files.length)),
	);
	group.append(head);
	const list = el("div", "rv-files");
	list.setAttribute("role", "list");
	for (const file of files) list.append(fileEntry(file, changed));
	group.append(list);
	return group;
}

function filesPanel(snapshot) {
	const seen = new Map();
	for (const file of snapshot.files ?? []) {
		// A file touched more than once is listed once, as the strongest thing
		// done to it: changed beats read.
		const earlier = seen.get(file.path);
		if (!earlier || (earlier.reason === "read" && file.reason !== "read"))
			seen.set(file.path, file);
	}
	const files = [...seen.values()];
	if (!files.length) return el("p", "rv-empty", "No files touched yet.");
	const project = files.filter((file) => !SCRATCH_PATH.test(file.path));
	const scratch = files.filter((file) => SCRATCH_PATH.test(file.path));
	const panel = el("div", "rv-panel");
	for (const group of [
		fileGroup(
			"Changed",
			project.filter((file) => file.reason !== "read"),
			{ changed: true },
		),
		// Files the agent only looked at: kept, but out of the way.
		fileGroup(
			"Looked at",
			project.filter((file) => file.reason === "read"),
			{ collapsed: true },
		),
		fileGroup("Scratch and tool output", scratch, { collapsed: true }),
	])
		if (group) panel.append(group);
	return panel;
}

const KIND_ORDER = [
	["presentation", "Presentations"],
	["document", "Documents"],
	["spreadsheet", "Spreadsheets"],
	["pdf", "PDFs"],
	["canvas", "Canvases"],
	["page", "Pages"],
	["image", "Images"],
];
const KIND_ICONS = {
	presentation: "board",
	document: "file",
	spreadsheet: "checklist",
	pdf: "file",
	canvas: "canvas",
	page: "globe",
	image: "sparkle",
};

function ago(at) {
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	return new Date(at).toLocaleDateString();
}

/** The row being asked about before it is deleted, and what the person chose for its page. */
let asking;
let askTakeDown = false;
let askFocus = false;

function closeAsk() {
	asking = undefined;
	render();
}

/** Says what deleting a row does, and asks, inside the row (no pop-up). */
function deleteConfirm(item, link, changed) {
	const box = el("div", "rv-made-confirm");
	box.setAttribute("role", "group");
	const pageOnly = !item.path;
	const listOnly = item.kind === "canvas" && Boolean(item.path);
	const titleText = pageOnly
		? "Take down the page?"
		: listOnly
			? `Remove “${item.title}” from this list?`
			: changed
				? `Delete “${item.title}”?`
				: `Move “${item.title}” to the Trash?`;
	const why = pageOnly
		? "The link stops working for everyone. This can’t be undone."
		: listOnly
			? "The canvas stays in your canvases folder."
			: changed
				? "The published page is an older version. Your latest edits aren’t on it."
				: link
					? "It’s published, so anyone with the link can still open it."
					: "You can put it back from the Trash.";
	box.append(el("div", "rv-made-q", titleText), el("div", "rv-made-why", why));
	if (!pageOnly && !listOnly && link && changed) {
		for (const [value, head, tail] of [
			[
				"keep",
				"Move the file to the Trash and keep the page",
				"The older version stays at its link.",
			],
			[
				"takedown",
				"Move the file to the Trash and take down the page",
				"The link stops working for everyone.",
			],
		]) {
			const label = el("label", "rv-made-choice");
			const input = document.createElement("input");
			input.type = "radio";
			input.name = "rv-made-page";
			input.checked = (value === "takedown") === askTakeDown;
			input.addEventListener("change", () => {
				askTakeDown = value === "takedown";
			});
			const text = el("span", "");
			text.append(el("strong", "", head), el("span", "rv-muted", tail));
			label.append(input, text);
			box.append(label);
		}
	} else if (!pageOnly && !listOnly && link) {
		const label = el("label", "rv-made-check");
		const input = document.createElement("input");
		input.type = "checkbox";
		input.checked = askTakeDown;
		input.addEventListener("change", () => {
			askTakeDown = input.checked;
		});
		label.append(input, document.createTextNode("Also take down the page"));
		box.append(label);
	}
	const actions = el("div", "rv-made-confirm-actions");
	if (!pageOnly && !listOnly && link && changed) {
		const update = el("button", "rv-made-link", "Publish update instead");
		update.type = "button";
		update.addEventListener("click", () => {
			asking = undefined;
			act({ type: "publishDeliverable", id: item.id });
			render();
		});
		actions.append(update);
	}
	const cancel = el("button", "t-btn t-ghost", "Cancel");
	cancel.type = "button";
	cancel.id = "rv-made-cancel";
	cancel.addEventListener("click", closeAsk);
	const confirm = el(
		"button",
		"t-btn rv-made-danger",
		pageOnly
			? "Take down"
			: listOnly
				? "Remove"
				: changed
					? "Delete"
					: "Move to Trash",
	);
	confirm.type = "button";
	confirm.addEventListener("click", () => {
		const page = pageOnly || (link && askTakeDown) ? "takedown" : "keep";
		asking = undefined;
		act({ type: "deleteDeliverable", id: item.id, page });
		render();
	});
	actions.append(cancel, confirm);
	box.append(actions);
	box.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeAsk();
	});
	if (askFocus) {
		askFocus = false;
		queueMicrotask(() => cancel.focus());
	}
	return box;
}

/** Decks, documents, spreadsheets, canvases and pages this chat made or changed. */
function madePanel(snapshot) {
	const items = snapshot.deliverables ?? [];
	if (asking && !items.some((item) => item.id === asking)) asking = undefined;
	if (!items.length) {
		const empty = el("div", "rv-made-empty");
		empty.append(
			el("strong", "", "Nothing made yet"),
			el(
				"span",
				"",
				"Decks, documents, spreadsheets, canvases and pages HitchQuill creates in this chat will appear here.",
			),
		);
		return empty;
	}
	const wrap = el("div", "rv-made");
	for (const [kind, label] of KIND_ORDER) {
		const group = items.filter((item) => item.kind === kind);
		if (!group.length) continue;
		const section = el("section", "rv-made-group");
		section.setAttribute("aria-label", label);
		const heading = el("h5", "", label);
		heading.append(el("span", "", String(group.length)));
		section.append(heading);
		for (const item of group) {
			const row = el("div", "rv-made-row");
			const open = el("button", "rv-made-open rv-plain");
			open.type = "button";
			const linkNow = item.shared ?? item.url;
			const changedNow =
				typeof item.changed === "boolean"
					? item.changed
					: Boolean(linkNow) &&
						item.sharedAt !== undefined &&
						item.at > item.sharedAt + 1500;
			if (asking === item.id) {
				section.append(
					deleteConfirm(item, linkNow, Boolean(item.path) && changedNow),
				);
				continue;
			}
			// Said in words as well as by the button: published, and whether the
			// file has changed since. The host decides that from what the server
			// published; the times are only for an older host that does not say.
			const link = item.shared ?? item.url;
			const changed =
				typeof item.changed === "boolean"
					? item.changed
					: Boolean(link) &&
						item.sharedAt !== undefined &&
						item.at > item.sharedAt + 1500;
			// A changed file opens as it is now; the published page is the old one.
			open.title =
				changed && item.path
					? `Open ${item.title} with your latest edits (not published yet)`
					: item.url
						? `Open ${item.title} in your browser`
						: kind === "canvas"
							? `Open ${item.title}`
							: `Open ${item.title} in its own app`;
			const glyph = el("span", "rv-made-icon");
			glyph.setAttribute("aria-hidden", "true");
			glyph.dataset.kind = kind;
			glyph.append(icon(KIND_ICONS[kind] ?? "file"));
			const text = el("span", "rv-made-text");
			// Two files with the same name are told apart by the folder they are in.
			const sameName =
				item.path &&
				items.some(
					(other) => other !== item && other.path && other.title === item.title,
				);
			const folder = sameName
				? item.path.split(/[\\/]/).slice(-2, -1)[0]
				: undefined;
			text.append(
				el("span", "rv-made-title", item.title),
				el(
					"span",
					"rv-muted",
					item.fileTrashed
						? "Published page · file in the Trash"
						: `${item.action === "created" ? "Created" : "Updated"} ${ago(item.at)}${folder ? ` · ${folder}` : ""}${link ? (item.publishing ? " · Publishing…" : changed ? " · Edited since publishing" : " · Published") : ""}`,
				),
			);
			open.append(glyph, text);
			open.addEventListener("click", () =>
				act({ type: "openDeliverable", id: item.id }),
			);
			row.append(open);
			if (item.path && changed) {
				// Out of date, but the published page is still there to go and look at.
				const visit = el("button", "rv-made-show");
				visit.type = "button";
				visit.title = "Open the published page (without your latest edits)";
				visit.setAttribute(
					"aria-label",
					`Open the published page of ${item.title}`,
				);
				visit.append(icon("link", { size: "sm" }));
				visit.addEventListener("click", () =>
					act({ type: "openDeliverableLink", id: item.id }),
				);
				row.append(visit);
			}
			if (item.path) {
				const share = el("button", "rv-made-show");
				share.type = "button";
				const action = !link
					? "publishDeliverable"
					: changed
						? "publishDeliverable"
						: "copyDeliverableLink";
				share.title = !link
					? "Publish and get a link"
					: changed
						? "Changed since it was published. Publish the update"
						: "Copy link";
				share.setAttribute(
					"aria-label",
					`${!link ? "Publish" : changed ? "Publish update to" : "Copy link to"} ${item.title}`,
				);
				if (item.publishing) {
					// Said in words, with the live dot: a click that seems to do nothing
					// for a while is the worst answer.
					share.className = "rv-made-update";
					share.disabled = true;
					share.setAttribute("aria-busy", "true");
					const dot = el("span", "t-dot");
					dot.dataset.state = "running";
					dot.setAttribute("aria-hidden", "true");
					share.append(dot, document.createTextNode("Publishing…"));
				} else if (link && changed) {
					// Not a hover icon: the file has changed, and that is the thing to do.
					share.className = "rv-made-update";
					share.append(
						icon("upload", { size: "sm" }),
						document.createTextNode("Publish update"),
					);
				} else {
					share.append(icon(!link ? "upload" : "link", { size: "sm" }));
				}
				share.addEventListener("click", () =>
					act({ type: action, id: item.id }),
				);
				row.append(share);
			}
			if (!item.path && link) {
				const copy = el("button", "rv-made-show");
				copy.type = "button";
				copy.title = "Copy link";
				copy.setAttribute("aria-label", `Copy link to ${item.title}`);
				copy.append(icon("link", { size: "sm" }));
				copy.addEventListener("click", () =>
					act({ type: "copyDeliverableLink", id: item.id }),
				);
				row.append(copy);
			}
			if (item.path && kind !== "canvas") {
				const show = el("button", "rv-made-show");
				show.type = "button";
				show.title = "Show in folder";
				show.setAttribute("aria-label", `Show ${item.title} in folder`);
				show.append(icon("folder-open", { size: "sm" }));
				show.addEventListener("click", () =>
					act({ type: "revealDeliverable", id: item.id }),
				);
				row.append(show);
			}
			{
				const label = !item.path
					? "Take down page"
					: kind === "canvas"
						? "Remove from list"
						: "Move to Trash";
				const trash = el("button", "rv-made-show rv-made-del");
				trash.type = "button";
				trash.title = label;
				trash.setAttribute("aria-label", `${label}: ${item.title}`);
				trash.append(icon("trash", { size: "sm" }));
				trash.addEventListener("click", () => {
					asking = item.id;
					// A page that is up to date is taken down only if the person says so.
					askTakeDown = false;
					askFocus = true;
					render();
				});
				row.append(trash);
			}
			section.append(row);
		}
		wrap.append(section);
	}
	return wrap;
}

/** A process's state from its status text ("running 3m12s", "done", ...). */
function processState(status) {
	const text = String(status ?? "").toLowerCase();
	if (/^(running|starting|waiting)/.test(text)) return "running";
	if (/fail|error|exit [1-9]|killed|timed? ?out|denied/.test(text))
		return "failed";
	return "done";
}

/** The command as a person would say it: the shell wrapper and spacing gone. */
function commandTitle(label) {
	const text = String(label)
		.replace(/^(?:bash|sh|zsh)\s+-l?c\s+/, "")
		.replace(/\s+/g, " ")
		.trim();
	return text || String(label);
}

function terminalEntry(process, open) {
	const state = processState(process.status);
	const entry = el("div", `rv-proc rv-proc-${state}`);
	entry.setAttribute("role", "listitem");
	const head = el("button", "rv-proc-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(open));
	head.title = open ? "Hide the full command" : "Show the full command";
	const dot = el("span", "rv-proc-dot");
	dot.setAttribute("aria-hidden", "true");
	const chevron = el("span", "rv-proc-chevron");
	chevron.append(icon(open ? "chevron-down" : "chevron-right", { size: "sm" }));
	head.append(
		dot,
		el("code", "rv-proc-cmd", commandTitle(process.label)),
		el("span", "rv-proc-status", process.status),
		chevron,
	);
	head.addEventListener("click", () => {
		openProcesses.has(process.id)
			? openProcesses.delete(process.id)
			: openProcesses.add(process.id);
		render();
	});
	entry.append(head);
	if (open) {
		const body = el("div", "rv-proc-body");
		body.append(el("pre", "rv-proc-full", process.label));
		const actions = el("div", "rv-proc-actions");
		const output = el(
			"button",
			"rv-proc-action rv-proc-primary",
			"Open output",
		);
		output.type = "button";
		output.addEventListener("click", () =>
			act({ type: "openProcess", id: process.id }),
		);
		const copy = el("button", "rv-proc-action", "Copy command");
		copy.type = "button";
		copy.addEventListener("click", () => {
			navigator.clipboard?.writeText(process.label).catch(() => undefined);
			copy.textContent = "Copied";
			setTimeout(() => {
				copy.textContent = "Copy command";
			}, 1500);
		});
		actions.append(output, copy);
		body.append(actions);
		entry.append(body);
	}
	return entry;
}

function terminalPanel(snapshot) {
	const processes = snapshot.processes ?? [];
	if (!processes.length)
		return el("p", "rv-empty", "No processes in this chat.");
	const panel = el("div", "rv-panel");
	const running = processes.filter(
		(process) => processState(process.status) === "running",
	);
	const finished = processes.filter(
		(process) => processState(process.status) !== "running",
	);
	for (const [title, group] of [
		["Running", running],
		["Finished", finished],
	]) {
		if (!group.length) continue;
		const section = el("section", "rv-group");
		const head = el("h5", "rv-group-title");
		head.append(
			el("span", "", title),
			el("span", "rv-group-count", String(group.length)),
		);
		section.append(head);
		const list = el("div", "rv-procs");
		list.setAttribute("role", "list");
		for (const process of group)
			list.append(terminalEntry(process, openProcesses.has(process.id)));
		section.append(list);
		panel.append(section);
	}
	return panel;
}

function tokens(value) {
	return compact.format(value);
}

function detailsPanel(snapshot) {
	const box = el("section", "rv-box");
	box.setAttribute("aria-label", "Details");
	const list = el("dl", "rv-details");
	const add = (label, value, code = false) => {
		if (value === undefined || value === null || value === "") return;
		list.append(el("dt", "", label));
		const dd = el("dd");
		dd.append(code ? el("code", "", String(value)) : String(value));
		dd.title = String(value);
		list.append(dd);
	};
	add("Chat", snapshot.title);
	add("Folder", snapshot.folder);
	add("Model", snapshot.model);
	add("Mode", snapshot.mode);
	add("Permission", snapshot.permission);
	if (snapshot.context) {
		const { usedTokens, limitTokens } = snapshot.context;
		add(
			"Context",
			limitTokens
				? `${tokens(usedTokens)} of ${tokens(limitTokens)} tokens (${Math.round((usedTokens / limitTokens) * 100)}%)`
				: `${tokens(usedTokens)} tokens`,
		);
	}
	if (snapshot.context?.historyTokens !== undefined)
		add("History", `${tokens(snapshot.context.historyTokens)} tokens`);
	if (snapshot.context?.attachmentTokens !== undefined)
		add("Attachments", `${tokens(snapshot.context.attachmentTokens)} tokens`);
	add("Compaction", snapshot.context?.compaction);
	add("Branch", snapshot.branch, true);
	add("Worktree", snapshot.worktree, true);
	add("Repository", snapshot.repoRoot, true);
	add("Last run", snapshot.lastRunId, true);
	add("Session", snapshot.sessionId, true);
	box.append(list);
	const open = el("button", "t-btn", "Open chat");
	open.type = "button";
	open.addEventListener("click", () => act({ type: "openChat" }));
	const row = el("div", "rv-row");
	row.append(open);
	box.append(row);
	return box;
}

/* ---------- Cloud ---------- */

/** Task ids the person opened or closed. A running task starts open when it
 * is this chat's, or the only one running. */
const cloudOpen = new Map();
/** Tasks showing the inline "Cancel this task?" question. */
const cloudConfirm = new Set();
/** Finished tasks whose activity has been asked for once. */
const cloudAsked = new Set();
/** Tasks whose log (the pod's output, or what the agent did) the person has opened. */
const cloudLogOpen = new Set();
/** What was typed in each task's log search, kept across redraws. */
const cloudLogQuery = new Map();
/** Showing tasks from other chats, and tasks the person put away. */
let cloudShowOthers = false;
let cloudShowHidden = false;

function clock(iso) {
	const at = Date.parse(iso ?? "");
	return Number.isFinite(at)
		? new Date(at).toLocaleTimeString(undefined, {
				hour: "2-digit",
				minute: "2-digit",
			})
		: "";
}

function cloudAction(label, onClick, primary = false) {
	const button = el(
		"button",
		`rv-proc-action${primary ? " rv-proc-primary" : ""}`,
		label,
	);
	button.type = "button";
	button.addEventListener("click", onClick);
	return button;
}

/** A model change asked for and not yet seen on the task: task id → model. */
const cloudPendingModel = new Map();

/** Which model the task is using, and, while it runs, a menu of every model to
 * switch it to. The agent's current turn stops and carries on with the new one. */
function cloudModelRow(task, models) {
	const row = el("div", "rv-cloud-model");
	const names = new Map((models ?? []).map((m) => [m.id, m.label]));
	const nameOf = (id) => names.get(id) ?? id;
	if (cloudPendingModel.get(task.id) === task.model)
		cloudPendingModel.delete(task.id);
	const pending = cloudPendingModel.get(task.id);
	row.append(el("span", "rv-cloud-model-label", "Model"));
	const using = el(
		"span",
		"rv-cloud-model-name",
		task.model ? nameOf(task.model) : "chosen by the pod",
	);
	using.title = task.model || "";
	row.append(using);
	if (!task.live || task.cancelling || !models?.length) return row;
	const select = el("select", "rv-cloud-model-select");
	select.setAttribute("aria-label", "Change the model for this task");
	const ids = models.map((m) => m.id);
	// A model the list does not have (a name typed with --model) still shows.
	if (task.model && !ids.includes(task.model)) ids.unshift(task.model);
	if (!task.model) {
		const none = el("option", "", "Change model…");
		none.value = "";
		select.append(none);
	}
	for (const id of ids) {
		const option = el("option", "", nameOf(id));
		option.value = id;
		select.append(option);
	}
	select.value = pending ?? task.model ?? "";
	const apply = cloudAction(pending ? "Switching…" : "Switch", () => {
		if (!select.value || select.value === task.model) return;
		cloudPendingModel.set(task.id, select.value);
		act({ type: "cloudModel", id: task.id, modelId: select.value });
		render();
	});
	apply.disabled = Boolean(pending);
	const sync = () => {
		apply.disabled =
			Boolean(pending) || !select.value || select.value === task.model;
	};
	select.addEventListener("change", sync);
	sync();
	row.append(select, apply);
	return row;
}

/** "1950s" as "32m 30s", for a person. */
function spanText(seconds) {
	const total = Math.max(0, Math.round(Number(seconds) || 0));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

/** The progress list a person can read: the milestones (started, branch, ended)
 * as they were, and the many "15 tool calls, 30s" counters as the one latest
 * line, with its time, which is also when the task last did anything. */
function cloudProgressLines(activity, dropCounter = false) {
	const lines = [];
	let latest;
	for (const line of activity) {
		const match = /^(\d+) tool calls?, (\d+)s$/.exec(line.text);
		if (match && dropCounter) continue;
		if (match) {
			latest = {
				at: line.at,
				text: `${match[1]} tool ${match[1] === "1" ? "call" : "calls"} so far, running for ${spanText(match[2])}`,
			};
		} else lines.push(line);
	}
	if (latest) lines.push(latest);
	return lines;
}

/** Seconds, in the person's time, for a log line. */
function logClock(iso) {
	const at = Date.parse(iso ?? "");
	return Number.isFinite(at)
		? new Date(at).toLocaleTimeString(undefined, {
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			})
		: "";
}

/** How far from the bottom still counts as "at the bottom". */
const LOG_STICK_PX = 24;
/** The most lines drawn; older ones stay in memory but not on screen. */
const LOG_MAX_LINES = 2000;
/** Where each open log was scrolled to, kept across redraws: the panel is
 * rebuilt whenever anything changes, and a log must not jump back to the top. */
const cloudLogScroll = new Map();
let cloudLogFocus;

const LOG_STREAM_LABELS = {
	pod: "Pod output",
	activity: "Agent activity",
};
const LOG_STREAM_HINTS = {
	pod: "What the pod itself wrote to its output, as kubectl logs shows it: the worker's and the daemon's messages.",
	activity:
		"What the agent did: its words, each step it took, and what its commands printed.",
};

/** Open rows that asked the app to read what their task is doing. */
const cloudWatching = new Set();

/** What the task is doing now, what it has done so far, what it last said and
 * its last step: read from the agent's activity log, not from the counters. */
function cloudNowBlock(task) {
	if (!task.now?.chunks?.length) return undefined;
	const timeline = newTimeline();
	for (const chunk of task.now.chunks) feedChunk(timeline, chunk);
	const view = nowSummary(timeline);
	if (!view.now && !view.soFar && !view.lastSaid) return undefined;
	const box = el("div", "rv-cloud-now");
	box.setAttribute("aria-label", "What it is doing");
	const line = (label, ...content) => {
		const row = el("div", "rv-cloud-nowline");
		const value = el("span", "rv-cloud-nowval");
		value.append(...content);
		row.append(el("span", "rv-cloud-nowkey", label), value);
		box.append(row);
	};
	const words = (text, code) =>
		code ? el("code", "rv-cloud-nowcode", text) : text;
	if (task.live && view.now) {
		const parts = [words(view.now.text, view.now.code)];
		if (view.now.ms !== undefined) {
			const quiet = view.now.ms > 10 * 60_000;
			const more = view.now.more ? ` · ${view.now.more} more running` : "";
			parts.push(
				el("br"),
				el(
					"span",
					quiet ? "rv-cloud-nowsub rv-cloud-nowwarn" : "rv-cloud-nowsub",
					`${view.now.verb} ${spanText(view.now.ms / 1000)}${more}`,
				),
			);
		}
		const subs = task.subAgents;
		if (subs && subs.running > 0 && view.now.verb === "waiting") {
			parts[0] = `Waiting for ${subs.running} sub-agent${subs.running === 1 ? "" : "s"} to finish`;
			const waiting = Math.min(subs.running, subs.waiting);
			const bits = [];
			if (waiting > 0) bits.push(`${waiting} waiting for approval`);
			if (subs.running - waiting > 0)
				bits.push(`${subs.running - waiting} running`);
			if (bits.length)
				parts.push(el("br"), el("span", "rv-cloud-nowsub", bits.join(" · ")));
		}
		line("Now", ...parts);
	}
	if (view.soFar)
		line(
			"So far",
			task.now.truncated
				? `${view.soFar} (latest part of the log)`
				: view.soFar,
		);
	if (view.lastSaid) line("Last said", `“${view.lastSaid}”`);
	if (view.lastStep)
		line(
			"Last step",
			words(view.lastStep.text, view.lastStep.code),
			el("span", "rv-cloud-nowsub", ` · ${clock(view.lastStep.at)}`),
		);
	return box;
}

/** The log as lines, each chunk's first line carrying when it was stored. */
function logLines(chunks) {
	const lines = [];
	for (const chunk of chunks) {
		const text = chunk.text.endsWith("\n")
			? chunk.text.slice(0, -1)
			: chunk.text;
		const time = logClock(chunk.at);
		text.split("\n").forEach((line, index) => {
			lines.push({ time: index === 0 ? time : "", line });
		});
	}
	// A time repeated by the next chunk in the same second is shown once.
	let last = "";
	for (const entry of lines) {
		if (entry.time && entry.time === last) entry.time = "";
		else if (entry.time) last = entry.time;
	}
	return lines.slice(-LOG_MAX_LINES);
}

/** The task's log, kept after its machine is gone: what the pod wrote and what
 * the agent did. New text is added at the end; if the person is at the bottom
 * it follows, as the chat does, and if they scrolled up it stays where it is. */
function cloudLogSection(task) {
	const wrap = el("div", "rv-cloud-logview");
	const open = cloudLogOpen.has(task.id);
	const toggle = cloudAction(open ? "Hide log" : "Show log", () => {
		if (open) {
			cloudLogOpen.delete(task.id);
			act({ type: "cloudLogClose", id: task.id });
		} else {
			cloudLogOpen.add(task.id);
			if (!task.log) act({ type: "cloudLog", id: task.id });
		}
		render();
	});
	toggle.title =
		"What the task's pod wrote and what the agent did, kept for a few days after it finishes";
	toggle.setAttribute("aria-expanded", String(open));
	wrap.append(toggle);
	if (!open) return wrap;

	const log = task.log;
	const stream = log?.stream ?? "pod";
	// Which log: the pod's own output, or what the agent did.
	const pick = el("div", "rv-cloud-logpick");
	pick.setAttribute("role", "group");
	pick.setAttribute("aria-label", "Which log");
	for (const id of ["pod", "activity"]) {
		const button = cloudAction(LOG_STREAM_LABELS[id], () => {
			if (id !== stream) act({ type: "cloudLog", id: task.id, stream: id });
		});
		button.setAttribute("aria-pressed", String(id === stream));
		button.title = LOG_STREAM_HINTS[id];
		pick.append(button);
	}
	wrap.append(pick);

	const form = el("form", "rv-cloud-logsearch");
	const input = el("input", "rv-cloud-loginput");
	input.type = "search";
	input.placeholder = `Search ${LOG_STREAM_LABELS[stream].toLowerCase()}`;
	input.setAttribute("aria-label", "Search the log");
	input.maxLength = 200;
	input.value = cloudLogQuery.get(task.id) ?? log?.q ?? "";
	// What was typed survives the panel being rebuilt under it.
	input.addEventListener("input", () =>
		cloudLogQuery.set(task.id, input.value),
	);
	input.addEventListener("focus", () => {
		cloudLogFocus = task.id;
	});
	input.addEventListener("blur", () => {
		if (cloudLogFocus === task.id) cloudLogFocus = undefined;
	});
	if (cloudLogFocus === task.id)
		requestAnimationFrame(() => {
			input.focus();
			input.setSelectionRange(input.value.length, input.value.length);
		});
	const go = cloudAction("Search", () => {});
	go.type = "submit";
	form.append(input, go);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const q = input.value.trim();
		cloudLogQuery.set(task.id, q);
		act({ type: "cloudLog", id: task.id, stream, ...(q ? { q } : {}) });
	});
	// Refresh adds what is new at the end; it never starts over.
	const refresh = cloudAction(log?.q ? "Show latest" : "Refresh", () => {
		if (log?.q) {
			cloudLogQuery.delete(task.id);
			act({ type: "cloudLog", id: task.id, stream, reset: true });
		} else act({ type: "cloudLog", id: task.id, stream });
	});
	form.append(refresh);
	wrap.append(form);

	if (!log || log.state === "loading") {
		wrap.append(el("p", "rv-cloud-quiet", "Reading the log…"));
		return wrap;
	}
	if (log.state === "error") {
		wrap.append(
			el("p", "rv-cloud-error", log.error || "Could not read the log."),
		);
		return wrap;
	}
	if (log.q) {
		if (!log.matches.length)
			wrap.append(el("p", "rv-cloud-quiet", `Nothing matches "${log.q}".`));
		else {
			const list = el("ol", "rv-cloud-log rv-cloud-logmatches");
			list.setAttribute("aria-label", "Matching lines");
			for (const match of log.matches) {
				const item = el("li");
				item.append(
					el("span", "rv-cloud-time", logClock(match.at)),
					match.line,
				);
				list.append(item);
			}
			wrap.append(list);
			if (log.truncatedMatches)
				wrap.append(
					el("p", "rv-cloud-quiet", "More lines match; narrow the search."),
				);
		}
		return wrap;
	}
	if (log.truncated)
		wrap.append(
			el(
				"p",
				"rv-cloud-quiet",
				"This log is long: the start was dropped to keep the newest part.",
			),
		);
	const chunks = log.chunks ?? [];
	if (!chunks.length) {
		wrap.append(
			el(
				"p",
				"rv-cloud-quiet",
				task.live
					? "Nothing yet. New text shows up here every few seconds."
					: "Nothing was kept for this log (the task may have finished before logs were kept, or they have expired).",
			),
		);
		return wrap;
	}
	const box = el("div", "rv-cloud-logtext");
	box.tabIndex = 0;
	box.setAttribute("role", "log");
	box.setAttribute("aria-label", LOG_STREAM_LABELS[stream]);
	for (const entry of logLines(chunks)) {
		const row = el("div", "rv-cloud-logline");
		row.append(
			el("span", "rv-cloud-logtime", entry.time),
			el("span", "rv-cloud-logtext-line", entry.line),
		);
		box.append(row);
	}
	const key = `${task.id}:${stream}`;
	const kept = cloudLogScroll.get(key) ?? { stick: true, top: 0 };
	cloudLogScroll.set(key, kept);
	box.addEventListener("scroll", () => {
		kept.top = box.scrollTop;
		kept.stick =
			box.scrollHeight - box.scrollTop - box.clientHeight < LOG_STICK_PX;
	});
	wrap.append(box);
	// After it is on screen: stay at the bottom if that is where it was (a log
	// you have not scrolled starts there), else where the person left it.
	requestAnimationFrame(() => {
		box.scrollTop = kept.stick ? box.scrollHeight : kept.top;
	});
	return wrap;
}

function cloudEntry(task, sessionId, openByDefault, models) {
	const open = cloudOpen.get(task.id) ?? openByDefault;
	const entry = el("div", `rv-proc rv-proc-${task.state} rv-cloud`);
	entry.setAttribute("role", "listitem");
	const head = el("button", "rv-proc-head rv-cloud-head");
	head.type = "button";
	head.setAttribute("aria-expanded", String(open));
	head.title = open ? "Hide its activity" : "Show its activity and controls";
	const dot = el("span", "rv-proc-dot");
	dot.setAttribute("aria-hidden", "true");
	const text = el("span", "rv-cloud-text");
	const title = el("span", "rv-cloud-title", task.title);
	title.title = task.title;
	const latest = task.activity.at(-1)?.text;
	// A running task that has said nothing for a while says so, rather than
	// keeping its last line as if it were still working.
	const quiet = quietMinutes(task);
	const sub = el("span", "rv-cloud-sub");
	if (sessionId && task.fromChat === sessionId)
		sub.append(el("span", "rv-cloud-chip", "This chat"));
	if (task.subAgents && task.live) {
		const waiting = task.subAgents.waiting > 0;
		const chip = el(
			"span",
			waiting ? "rv-cloud-chip rv-cloud-chip-attn" : "rv-cloud-chip",
			subAgentLine(task.subAgents),
		);
		chip.title = waiting
			? "Its sub-agents are stopped, each waiting for an approval"
			: "The sub-agents it started";
		sub.append(chip);
	}
	sub.append(
		quiet
			? quietLine(quiet)
			: task.live && latest
				? latest
				: [task.branch, task.createdAt ? ago(Date.parse(task.createdAt)) : ""]
						.filter(Boolean)
						.join(" · "),
	);
	if (task.spend) sub.append(el("span", "rv-cloud-chip", task.spend));
	text.append(title, sub);
	const chevron = el("span", "rv-proc-chevron");
	chevron.append(icon(open ? "chevron-down" : "chevron-right", { size: "sm" }));
	head.append(
		dot,
		text,
		el("span", "rv-proc-status", task.cancelling ? "Cancelling…" : task.label),
		chevron,
	);
	head.addEventListener("click", () => {
		cloudOpen.set(task.id, !open);
		if (open && cloudWatching.delete(task.id))
			act({ type: "cloudWatch", id: task.id, on: false });
		render();
	});
	entry.append(head);
	if (!open) return entry;
	// An open row is told what its task is doing.
	if (!cloudWatching.has(task.id)) {
		cloudWatching.add(task.id);
		act({ type: "cloudWatch", id: task.id, on: true });
	}

	const body = el("div", "rv-proc-body rv-cloud-body");
	body.append(cloudModelRow(task, models));
	if (task.error) body.append(el("p", "rv-cloud-error", task.error));
	const nowBlock = cloudNowBlock(task);
	if (nowBlock) body.append(nowBlock);
	if (task.activity.length) {
		const log = el("ol", "rv-cloud-log");
		log.setAttribute("aria-label", "Activity");
		for (const line of cloudProgressLines(
			task.activity,
			Boolean(task.now?.chunks?.length),
		)) {
			const item = el("li");
			item.append(el("span", "rv-cloud-time", clock(line.at)), line.text);
			log.append(item);
		}
		body.append(log);
		if (quiet)
			body.append(
				el(
					"p",
					"rv-cloud-quiet rv-cloud-stalled",
					quietExplanation(quiet, task.subAgents),
				),
			);
	} else {
		if (!task.live && !cloudAsked.has(task.id)) {
			cloudAsked.add(task.id);
			act({ type: "cloudActivity", id: task.id });
		}
		body.append(
			el(
				"p",
				"rv-cloud-quiet",
				task.live ? "Waiting for its first update…" : "Reading its activity…",
			),
		);
	}
	if (task.approval && task.live) {
		// The task is waiting on the person: what it wants, and the answer.
		const ask = el("div", "rv-cloud-confirm rv-cloud-approval");
		ask.append(el("strong", "", "Waiting for your approval"));
		ask.append(el("code", "rv-cloud-approval-what", task.approval.summary));
		const row = el("div", "rv-proc-actions");
		const answer = (decision, always) =>
			act({
				type: "cloudApprove",
				id: task.id,
				requestId: task.approval.requestId,
				decision,
				...(always ? { always: true } : {}),
			});
		row.append(cloudAction("Approve", () => answer("approve", false), true));
		if (task.approval.always)
			row.append(
				cloudAction(`Always: ${task.approval.always}`, () =>
					answer("approve", true),
				),
			);
		row.append(cloudAction("Deny", () => answer("deny", false)));
		ask.append(row);
		body.append(ask);
	}
	body.append(cloudLogSection(task));
	const actions = el("div", "rv-proc-actions");
	if (cloudConfirm.has(task.id) && task.live && !task.cancelling) {
		const ask = el("div", "rv-cloud-confirm");
		ask.append(
			el("span", "", "Cancel it? Its work so far stays on its branch."),
		);
		const row = el("div", "rv-proc-actions");
		row.append(
			cloudAction(
				"Cancel task",
				() => {
					cloudConfirm.delete(task.id);
					act({ type: "cloudCancel", id: task.id });
				},
				true,
			),
			cloudAction("Keep it running", () => {
				cloudConfirm.delete(task.id);
				render();
			}),
		);
		ask.append(row);
		body.append(ask);
	} else {
		// Everything it did and printed, in a tab of its own.
		const detail = cloudAction(
			"View progress & output",
			() => act({ type: "cloudOpenDetail", id: task.id }),
			true,
		);
		detail.title =
			"Open the full progress and output of this task in its own tab";
		actions.append(detail);
		if (task.terminal)
			actions.append(
				cloudAction("Open terminal", () =>
					act({ type: "cloudTerminal", id: task.id }),
				),
			);
		// The merge request the task opened into this chat's branch: the way
		// its work comes back, for the person to review and merge or not.
		if (task.mergeRequestUrl) {
			const mr = cloudAction(
				"Open merge request",
				() => act({ type: "cloudOpenMergeRequest", id: task.id }),
				!task.terminal,
			);
			mr.title = task.mergeTarget
				? `Into ${task.mergeTarget}. Nothing changes in your worktree until you merge it.`
				: "Nothing changes in your worktree until you merge it.";
			actions.append(mr);
		}
		if (task.branchUrl)
			actions.append(
				cloudAction(
					"Open branch",
					() => act({ type: "cloudOpenBranch", id: task.id }),
					!task.terminal && !task.mergeRequestUrl,
				),
			);
		// A task that brought files has no branch: its answer is a report and
		// files, opened from here.
		if (task.results) {
			const results = cloudAction(
				"Open results",
				() => act({ type: "cloudOpenResults", id: task.id }),
				!task.terminal && !task.mergeRequestUrl,
			);
			results.title =
				"Download the report and files this task saved, and open the report";
			actions.append(results);
		}
		if (task.branch) {
			const copy = cloudAction("Copy branch", () => {
				act({ type: "cloudCopyBranch", id: task.id });
				copy.textContent = "Copied";
				setTimeout(() => {
					copy.textContent = "Copy branch";
				}, 1500);
			});
			actions.append(copy);
		}
		// A finished task can be put away (its branch and its cost stay);
		// one already put away can be brought back.
		if (!task.live)
			actions.append(
				cloudAction(task.hidden ? "Show again" : "Hide", () =>
					act({
						type: task.hidden ? "cloudUnhide" : "cloudHide",
						ids: [task.id],
					}),
				),
			);
		if (task.live && !task.cancelling)
			actions.append(
				cloudAction("Cancel…", () => {
					cloudConfirm.add(task.id);
					render();
				}),
			);
		body.append(actions);
	}
	entry.append(body);
	return entry;
}

function cloudNotice(title, text, button) {
	const box = el("div", "rv-made-empty");
	box.append(el("strong", "", title), el("span", "", text));
	if (button) box.append(button);
	return box;
}

function cloudPanel(cloud, snapshot) {
	if (!cloud || cloud.state === "loading")
		return el("p", "rv-empty", "Loading cloud tasks…");
	if (cloud.state === "signed-out") {
		const signIn = el("button", "t-btn", "Sign in");
		signIn.type = "button";
		signIn.addEventListener("click", () => act({ type: "cloudSignIn" }));
		return cloudNotice(
			"Sign in to use cloud tasks",
			"Cloud tasks use your HitchQuill sign-in, the same one as sharing.",
			signIn,
		);
	}
	if (cloud.state === "unavailable") {
		// An old sign-in stays old however often it is retried: offer a new one.
		const needsSignIn = cloud.fix === "sign-in";
		const retry = el("button", "t-btn", needsSignIn ? "Sign in" : "Try again");
		retry.type = "button";
		retry.addEventListener("click", () => {
			if (needsSignIn) act({ type: "cloudSignIn" });
			else act({ type: "cloudRefresh" });
		});
		return cloudNotice(
			"Cloud tasks are not available",
			cloud.message ?? "",
			retry,
		);
	}
	const sessionId = snapshot?.sessionId;
	// This chat's tasks. Tasks from other chats (and from the command line) are
	// kept out of the way, one click from view; tasks put away are too. A chat
	// that has not started yet has no tasks, so a new chat is not opened onto a
	// list of everything else the person has run.
	const here = (task) => Boolean(sessionId) && task.fromChat === sessionId;
	const elsewhere = cloud.tasks.filter((task) => !here(task));
	const pool = cloudShowOthers ? cloud.tasks : cloud.tasks.filter(here);
	const putAway = pool.filter((task) => task.hidden);
	const visible = pool.filter((task) => !task.hidden || cloudShowHidden);
	const panel = el("div", "rv-panel");
	// The list is from the last time the server answered; say so rather than
	// let an old "Running" pass for now.
	if (cloud.offline)
		panel.append(
			el(
				"p",
				"rv-cloud-quiet rv-cloud-stalled",
				offlineLine(cloud.offline.since),
			),
		);
	if (!visible.length)
		panel.append(
			cloudNotice(
				pool.length ? "Nothing to show" : "No cloud tasks in this chat",
				"Type /cloud and a task in the chat, like /cloud fix the failing tests. It keeps going when your computer is off, and pushes its work to a branch.",
			),
		);
	const running = visible.filter((task) => task.live);
	for (const [title, group] of [
		["Running", running],
		["Finished", visible.filter((task) => !task.live)],
	]) {
		if (!group.length) continue;
		const section = el("section", "rv-group");
		const head = el("h5", "rv-group-title");
		head.append(
			el("span", "", title),
			el("span", "rv-group-count", String(group.length)),
		);
		const clearable = group.filter((task) => !task.live && !task.hidden);
		if (title === "Finished" && clearable.length) {
			const clear = cloudAction("Clear finished", () =>
				act({ type: "cloudHide", ids: clearable.map((task) => task.id) }),
			);
			clear.title =
				"Take these off the list. Their branches and their cost in Usage stay.";
			head.append(clear);
		}
		section.append(head);
		const list = el("div", "rv-procs");
		list.setAttribute("role", "list");
		for (const task of group)
			list.append(
				cloudEntry(
					task,
					sessionId,
					task.live &&
						(running.length === 1 ||
							(Boolean(sessionId) && task.fromChat === sessionId)),
					cloud.models,
				),
			);
		section.append(list);
		panel.append(section);
	}
	// What is out of view, one click away.
	const toggles = el("div", "rv-proc-actions rv-cloud-more");
	if (elsewhere.length)
		toggles.append(
			cloudAction(
				cloudShowOthers
					? "Only this chat"
					: `Show ${elsewhere.length} from other chats`,
				() => {
					cloudShowOthers = !cloudShowOthers;
					render();
				},
			),
		);
	if (putAway.length)
		toggles.append(
			cloudAction(
				cloudShowHidden
					? "Hide the put-away ones"
					: `Show ${putAway.length} put away`,
				() => {
					cloudShowHidden = !cloudShowHidden;
					render();
				},
			),
		);
	if (toggles.childElementCount) panel.append(toggles);
	return panel;
}

/** Places worth one click from a blank browser. */
const BROWSER_LINKS = [
	{ label: "Google", url: "https://www.google.com" },
	{ label: "Google Maps", url: "https://www.google.com/maps" },
];

/** Open HitchQuill's browser beside the chat: one button, a few quick links, and
 * the servers this chat's commands started. Addresses are typed in the browser
 * itself, not here. */
function browserPanel(snapshot) {
	const panel = el("div", "rv-browser");
	const open = el("button", "t-btn t-primary rv-browser-open");
	open.append(icon("globe", { size: "sm" }), el("span", "", "Open browser"));
	open.type = "button";
	open.title = "Open a browser beside this chat";
	open.addEventListener("click", () => act({ type: "openBrowser" }));
	panel.append(open);

	panel.append(el("h3", "rv-browser-label", "Quick links"));
	const links = el("div", "rv-browser-links");
	for (const link of BROWSER_LINKS) {
		const go = el("button", "t-btn", link.label);
		go.type = "button";
		go.title = `Open ${link.label} in the browser`;
		go.addEventListener("click", () =>
			act({ type: "openBrowser", url: link.url }),
		);
		links.append(go);
	}
	panel.append(links);

	const servers = snapshot.servers || [];
	panel.append(el("h3", "rv-browser-label", "Started by this chat"));
	if (!servers.length)
		panel.append(
			el(
				"p",
				"rv-muted",
				"When a command in this chat starts a server, it is listed here to open.",
			),
		);
	for (const server of servers) {
		// The whole row opens the server: a click on its address does what the
		// person expects of an address.
		const item = el("div", "rv-browser-item");
		const row = el("button", "rv-browser-row");
		row.type = "button";
		const status =
			server.running === true
				? "running"
				: server.running === false
					? "stopped"
					: "";
		if (status === "stopped") row.dataset.stopped = "1";
		row.title =
			status === "stopped"
				? `${server.url} is not running now`
				: `Open ${server.url} in the browser`;
		const text = el("span", "rv-browser-text");
		const top = el("span", "rv-browser-top");
		top.append(el("span", "rv-browser-url", server.url));
		if (status) {
			const badge = el("span", "rv-browser-status", status);
			badge.dataset.status = status;
			top.append(badge);
		}
		text.append(top);
		if (server.command)
			text.append(el("span", "rv-muted rv-browser-command", server.command));
		row.append(text, icon("external", { size: "sm" }));
		row.addEventListener("click", () =>
			act({ type: "openBrowser", url: server.url }),
		);
		const remove = el("button", "t-btn rv-browser-remove");
		remove.type = "button";
		remove.title = "Remove from this list";
		remove.setAttribute("aria-label", `Remove ${server.url} from this list`);
		remove.append(icon("close", { size: "sm" }));
		const removeServer = () => act({ type: "removeServer", url: server.url });
		remove.addEventListener("click", removeServer);
		// Right-click anywhere on the row does the same, with an Open beside it.
		item.addEventListener("contextmenu", (event) =>
			showContextMenu(event, [
				{
					label: "Open in browser",
					run: () => act({ type: "openBrowser", url: server.url }),
				},
				{ label: "Remove from list", run: removeServer },
			]),
		);
		item.append(row, remove);
		panel.append(item);
	}
	return panel;
}

/** Which chat this is: state dot, title and folder, on every tab. Clicking
 * it focuses that chat's editor, or its tile on the grid. */
function identityHeader(snapshot, following, inactive) {
	const header = el("button", "rv-identity");
	header.type = "button";
	header.id = "rv-identity";
	header.dataset.inactive = String(Boolean(inactive));
	const where = following
		? "Showing the focused grid tile"
		: "Showing the active chat";
	header.title = inactive
		? "Showing the last chat you had open. Click to go back to it."
		: `${where}. Click to focus it.`;
	const dot = el("span", "t-dot");
	dot.dataset.state = snapshot.state || "idle";
	dot.setAttribute("aria-hidden", "true");
	const text = el("span", "rv-identity-text");
	if (inactive)
		text.append(el("span", "rv-identity-kicker", "Last active chat"));
	const line = el("span", "rv-identity-line");
	line.append(el("span", "rv-identity-title", snapshot.title));
	if (snapshot.folder)
		line.append(el("span", "rv-identity-folder", ` · ${snapshot.folder}`));
	text.append(line);
	header.setAttribute(
		"aria-label",
		`${inactive ? "Last active chat" : where}: ${snapshot.title}${snapshot.folder ? `, in ${snapshot.folder}` : ""}, ${snapshot.state || "idle"}`,
	);
	header.append(dot, text);
	header.addEventListener("click", () => act({ type: "focusChat" }));
	return header;
}

/** The plan this chat proposed, as rendered text. Deciding stays on the
 * chat's own card; this is the roomy place to read it. */
function planPanel(snapshot) {
	const wrap = el("div", "rv-plan");
	const body = el("div", "markdown");
	body.innerHTML = renderMarkdown(snapshot.plan.text);
	const bar = el("div", "rv-plan-bar");
	const decide = el("button", "rv-link", "Decide in chat");
	decide.type = "button";
	decide.addEventListener("click", () => act({ type: "focusChat" }));
	bar.append(el("span", "rv-muted", "Waiting for your decision."), decide);
	wrap.append(body, bar);
	return wrap;
}

/** The panel redraws from scratch on every update (a running process, a file
 * changing). A redraw between a button's press and release swaps the button
 * for a new one, and the browser then drops the click: Stop did nothing. So
 * while the pointer is down, the redraw waits for the release. */
let pointerDown = false;
let redrawQueued = false;

function render() {
	if (pointerDown) {
		redrawQueued = true;
		return;
	}
	renderNow();
}

function releasePointer() {
	if (!pointerDown) return;
	pointerDown = false;
	// After the click the release produces has run.
	setTimeout(() => {
		if (pointerDown || !redrawQueued) return;
		redrawQueued = false;
		renderNow();
	}, 0);
}
document.addEventListener(
	"pointerdown",
	(event) => {
		if (event.target instanceof Element && event.target.closest("button"))
			pointerDown = true;
	},
	true,
);
document.addEventListener("pointerup", releasePointer, true);
document.addEventListener("pointercancel", releasePointer, true);
window.addEventListener("blur", releasePointer);

function renderNow() {
	const { snapshot, following, inactive, empty } = current;
	if (current.business && tab !== "made") tab = "made";
	const focused = document.activeElement?.id;
	document.body.dataset.following = String(Boolean(following));
	if (!snapshot) {
		root.replaceChildren(
			el("p", "rv-empty", empty || "Open a chat to see its changes."),
		);
		return;
	}
	const nodes = [
		identityHeader(snapshot, following, inactive),
		renderTabs(
			following,
			current.business,
			snapshot.deliverables?.length ?? 0,
			// This chat's running tasks, as the tab itself lists.
			current.cloud?.tasks?.filter(
				(task) =>
					task.live &&
					(!snapshot.sessionId || task.fromChat === snapshot.sessionId),
			).length ?? 0,
			Boolean(snapshot.plan),
		),
	];
	const panel = el("div", "rv-panel");
	panel.id = "rv-panel";
	panel.setAttribute("role", "tabpanel");
	panel.setAttribute("aria-labelledby", `rv-tab-${tab}`);
	if (tab === "plan" && snapshot.plan) panel.append(planPanel(snapshot));
	else if (tab === "made") panel.append(madePanel(snapshot));
	else if (tab === "files") panel.append(filesPanel(snapshot));
	else if (tab === "terminal") panel.append(terminalPanel(snapshot));
	else if (tab === "browser") panel.append(browserPanel(snapshot));
	else if (tab === "details") {
		const tickets = jiraTicketBox(snapshot);
		if (tickets) panel.append(tickets);
		panel.append(detailsPanel(snapshot));
	} else if (tab === "cloud") panel.append(cloudPanel(current.cloud, snapshot));
	else panel.append(changesPanel(snapshot, following));
	nodes.push(panel);
	root.replaceChildren(...nodes);
	if (focused) document.getElementById(focused)?.focus();
}

window.addEventListener("message", (event) => {
	const data = event.data;
	// The chat asked to land on a tab, and on one file's diff.
	if (data?.type === "show") {
		if (["changes", "files", "plan"].includes(data.tab)) {
			tab = data.tab;
			vscode.setState({ ...(vscode.getState() ?? {}), tab });
		}
		openPath = typeof data.path === "string" ? data.path : undefined;
		render();
		return;
	}
	if (data?.type === "selectTab" && typeof data.tab === "string") {
		selectTab(data.tab);
		return;
	}
	if (data?.type !== "review") return;
	current = {
		snapshot: data.snapshot,
		following: Boolean(data.following),
		inactive: Boolean(data.inactive),
		empty: data.empty,
		business: Boolean(data.business),
		server: data.server !== false,
		cloud: data.cloud,
	};
	// The business view takes the app's (the design mocks') look.
	document.body.dataset.edition = current.business ? "business" : "developer";
	render();
});

// Redraw when the panel crosses the width where Split becomes possible.
new ResizeObserver(() => {
	const now = root.clientWidth >= SPLIT_MIN_WIDTH;
	if (now !== wide) {
		wide = now;
		render();
	}
}).observe(root);

installDismissibleMenus(".rv-scope");
render();
vscode.postMessage({ type: "ready" });
vscode.postMessage({ type: "tab", tab });
