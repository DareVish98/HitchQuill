// Dialog page: one input or one list, validated by the host. Everything is set
// with textContent, except the Markdown editor's preview, which uses the same
// escaping renderer as chat.
const vscode = acquireVsCodeApi();
// Lets the agent read what this page shows (app_view). A classic script cannot
// import, so the module is loaded by its address relative to this script.
{
	const here = document.currentScript?.src;
	if (here)
		import(new URL("./ui-snapshot.mjs", here).href)
			.then((module) => module.installUiSnapshot(vscode))
			.catch(() => undefined);
}
const title = document.getElementById("dlg-title");
const promptLine = document.getElementById("dlg-prompt");
const form = document.getElementById("dlg-form");
const field = document.getElementById("dlg-field");
const message = document.getElementById("dlg-message");
const ok = document.getElementById("dlg-ok");
const cancel = document.getElementById("dlg-cancel");

let mode = "input";
let input;
let items = [];
let visible = [];
let active = -1;
// A short list is a set of tiles: one click chooses, no Select button.
let instant = false;
let touched = false;
let validationId = 0;
let blocked = false;
let timer;

cancel.addEventListener("click", () => vscode.postMessage({ type: "cancel" }));
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		event.preventDefault();
		vscode.postMessage({ type: "cancel" });
	}
});

form.addEventListener("submit", (event) => {
	event.preventDefault();
	submit();
});

function submit() {
	if (mode === "form") {
		if (blocked) return;
		vscode.postMessage({ type: "submit", values: formValues() });
		return;
	}
	if (mode === "weights") {
		if (blocked) return;
		vscode.postMessage({
			type: "submit",
			rows: weightRows.map((row) => ({
				family: row.family.value.trim(),
				weight: Number(row.weight.value),
			})),
		});
		return;
	}
	if (mode === "input") {
		if (blocked) return;
		vscode.postMessage({ type: "submit", value: input.value });
	} else {
		const item = visible[active];
		if (!item || item.separator) return;
		vscode.postMessage({ type: "submit", index: item.index });
	}
}

function buildChoice(data) {
	field.hidden = true;
	message.hidden = true;
	title.dataset.tone = data.tone;
	const actions = document.querySelector(".dlg-actions");
	const buttons = data.buttons.map((text, index) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = index === 0 ? "t-btn t-primary" : "t-btn";
		button.textContent = text;
		button.addEventListener("click", () =>
			vscode.postMessage({ type: "submit", index }),
		);
		return button;
	});
	actions.replaceChildren(cancel, ...buttons);
	cancel.textContent = "Cancel";
	(buttons[0] ?? cancel).focus();
}

let formFields = [];
let formSpecs = [];
let formHostErrors = {};

function visibleSpec(spec) {
	if (!spec.showWhen) return true;
	const source = formFields.find(
		(entry) => entry.spec.id === spec.showWhen.field,
	);
	const current = source?.control.value;
	if (spec.showWhen.notEquals !== undefined)
		return current !== spec.showWhen.notEquals;
	return current === spec.showWhen.equals;
}

function formValues() {
	const values = {};
	for (const entry of formFields)
		if (visibleSpec(entry.spec)) values[entry.spec.id] = entry.control.value;
	return values;
}

function buildForm(data) {
	formSpecs = data.fields;
	formFields = data.fields.map((spec) => {
		const wrap = document.createElement("div");
		wrap.className = "dlg-form-field";
		const label = document.createElement("label");
		label.className = "dlg-label";
		label.htmlFor = `dlg-f-${spec.id}`;
		label.textContent = spec.optional ? `${spec.label} (optional)` : spec.label;
		let control;
		if (spec.type === "attachments") {
			control = buildAttachments(spec);
		} else if (spec.type === "select") {
			control = document.createElement("select");
			for (const option of spec.options ?? []) {
				const item = document.createElement("option");
				item.value = option.value;
				item.textContent = option.description
					? `${option.label}: ${option.description}`
					: option.label;
				control.append(item);
			}
		} else if (spec.type === "textarea") {
			control = document.createElement("textarea");
			control.rows = spec.rows ?? 4;
			if (spec.code) control.classList.add("dlg-code");
		} else {
			control = document.createElement("input");
			control.type = spec.type === "password" ? "password" : "text";
			control.autocomplete = "off";
			control.spellcheck = false;
		}
		control.id = `dlg-f-${spec.id}`;
		if (spec.type !== "attachments") {
			control.className = "dlg-input";
			if (spec.placeholder) control.placeholder = spec.placeholder;
			control.value = spec.value ?? "";
		}
		const hint = document.createElement("span");
		hint.className = "dlg-hint";
		hint.id = `dlg-h-${spec.id}`;
		hint.textContent = spec.hint ?? "";
		hint.hidden = !spec.hint;
		const error = document.createElement("span");
		error.className = "dlg-field-error";
		error.id = `dlg-e-${spec.id}`;
		control.setAttribute("aria-describedby", `${hint.id} ${error.id}`);
		wrap.append(
			label,
			spec.editor ? buildEditor(spec, control) : control,
			hint,
			error,
		);
		if (spec.editor) document.querySelector(".dlg").classList.add("wide");
		control.addEventListener("input", () => onFormInput());
		control.addEventListener("change", () => onFormInput());
		return { spec, control, wrap, error };
	});
	field.replaceChildren(...formFields.map((entry) => entry.wrap));
	refreshForm();
	formFields[0]?.control.focus();
	requestFormValidation();
}

