// A cloud run's page: one run's progress and output in full, as HitchQuill
// Code's cloud task tab draws it (media/cloud-task.js), inside the Scheduled
// screen. The host answers `scheduled.cloudTask` (the run, and the models it
// may switch to), `scheduled.cloudLog` (part of a log) and
// `scheduled.cloudAct` (one of its few actions). Everything is drawn with
// textContent: a log is text from a pod and is never treated as markup. The
// one exception is the agent's own words, drawn as Markdown by
// renderMarkdown, which escapes every character of markup first; its links
// and copy buttons are made inert.

import { formatDuration, renderMarkdown } from "@media/chat-ui.mjs";
import {
	quietExplanation,
	quietLine,
	quietMinutes,
	subAgentLine,
} from "@media/cloud-quiet.mjs";
import {
	clockSeconds,
	elapsedLine,
	feedChunk,
	latestAt,
	newTimeline,
	OUTPUT_SHOWN_LINES,
	rawLines,
	statusPill,
	summarizeSteps,
} from "@media/cloud-task-parse.mjs";
import { policyFor } from "../../here.js";
import { icon } from "./parts.js";

/** How far from the bottom still counts as "at the bottom". */
const STICK_PX = 24;
/** How often a running task's open log is looked at again. */
const POLL_MS = 3_000;
/** How often the run itself is asked for again. */
const TASK_MS = 5_000;
/** Chunks asked for at a time. */
const PAGE = 100;
/** Lines kept in the pod output view; older ones are dropped from the top. */
const MAX_RAW_LINES = 2_000;
/** Longest a result preview is shown. */
const MAX_RESULT_CHARS = 4_000;

const STREAM_LABELS = { activity: "Progress", pod: "Pod output" };
const STREAM_HINTS = {
	activity:
		"What the agent did: its words, each step it took, and what its commands printed.",
	pod: "What the pod itself wrote to its output, as kubectl logs shows it: the worker's and the daemon's messages.",
};

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function button(label, onClick, className = "ct-btn") {
	const node = el("button", className, label);
	node.type = "button";
	node.addEventListener("click", onClick);
	return node;
}

const shorten = (text, max = 60) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * Draws one cloud run into `root` and keeps it current until the returned
 * function is called.
 * @param {HTMLElement} root
 * @param {{
 *   id: string,
 *   title?: string,
 *   request: (kind: string, fields?: Record<string, unknown>) => Promise<any>,
 *   back: () => void,
 *   copy: (text: string, done: string) => void,
 *   toast: (text: string) => void,
 * }} options
 */
