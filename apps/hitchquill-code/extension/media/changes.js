// The Changes tab: every changed file's diff on one page, with a file list
// beside it. Marked-viewed files fold; unified or split; open a file or its
// diff in the editor. Data and actions come from the chat through the host.

import { renderDiff } from "./diff-render.mjs";
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const root = document.getElementById("changes");
const SCOPES = ["last turn", "this chat", "working tree"];
const SPLIT_MIN_WIDTH = 900;
const count = new Intl.NumberFormat(undefined);

const saved = vscode.getState() ?? {};
let mode = saved.mode === "split" || saved.mode === "unified" ? saved.mode : "";
const viewed = new Set(Array.isArray(saved.viewed) ? saved.viewed : []);
const folded = new Set(Array.isArray(saved.folded) ? saved.folded : []);
// Folders closed in the file list (by path); everything starts open.
const closedDirs = new Set(
	Array.isArray(saved.closedDirs) ? saved.closedDirs : [],
);
let data;
let pendingFocus;

function persist() {
	vscode.setState({
		mode,
		viewed: [...viewed],
		folded: [...folded],
		closedDirs: [...closedDirs],
	});
}

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

const send = (message) => vscode.postMessage(message);

function totals(added, deleted) {
	const span = el("span", "ch-totals");
	span.append(
		el("span", "ch-add", `+${count.format(added || 0)}`),
		" ",
		el("span", "ch-del", `−${count.format(deleted || 0)}`),
	);
	return span;
}

function bar(file) {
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

const STATUS = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed" };

function status(file) {
	const letter = file.status || "M";
	const mark = el("span", `ch-status ch-status-${letter}`, letter);
	mark.title = STATUS[letter] ?? "Modified";
	return mark;
}

function split(path) {
	const text = String(path);
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return at < 0
		? { dir: "", name: text }
		: { dir: text.slice(0, at + 1), name: text.slice(at + 1) };
}

/** A path as folder names, whichever slash it uses. */
function segments(path) {
	return String(path)
		.split(/[\\/]+/)
		.filter(Boolean);
}

/** The changed files as a folder tree: folders first, then files, each by
 * name. A folder holding nothing but one folder joins it into a single row
 * ("apps/hitchquill-code/extension"), as GitLab's changes view does. */
function buildTree(files) {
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

function anchor(path) {
	return `file-${path.replace(/[^a-zA-Z0-9]+/g, "-")}`;
}

/** The layout in force: the person's choice, else split where there is room. */
function layout() {
	if (mode) return mode;
	return root.clientWidth - 280 >= SPLIT_MIN_WIDTH ? "split" : "unified";
}

function button(label, onClick, className = "ch-btn") {
	const node = el("button", className, label);
	node.type = "button";
	node.addEventListener("click", onClick);
	return node;
}

function header() {
	const bar = el("header", "ch-top");
	const left = el("div", "ch-top-left");
	left.append(
		el("strong", "ch-title", data.title || "Changes"),
		el(
			"span",
			"ch-sub",
			`${count.format(data.files.length)} file${data.files.length === 1 ? "" : "s"}`,
		),
		totals(data.added, data.deleted),
	);
	if (data.branch) {
		const branch = el("code", "ch-branch", data.branch);
		branch.title = data.branch;
		left.append(branch);
	}
	const right = el("div", "ch-top-right");
	const scope = el("select", "ch-select");
	scope.setAttribute("aria-label", "Show changes from");
	for (const value of SCOPES) {
		const option = el("option", "", value[0].toUpperCase() + value.slice(1));
		option.value = value;
		option.selected = value === data.scope;
		scope.append(option);
	}
	scope.addEventListener("change", () =>
		send({ type: "scope", scope: scope.value }),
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
			mode = value;
			persist();
			render();
		});
		seg.append(choice);
	}
	const allFolded = data.files.every((file) => folded.has(file.path));
	right.append(
		scope,
		seg,
		button(allFolded ? "Expand all" : "Collapse all", () => {
			if (allFolded) folded.clear();
			else for (const file of data.files) folded.add(file.path);
			persist();
			render();
		}),
	);
	bar.append(left, right);
	return bar;
}

function sidebar() {
	const nav = el("nav", "ch-side");
	nav.setAttribute("aria-label", "Changed files");
	const done = data.files.filter((file) => viewed.has(file.path)).length;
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
	return nav;
}