// Files and images attached from the dialog. The host owns the files; the page
// shows a button, and a chip per attachment with a remove button.
let attachmentList;
function buildAttachments(spec) {
	const box = document.createElement("div");
	box.className = "dlg-attach";
	const add = document.createElement("button");
	add.type = "button";
	add.className = "t-btn";
	add.textContent = "Attach files or images…";
	add.addEventListener("click", () =>
		vscode.postMessage({ type: "pickAttachments" }),
	);
	attachmentList = document.createElement("ul");
	attachmentList.className = "dlg-attach-list";
	attachmentList.setAttribute("aria-label", "Attached files and images");
	box.append(add, attachmentList);
	// The row carries no typed value, but the form reads `.value` from every field.
	Object.defineProperty(box, "value", { get: () => "", set: () => {} });
	box.id = `dlg-f-${spec.id}`;
	return box;
}

function arrayBufferToBase64(buffer) {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	return btoa(binary);
}

async function sendFile(file, fallbackName) {
	const name = file.name || fallbackName;
	try {
		const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
		if (file.type.startsWith("image/"))
			vscode.postMessage({
				type: "attachPastedImage",
				name,
				mimeType: file.type,
				dataBase64,
			});
		else vscode.postMessage({ type: "attachFileBytes", name, dataBase64 });
	} catch {
		// An unreadable file is simply not attached; the picker still works.
	}
}

// Paste a copied image or file, or drop files in, like a chat prompt. Plain
// text pastes are left to the text box.
document.addEventListener("paste", (event) => {
	if (!attachmentList) return;
	const files = [...(event.clipboardData?.items || [])]
		.filter((item) => item.kind === "file")
		.map((item) => item.getAsFile())
		.filter(Boolean);
	if (!files.length) return;
	event.preventDefault();
	for (const file of files)
		void sendFile(
			file,
			file.type.startsWith("image/") ? "Pasted image" : "Pasted file",
		);
});
const isFileDrag = (event) =>
	[...(event.dataTransfer?.types || [])].some((type) =>
		[
			"Files",
			"CodeFiles",
			"ResourceURLs",
			"text/uri-list",
			"application/vnd.code.uri-list",
		].includes(type),
	);
document.addEventListener("dragover", (event) => {
	if (!attachmentList || !isFileDrag(event)) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "copy";
});
document.addEventListener("drop", (event) => {
	if (!attachmentList || !isFileDrag(event)) return;
	event.preventDefault();
	const list =
		event.dataTransfer.getData("application/vnd.code.uri-list") ||
		event.dataTransfer.getData("text/uri-list");
	const uris = list
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
	if (uris.length) return vscode.postMessage({ type: "attachUris", uris });
	for (const file of event.dataTransfer.files)
		void sendFile(file, "Dropped file");
});

