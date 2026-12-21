// What HitchQuill Code opens as editor tabs from its Review panel, opened
// here over the window: "Review changes" (every changed file's diff on one
// page, media/changes.js), a merge request's whole pipeline
// (media/pipeline.js) and the Jira ticket editor (media/jira-edit.js).
import { ciGraphStages, ciJobIcon, ciJobLabel } from "@media/ci-graph.mjs";
import { diffBody } from "./changes.js";
import { count, el, icon, SCOPES } from "./ui.js";

/** @typedef {import("./pane.js").ReviewPane} Pane */

/** A sheet over the window: a bar with its title and Close, then its body.
 * Escape closes it. Returns the sheet and its body. */
function sheet(/** @type {Pane} */ pane, title, bodyId, onClose) {
	const scrim = el("div", "rv-sheet-scrim");
	const box = el("div", "rv-sheet");
	box.setAttribute("role", "dialog");
	box.setAttribute("aria-modal", "true");
	box.setAttribute("aria-label", title);
	const bar = el("div", "rv-sheet-bar");
	const heading = el("span", "rv-sheet-title", title);
	const close = el("button", "t-icon-btn rv-sheet-close");
	close.type = "button";
	close.title = "Close";
	close.setAttribute("aria-label", "Close");
	close.append(icon("close", { size: "sm" }));
	close.addEventListener("click", onClose);
	bar.append(heading, close);
	const body = el("main", "rv-sheet-body");
	body.id = bodyId;
	box.append(bar, body);
	scrim.append(box);
	scrim.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !event.defaultPrevented) {
			event.preventDefault();
			onClose();
		}
	});
	scrim.addEventListener("pointerdown", (event) => {
		if (event.target === scrim) onClose();
	});
	pane.shadow.append(scrim);
	queueMicrotask(() => close.focus());
	return { scrim, body, heading };
}

// ---------------------------------------------------------------------------
// Review changes.

const SPLIT_MIN_WIDTH = 900;
const STATUS = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed" };

function chTotals(added, deleted) {
	const span = el("span", "ch-totals");
	span.append(
		el("span", "ch-add", `+${count.format(added || 0)}`),
		" ",
		el("span", "ch-del", `−${count.format(deleted || 0)}`),
	);
	return span;
}

function chBar(file) {
	const wrap = el("span", "ch-bar");
	wrap.setAttribute("aria-hidden", "true");
	const total = (file.added || 0) + (file.deleted || 0);
	const added = total ? Math.round(((file.added || 0) / total) * 5) : 0;
	for (let index = 0; index < 5; index++)
		wrap.append(
			el("i", total === 0 ? "" : index < added ? "ch-bar-add" : "ch-bar-del"),
		);
	return wrap;
}

function chStatus(file) {
	const letter = file.status || "M";
	const mark = el("span", `ch-status ch-status-${letter}`, letter);
	mark.title = STATUS[letter] ?? "Modified";
	return mark;
}

const segments = (path) =>
	String(path)
		.split(/[\\/]+/)
		.filter(Boolean);

/** The changed files as a folder tree; a folder holding only one folder
 * joins it into one row, as GitLab's changes view does. */
export function buildTree(files) {
	const top = { name: "", path: "", dirs: new Map(), files: [] };
	for (const file of files) {
		const parts = segments(file.path);
		const name = parts.pop() ?? String(file.path);
		let node = top;
		for (const part of parts) {
			let next = node.dirs.get(part);
			if (!next) {
				next = {
					name: part,
					path: node.path ? `${node.path}/${part}` : part,
					dirs: new Map(),
					files: [],
				};
				node.dirs.set(part, next);
			}
			node = next;
		}
		node.files.push({ file, name });
	}
	const byName = (a, b) => a.name.localeCompare(b.name);
	const finish = (node) => {
		let { name, path, dirs, files: here } = node;
		while (dirs.size === 1 && here.length === 0) {
			const only = [...dirs.values()][0];
			name = `${name}/${only.name}`;
			path = only.path;
			dirs = only.dirs;
			here = only.files;
		}
		return {
			name,
			path,
			dirs: [...dirs.values()].map(finish).sort(byName),
			files: [...here].sort(byName),
		};
	};
	return {
		name: "",
		path: "",
		dirs: [...top.dirs.values()].map(finish).sort(byName),
		files: [...top.files].sort(byName),
	};
}