export function mountCloudRun(root, options) {
	const { id, request: ask } = options;
	/** undefined until the host has said; null when the task is not in the list. */
	let task;
	let unavailable = "";
	let models = [];
	let pendingModel = "";
	let wasLive = false;
	let needFinal = false;
	let confirmCancel = false;
	let current = "activity";
	let stopped = false;
	const timers = [];

	function makeView(stream) {
		const scroll = el("div", "ct-scroll");
		scroll.id = `panel-${stream}`;
		scroll.setAttribute("role", "tabpanel");
		scroll.setAttribute("aria-labelledby", `tab-${stream}`);
		scroll.tabIndex = 0;
		const dropNote = el("p", "ct-quiet");
		dropNote.hidden = true;
		const status = el("p", "ct-quiet", "Reading the log…");
		const feed = el("div", "ct-feed");
		feed.setAttribute("role", "log");
		feed.setAttribute("aria-label", STREAM_LABELS[stream]);
		const matches = el("div", "ct-matches");
		matches.hidden = true;
		scroll.append(dropNote, status, feed, matches);
		return {
			stream,
			scroll,
			feed,
			matches,
			status,
			dropNote,
			timeline: newTimeline(),
			nodes: new Map(),
			run: undefined,
			loaded: false,
			busy: false,
			error: "",
			next: 0,
			truncated: false,
			minSeq: Number.POSITIVE_INFINITY,
			lastAt: "",
			lines: 0,
			droppedLines: 0,
			lastLabel: "",
			stick: true,
			top: 0,
			unseen: 0,
		};
	}

	const views = { activity: makeView("activity"), pod: makeView("pod") };

	// ---------------------------------------------------------- the bar
	const app = el("div", "ct-app ct-layout");
	const head = el("header", "ct-head");
	const bar = el("div", "ct-bar");
	const tabs = el("div", "ct-tabs");
	tabs.setAttribute("role", "tablist");
	tabs.setAttribute("aria-label", "Which log");
	const tabButtons = {};
	for (const stream of ["activity", "pod"]) {
		const tab = el("button", "ct-tab", STREAM_LABELS[stream]);
		tab.type = "button";
		tab.id = `tab-${stream}`;
		tab.setAttribute("role", "tab");
		tab.setAttribute("aria-controls", `panel-${stream}`);
		tab.title = STREAM_HINTS[stream];
		tab.addEventListener("click", () => showView(stream));
		tab.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			const other = stream === "activity" ? "pod" : "activity";
			showView(other);
			tabButtons[other].focus();
		});
		tabButtons[stream] = tab;
		tabs.append(tab);
	}
	const search = el("form", "ct-search");
	const input = el("input", "ct-input");
	input.type = "search";
	input.maxLength = 200;
	input.setAttribute("aria-label", "Search this log");
	const submit = el("button", "ct-btn", "Search");
	submit.type = "submit";
	search.append(input, submit);
	bar.append(tabs, search);
	const latest = button(
		"Jump to latest",
		() => {
			const view = views[current];
			view.stick = true;
			view.unseen = 0;
			scrollToBottom(view);
			updatePill();
		},
		"ct-latest",
	);
	latest.hidden = true;
	// Back to the task it is a run of: the app has no editor tab to close.
	const back = el("button", "t-btn t-ghost lib-back ct-back");
	back.type = "button";
	back.dataset.key = "ct-back";
	back.append(icon("chevron-left", { size: "sm" }), el("span", "", "Back"));
	back.addEventListener("click", () => options.back());
	const main = el("div", "ct-main");
	main.append(back, head, bar, views.activity.scroll, views.pod.scroll, latest);
	const side = el("aside", "ct-side");
	side.setAttribute("aria-label", "About this run");
	app.append(main, side);
	root.replaceChildren(app);

	// -------------------------------------------------- host conversation
	/** Part of a log, or its error. */
	async function readLog(stream, fields) {
		try {
			return await ask("scheduled.cloudLog", { id, stream, ...fields });
		} catch (error) {
			return { error: String(error?.message ?? error) };
		}
	}

	async function act(kind, extra = {}) {
		try {
			const done = await ask("scheduled.cloudAct", {
				id,
				action: kind,
				...extra,
			});
			if (kind === "copyBranch" && done?.text)
				options.copy(done.text, "Branch name copied.");
			else if (done?.text) options.toast(done.text);
		} catch (error) {
			options.toast(String(error?.message ?? error));
		}
		void loadTask();
	}

	async function loadTask() {
		if (stopped) return;
		try {
			const answer = await ask("scheduled.cloudTask", { id });
			if (stopped) return;
			models = Array.isArray(answer?.models) ? answer.models : [];
			unavailable = answer?.unavailable ?? "";
			onTask(answer?.task ?? null);
		} catch (error) {
			if (stopped) return;
			unavailable = String(error?.message ?? error);
			onTask(null);
		}
	}

	// ------------------------------------------------------------ header
	function renderHead() {
		renderSide();
		head.replaceChildren();
		if (task === undefined) {
			head.append(el("p", "ct-quiet", "Loading…"));
			return;
		}
		const pill = statusPill(task);
		const eyebrow = el("div", "ct-eyebrow");
		eyebrow.append(el("span", "ct-slashes", "///"), "Cloud run");
		head.append(eyebrow);
		const titleRow = el("div", "ct-titlerow");
		const title = el(
			"h1",
			"ct-title",
			task ? task.title : options.title || "Cloud task",
		);
		if (task) title.title = task.title;
		const status = el("span", "ct-pill", pill.text);
		status.dataset.state = pill.state;
		titleRow.append(title, status);
		head.append(titleRow);
		if (!task) {
			head.append(
				el(
					"p",
					"ct-quiet",
					unavailable ||
						"This task is not in your list any more (it may be old, or you signed out). Its log is still shown if the server kept it.",
				),
			);
			return;
		}
		const meta = el("div", "ct-meta");
		const add = (text, className) => {
			if (text) meta.append(el("span", className ?? "ct-chip", text));
		};
		if (task.branch) {
			const branch = el("span", "ct-chip");
			branch.append("Branch ", el("code", "ct-code", task.branch));
			meta.append(branch);
		}
		add(
			task.model
				? `Model ${models.find((model) => model.id === task.model)?.label ?? task.model}`
				: "",
		);
		add(task.spend);
		add(elapsedLine(task), "ct-chip ct-elapsed");
		const quiet = quietMinutes({
			live: task.live,
			cancelling: task.cancelling,
			updatedAt: task.updatedAt,
			createdAt: task.createdAt,
			activity: [
				{ at: latestAt(views.activity.lastAt, task.activity?.at(-1)?.at) },
			],
		});
		const subLine = task.live ? subAgentLine(task.subAgents) : "";
		add(subLine, task.subAgents?.waiting > 0 ? "ct-chip ct-attn" : "ct-chip");
		if (quiet) add(quietLine(quiet), "ct-chip ct-attn");
		head.append(meta);
		if (quiet && task.subAgents?.waiting > 0)
			head.append(
				el("p", "ct-quiet ct-attn", quietExplanation(quiet, task.subAgents)),
			);
		if (task.error) head.append(el("p", "ct-error", task.error));
		if (task.approval && task.live) head.append(approvalBlock(task.approval));
		const actions = el("div", "ct-actions");
		if (confirmCancel && task.live && !task.cancelling) {
			actions.append(
				el(
					"span",
					"ct-confirm",
					"Cancel it? Its work so far stays on its branch.",
				),
				button(
					"Cancel task",
					() => {
						confirmCancel = false;
						void act("cancel");
						renderHead();
					},
					"ct-btn ct-primary",
				),
				button("Keep it running", () => {
					confirmCancel = false;
					renderHead();
				}),
			);
		} else {
			if (task.mergeRequestUrl)
				actions.append(
					button("Open merge request", () => act("openMergeRequest")),
				);
			if (task.branchUrl)
				actions.append(button("Open branch", () => act("openBranch")));
			if (task.results || !task.branch)
				actions.append(button("Open output", () => act("openResults")));
			if (task.live && !task.cancelling)
				actions.append(
					button("Cancel…", () => {
						confirmCancel = true;
						renderHead();
					}),
				);
		}
		head.append(actions);
	}

	/** The task's model; while it runs, a list to switch it to another. */
	function modelPicker() {
		const names = new Map(models.map((model) => [model.id, model.label]));
		const nameOf = (modelId) => names.get(modelId) ?? modelId;
		if (pendingModel === task.model) pendingModel = "";
		if (!task.live || task.cancelling || !models.length)
			return task.model ? nameOf(task.model) : "Chosen by the pod";
		const select = el("select", "ct-select");
		select.setAttribute("aria-label", "Model for this run");
		const ids = models.map((model) => model.id);
		// A model the list does not have (one typed with --model) still shows.
		if (task.model && !ids.includes(task.model)) ids.unshift(task.model);
		if (!task.model) {
			const none = el("option", "", "Chosen by the pod");
			none.value = "";
			select.append(none);
		}
		for (const modelId of ids) {
			const option = el("option", "", nameOf(modelId));
			option.value = modelId;
			select.append(option);
		}
		select.value = pendingModel || task.model || "";
		select.disabled = Boolean(pendingModel);
		select.addEventListener("change", () => {
			if (!select.value || select.value === task.model) return;
			pendingModel = select.value;
			void act("model", { modelId: select.value });
			renderSide();
		});
		if (!pendingModel) return select;
		const box = el("span", "ct-stack");
		box.append(select, el("span", "ct-quiet", "Switching…"));
		return box;
	}

	/** Beside the logs: the run's facts, its sub-agents and its tools. */
	function renderSide() {
		side.replaceChildren();
		if (!task) return;
		const card = (title) => {
			const box = el("section", "ct-card");
			box.append(el("h2", "ct-card-title", title));
			side.append(box);
			return box;
		};
		const facts = (box, rows) => {
			const list = el("dl", "ct-facts");
			for (const [label, value] of rows) {
				if (!value) continue;
				list.append(el("dt", "", label));
				const dd = el("dd", "");
				if (typeof value === "string") dd.textContent = value;
				else dd.append(value);
				list.append(dd);
			}
			box.append(list);
		};
		const pill = statusPill(task);
		const status = el("span", "ct-pill", pill.text);
		status.dataset.state = pill.state;
		const clock = (iso) => {
			const at = Date.parse(iso ?? "");
			return Number.isFinite(at)
				? new Date(at).toLocaleString([], {
						weekday: "short",
						hour: "2-digit",
						minute: "2-digit",
					})
				: "";
		};
		facts(card("Run"), [
			["Status", status],
			["Started", clock(task.createdAt)],
			["Last change", clock(task.updatedAt)],
			["Model", modelPicker()],
			["Where", "Cloud worker"],
			["Merges into", task.mergeTarget ?? ""],
			[
				"Output",
				task.results
					? `${task.results.files} ${task.results.files === 1 ? "file" : "files"}`
					: "",
			],
		]);
		const agents = card("Sub-agents");
		const counts = task.subAgents;
		if (!counts?.started)
			agents.append(el("p", "ct-quiet ct-flat", "None started."));
		else
			facts(agents, [
				["Started", String(counts.started)],
				["Running", String(counts.running)],
				["Waiting", counts.waiting ? String(counts.waiting) : ""],
			]);
		const tools = card("Tools");
		const row = el("div", "ct-actions ct-stack");
		if (task.terminal)
			row.append(button("Terminal on its pod", () => act("terminal")));
		if (task.branch)
			row.append(button("Copy branch name", () => act("copyBranch")));
		if (!row.childElementCount)
			tools.append(el("p", "ct-quiet ct-flat", "Nothing to open yet."));
		else tools.append(row);
	}

	function approvalBlock(approval) {
		const box = el("div", "ct-approval");
		box.append(el("strong", "", "Waiting for your approval"));
		box.append(el("code", "ct-code ct-approval-what", approval.summary));
		const row = el("div", "ct-actions");
		row.append(
			button("Approve", () => act("approve"), "ct-btn ct-primary"),
			// "Always" leaves a standing rule: from a browser tab on a computer it
			// is given at the computer (remote.ts).
			...(approval.always && policyFor() !== "computer"
				? [button(`Always: ${approval.always}`, () => act("always"))]
				: []),
			button("Deny", () => act("deny")),
		);
		box.append(row);
		return box;
	}

	function onTask(next) {
		const live = Boolean(next?.live);
		if (wasLive && !live) {
			// It ended: read what it wrote last, once.
			needFinal = true;
			void refreshView(views[current]);
		}
		wasLive = live;
		task = next;
		if (!live && !next?.cancelling) confirmCancel = false;
		renderHead();
		for (const view of Object.values(views)) updateStatus(view);
	}

	// --------------------------------------------------------- scrolling
	const atBottom = (scroll) =>
		scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < STICK_PX;

	function scrollToBottom(view) {
		requestAnimationFrame(() => {
			view.scroll.scrollTop = view.scroll.scrollHeight;
		});
	}

	for (const view of Object.values(views))
		view.scroll.addEventListener("scroll", () => {
			if (view.scroll.hidden) return;
			view.top = view.scroll.scrollTop;
			view.stick = atBottom(view.scroll);
			if (view.stick) view.unseen = 0;
			if (views[current] === view) updatePill();
		});

	function updatePill() {
		const view = views[current];
		latest.hidden = view.stick || view.unseen === 0;
		latest.textContent =
			view.unseen > 0
				? `Jump to latest (${view.unseen} new)`
				: "Jump to latest";
	}

	/** After rows were added: follow the bottom if the reader is there,
	 * otherwise stay where they are and say there is more. */
	function afterAdd(view, added) {
		if (view.stick) {
			view.unseen = 0;
			scrollToBottom(view);
		} else if (added > 0) view.unseen += added;
		if (views[current] === view) updatePill();
	}

	function showView(stream) {
		const before = views[current];
		before.top = before.scroll.scrollTop;
		current = stream;
		for (const [name, view] of Object.entries(views)) {
			view.scroll.hidden = name !== stream;
			tabButtons[name].setAttribute("aria-selected", String(name === stream));
			tabButtons[name].tabIndex = name === stream ? 0 : -1;
		}
		const view = views[stream];
		input.placeholder = `Search ${STREAM_LABELS[stream].toLowerCase()}`;
		requestAnimationFrame(() => {
			view.scroll.scrollTop = view.stick ? view.scroll.scrollHeight : view.top;
			updatePill();
		});
		void refreshView(view);
	}

	// ------------------------------------------------------- reading logs
	const droppedCount = (view) =>
		view.stream === "activity" ? view.timeline.dropped : view.droppedLines;

	function updateStatus(view) {
		if (view.error) {
			view.status.hidden = false;
			view.status.textContent = view.error;
			view.status.classList.add("ct-error");
			return;
		}
		view.status.classList.remove("ct-error");
		if (!view.loaded) {
			view.status.hidden = false;
			view.status.textContent = "Reading the log…";
			return;
		}
		const empty = view.feed.childElementCount === 0;
		view.status.hidden = !empty;
		if (empty)
			view.status.textContent = task?.live
				? "Nothing yet. New text shows up here every few seconds."
				: "Nothing was kept for this log. Logs exist only for tasks started on a worker that keeps them, the administrator can switch them off, and they expire after a few days.";
		view.dropNote.hidden = !(view.truncated || droppedCount(view) > 0);
		view.dropNote.textContent =
			"This log is long: the start is not shown, to keep the newest part.";
	}

	/** Reads what is new (or, the first time, the newest part) and adds it. */
	async function refreshView(view) {
		if (view.busy || stopped) return;
		view.busy = true;
		try {
			if (!view.loaded) {
				const page = await readLog(view.stream, { tail: true, limit: PAGE });
				if (stopped) return;
				if (page.error) view.error = page.error;
				else {
					view.error = "";
					view.truncated = Boolean(page.truncated);
					ingest(view, page.chunks ?? []);
					view.next = page.next;
					view.loaded = true;
				}
			} else {
				for (;;) {
					const page = await readLog(view.stream, {
						after: view.next,
						limit: PAGE,
					});
					if (stopped) return;
					if (page.error) {
						view.error = page.error;
						break;
					}
					view.error = "";
					ingest(view, page.chunks ?? []);
					view.next = page.next;
					if ((page.chunks ?? []).length < PAGE) break;
				}
			}
		} finally {
			view.busy = false;
			if (!stopped) updateStatus(view);
		}
	}

	function ingest(view, chunks) {
		let added = 0;
		for (const chunk of chunks) {
			view.minSeq = Math.min(view.minSeq, chunk.seq);
			view.lastAt = chunk.at;
			added +=
				view.stream === "activity"
					? applyOps(view, feedChunk(view.timeline, chunk))
					: appendRaw(view, chunk);
		}
		if (chunks.length > 0) afterAdd(view, added);
	}

	// --------------------------------------------------------- pod output
	function appendRaw(view, chunk) {
		let added = 0;
		for (const line of rawLines(chunk)) {
			const label = line.first ? clockSeconds(line.at) : "";
			const row = el("div", "ct-line");
			row.dataset.seq = String(line.seq);
			// A time is shown when it changes, so a run of lines in one second
			// carries it once.
			const shown = label && label !== view.lastLabel ? label : "";
			if (label) view.lastLabel = label;
			row.append(
				el("span", "ct-time", shown),
				el("span", "ct-ltext", line.text),
			);
			view.feed.append(row);
			added++;
			if (++view.lines > MAX_RAW_LINES) {
				view.feed.firstElementChild?.remove();
				view.lines--;
				view.droppedLines++;
			}
		}
		return added;
	}

	// ----------------------------------------------------------- timeline
	function applyOps(view, ops) {
		let added = 0;
		for (const op of ops) {
			if (op.op === "drop") {
				const node = view.nodes.get(op.id);
				node?.el.remove();
				view.nodes.delete(op.id);
			} else if (op.op === "add" && !view.nodes.has(op.row.id)) {
				addRow(view, op.row);
				added++;
			} else updateRow(view, op.row);
		}
		return added;
	}

	const timeCell = (row) => el("span", "ct-time", clockSeconds(row.at));

	function addRow(view, row) {
		let node;
		if (row.kind === "text") node = buildText(row);
		else if (row.kind === "thinking") node = buildThinking(row);
		else if (row.kind === "step") node = buildStep(row);
		else if (row.kind === "subagent") node = buildSubAgent(row);
		else node = buildNote(row);
		node.el.dataset.seq = String(row.seq);
		view.nodes.set(row.id, node);
		place(view, row, node);
		updateRow(view, row);
	}

	/** Where a row goes: the agent's words, its thinking and its sub-agents
	 * stand alone; steps (and the notes between them) fold into a group once
	 * there are two in a row. */
	function place(view, row, node) {
		if (
			row.kind === "text" ||
			row.kind === "thinking" ||
			row.kind === "subagent"
		) {
			view.run = undefined;
			view.feed.append(node.el);
			return;
		}
		if (row.kind === "step") {
			node.step = row;
			if (!view.run) {
				view.run = { nodes: [node.el], steps: [row], group: undefined };
				node.run = view.run;
				view.feed.append(node.el);
				return;
			}
			const run = view.run;
			run.steps.push(row);
			node.run = run;
			if (!run.group) {
				run.group = buildGroup();
				view.feed.insertBefore(run.group.el, run.nodes[0]);
				for (const earlier of run.nodes) run.group.body.append(earlier);
			}
			run.nodes.push(node.el);
			run.group.body.append(node.el);
			return;
		}
		if (view.run) {
			view.run.nodes.push(node.el);
			(view.run.group ? view.run.group.body : view.feed).append(node.el);
		} else view.feed.append(node.el);
	}

	function updateRow(view, row) {
		const node = view.nodes.get(row.id);
		if (!node) return;
		if (row.kind === "text") fillText(node, row);
		else if (row.kind === "thinking") fillThinking(node, row);
		else if (row.kind === "subagent") fillSubAgent(node, row);
		else if (row.kind === "step") {
			fillStep(node, row);
			if (node.run?.group) fillGroup(node.run);
		}
	}

	// ---------------------------------------------------------- sub-agents
	function buildSubAgent(row) {
		const details = el("details", "ct-row ct-subagent");
		const summary = el("summary", "ct-subsum");
		const glyph = el("span", "ct-subglyph");
		glyph.setAttribute("aria-hidden", "true");
		const body = el("span", "ct-subbody");
		const state = el("span", "ct-substate");
		body.append(
			el("strong", "ct-subtitle", row.title),
			state,
			el("span", "ct-subnow"),
		);
		summary.append(timeCell(row), glyph, body);
		const feed = el("div", "ct-subfeed");
		details.append(summary, feed);
		return {
			el: details,
			glyph,
			state,
			now: body.lastElementChild,
			feed,
			drawn: 0,
			items: [],
		};
	}

	function fillSubAgent(node, row) {
		node.el.dataset.state = row.state;
		node.glyph.textContent =
			row.state === "done" ? "✓" : row.state === "failed" ? "✕" : "●";
		node.state.textContent =
			row.state === "running"
				? " · running"
				: row.state === "done"
					? " · done"
					: " · failed";
		node.now.textContent =
			row.state === "running"
				? row.latest
					? ` — ${row.latest}`
					: " — working"
				: row.state === "done"
					? ""
					: row.error
						? ` — ${row.error}`
						: "";
		const children = row.children ?? [];
		// New entries are added at the end and finished steps updated in place,
		// so a thought the person has opened stays open.
		for (let i = node.drawn; i < children.length; i++) {
			const child = children[i];
			if (child.kind === "thinking") {
				const thought = el("details", "ct-row ct-thinking ct-subthought");
				const sum = el("summary", "ct-thinksum");
				const first = child.text.trim();
				sum.append(
					timeCell(child),
					el(
						"span",
						"ct-thinklabel",
						first
							? `Thought — ${first.length > 120 ? `${first.slice(0, 119)}…` : first}`
							: "Thought",
					),
				);
				thought.append(sum, el("div", "ct-thinkbody", child.text));
				node.feed.append(thought);
				node.items.push({ el: thought });
			} else {
				const line = el("div", "ct-row ct-substep");
				const glyph = el("span", "ct-subglyph");
				glyph.setAttribute("aria-hidden", "true");
				line.append(
					timeCell(child),
					glyph,
					el("span", "ct-substeptext", child.text),
				);
				node.feed.append(line);
				node.items.push({ el: line, glyph });
			}
		}
		node.drawn = children.length;
		children.forEach((child, i) => {
			const item = node.items[i];
			if (child.kind !== "step" || !item) return;
			item.el.dataset.state = child.state;
			item.glyph.textContent = child.state === "done" ? "✓" : "●";
		});
		node.el.classList.toggle("ct-subempty", children.length === 0);
	}

	// -------------------------------------------------------- agent's words
	function buildText() {
		const wrap = el("div", "ct-row ct-text");
		const prose = el("div", "ct-prose markdown");
		wrap.append(el("span", "ct-time", ""), prose);
		return { el: wrap, prose, time: wrap.firstElementChild, drawn: -1 };
	}

	function fillText(node, row) {
		if (node.drawn === row.lines.length) return;
		node.drawn = row.lines.length;
		node.time.textContent = clockSeconds(row.at);
		// Tables, lists, bold and code read as they do in the chat.
		node.prose.innerHTML = renderMarkdown(row.lines.join("\n"));
		for (const copy of node.prose.querySelectorAll(".code-copy")) copy.remove();
		for (const link of node.prose.querySelectorAll("a"))
			link.removeAttribute("href");
	}

	// -------------------------------------------------------------- thinking
	function buildThinking(row) {
		const details = el("details", "ct-row ct-thinking");
		const summary = el("summary", "ct-thinksum");
		summary.append(timeCell(row), el("span", "ct-thinklabel", "Thought"));
		const body = el("div", "ct-thinkbody");
		details.append(summary, body);
		return { el: details, body, label: summary.lastElementChild, drawn: -1 };
	}

	function fillThinking(node, row) {
		if (node.drawn === row.lines.length) return;
		node.drawn = row.lines.length;
		const first = row.lines.find((line) => line.trim()) ?? "";
		node.label.textContent = first
			? `Thought — ${first.length > 120 ? `${first.slice(0, 119)}…` : first}`
			: "Thought";
		node.body.textContent = row.lines.join("\n");
	}

	// ----------------------------------------------------------------- notes
	function buildNote(row) {
		const wrap = el("div", `ct-row ct-note ct-note-${row.kind}`);
		const label =
			row.kind === "approval"
				? "Approval"
				: row.kind === "error"
					? "Error"
					: "";
		wrap.append(timeCell(row));
		const body = el("span", "ct-notetext");
		if (label) body.append(el("strong", "ct-notelabel", `${label} `));
		body.append(row.text);
		wrap.append(body);
		return { el: wrap };
	}

	// ----------------------------------------------------------------- steps
	function buildStep(row) {
		const details = el("details", "ct-step");
		const summary = el("summary", "ct-stepsum");
		const glyph = el("span", "ct-glyph");
		glyph.setAttribute("aria-hidden", "true");
		const title = el("span", "ct-steptitle");
		if (row.command !== undefined)
			title.append(el("code", "ct-code", row.command));
		else {
			title.append(el("strong", "ct-tool", row.tool));
			if (row.target) title.append(" ", el("code", "ct-code", row.target));
			if (row.orphan) title.textContent = row.title;
		}
		title.title = row.title;
		const duration = el("span", "ct-dur");
		summary.append(timeCell(row), glyph, title, duration);
		const body = el("div", "ct-stepbody");
		const out = el("pre", "ct-out capped");
		out.hidden = true;
		const node = {
			el: details,
			duration,
			out,
			more: undefined,
			result: undefined,
			total: 0,
			dropped: 0,
		};
		const more = button(
			"",
			() => {
				const open = out.classList.toggle("expanded");
				out.classList.toggle("capped", !open);
				more.textContent = open
					? "Show fewer lines"
					: `Show all ${node.total} lines`;
			},
			"ct-more",
		);
		more.hidden = true;
		const result = el("div", "ct-result");
		result.hidden = true;
		node.more = more;
		node.result = result;
		body.append(out, more, result);
		details.append(summary, body);
		return node;
	}

	function fillStep(node, row) {
		node.el.dataset.state = row.state;
		const total = row.outputDropped + row.output.length;
		if (total !== node.total || row.outputDropped !== node.dropped) {
			const stuck =
				node.out.scrollHeight - node.out.scrollTop - node.out.clientHeight < 8;
			if (row.outputDropped !== node.dropped) {
				// The oldest lines went: draw this block again.
				node.out.textContent = `${row.output.join("\n")}\n`;
			} else {
				const fresh = row.output.slice(
					row.output.length - (total - node.total),
				);
				node.out.append(document.createTextNode(`${fresh.join("\n")}\n`));
			}
			node.total = total;
			node.dropped = row.outputDropped;
			node.out.hidden = total === 0;
			if (stuck) node.out.scrollTop = node.out.scrollHeight;
			node.more.hidden = total <= OUTPUT_SHOWN_LINES;
			if (!node.more.hidden)
				node.more.textContent = node.out.classList.contains("expanded")
					? "Show fewer lines"
					: `Show all ${total} lines`;
		}
		if (row.result !== undefined) {
			node.result.hidden = false;
			node.result.textContent =
				row.result.length > MAX_RESULT_CHARS
					? `${row.result.slice(0, MAX_RESULT_CHARS)}…`
					: row.result;
		}
		node.duration.textContent =
			row.durationMs !== undefined ? formatDuration(row.durationMs) : "";
		node.started = Date.parse(row.at);
		node.running = row.state === "running";
	}

	// ---------------------------------------------------------------- groups
	function buildGroup() {
		const details = el("details", "ct-group");
		const summary = el("summary", "ct-groupsum");
		const glyph = el("span", "ct-glyph");
		glyph.setAttribute("aria-hidden", "true");
		const text = el("span", "ct-grouptitle");
		const meta = el("span", "ct-groupmeta");
		summary.append(glyph, text, meta);
		const body = el("div", "ct-groupbody");
		details.append(summary, body);
		return { el: details, body, text, meta };
	}

	function fillGroup(run) {
		const group = run.group;
		if (!group) return;
		const summary = summarizeSteps(run.steps);
		group.text.textContent = summary.text;
		const running = [...run.steps]
			.reverse()
			.find((step) => step.state === "running");
		group.el.dataset.state = running
			? "running"
			: summary.failed
				? "failed"
				: "done";
		const parts = [];
		if (running)
			parts.push(`running ${shorten(running.command ?? running.title)}`);
		if (summary.durationMs) parts.push(formatDuration(summary.durationMs));
		group.meta.textContent = parts.join(" · ");
	}

	// ---------------------------------------------------------------- search
	search.addEventListener("submit", async (event) => {
		event.preventDefault();
		const view = views[current];
		const q = input.value.trim();
		if (!q) {
			closeMatches(view);
			return;
		}
		const reply = await readLog(view.stream, { q, limit: 100 });
		if (!stopped) showMatches(view, q, reply);
	});

	function closeMatches(view) {
		view.matches.hidden = true;
		view.matches.replaceChildren();
		view.feed.hidden = false;
	}

	function showMatches(view, q, reply) {
		view.matches.replaceChildren();
		view.feed.hidden = true;
		view.matches.hidden = false;
		const top = el("div", "ct-matchbar");
		const found = reply.matches ?? [];
		top.append(
			el(
				"span",
				"ct-quiet",
				reply.error
					? reply.error
					: found.length
						? `${found.length}${reply.truncated ? "+" : ""} lines match “${q}”`
						: `Nothing matches “${q}”.`,
			),
			button("Back to the log", () => closeMatches(view)),
		);
		view.matches.append(top);
		for (const match of found) {
			const row = button("", () => jumpTo(view, match.seq), "ct-match");
			row.append(
				el("span", "ct-time", clockSeconds(match.at)),
				el("span", "ct-ltext", match.line),
			);
			view.matches.append(row);
		}
	}

	/** Shows the line in the log, opening whatever it is folded inside. */
	function jumpTo(view, seq) {
		closeMatches(view);
		if (!(seq >= view.minSeq)) {
			view.status.hidden = false;
			view.status.textContent =
				"That line is older than what is loaded here (the start of this log is not shown).";
			return;
		}
		let target;
		for (const node of view.feed.querySelectorAll("[data-seq]")) {
			if (Number(node.dataset.seq) <= seq) target = node;
			else break;
		}
		target ??= view.feed.querySelector("[data-seq]");
		if (!target) return;
		for (
			let up = target.parentElement;
			up && up !== view.feed;
			up = up.parentElement
		)
			if (up.tagName === "DETAILS") up.open = true;
		view.stick = false;
		target.scrollIntoView({ block: "center" });
		target.classList.add("ct-flash");
		setTimeout(() => target.classList.remove("ct-flash"), 1_600);
		updatePill();
	}

	// ------------------------------------------------------------ live times
	// Running steps count up, and the header's elapsed time moves, between
	// reads; a running task's open log is looked at every few seconds, but
	// not while the window is hidden.
	timers.push(
		setInterval(() => {
			for (const view of Object.values(views))
				for (const node of view.nodes.values())
					if (node.running && Number.isFinite(node.started))
						node.duration.textContent = formatDuration(
							Math.max(0, Date.now() - node.started),
						);
		}, 1_000),
		setInterval(() => {
			if (task) renderHead();
		}, 15_000),
		setInterval(() => {
			if (document.hidden) return;
			if (task?.live || needFinal) {
				needFinal = false;
				void refreshView(views[current]);
			}
		}, POLL_MS),
		setInterval(() => {
			if (!document.hidden) void loadTask();
		}, TASK_MS),
	);

	renderHead();
	showView("activity");
	void loadTask();

	return () => {
		stopped = true;
		for (const timer of timers) clearInterval(timer);
	};
}
