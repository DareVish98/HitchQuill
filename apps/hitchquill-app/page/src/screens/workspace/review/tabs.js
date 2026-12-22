// The pane's other tabs: Made for you, Plan, Files, Terminal, Browser and
// Details, and the identity header and tab strip over them. A port of
// HitchQuill Code's Review panel (media/review.js).
import { renderMarkdown } from "@media/chat-ui.mjs";
import { jiraTicketBox } from "./changes.js";
import {
	ago,
	compact,
	el,
	icon,
	iconButton,
	splitPath,
	statusMark,
	textButton,
} from "./ui.js";

/** @typedef {import("./pane.js").ReviewPane} Pane */

/** The tabs, in the shell's order (Cloud needs a HitchQuill server; the app
 * has none, so it is left out, as the shell does without one). */
export function tabsFor(hasPlan) {
	return [
		["made", "Made"],
		["changes", "Changes"],
		...(hasPlan ? [["plan", "Plan"]] : []),
		["files", "Files"],
		["terminal", "Terminal"],
		["browser", "Browser"],
		["details", "Details"],
	];
}

export function renderTabs(/** @type {Pane} */ pane, hasPlan) {
	const list = tabsFor(hasPlan);
	const state = pane.state;
	if (!list.some(([id]) => id === state.tab)) state.tab = "changes";
	const nav = el("div", "rv-tabs");
	nav.setAttribute("role", "tablist");
	nav.setAttribute("aria-label", "Review");
	for (const [id, label] of list) {
		const button = el("button", "rv-tab", label);
		button.type = "button";
		button.title = id === "made" ? "Made for you" : label;
		if (id === "plan") {
			button.append(el("span", "rv-tab-count", "1"));
			button.setAttribute("aria-label", "Plan, waiting for you");
		}
		button.id = `rv-tab-${id}`;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-selected", String(id === state.tab));
		button.setAttribute("aria-controls", "rv-panel");
		button.tabIndex = id === state.tab ? 0 : -1;
		button.addEventListener("click", () => pane.selectTab(id));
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
			pane.selectTab(list[next][0]);
			/** @type {HTMLElement | null} */ (
				pane.shadow.getElementById(`rv-tab-${list[next][0]}`)
			)?.focus();
		});
		nav.append(button);
	}
	return nav;
}

/** Which chat this is: state dot, title and folder. Clicking it goes to it. */
export function identityHeader(/** @type {Pane} */ pane, snapshot) {
	const header = el("button", "rv-identity");
	header.type = "button";
	header.id = "rv-identity";
	header.dataset.inactive = "false";
	header.title = "Showing the open chat. Click to go to it.";
	const dot = el("span", "t-dot");
	dot.dataset.state = snapshot.state || "idle";
	dot.setAttribute("aria-hidden", "true");
	const text = el("span", "rv-identity-text");
	const line = el("span", "rv-identity-line");
	line.append(el("span", "rv-identity-title", snapshot.title));
	if (snapshot.folder)
		line.append(el("span", "rv-identity-folder", ` · ${snapshot.folder}`));
	text.append(line);
	header.setAttribute(
		"aria-label",
		`Showing the open chat: ${snapshot.title}${snapshot.folder ? `, in ${snapshot.folder}` : ""}, ${snapshot.state || "idle"}`,
	);
	header.append(dot, text);
	header.addEventListener("click", () => pane.act({ type: "focusChat" }));
	return header;
}

/** The plan this chat proposed. Deciding stays on the chat's own card. */
export function planPanel(/** @type {Pane} */ pane, snapshot) {
	const wrap = el("div", "rv-plan");
	const body = el("div", "markdown");
	body.innerHTML = renderMarkdown(snapshot.plan.text);
	const bar = el("div", "rv-plan-bar");
	const decide = el("button", "rv-link", "Decide in chat");
	decide.type = "button";
	decide.addEventListener("click", () => pane.act({ type: "focusChat" }));
	bar.append(el("span", "rv-muted", "Waiting for your decision."), decide);
	wrap.append(body, bar);
	return wrap;
}