const anchor = (path) => `file-${path.replace(/[^a-zA-Z0-9]+/g, "-")}`;

/** "Review changes": every changed file's diff on one page, the file tree
 * beside it, unified or split, fold, mark viewed. Follows the chat while open. */
export function openChangesSheet(/** @type {Pane} */ pane, focusPath) {
	const memory = pane.changesMemory();
	let pendingFocus = focusPath;
	const { scrim, body, heading } = sheet(pane, "Changes", "changes", () => {
		pane.closeSheet();
	});
	body.classList.add("rv-sheet-changes");
	const layout = () => {
		if (memory.mode) return memory.mode;
		return body.clientWidth - 280 >= SPLIT_MIN_WIDTH ? "split" : "unified";
	};
	const button = (label, onClick, className = "ch-btn") => {
		const node = el("button", className, label);
		node.type = "button";
		node.addEventListener("click", onClick);
		return node;
	};
	const header = (data) => {
		const bar = el("header", "ch-top");
		const left = el("div", "ch-top-left");
		left.append(
			el("strong", "ch-title", data.title || "Changes"),
			el(
				"span",
				"ch-sub",
				`${count.format(data.files.length)} file${data.files.length === 1 ? "" : "s"}`,
			),
			chTotals(data.added, data.deleted),
		);
		if (data.branch) {
			const branch = el("code", "ch-branch", data.branch);
			branch.title = data.branch;
			left.append(branch);
		}
		const right = el("div", "ch-top-right");
		const scope = el("select", "ch-select");
		scope.id = "ch-scope";
		scope.setAttribute("aria-label", "Show changes from");
		for (const value of SCOPES) {
			const option = el("option", "", value[0].toUpperCase() + value.slice(1));
			option.value = value;
			option.selected = value === data.scope;
			scope.append(option);
		}
		scope.addEventListener("change", () =>
			pane.act({ type: "scope", scope: scope.value }),
		);
		const seg = el("div", "ch-seg");
		seg.setAttribute("role", "group");
		seg.setAttribute("aria-label", "Diff layout");
		for (const [value, label] of [
			["unified", "Unified"],
			["split", "Split"],
		]) {
			const choice = el("button", "ch-seg-button", label);
			choice.type = "button";
			choice.setAttribute("aria-pressed", String(layout() === value));
			choice.addEventListener("click", () => {
				memory.mode = value;
				draw();
			});
			seg.append(choice);
		}
		const allFolded = data.files.every((file) => memory.folded.has(file.path));
		right.append(
			scope,
			seg,
			button(allFolded ? "Expand all" : "Collapse all", () => {
				if (allFolded) memory.folded.clear();
				else for (const file of data.files) memory.folded.add(file.path);
				draw();
			}),
		);
		bar.append(left, right);
		return bar;
	};
	const fillTree = (list, node, depth) => {
		for (const dir of node.dirs) {
			const open = !memory.closedDirs.has(dir.path);
			const item = el("li", "ch-dir-item");
			item.setAttribute("role", "none");
			const row = el("button", "ch-dir-link");
			row.type = "button";
			row.title = dir.path;
			row.setAttribute("role", "treeitem");
			row.setAttribute("aria-expanded", String(open));
			row.style.setProperty("--depth", String(depth));
			row.append(
				el("span", "ch-dir-caret", open ? "▾" : "▸"),
				el("bdi", "ch-dir-name", dir.name),
			);
			row.addEventListener("click", () => {
				if (memory.closedDirs.has(dir.path)) memory.closedDirs.delete(dir.path);
				else memory.closedDirs.add(dir.path);
				draw();
			});
			item.append(row);
			if (open) {
				const inner = el("ul", "ch-files");
				inner.setAttribute("role", "group");
				fillTree(inner, dir, depth + 1);
				item.append(inner);
			}
			list.append(item);
		}
		for (const { file, name } of node.files) {
			const item = el("li", "ch-file-item");
			item.setAttribute("role", "none");
			const link = el("button", "ch-file-link");
			link.type = "button";
			link.title = file.path;
			link.dataset.path = file.path;
			link.setAttribute("role", "treeitem");
			link.style.setProperty("--depth", String(depth));
			const text = el("span", "ch-file-text");
			text.append(el("span", "ch-file-name", name));
			link.append(chStatus(file), text, chTotals(file.added, file.deleted));
			if (memory.viewed.has(file.path)) link.classList.add("ch-is-viewed");
			link.addEventListener("click", () => focusFile(file.path));
			item.append(link);
			list.append(item);
		}
	};
	const fileCard = (file) => {
		const isFolded =
			memory.folded.has(file.path) || memory.viewed.has(file.path);
		const card = el("section", `ch-card${isFolded ? " ch-folded" : ""}`);
		card.id = anchor(file.path);
		const head = el("div", "ch-card-head");
		const toggle = el("button", "ch-toggle");
		toggle.type = "button";
		toggle.setAttribute("aria-expanded", String(!isFolded));
		toggle.setAttribute(
			"aria-label",
			`${isFolded ? "Show" : "Hide"} the changes in ${file.path}`,
		);
		toggle.append(el("span", "ch-caret", isFolded ? "▸" : "▾"));
		toggle.addEventListener("click", () => {
			if (memory.folded.has(file.path) || memory.viewed.has(file.path)) {
				memory.folded.delete(file.path);
				memory.viewed.delete(file.path);
			} else memory.folded.add(file.path);
			draw();
		});
		const text = String(file.path);
		const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
		const dir = at < 0 ? "" : text.slice(0, at + 1);
		const name = at < 0 ? text : text.slice(at + 1);
		const who = el("span", "ch-card-who");
		who.append(chStatus(file), el("strong", "ch-card-name", name));
		if (dir) who.append(el("bdi", "ch-card-dir", dir));
		who.title = file.path;
		const actions = el("span", "ch-card-actions");
		actions.append(
			chTotals(file.added, file.deleted),
			chBar(file),
			button(
				"Open file",
				() => pane.act({ type: "openFile", path: file.path }),
				"ch-link",
			),
			button(
				"Show in folder",
				() => pane.act({ type: "revealFile", path: file.path }),
				"ch-link",
			),
			button("Copy path", () => pane.copy(file.path), "ch-link"),
		);
		const check = el("label", "ch-viewed");
		const box = document.createElement("input");
		box.type = "checkbox";
		box.checked = memory.viewed.has(file.path);
		box.addEventListener("change", () => {
			if (box.checked) memory.viewed.add(file.path);
			else memory.viewed.delete(file.path);
			draw();
		});
		check.append(box, " Viewed");
		head.append(toggle, who, actions, check);
		card.append(head);
		if (!isFolded) {
			if (!file.unified) pane.loadDiff(file.path);
			card.append(diffBody(pane, file, layout()));
		}
		return card;
	};
	const focusFile = (path) => {
		let changed = false;
		if (memory.folded.has(path) || memory.viewed.has(path)) {
			memory.folded.delete(path);
			memory.viewed.delete(path);
			changed = true;
		}
		const where = segments(path).join("/");
		for (const dir of [...memory.closedDirs])
			if (where.startsWith(`${dir}/`)) {
				memory.closedDirs.delete(dir);
				changed = true;
			}
		if (changed) draw();
		pane.shadow
			.getElementById(anchor(path))
			?.scrollIntoView({ behavior: "smooth", block: "start" });
		for (const link of body.querySelectorAll(".ch-file-link"))
			link.classList.toggle(
				"ch-current",
				/** @type {HTMLElement} */ (link).dataset.path === path,
			);
	};
	const draw = () => {
		const snapshot = pane.snapshot;
		if (!snapshot) return;
		const data = {
			title: snapshot.title,
			scope: snapshot.changes.scope,
			added: snapshot.changes.added,
			deleted: snapshot.changes.deleted,
			files: snapshot.changes.files ?? [],
			branch: snapshot.branch,
		};
		heading.textContent = `Changes · ${data.title.length > 28 ? `${data.title.slice(0, 27)}…` : data.title}`;
		const scroll = body.scrollTop;
		if (!data.files.length) {
			body.replaceChildren(
				header(data),
				el("p", "ch-empty", `No changes · ${data.scope}`),
			);
			return;
		}
		const main = el("div", "ch-body");
		const stack = el("div", "ch-stack");
		for (const file of data.files) stack.append(fileCard(file));
		const nav = el("nav", "ch-side");
		nav.setAttribute("aria-label", "Changed files");
		const done = data.files.filter((file) =>
			memory.viewed.has(file.path),
		).length;
		nav.append(
			el(
				"p",
				"ch-progress",
				`${count.format(done)} of ${count.format(data.files.length)} viewed`,
			),
		);
		const list = el("ul", "ch-files");
		list.setAttribute("role", "tree");
		fillTree(list, buildTree(data.files), 0);
		nav.append(list);
		main.append(nav, stack);
		body.replaceChildren(header(data), main);
		body.scrollTop = scroll;
		if (pendingFocus) {
			const path = pendingFocus;
			pendingFocus = undefined;
			requestAnimationFrame(() => focusFile(path));
		}
	};
	draw();
	return { scrim, draw };
}