/** One folder's rows: its subfolders, then its files, indented by depth. */
function fillTree(list, node, depth) {
	for (const dir of node.dirs) {
		const open = !closedDirs.has(dir.path);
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
			Object.assign(el("bdi", "ch-dir-name"), { textContent: dir.name }),
		);
		row.addEventListener("click", () => {
			if (closedDirs.has(dir.path)) closedDirs.delete(dir.path);
			else closedDirs.add(dir.path);
			persist();
			render();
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
		link.append(status(file), text, totals(file.added, file.deleted));
		if (viewed.has(file.path)) link.classList.add("ch-is-viewed");
		link.addEventListener("click", () => focusFile(file.path));
		item.append(link);
		list.append(item);
	}
}

function fileCard(file) {
	const isFolded = folded.has(file.path) || viewed.has(file.path);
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
		if (folded.has(file.path) || viewed.has(file.path)) {
			folded.delete(file.path);
			viewed.delete(file.path);
		} else folded.add(file.path);
		persist();
		render();
	});
	const { dir, name } = split(file.path);
	const who = el("span", "ch-card-who");
	who.append(status(file));
	who.append(el("strong", "ch-card-name", name));
	if (dir)
		who.append(Object.assign(el("bdi", "ch-card-dir"), { textContent: dir }));
	who.title = file.path;
	const actions = el("span", "ch-card-actions");
	actions.append(
		totals(file.added, file.deleted),
		bar(file),
		button(
			"Open file",
			() => send({ type: "openFile", path: file.path }),
			"ch-link",
		),
		button(
			"Open diff",
			() => send({ type: "openDiff", path: file.path }),
			"ch-link",
		),
		button(
			"Copy path",
			() =>
				void navigator.clipboard?.writeText(file.path).catch(() => undefined),
			"ch-link",
		),
	);
	const check = el("label", "ch-viewed");
	const box = el("input");
	box.type = "checkbox";
	box.checked = viewed.has(file.path);
	box.addEventListener("change", () => {
		if (box.checked) viewed.add(file.path);
		else viewed.delete(file.path);
		persist();
		render();
	});
	check.append(box, " Viewed");
	head.append(toggle, who, actions, check);
	card.append(head);
	if (!isFolded) {
		if (file.unified) card.append(renderDiff(file, layout()));
		else {
			const note = el(
				"p",
				"ch-none",
				"This change wasn't recorded in the chat, so it can't be shown here. ",
			);
			note.append(
				button(
					"Open the diff in the editor",
					() => send({ type: "openDiff", path: file.path }),
					"ch-link",
				),
			);
			card.append(note);
		}
	}
	return card;
}

function focusFile(path) {
	const card = document.getElementById(anchor(path));
	if (!card) return;
	let changed = false;
	if (folded.has(path) || viewed.has(path)) {
		folded.delete(path);
		viewed.delete(path);
		changed = true;
	}
	// A file inside a closed folder is shown by opening the folders above it.
	const where = segments(path).join("/");
	for (const dir of [...closedDirs])
		if (where.startsWith(`${dir}/`)) {
			closedDirs.delete(dir);
			changed = true;
		}
	if (changed) {
		persist();
		render();
	}
	document
		.getElementById(anchor(path))
		?.scrollIntoView({ behavior: "smooth", block: "start" });
	for (const link of document.querySelectorAll(".ch-file-link"))
		link.classList.toggle("ch-current", link.dataset.path === path);
}

function render() {
	if (!data) return;
	if (!data.files.length) {
		root.replaceChildren(
			header(),
			el("p", "ch-empty", `No changes · ${data.scope}`),
		);
		return;
	}
	const body = el("div", "ch-body");
	const stack = el("div", "ch-stack");
	for (const file of data.files) stack.append(fileCard(file));
	body.append(sidebar(), stack);
	root.replaceChildren(header(), body);
	if (pendingFocus) {
		const path = pendingFocus;
		pendingFocus = undefined;
		focusFile(path);
	}
}

window.addEventListener("message", (event) => {
	const message = event.data;
	if (message?.type === "changes") {
		data = {
			title: String(message.title || ""),
			scope: message.scope,
			added: message.added,
			deleted: message.deleted,
			files: Array.isArray(message.files) ? message.files : [],
			branch: message.branch,
		};
		render();
	} else if (message?.type === "focus" && typeof message.path === "string") {
		if (data) focusFile(message.path);
		else pendingFocus = message.path;
	}
});

// Redraw when the tab crosses the width where split becomes the default.
let wasWide = root.clientWidth - 280 >= SPLIT_MIN_WIDTH;
new ResizeObserver(() => {
	const wide = root.clientWidth - 280 >= SPLIT_MIN_WIDTH;
	if (wide !== wasWide && !mode) {
		wasWide = wide;
		render();
	}
}).observe(root);

send({ type: "ready" });