// Click an image thumbnail to see it larger, like in the chat: Close, Escape or
// a click outside puts it away and focus returns to the thumbnail.
let lightbox;
let lightboxOpener;
function closeLightbox() {
	if (!lightbox || lightbox.hidden) return;
	lightbox.hidden = true;
	lightbox.querySelector("img").src = "";
	if (lightboxOpener instanceof HTMLElement) lightboxOpener.focus();
	lightboxOpener = null;
}
function openLightbox(name, dataUrl) {
	if (!lightbox) {
		lightbox = document.createElement("div");
		lightbox.className = "dlg-lightbox";
		lightbox.setAttribute("role", "dialog");
		lightbox.setAttribute("aria-modal", "true");
		lightbox.setAttribute("aria-label", "Image preview");
		const backdrop = document.createElement("div");
		backdrop.className = "dlg-lightbox-backdrop";
		backdrop.addEventListener("click", closeLightbox);
		const panel = document.createElement("div");
		panel.className = "dlg-lightbox-panel";
		const big = document.createElement("img");
		big.alt = "";
		const bar = document.createElement("div");
		bar.className = "dlg-lightbox-bar";
		const label = document.createElement("span");
		label.className = "dlg-lightbox-name";
		const close = document.createElement("button");
		close.type = "button";
		close.className = "t-btn";
		close.textContent = "Close";
		close.addEventListener("click", closeLightbox);
		bar.append(label, close);
		panel.append(big, bar);
		lightbox.append(backdrop, panel);
		document.body.append(lightbox);
		document.addEventListener(
			"keydown",
			(event) => {
				if (event.key !== "Escape" || lightbox.hidden) return;
				// Escape closes the picture, not the whole dialog behind it.
				event.preventDefault();
				event.stopPropagation();
				closeLightbox();
			},
			true,
		);
	}
	lightboxOpener = document.activeElement;
	lightbox.querySelector("img").src = dataUrl;
	lightbox.querySelector("img").alt = name;
	lightbox.querySelector(".dlg-lightbox-name").textContent = name;
	lightbox.hidden = false;
	lightbox.querySelector("button").focus();
}

function renderAttachmentChips(items) {
	if (!attachmentList) return;
	attachmentList.replaceChildren(
		...items.map((item) => {
			if (item.kind === "image" && item.dataUrl) {
				const tile = document.createElement("li");
				tile.className = "dlg-thumb-tile";
				const thumb = document.createElement("button");
				thumb.type = "button";
				thumb.className = "dlg-thumb-button";
				thumb.setAttribute("aria-label", `Open ${item.label}`);
				const img = document.createElement("img");
				img.className = "dlg-thumb";
				img.alt = item.label;
				img.src = item.dataUrl;
				thumb.append(img);
				thumb.addEventListener("click", () =>
					openLightbox(item.label, item.dataUrl),
				);
				const drop = document.createElement("button");
				drop.type = "button";
				drop.className = "dlg-chip-x dlg-thumb-x";
				drop.textContent = "×";
				drop.setAttribute("aria-label", `Remove ${item.label}`);
				drop.addEventListener("click", () =>
					vscode.postMessage({ type: "removeAttachment", id: item.id }),
				);
				tile.append(thumb, drop);
				return tile;
			}
			const chip = document.createElement("li");
			chip.className = `dlg-chip${item.kind === "failed" ? " failed" : ""}`;
			const name = document.createElement("span");
			name.textContent = item.label;
			chip.append(name);
			if (item.note) {
				const note = document.createElement("span");
				note.className = "dlg-chip-note";
				note.textContent = item.note;
				chip.append(note);
			}
			const remove = document.createElement("button");
			remove.type = "button";
			remove.className = "dlg-chip-x";
			remove.textContent = "×";
			remove.setAttribute("aria-label", `Remove ${item.label}`);
			remove.addEventListener("click", () =>
				vscode.postMessage({ type: "removeAttachment", id: item.id }),
			);
			chip.append(remove);
			return chip;
		}),
	);
}