// ---------------------------------------------------------------------------
// The full pipeline.

const PIPELINE_TEXT = {
	passed: "Passed",
	running: "Running",
	failed: "Failed",
	warnings: "Passed with warnings",
	manual: "Waiting for a manual job",
	none: "No status",
};
const PIPELINE_JOB = {
	passed: "passed",
	running: "running",
	failed: "failed",
	warnings: "warning",
	manual: "manual",
	none: "created",
};

/** A merge request's pipeline as GitLab draws it, with its child and
 * downstream pipelines, Retry and Play; read again every two seconds. */
export function openPipelineSheet(/** @type {Pane} */ pane, url) {
	let timer = 0;
	const { scrim, body, heading } = sheet(pane, "Pipeline", "pipeline", () => {
		clearInterval(timer);
		pane.closeSheet();
	});
	body.classList.add("rv-sheet-pipeline");
	let last = "";
	const draw = (state) => {
		const text = JSON.stringify(state ?? null);
		if (text === last) return;
		last = text;
		if (!state?.ci) {
			body.replaceChildren(
				el(
					"p",
					"pv-empty",
					state
						? "This pipeline has not been read yet."
						: "This pipeline is no longer available.",
				),
			);
			return;
		}
		const { ci, label, title, host, project } = state;
		heading.textContent = `Pipeline · ${label}`;
		const scrollX = body.querySelector(".pv-scroll")?.scrollLeft ?? 0;
		const scrollY = body.scrollTop;
		const status = PIPELINE_JOB[ci.status] ?? "created";
		const head = el("header", "pv-head");
		const badge = el("span", "pv-badge");
		badge.dataset.status = status;
		badge.append(
			icon(ciJobIcon(status), { size: "sm", label: ciJobLabel(status) }),
			el("span", "", PIPELINE_TEXT[ci.status] ?? ci.status),
		);
		const h1 = el(
			"h1",
			"",
			ci.pipelineId ? `Pipeline #${ci.pipelineId}` : "Pipeline",
		);
		const sub = el("div", "pv-sub");
		sub.append(el("span", "", label));
		if (title) sub.append(" · ", title);
		if (typeof ci.total === "number" && ci.total > 0)
			sub.append(
				" · ",
				ci.status === "running"
					? `${ci.unfinished} of ${ci.total} jobs left`
					: `${ci.total} jobs`,
			);
		head.append(h1, badge);
		if (typeof ci.approved === "boolean") {
			const approval = el("span", "pv-badge pv-approval");
			approval.dataset.status = ci.approved ? "passed" : "warning";
			approval.append(
				icon(ci.approved ? "ci-passed" : "clock", { size: "sm" }),
				el("span", "", ci.approved ? "Approved" : "Not approved"),
			);
			head.append(approval);
		}
		head.append(sub);
		const stages = ciGraphStages(ci);
		const graph = el("div", "pv-scroll");
		if (stages) graph.append(pane.ciGraph(stages, { host, project }));
		else
			graph.append(
				el("p", "pv-empty", "No jobs have been read for this pipeline yet."),
			);
		const foot = el("footer", "pv-foot");
		const link = ci.pipelineUrl ?? state.url;
		if (typeof link === "string" && /^https?:\/\//.test(link)) {
			const open = el("a", "pv-open", "Open pipeline in GitLab");
			open.href = link;
			foot.append(open);
		}
		body.replaceChildren(
			head,
			graph,
			...(foot.childNodes.length ? [foot] : []),
		);
		graph.scrollLeft = scrollX;
		body.scrollTop = scrollY;
	};
	const read = async () => {
		try {
			draw(await pane.request("review.pipeline", { url }));
		} catch (error) {
			body.replaceChildren(
				el("p", "pv-empty", `Couldn't read the pipeline: ${pane.why(error)}`),
			);
		}
	};
	body.replaceChildren(el("p", "pv-empty", "Reading the pipeline…"));
	void read();
	timer = window.setInterval(() => {
		if (!scrim.isConnected) clearInterval(timer);
		else void read();
	}, 2_000);
	return { scrim, draw: () => void read() };
}