/** Files that are scratch space for the agent, not the person's project. */
const SCRATCH_PATH =
	/(^|\/)\.hitchquill\/|^\/tmp\/|^\/private\/tmp\/|^\/var\/folders\//;
const REASON_LABEL = {
	created: "Created",
	edited: "Edited",
	deleted: "Deleted",
	read: "Read",
};

function fileEntry(/** @type {Pane} */ pane, file, changed) {
	const { dir, name } = splitPath(file.path);
	const row = el("div", "rv-entry-row");
	row.setAttribute("role", "listitem");
	const main = el("button", "rv-file-open rv-entry");
	main.type = "button";
	const inChanges = changed
		? (pane.snapshot?.changes?.files ?? []).find(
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
			pane.state.openPath = file.path;
			pane.state.filesFoldOpen = true;
			pane.state.revealOpened = true;
			if (!inChanges.unified) pane.loadDiff(file.path);
			pane.selectTab("changes");
		} else pane.act({ type: "openFile", path: file.path });
	});
	row.append(main);
	if (changed) {
		const tools = el("span", "rv-file-tools");
		tools.append(
			iconButton("file", `Open ${name}`, () =>
				pane.act({ type: "openFile", path: file.path }),
			),
			iconButton("folder-open", "Show in folder", () =>
				pane.act({ type: "revealFile", path: file.path }),
			),
		);
		row.append(tools);
	}
	return row;
}

function fileGroup(pane, title, files, { collapsed = false, changed = false }) {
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
	for (const file of files) list.append(fileEntry(pane, file, changed));
	group.append(list);
	return group;
}

export function filesPanel(/** @type {Pane} */ pane, snapshot) {
	const seen = new Map();
	for (const file of snapshot.files ?? []) {
		// A file touched more than once is listed once: changed beats read.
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
			pane,
			"Changed",
			project.filter((file) => file.reason !== "read"),
			{ changed: true },
		),
		fileGroup(
			pane,
			"Looked at",
			project.filter((file) => file.reason === "read"),
			{ collapsed: true },
		),
		fileGroup(pane, "Scratch and tool output", scratch, { collapsed: true }),
	])
		if (group) panel.append(group);
	return panel;
}

/** A process's state from its status text ("running", "done", ...). */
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

function terminalEntry(/** @type {Pane} */ pane, process, open) {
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
		if (pane.state.openProcesses.has(process.id))
			pane.state.openProcesses.delete(process.id);
		else pane.state.openProcesses.add(process.id);
		pane.render();
	});
	entry.append(head);
	if (open) {
		const body = el("div", "rv-proc-body");
		body.append(el("pre", "rv-proc-full", process.label));
		const output = pane.state.processOutput.get(process.id);
		if (output) {
			const shown = el(
				"pre",
				"rv-proc-full rv-proc-output",
				output.loading
					? "Reading the output…"
					: output.error
						? `Couldn't read the output: ${output.error}`
						: output.output || "(no output)",
			);
			shown.tabIndex = 0;
			shown.setAttribute("aria-label", "Output");
			body.append(shown);
			requestAnimationFrame(() => {
				shown.scrollTop = shown.scrollHeight;
			});
		}
		const actions = el("div", "rv-proc-actions");
		const show = el(
			"button",
			"rv-proc-action rv-proc-primary",
			output && !output.loading ? "Read output again" : "Open output",
		);
		show.type = "button";
		show.addEventListener("click", () =>
			pane.act({ type: "openProcess", id: process.id }),
		);
		const copy = el("button", "rv-proc-action", "Copy command");
		copy.type = "button";
		copy.addEventListener("click", () => {
			pane.copy(process.label);
			copy.textContent = "Copied";
			setTimeout(() => {
				copy.textContent = "Copy command";
			}, 1500);
		});
		actions.append(show, copy);
		body.append(actions);
		entry.append(body);
	}
	return entry;
}

export function terminalPanel(/** @type {Pane} */ pane, snapshot) {
	const processes = snapshot.processes ?? [];
	if (!processes.length)
		return el("p", "rv-empty", "No processes in this chat.");
	const panel = el("div", "rv-panel");
	const running = processes.filter((p) => processState(p.status) === "running");
	const finished = processes.filter(
		(p) => processState(p.status) !== "running",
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
			list.append(
				terminalEntry(pane, process, pane.state.openProcesses.has(process.id)),
			);
		section.append(list);
		panel.append(section);
	}
	return panel;
}