// Raw Markdown on the left (text past the limit in red), the rendered result on
// the right, and a live count underneath.
function buildEditor(spec, control) {
	const limit = spec.editor.limit;
	const fmt = (n) => n.toLocaleString("en-US");
	control.classList.add("dlg-code", "dlg-overlay");
	control.spellcheck = false;
	const mirror = document.createElement("div");
	mirror.className = "dlg-mirror dlg-code";
	mirror.setAttribute("aria-hidden", "true");
	const pane = document.createElement("div");
	pane.className = "dlg-pane";
	pane.append(mirror, control);
	const preview = document.createElement("div");
	preview.className = "dlg-preview";
	preview.setAttribute("aria-label", "Rendered preview");
	const split = document.createElement("div");
	split.className = "dlg-split";
	split.append(pane, preview);
	const count = document.createElement("div");
	count.className = "dlg-count";
	count.setAttribute("role", "status");
	const box = document.createElement("div");
	box.className = "dlg-editor";
	box.append(split, count);
	let render;
	const draw = (target, text, plain) => {
		if (render && !plain) target.innerHTML = render(text);
		else target.textContent = text;
	};
	const update = () => {
		const text = control.value;
		const inside = text.slice(0, limit);
		const over = text.slice(limit);
		const mark = document.createElement("mark");
		mark.className = "dlg-over";
		mark.textContent = over;
		mirror.replaceChildren(
			document.createTextNode(inside),
			...(over ? [mark] : []),
			document.createTextNode("\n"),
		);
		const shown = document.createElement("div");
		shown.className = "dlg-preview-body";
		draw(shown, inside);
		const parts = [shown];
		if (over) {
			const rest = document.createElement("div");
			rest.className = "dlg-preview-over";
			const note = document.createElement("p");
			note.className = "dlg-preview-note";
			note.textContent = `Past ${fmt(limit)} characters. HitchQuill won't read this.`;
			const body = document.createElement("div");
			draw(body, over);
			rest.append(note, body);
			parts.push(rest);
		}
		preview.replaceChildren(...parts);
		count.dataset.over = String(Boolean(over));
		count.textContent = over
			? `${fmt(text.length)} / ${fmt(limit)} characters · ${fmt(over.length)} over, not read by HitchQuill`
			: `${fmt(text.length)} / ${fmt(limit)} characters · ${fmt(limit - text.length)} left`;
		mirror.scrollTop = control.scrollTop;
	};
	control.addEventListener("input", update);
	control.addEventListener("scroll", () => {
		mirror.scrollTop = control.scrollTop;
	});
	const url = document.body.dataset.markdown;
	if (url)
		import(url)
			.then((module) => {
				render = module.renderMarkdown;
				update();
			})
			.catch(() => {});
	control.setSelectionRange(0, 0);
	update();
	return box;
}

function onFormInput() {
	formHostErrors = {};
	refreshForm();
	window.clearTimeout(timer);
	timer = window.setTimeout(requestFormValidation, 150);
}

function requestFormValidation() {
	validationId += 1;
	vscode.postMessage({
		type: "validateForm",
		id: validationId,
		values: formValues(),
	});
}

function refreshForm() {
	let missing = false;
	let hostError = false;
	for (const entry of formFields) {
		const shown = visibleSpec(entry.spec);
		entry.wrap.hidden = !shown;
		if (!shown) continue;
		const text = formHostErrors[entry.spec.id] ?? "";
		entry.error.textContent = text;
		entry.control.setAttribute("aria-invalid", String(Boolean(text)));
		if (text) hostError = true;
		if (!entry.spec.optional && !entry.control.value.trim()) missing = true;
	}
	blocked = missing || hostError;
	ok.disabled = blocked;
}

let weightRows = [];

function buildWeights(data) {
	const head = document.createElement("div");
	head.className = "dlg-weights-head";
	for (const text of ["Model family", "Weight", ""]) {
		const cell = document.createElement("span");
		cell.textContent = text;
		head.append(cell);
	}
	const list = document.createElement("div");
	list.className = "dlg-weights";
	const add = document.createElement("button");
	add.type = "button";
	add.className = "t-btn t-ghost dlg-add";
	add.textContent = "Add a model family";
	const addRow = (family, weight) => {
		const row = document.createElement("div");
		row.className = "dlg-weight-row";
		const familyInput = document.createElement("input");
		familyInput.className = "dlg-input";
		familyInput.type = "text";
		familyInput.placeholder = "e.g. sonnet";
		familyInput.value = family;
		familyInput.autocomplete = "off";
		familyInput.spellcheck = false;
		familyInput.setAttribute("aria-label", "Model family");
		const weightInput = document.createElement("input");
		weightInput.className = "dlg-input dlg-weight";
		weightInput.type = "number";
		weightInput.min = "1";
		weightInput.max = "1000";
		weightInput.step = "1";
		weightInput.value = String(weight);
		weightInput.setAttribute("aria-label", "Weight");
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "t-btn t-ghost";
		remove.textContent = "Remove";
		const entry = { family: familyInput, weight: weightInput, row };
		remove.addEventListener("click", () => {
			weightRows = weightRows.filter((item) => item !== entry);
			row.remove();
			checkWeights();
		});
		familyInput.addEventListener("input", checkWeights);
		weightInput.addEventListener("input", checkWeights);
		row.append(familyInput, weightInput, remove);
		weightRows.push(entry);
		list.append(row);
		return entry;
	};
	add.addEventListener("click", () => {
		addRow("", 1).family.focus();
		checkWeights();
	});
	for (const item of data.rows) addRow(item.family, item.weight);
	field.replaceChildren(head, list, add);
	checkWeights();
	weightRows[0]?.family.focus();
}