// ---------------------------------------------------------------------------
// The Jira ticket editor.

/** Edits a ticket's title, status, priority, assignee, story points, sprint,
 * parent and description, and saves them through the connected Atlassian
 * server. */
export function openJiraSheet(/** @type {Pane} */ pane, key, url) {
	const { scrim, body, heading } = sheet(pane, `Jira · ${key}`, "jira", () =>
		pane.closeSheet(),
	);
	body.classList.add("rv-sheet-jira");
	/** @type {any} */
	let ticket;
	/** @type {any[] | undefined} */
	let sprints;
	let sprintsError = "";
	let pending = { assignee: undefined, parent: undefined };
	let status = { text: "", error: false };
	let saving = false;
	const fields = (extra = {}) => ({
		key,
		...(url ? { url } : {}),
		...extra,
	});
	const get = (id) =>
		/** @type {HTMLInputElement | null} */ (pane.shadow.getElementById(id));

	const field = (label, control, hint) => {
		const wrap = el("div", "je-field");
		const caption = el("label", "je-label", label);
		if (control.id) caption.htmlFor = control.id;
		wrap.append(caption, control);
		if (hint) wrap.append(el("p", "je-hint", hint));
		return wrap;
	};
	const option = (value, label, selected) => {
		const node = document.createElement("option");
		node.value = value;
		node.textContent = label;
		node.selected = Boolean(selected);
		return node;
	};

	/** A text box that suggests as you type. */
	const combobox = ({ id, label, value, placeholder, kind, lead, onPick }) => {
		const wrap = el("div", "je-combo");
		const input = el("input", "je-input");
		input.id = id;
		input.type = "text";
		input.value = value;
		input.placeholder = placeholder;
		input.autocomplete = "off";
		input.spellcheck = false;
		input.setAttribute("role", "combobox");
		input.setAttribute("aria-autocomplete", "list");
		input.setAttribute("aria-expanded", "false");
		input.setAttribute("aria-label", label);
		const list = el("ul", "je-options");
		list.id = `${id}-list`;
		list.setAttribute("role", "listbox");
		list.hidden = true;
		input.setAttribute("aria-controls", list.id);
		wrap.append(input, list);
		let shown = value;
		let items = [];
		let active = -1;
		let timer = 0;
		let ask = 0;
		const close = () => {
			list.hidden = true;
			input.setAttribute("aria-expanded", "false");
			input.removeAttribute("aria-activedescendant");
			active = -1;
		};
		const mark = (index) => {
			active = index;
			for (const [at, child] of [...list.children].entries())
				child.setAttribute("aria-selected", String(at === index));
			if (index >= 0) {
				const child = list.children[index];
				input.setAttribute("aria-activedescendant", child.id);
				child.scrollIntoView({ block: "nearest" });
			} else input.removeAttribute("aria-activedescendant");
		};
		const pick = (item) => {
			shown = item.none ? "" : item.label;
			input.value = shown;
			close();
			onPick(item.none ? null : item);
		};
		const draw = (note) => {
			list.replaceChildren();
			items.forEach((item, at) => {
				const row = el("li", "je-option");
				row.id = `${id}-opt-${at}`;
				row.setAttribute("role", "option");
				row.setAttribute("aria-selected", "false");
				row.append(el("span", "je-option-label", item.label));
				if (item.sub) row.append(el("span", "je-option-sub", item.sub));
				row.addEventListener("pointerdown", (event) => {
					event.preventDefault();
					pick(item);
				});
				list.append(row);
			});
			if (note) list.append(el("li", "je-option-note", note));
			list.hidden = !items.length && !note;
			input.setAttribute("aria-expanded", String(!list.hidden));
			active = -1;
		};
		const run = async (query) => {
			const mine = ++ask;
			let answer;
			try {
				answer = await pane.request(
					"review.jiraSearch",
					fields({
						list: kind,
						q: query,
						...(ticket?.projectKey ? { projectKey: ticket.projectKey } : {}),
					}),
				);
			} catch (error) {
				answer = { items: [], error: pane.why(error) };
			}
			if (mine !== ask) return;
			items = [...lead(query), ...(answer.items ?? [])];
			draw(
				answer.error
					? `Couldn't search: ${answer.error}`
					: !items.length
						? "No matches"
						: "",
			);
		};
		input.addEventListener("input", () => {
			clearTimeout(timer);
			timer = window.setTimeout(() => void run(input.value.trim()), 220);
		});
		input.addEventListener("focus", () => {
			input.select();
			void run("");
		});
		input.addEventListener("blur", () => {
			clearTimeout(timer);
			ask += 1;
			close();
			input.value = shown;
		});
		input.addEventListener("keydown", (event) => {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				if (list.hidden) return void run(input.value.trim());
				const total = list.querySelectorAll("[role=option]").length;
				if (!total) return;
				mark(
					event.key === "ArrowDown"
						? (active + 1) % total
						: (active - 1 + total) % total,
				);
			} else if (event.key === "Enter" && !list.hidden && active >= 0) {
				event.preventDefault();
				pick(items[active]);
			} else if (event.key === "Escape" && !list.hidden) {
				event.preventDefault();
				event.stopPropagation();
				close();
			}
		});
		return wrap;
	};

	const pointsValue = (raw) => {
		const text = String(raw).trim();
		if (!text) return null;
		const number = Number(text);
		return Number.isFinite(number) ? number : Number.NaN;
	};
	const changes = () => {
		const out = {};
		const title = get("je-title")?.value.trim();
		if (title !== undefined && title !== ticket.title) out.title = title;
		const description = /** @type {HTMLTextAreaElement | null} */ (
			get("je-description")
		)?.value;
		if (description !== undefined && description !== ticket.description)
			out.description = description;
		const move = get("je-status")?.value;
		if (move) out.transitionId = move;
		const priority = get("je-priority")?.value;
		if (priority && priority !== ticket.priority?.id) out.priorityId = priority;
		const points = pointsValue(get("je-points")?.value ?? "");
		if (points !== ticket.storyPoints) out.storyPoints = points;
		const sprint = get("je-sprint")?.value;
		if (sprint === "backlog") out.sprint = "backlog";
		else if (sprint) out.sprint = Number(sprint);
		if (pending.assignee !== undefined) {
			const next = pending.assignee?.id ?? null;
			if (next !== (ticket.assignee?.accountId ?? null)) out.assignee = next;
		}
		if (pending.parent !== undefined) {
			const next = pending.parent?.id ?? null;
			if (next !== (ticket.parent?.key ?? null)) out.parentKey = next;
		}
		return out;
	};
	const problemWith = (out) => {
		if (Number.isNaN(out.storyPoints)) return "Story points must be a number.";
		if (out.title !== undefined && !out.title)
			return "The title can't be empty.";
		return "";
	};
	const refreshActions = () => {
		const save = get("je-save");
		const discard = get("je-discard");
		if (!save || !discard) return;
		const out = changes();
		const total = Object.keys(out).length;
		save.disabled = saving || !total;
		discard.disabled = saving || !total;
		save.textContent = saving
			? "Saving…"
			: total
				? `Save ${total} change${total === 1 ? "" : "s"}`
				: "Save changes";
	};
	const setStatus = (text, error = false) => {
		status = { text, error };
		const line = get("je-status-line");
		if (line) {
			line.textContent = text;
			line.dataset.error = error ? "1" : "";
		}
	};
	const save = async () => {
		const out = changes();
		if (!Object.keys(out).length || saving) return;
		const bad = problemWith(out);
		if (bad) return setStatus(bad, true);
		saving = true;
		setStatus("Saving to Jira…");
		refreshActions();
		let answer;
		try {
			answer = await pane.request("review.jiraSave", fields({ changes: out }));
		} catch (error) {
			saving = false;
			setStatus(pane.why(error), true);
			refreshActions();
			return;
		}
		saving = false;
		if (answer.ticket) {
			ticket = answer.ticket;
			render();
		}
		const did = (answer.did ?? []).join(", ");
		if (answer.error)
			setStatus(
				did
					? `Saved ${did}, then it stopped: ${answer.error}`
					: `Couldn't save: ${answer.error}`,
				true,
			);
		else setStatus(did ? `Saved ${did}.` : "Nothing changed.");
		refreshActions();
		if (did) pane.refresh();
	};
	const fillSprints = (select) => {
		select.replaceChildren();
		const current = ticket.sprint;
		select.append(
			option(
				"",
				current ? `${current.name} (current)` : "No sprint (current)",
				true,
			),
		);
		if (sprints === undefined) {
			const wait = option("", "Loading sprints…");
			wait.disabled = true;
			select.append(wait);
			return;
		}
		if (current)
			select.append(option("backlog", "Remove from sprint (backlog)"));
		for (const sprint of sprints)
			if (sprint.id !== current?.id)
				select.append(
					option(
						String(sprint.id),
						sprint.state === "future"
							? `${sprint.name} (upcoming)`
							: sprint.name,
					),
				);
	};
	const render = () => {
		body.replaceChildren();
		if (!ticket) return;
		pending = { assignee: undefined, parent: undefined };
		const top = el("header", "je-top");
		const headingRow = el("div", "je-heading");
		const keyLink = el("button", "je-key", ticket.key);
		keyLink.type = "button";
		keyLink.title = "Open in Jira";
		keyLink.addEventListener("click", () => {
			const link = ticket.url ?? url;
			if (link) pane.openLink(link);
		});
		headingRow.append(
			keyLink,
			el("span", "je-project", ticket.projectKey ?? ""),
		);
		const actions = el("div", "je-actions");
		const discard = el("button", "t-btn t-ghost", "Discard");
		discard.id = "je-discard";
		discard.type = "button";
		discard.addEventListener("click", () => {
			render();
			setStatus("");
		});
		const saveButton = el("button", "t-btn t-primary", "Save changes");
		saveButton.id = "je-save";
		saveButton.type = "button";
		saveButton.addEventListener("click", () => void save());
		actions.append(discard, saveButton);
		top.append(headingRow, actions);

		const title = el("input", "je-input je-title");
		title.id = "je-title";
		title.type = "text";
		title.value = ticket.title;
		title.maxLength = 255;

		const statusSelect = el("select", "je-input");
		statusSelect.id = "je-status";
		statusSelect.append(option("", `${ticket.status.name} (current)`, true));
		for (const move of ticket.transitions)
			if (move.to !== ticket.status.name)
				statusSelect.append(option(move.id, move.to));

		const prioritySelect = el("select", "je-input");
		prioritySelect.id = "je-priority";
		if (
			ticket.priority &&
			!ticket.priorities.some((p) => p.id === ticket.priority.id)
		)
			prioritySelect.append(
				option(ticket.priority.id, ticket.priority.name, true),
			);
		for (const choice of ticket.priorities)
			prioritySelect.append(
				option(choice.id, choice.name, choice.id === ticket.priority?.id),
			);
		if (!ticket.priorities.length && !ticket.priority)
			prioritySelect.append(option("", "Not available"));

		const assignee = combobox({
			id: "je-assignee",
			label: "Assignee",
			value: ticket.assignee?.name ?? "",
			placeholder: "Unassigned. Type a name to search",
			kind: "assignee",
			lead: (query) =>
				query ? [] : [{ id: "", label: "Unassigned", none: true }],
			onPick: (item) => {
				pending.assignee = item ? { id: item.id, name: item.label } : null;
				refreshActions();
			},
		});

		const points = el("input", "je-input");
		points.id = "je-points";
		points.type = "number";
		points.min = "0";
		points.step = "0.5";
		points.value =
			ticket.storyPoints === null ? "" : String(ticket.storyPoints);
		points.placeholder = "None";

		const sprintSelect = el("select", "je-input");
		sprintSelect.id = "je-sprint";
		fillSprints(sprintSelect);

		const parent = combobox({
			id: "je-parent",
			label: "Parent",
			value: ticket.parent
				? `${ticket.parent.key}${ticket.parent.title ? ` · ${ticket.parent.title}` : ""}`
				: "",
			placeholder: "No parent. Type a ticket number or title",
			kind: "parent",
			lead: (query) =>
				query ? [] : [{ id: "", label: "No parent", none: true }],
			onPick: (item) => {
				pending.parent = item ? { id: item.id, name: item.label } : null;
				refreshActions();
			},
		});

		const description = el("textarea", "je-input je-description");
		description.id = "je-description";
		description.value = ticket.description;
		description.rows = 16;
		description.spellcheck = true;

		const grid = el("div", "je-grid");
		grid.append(
			field("Status", statusSelect),
			field("Priority", prioritySelect),
			field("Assignee", assignee),
			field("Story points", points),
			field(
				"Sprint",
				sprintSelect,
				sprintsError ? `Couldn't read sprints: ${sprintsError}` : "",
			),
			field(
				"Parent",
				parent,
				"Suggests the project's open epics. A ticket number finds that ticket.",
			),
		);
		const line = el("p", "je-status-line");
		line.id = "je-status-line";
		line.textContent = status.text;
		line.dataset.error = status.error ? "1" : "";
		const inner = el("div", "je-body");
		inner.append(
			field("Title", title),
			grid,
			field("Description", description, "Markdown."),
			line,
		);
		body.append(top, inner);
		for (const control of [
			title,
			statusSelect,
			prioritySelect,
			points,
			sprintSelect,
			description,
		])
			control.addEventListener("input", refreshActions);
		refreshActions();
	};
	const loadSprints = async () => {
		const answer = await pane
			.request(
				"review.jiraSprints",
				fields({
					...(ticket?.projectKey ? { projectKey: ticket.projectKey } : {}),
				}),
			)
			.catch((error) => ({ sprints: [], error: pane.why(error) }));
		sprints = answer.sprints ?? [];
		sprintsError = answer.error ?? "";
		const select = get("je-sprint");
		if (select && ticket) {
			fillSprints(select);
			const hint = select.parentElement?.querySelector(".je-hint");
			if (sprintsError && !hint)
				select.parentElement?.append(
					el("p", "je-hint", `Couldn't read sprints: ${sprintsError}`),
				);
		}
	};
	const load = async () => {
		if (!ticket) body.replaceChildren(el("p", "je-note", `Reading ${key}…`));
		try {
			ticket = await pane.request("review.jiraLoad", fields());
			heading.textContent = `Jira · ${key}`;
			sprints = undefined;
			sprintsError = "";
			render();
			void loadSprints();
		} catch (error) {
			body.replaceChildren(
				el("p", "je-note", `Couldn't open this ticket. ${pane.why(error)}`),
			);
			const retry = el("button", "t-btn", "Try again");
			retry.type = "button";
			retry.addEventListener("click", () => void load());
			body.append(retry);
		}
	};
	scrim.addEventListener("keydown", (event) => {
		if ((event.metaKey || event.ctrlKey) && event.key === "s") {
			event.preventDefault();
			void save();
		}
	});
	void load();
	return { scrim, draw: () => {} };
}
