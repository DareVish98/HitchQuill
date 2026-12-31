// The chat's model menu as a piece any screen can use: a chip that names the
// model and effort ("Opus 5.6 · High"), opening a menu with a search, the
// models grouped as the composer groups them, and the effort right under
// them. Picking a model keeps the menu open with its efforts, so the effort
// is chosen in the same place, not in a row that turns up later elsewhere.

import { groupModels, modelDisplayName } from "@media/chat-ui.mjs";
import css from "./model-picker.css" with { type: "text" };

export const EFFORT_NAMES = {
	"": "Default",
	none: "None",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

/** @typedef {{ id: string, label?: string, description?: string, efforts?: string[] | null, aliases?: string[] }} PickerModel */
/** @typedef {{ id: string, label: string, detail?: string }} PickerExtra */

let documentStyled = false;
/** @type {CSSStyleSheet | undefined} */
let sheet;

/** The picker's styles, once per document or shadow root. @param {Node} node */
function style(node) {
	const root = node.getRootNode?.();
	if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
		if (!sheet) {
			sheet = new CSSStyleSheet();
			sheet.replaceSync(css);
		}
		if (!root.adoptedStyleSheets.includes(sheet))
			root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
		return;
	}
	if (documentStyled) return;
	documentStyled = true;
	const tag = document.createElement("style");
	tag.dataset.hq = "model-picker";
	tag.textContent = css;
	document.head.append(tag);
}

/** @param {string} tag @param {string} [className] @param {string} [text] */
function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** What a model is called: its display name, else the endpoint's label.
 * @param {PickerModel} model */
export function pickerName(model) {
	if (model.id === "auto") return "Auto";
	const nice = modelDisplayName(model.id);
	return nice && nice !== model.id ? nice : model.label || model.id;
}