function checkWeights() {
	const seen = new Set();
	let problem = "";
	if (!weightRows.length) problem = "Add at least one model family.";
	for (const row of weightRows) {
		const name = row.family.value.trim();
		const weight = Number(row.weight.value);
		row.family.removeAttribute("aria-invalid");
		row.weight.removeAttribute("aria-invalid");
		if (!name) {
			problem ||= "Every row needs a family name.";
			row.family.setAttribute("aria-invalid", "true");
		} else if (name.length > 100) {
			problem ||= "A family name is too long.";
			row.family.setAttribute("aria-invalid", "true");
		} else if (seen.has(name.toLowerCase())) {
			problem ||= `"${name}" is listed twice.`;
			row.family.setAttribute("aria-invalid", "true");
		} else seen.add(name.toLowerCase());
		if (!Number.isInteger(weight) || weight < 1 || weight > 1000) {
			problem ||= "Weights are whole numbers from 1 to 1000.";
			row.weight.setAttribute("aria-invalid", "true");
		}
	}
	message.textContent = problem;
	message.dataset.tone = problem ? "error" : "";
	blocked = Boolean(problem);
	ok.disabled = blocked;
}

function buildInput(data) {
	const label = document.createElement("label");
	label.htmlFor = "dlg-input";
	label.className = "dlg-label";
	label.textContent = "Value";
	input = document.createElement("input");
	input.id = "dlg-input";
	// The hint belongs inside the box, not above it where it reads as a label.
	input.placeholder = data.placeholder || "";
	input.className = "dlg-input";
	input.type = data.password ? "password" : "text";
	input.value = data.value;
	input.autocomplete = "off";
	input.spellcheck = false;
	input.setAttribute("aria-describedby", "dlg-message");
	input.addEventListener("input", () => {
		touched = true;
		window.clearTimeout(timer);
		timer = window.setTimeout(() => {
			validationId += 1;
			vscode.postMessage({
				type: "validate",
				id: validationId,
				value: input.value,
			});
		}, 120);
	});
	field.replaceChildren(label, input);
	input.focus();
	input.select();
	validationId += 1;
	vscode.postMessage({
		type: "validate",
		id: validationId,
		value: input.value,
	});
}

function buildPick(data) {
	items = data.items.map((item, index) => ({ ...item, index }));
	const label = document.createElement("label");
	label.htmlFor = "dlg-filter";
	label.className = "dlg-label";
	label.textContent = "Filter";
	input = document.createElement("input");
	input.id = "dlg-filter";
	input.className = "dlg-input";
	input.type = "search";
	input.placeholder = data.placeholder || "Filter…";
	input.autocomplete = "off";
	input.spellcheck = false;
	input.setAttribute("aria-controls", "dlg-list");
	const list = document.createElement("ul");
	list.id = "dlg-list";
	list.className = "dlg-list";
	list.setAttribute("role", "listbox");
	const choices = items.filter((item) => !item.separator).length;
	instant = choices <= 12;
	if (items.some((item) => item.swatches?.length)) list.dataset.grid = "true";
	else if (instant) list.dataset.tiles = "true";
	document.body.dataset.tiles = instant ? "true" : "false";
	if (instant) {
		// No filter box and no Select button for a short list; typing and Enter
		// still work for anyone using the keyboard.
		label.classList.add("dlg-sr");
		input.classList.add("dlg-sr");
		ok.hidden = true;
	}
	input.addEventListener("input", () => render(list));
	input.addEventListener("keydown", (event) => {
		if (event.key === "ArrowDown" || event.key === "ArrowRight") {
			event.preventDefault();
			list.dataset.kbd = "true";
			move(1, list);
		} else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
			event.preventDefault();
			list.dataset.kbd = "true";
			move(-1, list);
		}
	});
	field.replaceChildren(label, input, list);
	active = items.findIndex((item) => item.picked && !item.separator);
	render(list, true);
	input.focus();
}