const BROWSER_LINKS = [
	{ label: "Google", url: "https://www.google.com" },
	{ label: "Google Maps", url: "https://www.google.com/maps" },
];

/** A browser for this chat: one button, quick links, and the servers its
 * commands started. The app has no browser of its own, so they open in the
 * system browser. */
export function browserPanel(/** @type {Pane} */ pane, snapshot) {
	const panel = el("div", "rv-browser");
	const open = el("button", "t-btn t-primary rv-browser-open");
	open.append(icon("globe", { size: "sm" }), el("span", "", "Open browser"));
	open.type = "button";
	open.title = "Open the browser (on this chat's newest running server)";
	open.addEventListener("click", () => pane.act({ type: "openBrowser" }));
	panel.append(open);
	panel.append(el("h3", "rv-browser-label", "Quick links"));
	const links = el("div", "rv-browser-links");
	for (const link of BROWSER_LINKS) {
		const go = textButton(link.label, () =>
			pane.act({ type: "openBrowser", url: link.url }),
		);
		go.title = `Open ${link.label} in the browser`;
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
		const openServer = () => pane.act({ type: "openBrowser", url: server.url });
		row.addEventListener("click", openServer);
		const remove = el("button", "t-btn rv-browser-remove");
		remove.type = "button";
		remove.title = "Remove from this list";
		remove.setAttribute("aria-label", `Remove ${server.url} from this list`);
		remove.append(icon("close", { size: "sm" }));
		const removeServer = () =>
			pane.act({ type: "removeServer", url: server.url });
		remove.addEventListener("click", removeServer);
		item.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			void pane.contextMenu(server.url, [
				{ label: "Open in browser", run: openServer },
				{ label: "Remove from list", run: removeServer },
			]);
		});
		item.append(row, remove);
		panel.append(item);
	}
	return panel;
}

export function detailsPanel(/** @type {Pane} */ pane, snapshot) {
	const wrap = el("div");
	const tickets = jiraTicketBox(pane, snapshot);
	if (tickets) wrap.append(tickets);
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
	const tokens = (value) => compact.format(value);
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
	const row = el("div", "rv-row");
	row.append(textButton("Open chat", () => pane.act({ type: "openChat" })));
	box.append(row);
	wrap.append(box);
	return wrap;
}

// ---------------------------------------------------------------------------
// Made for you.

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

function isChanged(item) {
	const link = item.shared ?? item.url;
	return typeof item.changed === "boolean"
		? item.changed
		: Boolean(link) &&
				item.sharedAt !== undefined &&
				item.at > item.sharedAt + 1500;
}