export class ModelPicker {
	/**
	 * @param {{
	 *   request: (kind: string, fields?: Record<string, unknown>) => Promise<any>,
	 *   label: string,
	 *   onChange: (choice: { model: string, effort: string }) => void,
	 *   filter?: (models: PickerModel[]) => PickerModel[],
	 *   models?: () => PickerModel[] | undefined,
	 *   extras?: PickerExtra[],
	 *   defaultEffort?: boolean,
	 *   disabled?: boolean,
	 * }} options
	 */
	constructor(options) {
		this.options = options;
		/** @type {PickerModel[] | undefined} */
		this.models = undefined;
		/** @type {Map<string, string[] | null>} */
		this.efforts = new Map();
		/** @type {Map<string, Promise<string[] | null>>} */
		this.asking = new Map();
		this.model = "";
		this.effort = "";
		this.root = /** @type {HTMLDetailsElement} */ (
			el("details", "hq-model-picker")
		);
		this.chip = el("summary", "hq-mp-chip");
		this.chip.setAttribute("aria-label", options.label);
		this.chipLabel = el("span", "hq-mp-chip-label", "…");
		this.chip.append(this.chipLabel, el("span", "hq-mp-caret"));
		this.menu = el("div", "hq-mp-menu");
		this.menu.setAttribute("role", "group");
		this.menu.setAttribute("aria-label", options.label);
		this.filter = /** @type {HTMLInputElement} */ (el("input", "hq-mp-filter"));
		this.filter.type = "search";
		this.filter.placeholder = "Search models";
		this.filter.autocomplete = "off";
		this.filter.spellcheck = false;
		this.filter.setAttribute("aria-label", "Search models");
		this.list = el("div", "hq-mp-list");
		this.list.setAttribute("role", "listbox");
		this.list.setAttribute("aria-label", "Models");
		this.effortRow = el("div", "hq-mp-effort");
		this.effortRow.append(el("span", "hq-mp-effort-label", "Effort"));
		this.effortChoices = el("div", "hq-mp-effort-choices");
		this.effortChoices.setAttribute("role", "radiogroup");
		this.effortChoices.setAttribute("aria-label", "Reasoning effort");
		this.effortRow.append(this.effortChoices);
		this.menu.append(this.filter, this.list, this.effortRow);
		this.root.append(this.chip, this.menu);
		this.disable(Boolean(options.disabled));

		this.root.addEventListener("toggle", () => {
			if (!this.root.open) return;
			if (this.disabled) {
				this.root.open = false;
				return;
			}
			style(this.root);
			const chip = this.chip.getBoundingClientRect();
			const below = window.innerHeight - chip.bottom;
			this.root.dataset.up = String(below < 380 && chip.top > below);
			this.filter.value = "";
			void this.load().then(() => {
				this.renderList();
				this.renderEfforts();
				this.prefetch();
				requestAnimationFrame(() => this.filter.focus());
			});
		});
		this.filter.addEventListener("input", () => this.renderList());
		this.filter.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				/** @type {HTMLElement | null} */ (
					this.list.querySelector(".hq-mp-option")
				)?.click();
			} else if (event.key === "Escape") this.close();
		});
		this.root.addEventListener("keydown", (event) => {
			if (event.key === "Escape") this.close();
		});
		this.outside = (/** @type {Event} */ event) => {
			if (
				this.root.open &&
				!this.root.contains(/** @type {Node} */ (event.target))
			)
				this.root.open = false;
		};
		document.addEventListener("pointerdown", this.outside, true);
	}

	/** The element to put on the page. */
	get element() {
		style(this.root);
		return this.root;
	}

	/** Shows a choice without saving it. @param {string} model @param {string} effort */
	set(model, effort) {
		this.model = model || "";
		this.effort = effort || "";
		this.showChip();
		if (this.root.open) {
			this.renderList();
			this.renderEfforts();
		}
	}

	/** Shown but not changeable (a policy, or nothing to save to).
	 * @param {boolean} flag */
	disable(flag) {
		this.disabled = flag;
		this.root.dataset.disabled = String(flag);
		this.chip.setAttribute("aria-disabled", String(flag));
		if (flag) this.root.open = false;
	}

	/** Models and their efforts fetched ahead, so the menu opens ready. */
	warm() {
		void this.load().then(() => this.prefetch());
	}

	close() {
		this.root.open = false;
		this.chip.focus();
	}

	/** No longer listening once the element is gone. */
	dispose() {
		document.removeEventListener("pointerdown", this.outside, true);
	}

	async load() {
		if (this.models) return;
		this.list.replaceChildren(el("div", "hq-mp-empty", "Loading models…"));
		try {
			const all =
				this.options.models?.() ??
				(await this.options.request("chat.models", {}));
			this.models = Array.isArray(all) ? all : [];
		} catch {
			this.models = [{ id: "auto", label: "Auto" }];
		}
		if (this.options.filter) this.models = this.options.filter(this.models);
		for (const model of this.models)
			if (Array.isArray(model.efforts) && model.efforts.length)
				this.efforts.set(model.id, model.efforts);
		this.showChip();
	}

	/** The model a saved id names: itself, or the model it is an alias of.
	 * @param {string} id @returns {PickerModel | undefined} */
	find(id) {
		return (this.models ?? []).find(
			(model) => model.id === id || (model.aliases ?? []).includes(id),
		);
	}

	/** The effort levels of a model: known, or asked once (answered later).
	 * @param {string} id @returns {Promise<string[] | null>} */
	levels(id) {
		if (!id || id === "auto") return Promise.resolve(null);
		if (this.efforts.has(id))
			return Promise.resolve(this.efforts.get(id) ?? null);
		const known = this.asking.get(id);
		if (known) return known;
		const asked = this.options
			.request("chat.modelEfforts", { model: id })
			.then((answer) => {
				const levels = Array.isArray(answer?.efforts) ? answer.efforts : null;
				this.efforts.set(id, levels);
				return levels;
			})
			.catch(() => null)
			.finally(() => this.asking.delete(id));
		this.asking.set(id, asked);
		return asked;
	}

	/** Every listed model's efforts, asked while the menu is open, so they
	 * are there by the time one is picked. */
	prefetch() {
		for (const model of this.models ?? [])
			if (!this.efforts.has(model.id)) void this.levels(model.id);
	}

	showChip() {
		const extra = (this.options.extras ?? []).find(
			(item) => item.id === this.model,
		);
		const model = this.find(this.model);
		const name = extra
			? extra.label
			: model
				? pickerName(model)
				: modelDisplayName(this.model) || this.model || "Auto";
		const levels = model ? this.efforts.get(model.id) : undefined;
		const effort =
			this.effort && levels?.length !== 0 ? EFFORT_NAMES[this.effort] : "";
		this.chipLabel.textContent = effort ? `${name} · ${effort}` : name;
	}

	renderList() {
		const query = this.filter.value.trim().toLowerCase();
		const matches = (this.models ?? []).filter(
			(item) =>
				!query ||
				[item.id, item.label, item.description, pickerName(item)]
					.filter(Boolean)
					.some((value) => String(value).toLowerCase().includes(query)),
		);
		const extras = (this.options.extras ?? []).filter(
			(item) => !query || item.label.toLowerCase().includes(query),
		);
		if (!matches.length && !extras.length) {
			this.list.replaceChildren(el("div", "hq-mp-empty", "No matching models"));
			return;
		}
		const chosen = this.find(this.model)?.id ?? this.model;
		const option = (
			/** @type {string} */ id,
			/** @type {string} */ name,
			/** @type {string | undefined} */ detail,
		) => {
			const node = el("button", "hq-mp-option");
			node.setAttribute("type", "button");
			node.setAttribute("role", "option");
			node.setAttribute("aria-selected", String(id === chosen));
			node.append(el("span", "hq-mp-option-name", name));
			if (detail) node.append(el("span", "hq-mp-option-detail", detail));
			if (id && id !== "auto" && !detail) node.title = id;
			node.addEventListener("click", () => this.pick(id));
			return node;
		};
		const { top, groups } = groupModels(matches, chosen);
		const children = [
			...extras.map((item) => option(item.id, item.label, item.detail)),
			...top.map((item) =>
				option(
					item.id,
					pickerName(item),
					item.id === "auto" ? "Picks a model per request" : undefined,
				),
			),
		];
		for (const entry of groups) {
			const section = /** @type {HTMLDetailsElement} */ (
				el("details", "hq-mp-group")
			);
			section.open = true;
			const heading = el("summary", "hq-mp-group-heading");
			heading.append(
				el("span", undefined, entry.group),
				el("span", "hq-mp-group-count", String(entry.items.length)),
			);
			section.append(
				heading,
				...entry.items.map((item) =>
					option(item.id, pickerName(item), undefined),
				),
			);
			children.push(section);
		}
		this.list.replaceChildren(...children);
	}

	/** A model picked: saved at once, its efforts shown in the open menu.
	 * @param {string} id */
	pick(id) {
		const changed = id !== (this.find(this.model)?.id ?? this.model);
		this.model = id;
		if (changed) this.effort = "";
		this.renderList();
		this.showChip();
		if (changed)
			this.options.onChange({ model: this.model, effort: this.effort });
		void this.renderEfforts().then((levels) => {
			// Nothing more to choose here: the menu has done its job.
			if (!levels?.length) this.close();
		});
	}

	/** The effort buttons for the chosen model, or a line saying they are
	 * being found out; hidden for a model that takes none.
	 * @returns {Promise<string[] | null>} */
	async renderEfforts() {
		const model = this.find(this.model);
		const id = model?.id ?? "";
		if (!id || id === "auto") {
			this.effortRow.hidden = true;
			return null;
		}
		const known = this.efforts.get(id);
		if (known === undefined) {
			this.effortRow.hidden = false;
			this.effortChoices.replaceChildren(
				el("span", "hq-mp-effort-wait", "Checking…"),
			);
		}
		const levels = known === undefined ? await this.levels(id) : known;
		// Another model may have been picked meanwhile.
		if ((this.find(this.model)?.id ?? "") !== id) return levels;
		this.effortRow.hidden = !levels?.length;
		const shown = [
			...(this.options.defaultEffort ? [""] : []),
			...(levels ?? []),
		].filter((level) => EFFORT_NAMES[level] !== undefined);
		this.effortChoices.replaceChildren(
			...shown.map((level) => {
				const button = /** @type {HTMLButtonElement} */ (
					el("button", "hq-mp-effort-choice", EFFORT_NAMES[level])
				);
				button.type = "button";
				button.setAttribute("role", "radio");
				button.setAttribute("aria-checked", String(level === this.effort));
				button.addEventListener("click", () => {
					this.effort = level;
					for (const other of this.effortChoices.children)
						other.setAttribute("aria-checked", String(other === button));
					this.showChip();
					this.options.onChange({ model: this.model, effort: this.effort });
				});
				return button;
			}),
		);
		this.showChip();
		return levels;
	}
}