function render(list, keepActive = false) {
	const query = input.value.trim().toLowerCase();
	visible = items.filter(
		(item) =>
			!query ||
			(!item.separator &&
				`${item.label} ${item.description ?? ""} ${item.detail ?? ""}`
					.toLowerCase()
					.includes(query)),
	);
	const previous = keepActive ? items[active] : undefined;
	active = previous
		? visible.findIndex((item) => item.index === previous.index)
		: visible.findIndex((item) => !item.separator);
	if (active < 0) active = visible.findIndex((item) => !item.separator);
	list.replaceChildren(
		...visible.map((item, position) => {
			const row = document.createElement("li");
			if (item.separator) {
				row.className = "dlg-separator";
				row.setAttribute("role", "presentation");
				row.textContent = item.label;
				return row;
			}
			row.className = item.picked ? "dlg-option current" : "dlg-option";
			row.setAttribute("role", "option");
			row.id = `dlg-option-${item.index}`;
			row.setAttribute("aria-selected", String(position === active));
			if (item.swatches?.length) {
				const dots = document.createElement("span");
				dots.className = "dlg-swatches";
				dots.setAttribute("aria-hidden", "true");
				for (const colour of item.swatches) {
					const dot = document.createElement("span");
					dot.className = "dlg-swatch";
					dot.style.background = colour;
					dots.append(dot);
				}
				row.append(dots);
			}
			const text = document.createElement("span");
			text.className = "dlg-option-text";
			const name = document.createElement("span");
			name.className = "dlg-option-label";
			name.textContent = item.label;
			text.append(name);
			if (item.badge) {
				const badge = document.createElement("span");
				badge.className = "dlg-badge";
				badge.textContent = item.badge;
				name.append(badge);
			}
			for (const [kind, value] of [
				["description", item.description],
				["detail", item.detail],
			]) {
				if (!value) continue;
				const line = document.createElement("span");
				line.className = `dlg-option-${kind}`;
				line.textContent = value;
				text.append(line);
			}
			row.append(text);
			const tick = document.createElement("span");
			tick.className = "dlg-tick";
			tick.setAttribute("aria-hidden", "true");
			tick.textContent = "✓";
			row.append(tick);
			row.addEventListener("click", () => {
				active = position;
				paint(list);
				if (instant) submit();
			});
			row.addEventListener("dblclick", () => {
				active = position;
				submit();
			});
			return row;
		}),
	);
	ok.disabled = active < 0;
	if (active >= 0) {
		input.setAttribute(
			"aria-activedescendant",
			`dlg-option-${visible[active].index}`,
		);
		list.children[active]?.scrollIntoView({ block: "nearest" });
	}
}

function paint(list) {
	[...list.children].forEach((row, position) => {
		if (row.getAttribute("role") === "option")
			row.setAttribute("aria-selected", String(position === active));
	});
	ok.disabled = active < 0;
}

function move(step, list) {
	if (!visible.length) return;
	let next = active;
	for (let tries = 0; tries < visible.length; tries += 1) {
		next = (next + step + visible.length) % visible.length;
		if (!visible[next].separator) break;
	}
	active = next;
	paint(list);
	list.children[active]?.scrollIntoView({ block: "nearest" });
	input.setAttribute(
		"aria-activedescendant",
		`dlg-option-${visible[active].index}`,
	);
}

window.addEventListener("message", (event) => {
	const data = event.data;
	if (data.type === "init") {
		mode = data.kind;
		title.textContent = data.title;
		document.title = data.title;
		promptLine.textContent = data.prompt || "";
		promptLine.hidden = !data.prompt;
		ok.textContent = data.accept;
		if (mode === "input") buildInput(data);
		else if (mode === "choice") buildChoice(data);
		else if (mode === "weights") buildWeights(data);
		else if (mode === "form") buildForm(data);
		else buildPick(data);
	} else if (data.type === "attachments") {
		renderAttachmentChips(data.items ?? []);
	} else if (data.type === "formValidation") {
		if (data.id !== -1 && data.id !== validationId) return;
		formHostErrors = data.errors ?? {};
		refreshForm();
		const first = formFields.find(
			(entry) => formHostErrors[entry.spec.id] && visibleSpec(entry.spec),
		);
		if (data.id === -1) first?.control.focus();
	} else if (data.type === "validation" && data.id === validationId) {
		// An empty box that hasn't been typed in yet is not an error to shout
		// about; OK stays disabled until it's filled in.
		const show = touched || !data.error || Boolean(input.value);
		message.textContent = show ? data.message : "";
		message.dataset.tone =
			show && data.message ? (data.error ? "error" : "warning") : "";
		blocked = Boolean(data.message) && data.error;
		ok.disabled = blocked;
		input.setAttribute(
			"aria-invalid",
			String(blocked && (touched || Boolean(input.value))),
		);
	}
});

vscode.postMessage({ type: "ready" });