/** Says what deleting a row does, and asks, inside the row (no pop-up). */
function deleteConfirm(/** @type {Pane} */ pane, item, link, changed) {
	const state = pane.state;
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
			input.checked = (value === "takedown") === state.askTakeDown;
			input.addEventListener("change", () => {
				state.askTakeDown = value === "takedown";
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
		input.checked = state.askTakeDown;
		input.addEventListener("change", () => {
			state.askTakeDown = input.checked;
		});
		label.append(input, document.createTextNode("Also take down the page"));
		box.append(label);
	}
	const close = () => {
		state.asking = undefined;
		pane.render();
	};
	const actions = el("div", "rv-made-confirm-actions");
	if (!pageOnly && !listOnly && link && changed)
		actions.append(
			textButton(
				"Publish update instead",
				() => {
					state.asking = undefined;
					pane.act({ type: "publishDeliverable", id: item.id });
					pane.render();
				},
				"rv-made-link",
			),
		);
	const cancel = textButton("Cancel", close, "t-btn t-ghost");
	cancel.id = "rv-made-cancel";
	const confirm = textButton(
		pageOnly
			? "Take down"
			: listOnly
				? "Remove"
				: changed
					? "Delete"
					: "Move to Trash",
		() => {
			const page =
				pageOnly || (link && state.askTakeDown) ? "takedown" : "keep";
			state.asking = undefined;
			pane.act({ type: "deleteDeliverable", id: item.id, page });
			pane.render();
		},
		"t-btn rv-made-danger",
	);
	actions.append(cancel, confirm);
	box.append(actions);
	box.addEventListener("keydown", (event) => {
		if (event.key === "Escape") close();
	});
	if (state.askFocus) {
		state.askFocus = false;
		queueMicrotask(() => cancel.focus());
	}
	return box;
}

function madeButton(name, title, label, onClick, className = "rv-made-show") {
	const button = el("button", className);
	button.type = "button";
	button.title = title;
	button.setAttribute("aria-label", label);
	button.append(icon(name, { size: "sm" }));
	button.addEventListener("click", onClick);
	return button;
}

/** Decks, documents, spreadsheets, canvases and pages this chat made. */
export function madePanel(/** @type {Pane} */ pane, snapshot) {
	const state = pane.state;
	const items = snapshot.deliverables ?? [];
	if (state.asking && !items.some((item) => item.id === state.asking))
		state.asking = undefined;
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
			const link = item.shared ?? item.url;
			const changed = isChanged(item);
			if (state.asking === item.id) {
				section.append(
					deleteConfirm(pane, item, link, Boolean(item.path) && changed),
				);
				continue;
			}
			const publishing = state.publishing.has(item.id) || item.publishing;
			const row = el("div", "rv-made-row");
			const open = el("button", "rv-made-open rv-plain");
			open.type = "button";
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
						: `${item.action === "created" ? "Created" : "Updated"} ${ago(item.at)}${folder ? ` · ${folder}` : ""}${link ? (publishing ? " · Publishing…" : changed ? " · Edited since publishing" : " · Published") : ""}`,
				),
			);
			open.append(glyph, text);
			open.addEventListener("click", () =>
				pane.act({ type: "openDeliverable", id: item.id }),
			);
			row.append(open);
			if (item.path && changed)
				row.append(
					madeButton(
						"link",
						"Open the published page (without your latest edits)",
						`Open the published page of ${item.title}`,
						() => pane.act({ type: "openDeliverableLink", id: item.id }),
					),
				);
			if (item.path) {
				const action =
					!link || changed ? "publishDeliverable" : "copyDeliverableLink";
				const share = madeButton(
					!link ? "upload" : "link",
					!link
						? "Publish and get a link"
						: changed
							? "Changed since it was published. Publish the update"
							: "Copy link",
					`${!link ? "Publish" : changed ? "Publish update to" : "Copy link to"} ${item.title}`,
					() => pane.act({ type: action, id: item.id }),
				);
				if (publishing) {
					share.className = "rv-made-update";
					share.disabled = true;
					share.setAttribute("aria-busy", "true");
					const dot = el("span", "t-dot");
					dot.dataset.state = "running";
					dot.setAttribute("aria-hidden", "true");
					share.replaceChildren(dot, document.createTextNode("Publishing…"));
				} else if (link && changed) {
					share.className = "rv-made-update";
					share.replaceChildren(
						icon("upload", { size: "sm" }),
						document.createTextNode("Publish update"),
					);
				}
				row.append(share);
			}
			if (!item.path && link)
				row.append(
					madeButton("link", "Copy link", `Copy link to ${item.title}`, () =>
						pane.act({ type: "copyDeliverableLink", id: item.id }),
					),
				);
			if (item.path && kind !== "canvas")
				row.append(
					madeButton(
						"folder-open",
						"Show in folder",
						`Show ${item.title} in folder`,
						() => pane.act({ type: "revealDeliverable", id: item.id }),
					),
				);
			const trashLabel = !item.path
				? "Take down page"
				: kind === "canvas"
					? "Remove from list"
					: "Move to Trash";
			row.append(
				madeButton(
					"trash",
					trashLabel,
					`${trashLabel}: ${item.title}`,
					() => {
						state.asking = item.id;
						state.askTakeDown = false;
						state.askFocus = true;
						pane.render();
					},
					"rv-made-show rv-made-del",
				),
			);
			section.append(row);
		}
		wrap.append(section);
	}
	return wrap;
}
