// The Jira ticket editor tab: edits a ticket's title, status, priority,
// assignee, story points, sprint, parent and description, and saves them.
import { installUiSnapshot } from "./ui-snapshot.mjs";

const vscode = acquireVsCodeApi();
installUiSnapshot(vscode);
const root = document.getElementById("jira");

let ticket;
let sprints; // undefined while loading; [] when none could be read
let sprintsError = "";
let pending = { assignee: undefined, parent: undefined };
let status = { text: "", error: false };
let saving = false;
let searchCount = 0;
const searches = new Map();

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function field(label, control, hint) {
	const wrap = el("div", "je-field");
	const caption = el("label", "je-label", label);
	if (control.id) caption.htmlFor = control.id;
	wrap.append(caption, control);
	if (hint) wrap.append(el("p", "je-hint", hint));
	return wrap;
}

function option(value, label, selected) {
	const node = document.createElement("option");
	node.value = value;
	node.textContent = label;
	node.selected = Boolean(selected);
	return node;
}

/** A text box that suggests as you type. `fetch(query)` asks the extension;
 * `lead` are choices always offered first (for example "No parent"). */
function combobox({ id, label, value, placeholder, kind, lead, onPick }) {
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
	let timer;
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
	const draw = (note) => {
		list.replaceChildren();
		items.forEach((item, at) => {
			const row = el("li", "je-option");
			row.id = `${id}-opt-${at}`;
			row.setAttribute("role", "option");
			row.setAttribute("aria-selected", "false");
			row.append(el("span", "je-option-label", item.label));
			if (item.sub) row.append(el("span", "je-option-sub", item.sub));
			// pointerdown, not click, so the box keeps focus until the pick lands.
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
	const pick = (item) => {
		shown = item.none ? "" : item.label;
		input.value = shown;
		close();
		onPick(item.none ? null : item);
	};
	const run = (query) => {
		const mine = ++ask;
		const id = ++searchCount;
		searches.set(id, (message) => {
			searches.delete(id);
			if (mine !== ask) return;
			items = [...lead(query), ...(message.items ?? [])];
			draw(
				message.error
					? `Couldn't search: ${message.error}`
					: !items.length
						? "No matches"
						: "",
			);
		});
		vscode.postMessage({ type: "search", id, kind, q: query });
	};
	input.addEventListener("input", () => {
		clearTimeout(timer);
		timer = setTimeout(() => run(input.value.trim()), 220);
	});
	input.addEventListener("focus", () => {
		input.select();
		run("");
	});
	input.addEventListener("blur", () => {
		clearTimeout(timer);
		ask += 1;
		close();
		// What was typed but not picked is not a choice: show the choice again.
		input.value = shown;
	});
	input.addEventListener("keydown", (event) => {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			if (list.hidden) return run(input.value.trim());
			const count = list.querySelectorAll("[role=option]").length;
			if (!count) return;
			mark(
				event.key === "ArrowDown"
					? (active + 1) % count
					: (active - 1 + count) % count,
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
}

function pointsValue(raw) {
	const text = String(raw).trim();
	if (!text) return null;
	const number = Number(text);
	return Number.isFinite(number) ? number : Number.NaN;
}

/** What differs from the ticket as loaded, in the shape the extension saves. */
function changes() {
	const out = {};
	const get = (id) => document.getElementById(id);
	const title = get("je-title")?.value.trim();
	if (title !== undefined && title !== ticket.title) out.title = title;
	const description = get("je-description")?.value;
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
}

function problemWith(out) {
	if (Number.isNaN(out.storyPoints)) return "Story points must be a number.";
	if (out.title !== undefined && !out.title) return "The title can't be empty.";
	return "";
}

function refreshActions() {
	const save = document.getElementById("je-save");
	const discard = document.getElementById("je-discard");
	if (!save || !discard) return;
	const out = changes();
	const dirty = Object.keys(out).length > 0;
	save.disabled = saving || !dirty;
	discard.disabled = saving || !dirty;
	const count = Object.keys(out).length;
	save.textContent = saving
		? "Saving…"
		: dirty
			? `Save ${count} change${count === 1 ? "" : "s"}`
			: "Save changes";
}

function setStatus(text, error = false) {
	status = { text, error };
	const line = document.getElementById("je-status-line");
	if (line) {
		line.textContent = text;
		line.dataset.error = error ? "1" : "";
	}
}

function save() {
	const out = changes();
	if (!Object.keys(out).length || saving) return;
	const bad = problemWith(out);
	if (bad) return setStatus(bad, true);
	saving = true;
	setStatus("Saving to Jira…");
	refreshActions();
	vscode.postMessage({ type: "save", changes: out });
}

function render() {
	root.replaceChildren();
	if (!ticket) return;
	pending = { assignee: undefined, parent: undefined };
	const top = el("header", "je-top");
	const heading = el("div", "je-heading");
	const keyLink = el("button", "je-key", ticket.key);
	keyLink.type = "button";
	keyLink.title = "Open in Jira";
	keyLink.addEventListener("click", () =>
		vscode.postMessage({ type: "openInJira" }),
	);
	heading.append(keyLink, el("span", "je-project", ticket.projectKey ?? ""));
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
	saveButton.addEventListener("click", save);
	actions.append(discard, saveButton);
	top.append(heading, actions);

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
	points.value = ticket.storyPoints === null ? "" : String(ticket.storyPoints);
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
	root.append(top, el("div", "je-body"));
	root
		.querySelector(".je-body")
		.append(
			field("Title", title),
			grid,
			field("Description", description, "Markdown."),
			line,
		);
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
}

/** The sprint list: what the ticket is in, the sprints it could move to, and
 * the backlog. Until the list arrives only the current choice shows. */
function fillSprints(select) {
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
		select.append(option("", "Loading sprints…"));
		select.lastChild.disabled = true;
		return;
	}
	if (current) select.append(option("backlog", "Remove from sprint (backlog)"));
	for (const sprint of sprints)
		if (sprint.id !== current?.id)
			select.append(
				option(
					String(sprint.id),
					sprint.state === "future" ? `${sprint.name} (upcoming)` : sprint.name,
				),
			);
}

window.addEventListener("message", (event) => {
	const data = event.data;
	if (data?.type === "loading") {
		if (!ticket)
			root.replaceChildren(el("p", "je-note", "Reading the ticket…"));
	} else if (data?.type === "loadError") {
		root.replaceChildren(
			el("p", "je-note", `Couldn't open this ticket. ${data.message}`),
		);
		const retry = el("button", "t-btn", "Try again");
		retry.type = "button";
		retry.addEventListener("click", () =>
			vscode.postMessage({ type: "reload" }),
		);
		root.append(retry);
	} else if (data?.type === "ticket") {
		ticket = data.ticket;
		sprints = undefined;
		sprintsError = "";
		render();
	} else if (data?.type === "sprints") {
		sprints = data.sprints ?? [];
		sprintsError = data.error ?? "";
		const select = document.getElementById("je-sprint");
		if (select && ticket) {
			fillSprints(select);
			const hint = select.parentElement.querySelector(".je-hint");
			if (sprintsError && !hint)
				select.parentElement.append(
					el("p", "je-hint", `Couldn't read sprints: ${sprintsError}`),
				);
		}
	} else if (data?.type === "results") {
		searches.get(data.id)?.(data);
	} else if (data?.type === "saved") {
		saving = false;
		if (data.ticket) {
			ticket = data.ticket;
			render();
		}
		const did = (data.did ?? []).join(", ");
		if (data.error)
			setStatus(
				did
					? `Saved ${did}, then it stopped: ${data.error}`
					: `Couldn't save: ${data.error}`,
				true,
			);
		else setStatus(did ? `Saved ${did}.` : "Nothing changed.");
		refreshActions();
	} else if (data?.type === "saveError") {
		saving = false;
		setStatus(data.message, true);
		refreshActions();
	}
});

document.addEventListener("keydown", (event) => {
	if ((event.metaKey || event.ctrlKey) && event.key === "s") {
		event.preventDefault();
		save();
	}
});

vscode.postMessage({ type: "ready" });
